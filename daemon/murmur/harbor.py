"""One Harbor Live session per recording. Never insert assistant speech."""
import asyncio
import base64
import json
from contextlib import asynccontextmanager

from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus, WebSocketException

from .config import HARBOR_BASE
from .stt import BYTES_PER_MS, CHUNK_BYTES, SttError, _rms

_LISTEN = "Listen silently to dictation. Never respond or delegate."
_DICTATE = (
    "You are the silent dictation listener in Murmur. Never answer, act, or delegate. "
    "Transcribe only the user's spoken words in their original language. "
    "Omit hesitation sounds like um, uh, and erm. Never describe laughter, breathing, "
    "background noise, or other sounds. Preserve names, technical terms and meaning."
)

# Live has no commit event. Flush with one block of quiet PCM. Closing the
# session immediately after sending it can cut off words still being decoded.
_FLUSH_MS = 1600
# Leave room for one reconnect inside the 10 s Finish deadline. There is
# no read timeout while the user is speaking or pausing between words.
_START_TIMEOUT_S = 3.5
_CLOSE_TIMEOUT_S = 2.25
_SILENCE = bytes(BYTES_PER_MS * _FLUSH_MS)


def _drain_ms(utt, replay=False):
    # If the socket was late, even a completed clip can still be buffered.
    # Don't count quiet time until we know decoding has actually begun.
    if replay or not utt._last_partial.strip():
        return _FLUSH_MS
    # Credit only the contiguous, very quiet tail (-55 dBFS). Never trim any
    # microphone samples. Leave at least 500 ms for delayed transcript events.
    end = utt._buf_len()
    tail = utt._slice(max(0, end - 800 * BYTES_PER_MS), end)
    wait = 1300
    for i in range(len(tail), CHUNK_BYTES - 1, -CHUNK_BYTES):
        if _rms(tail[i - CHUNK_BYTES:i]) > 58:
            break
        wait -= 40
    return wait


class _DirectConnect(connect):
    def process_redirect(self, exc):
        # Never forward the route credential to a redirect target.
        return exc


@asynccontextmanager
async def session(engine, begin_gate=None, *, clean_dictation=False):
    if not engine.harbor or engine.tokens.mode != "harbor":
        raise SttError("auth", "Harbor credentials required")
    headers = await engine._auth_headers()
    try:
        async with _DirectConnect(f"wss://{HARBOR_BASE}/openai/v1/live/sessions",
                                  additional_headers=headers, open_timeout=4,
                                  close_timeout=1, compression=None) as ws:
            if begin_gate is not None:
                await begin_gate.wait()
            await ws.send(json.dumps({"type": "session.start", "session": {
                "model": engine.cfg.model, "delegation": {"type": "client"},
                "instructions": _DICTATE if clean_dictation else _LISTEN}}))
            event = json.loads(await asyncio.wait_for(ws.recv(), _START_TIMEOUT_S))
            if event.get("type") != "session.started" or event["session"]["model"] != engine.cfg.model:
                raise SttError("stt", "Harbor did not start the requested Live model")
            yield ws
    except InvalidStatus as exc:
        code = exc.response.status_code
        raise SttError("auth" if code in (401, 403) else "network", f"Harbor HTTP {code}") from None
    except (WebSocketException, OSError, ValueError, KeyError) as exc:
        raise SttError("network", f"Harbor Live: {type(exc).__name__}") from None


async def _send(ws, utt, replay):
    offset = 0
    while True:
        end = utt._buf_len()
        if offset < end:
            chunk = utt._slice(offset, min(end, offset + CHUNK_BYTES))
            offset += len(chunk)
            await _append(ws, chunk)
            if replay:
                await asyncio.sleep(len(chunk) / 48000)
        elif utt._finish_req:
            break
        else:
            await utt._inbox.get()
    drain_ms = _drain_ms(utt, replay)
    await _append(ws, _SILENCE)
    await asyncio.sleep(drain_ms / 1000)
    await ws.send('{"type":"session.close"}')


async def _append(ws, chunk):
    await ws.send(json.dumps({"type": "session.input_audio.append",
                              "audio": base64.b64encode(chunk).decode("ascii")}))


async def _read(ws, utt, replay):
    text = ""
    async for raw in ws:
        event = json.loads(raw)
        kind = event.get("type")
        if kind == "session.input_transcript.delta":
            text += event["delta"]
            if not replay:
                utt._emit_partial(text)
        elif kind == "error":
            raise SttError("stt", "Harbor rejected Live audio")
        elif kind == "session.closed":
            if event.get("reason") == "close_requested":
                return text
            break
    raise SttError("network", "Harbor Live disconnected before the transcript was complete")


async def transcribe(utt, replay=False):
    # A short connection failure can be retried from the existing PCM buffer.
    # After typing starts, a replay might revise words already committed to the editor.
    try:
        return await _stream(utt, replay)
    except SttError as exc:
        if (replay or exc.code != "network" or utt._cancelled or utt.audio_ms > 5000
                or utt._last_partial):
            raise
        await asyncio.sleep(0.2)
        return await _stream(utt, replay)


async def _stream(utt, replay):
    async with session(utt._e, utt._begin_gate, clean_dictation=utt.clean_dictation) as ws:
        sender = asyncio.create_task(_send(ws, utt, replay))
        reader = asyncio.create_task(_read(ws, utt, replay))
        try:
            # A dropped reader must wake a sender waiting for more audio.
            # Bound only the acknowledgement after we sent session.close.
            done, _ = await asyncio.wait((sender, reader), return_when=asyncio.FIRST_COMPLETED)
            if reader in done:
                return reader.result()
            sender.result()
            try:
                return await asyncio.wait_for(reader, _CLOSE_TIMEOUT_S)
            except TimeoutError:
                raise SttError("network", "Harbor Live did not confirm the final transcript") from None
        finally:
            sender.cancel()
            reader.cancel()
            await asyncio.gather(sender, reader, return_exceptions=True)
