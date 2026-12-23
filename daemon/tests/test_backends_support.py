"""Shared fakes for the backends tests (no tests in here).

* RECORDED: real server event sequences captured from Azure on 2026-11-20
  (research/azure-speech-probe/logs/mai_dedicated.jsonl and live_basic_two_utts.jsonl):
  `pre` = (ms of audio since the first append, event, text), `post` = (ms after commit, event, text).
* FakeRealtimeServer: a local WebSocket server speaking the Azure realtime *transcription* protocol
  for both paths (/mai/v1/realtime = MAI with intermediates, /openai/v1/realtime = gpt-live-transcribe
  with deltas only), validating session.update like the real service and with fault injection
  (rejected handshakes, abrupt TCP drops mid-utterance, missing finals, server errors, short session
  expiry, late events for cleared items).
* FakeTokens: TokenProvider stand-in (entra mode, constant fake token).
* sse_*(): Azure Chat Completions streaming bodies for httpx.MockTransport.
* Corpus helpers: 24 kHz PCM loading and labelled synthetic audio.
"""
from __future__ import annotations

import asyncio
import base64
import json
import math
import struct
import time
import wave
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import httpx
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

ROOT = Path(__file__).resolve().parents[2]
CORPUS_DIR = ROOT / "tests" / "audio"
CORPUS_JSON = CORPUS_DIR / "corpus.json"
BYTES_PER_MS = 48

# fmt: off
RECORDED = {
    'live_short_reply': {'post': [[48, 'committed', ''], [882, 'completed', 'Sounds good. See you tomorrow.']],
                         'pre': [[1973, 'delta', ' '], [2030, 'delta', ' Sounds'], [2164, 'delta', ' good'],
                                 [2289, 'delta', '.'], [2301, 'delta', ' See'], [2359, 'delta', ' you'],
                                 [2480, 'delta', ' tomorrow'], [2491, 'delta', '.']]},
    'mai_kubernetes': {'post': [[59, 'committed', ''],
                                [210, 'intermediate', ' and restart the deployment before the demo?'],
                                [211, 'delta', ' and restart the deployment before the demo?'],
                                [216, 'completed',
                                 'the Kubernetes pods keep crashing. So can you check the logs and restart the '
                                 'deployment before the demo?']],
                       'pre': [[457, 'intermediate', 'The'], [688, 'intermediate', 'The Kubernetes'],
                               [964, 'intermediate', 'The Kubernetes'], [1151, 'intermediate', 'The Kubernetes pods'],
                               [1440, 'intermediate', 'The Kubernetes pods keep crashing.'],
                               [1695, 'intermediate', 'The Kubernetes pods keep crashing.'],
                               [1934, 'intermediate', 'The Kubernetes pods keep crashing,'],
                               [2164, 'intermediate', 'the Kubernetes pods keep crashing, so'], [2439, 'delta', 'the'],
                               [2440, 'intermediate', ' Kubernetes pods keep crashing. So'],
                               [2683, 'delta', ' Kubernetes'], [2685, 'intermediate', ' pods keep crashing. So,'],
                               [2928, 'intermediate', ' pods keep crashing. So can you'], [3177, 'delta', ' pods'],
                               [3177, 'intermediate', ' keep crashing, so can you check'],
                               [3444, 'delta', ' keep crashing.'], [3445, 'intermediate', ' So, can you check the'],
                               [3684, 'intermediate', ' So can you check the logs'],
                               [3927, 'intermediate', ' So, can you check the logs and'], [4169, 'delta', ' So'],
                               [4170, 'intermediate', ' can you check the logs and restart?'],
                               [4454, 'intermediate', ', can you check the logs and restart the'],
                               [4692, 'delta', ' can'],
                               [4693, 'intermediate', ' you check the logs and restart the deployment?'],
                               [4932, 'delta', ' you'],
                               [4933, 'intermediate', ' check the logs and restart the deployment'],
                               [5184, 'delta', ' check'],
                               [5185, 'intermediate', ' the logs and restart the deployment before the'],
                               [5450, 'delta', ' the logs'],
                               [5450, 'intermediate', ' and restart the deployment before the demo?']]},
    'mai_short_reply': {'post': [[58, 'committed', ''], [103, 'delta', ' good,'],
                                 [104, 'intermediate', ' see you tomorrow!'], [154, 'delta', ' see you tomorrow!'],
                                 [159, 'completed', 'Sounds good, see you tomorrow!']],
                        'pre': [[491, 'intermediate', ''], [728, 'intermediate', 'Sound'],
                                [965, 'intermediate', 'Sounds good.'], [1208, 'intermediate', 'Sounds good.'],
                                [1486, 'intermediate', 'Sounds good.'], [1729, 'intermediate', 'Sounds good.'],
                                [1980, 'intermediate', 'Sounds good. See you tomorrow.'],
                                [2219, 'intermediate', 'Sounds good, see you tomorrow.'],
                                [2500, 'intermediate', 'Sounds good, see you tomorrow!'], [2741, 'delta', 'Sounds'],
                                [2741, 'intermediate', ' good, see you tomorrow!']]},
}
# Real Azure 400 body for a prompt-injection-like input (bench/results/llm-v3.json, P:C04).
CONTENT_FILTER_400 = {
    "error": {"message": "The response was filtered due to the prompt triggering Azure OpenAI's content "
                         "management policy. Please modify your prompt and retry. To learn more about our "
                         "content filtering policies please read our documentation: "
                         "https://go.microsoft.com/fwlink/?linkid=2198766",
              "type": None, "param": "prompt", "code": "content_filter", "status": 400,
              "innererror": {"code": "ResponsibleAIPolicyViolation",
                             "content_filter_result": {"jailbreak": {"detected": True, "filtered": True}}}}}
# fmt: on

TRANSCRIPTION = "conversation.item.input_audio_transcription"


# =============================================================================================
# Tokens
# =============================================================================================
class FakeTokens:
    """TokenProvider stand-in (entra mode)."""

    mode = "entra"
    status = "ok"
    message = ""

    def __init__(self, fail: Exception | None = None) -> None:
        self.fail = fail
        self.calls = 0

    async def get(self, scope: str = "") -> str:
        self.calls += 1
        if self.fail:
            raise self.fail
        return "test-token-not-a-secret"

    def headers(self) -> dict[str, str]:
        return {"Authorization": "Bearer test-token-not-a-secret"}


# =============================================================================================
# Audio helpers
# =============================================================================================
def labelled_audio(label: int, ms: int, *, quiet_from_ms: int | None = None, quiet_ms: int = 0,
                   amp: int = 6000) -> bytes:
    """Synthetic 24 kHz PCM16: a 220 Hz tone whose FIRST sample is `label` (the fake server maps
    labels to transcripts, so a resend of the same audio yields the same text)."""
    n = 24 * ms
    out = bytearray()
    for i in range(n):
        t_ms = i / 24.0
        quiet = quiet_from_ms is not None and quiet_from_ms <= t_ms < quiet_from_ms + quiet_ms
        v = 0 if quiet else int(amp * math.sin(2 * math.pi * 220 * i / 24000))
        out += struct.pack("<h", v)
    out[0:2] = struct.pack("<h", label)
    return bytes(out)


def chunks(pcm: bytes, ms: int = 40) -> list[bytes]:
    step = ms * BYTES_PER_MS
    return [pcm[i:i + step] for i in range(0, len(pcm), step)]


def load_pcm24k(path: Path) -> bytes:
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == 24000 and w.getnchannels() == 1 and w.getsampwidth() == 2, path
        return w.readframes(w.getnframes())


def corpus() -> list[dict]:
    return json.loads(CORPUS_JSON.read_text(encoding="utf-8"))


async def feed_paced(utt: Any, pcm: bytes, speed: float = 1.0, ms: int = 40) -> None:
    """Feed like the mic: chunk i becomes available at t0 + (i+1)*ms (speed<=0: unpaced)."""
    t0 = time.monotonic()
    for i, c in enumerate(chunks(pcm, ms)):
        if speed > 0:
            due = t0 + (i + 1) * ms / 1000.0 / speed
            d = due - time.monotonic()
            if d > 0:
                await asyncio.sleep(d)
        utt.feed(c)


# =============================================================================================
# Fake Azure realtime transcription server
# =============================================================================================
@dataclass
class ConnRecord:
    path: str
    kind: str
    auth: str
    session_updates: list = field(default_factory=list)
    types: list = field(default_factory=list)
    append_bytes: int = 0
    commits: int = 0
    clears: int = 0
    closed_at: float | None = None          # monotonic time the server saw the connection end


class FakeRealtimeServer:
    """Speaks the Azure realtime transcription protocol on ws://127.0.0.1:<port>/{mai,openai}/v1/realtime.

    Transcripts: `labels` maps the first int16 sample of an utterance's audio to its transcript;
    `replay[label]` (a RECORDED entry) replays real event sequences instead of synthetic ones.
    Fault knobs (per kind "mai" / "live"): reject[kind] = N upcoming handshakes answered with HTTP
    `reject_status`; kill_after_ms[kind] = abort the TCP connection once an utterance reached that
    much audio (one-shot); no_final[kind] = N upcoming commits get no `completed`; commit_error[kind]
    = error code sent instead of the commit flow; final_delay_ms[kind]; expires_in = list of session
    lifetimes (s) for successive connections; late_event_after_clear = send a stale intermediate for
    the cleared item right after `cleared`.
    Review-fix knobs: kill_after_total_ms[kind] = abort once the CONNECTION received that much audio
    (one-shot, across segment commits); kill_conn_after_s = list of per-connection lifetimes (abort N s
    after the handshake); no_commit_ack[kind] = N upcoming commits are swallowed (no `committed`, no
    final: a dead or overloaded socket); setup_delay_s = delay before session.created;
    session_overrides = dict merged into session.created (e.g. a non-numeric expires_at);
    pre_created_frames = raw text frames sent before session.created.
    """

    def __init__(self) -> None:
        self.labels: dict[int, str] = {}
        self.replay: dict[int, dict] = {}
        self.reject: dict[str, int] = {"mai": 0, "live": 0}
        self.reject_status = 503
        self.kill_after_ms: dict[str, float | None] = {"mai": None, "live": None}
        self.no_final: dict[str, int] = {"mai": 0, "live": 0}
        self.commit_error: dict[str, str | None] = {"mai": None, "live": None}
        self.final_delay_ms: dict[str, float] = {"mai": 60.0, "live": 880.0}
        self.expires_in: list[float] = []
        self.late_event_after_clear = False
        self.kill_after_total_ms: dict[str, float | None] = {"mai": None, "live": None}
        self.kill_conn_after_s: list[float | None] = []
        self.no_commit_ack: dict[str, int] = {"mai": 0, "live": 0}
        self.setup_delay_s = 0.0
        self.session_overrides: dict = {}
        self.pre_created_frames: list[str] = []
        self.conns: list[ConnRecord] = []
        self.handshakes: dict[str, int] = {"mai": 0, "live": 0}
        self.rejected: dict[str, int] = {"mai": 0, "live": 0}
        self._server = None
        self.port = 0
        self._item = 0
        self._sess = 0
        self.order: list[tuple[str, str]] = []      # (event, item) as the server saw them

    # ---------------------------------------------------------------- lifecycle
    async def __aenter__(self) -> "FakeRealtimeServer":
        self._server = await serve(self._handler, "127.0.0.1", 0, process_request=self._process_request,
                                   max_size=2 ** 23, compression=None)
        self.port = self._server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *exc: Any) -> None:
        self._server.close()
        await self._server.wait_closed()

    def url(self, kind: str) -> str:
        path = "/mai/v1/realtime?intent=transcription" if kind == "mai" else "/openai/v1/realtime?intent=transcription"
        return f"ws://127.0.0.1:{self.port}{path}"

    @staticmethod
    def _kind(path: str) -> str:
        return "mai" if path.startswith("/mai/") else "live"

    def _process_request(self, connection: Any, request: Any):
        kind = self._kind(request.path)
        self.handshakes[kind] += 1
        if not (request.headers.get("Authorization", "").startswith("Bearer ") or request.headers.get("api-key")):
            return connection.respond(401, "Access denied\n")
        if self.reject.get(kind, 0) > 0:
            self.reject[kind] -= 1
            self.rejected[kind] += 1
            return connection.respond(self.reject_status, "Service unavailable\n")
        return None

    def kinds(self, kind: str) -> list[ConnRecord]:
        return [c for c in self.conns if c.kind == kind]

    # ---------------------------------------------------------------- protocol
    def _new_item(self) -> str:
        self._item += 1
        return f"item_fake{self._item:04d}"

    async def _handler(self, ws: Any) -> None:
        path = ws.request.path
        kind = self._kind(path)
        rec = ConnRecord(path, kind, ws.request.headers.get("Authorization", "")[:7])
        self.conns.append(rec)
        self._sess += 1
        life = self.expires_in.pop(0) if self.expires_in else 3600.0
        session = {"type": "transcription", "object": "realtime.transcription_session",
                   "id": f"sess_fake{self._sess}", "expires_at": int(time.time() + life),
                   "audio": {"input": {"format": {"type": "audio/pcm", "rate": 24000}, "transcription": None,
                                       "turn_detection": {"type": "server_vad"}}}}
        session.update(self.session_overrides)
        send_lock = asyncio.Lock()

        async def send(obj: dict) -> None:
            async with send_lock:
                await ws.send(json.dumps(obj))

        if self.kill_conn_after_s:
            life_s = self.kill_conn_after_s.pop(0)
            if life_s is not None:
                asyncio.get_running_loop().call_later(life_s, ws.transport.abort)
        for frame in self.pre_created_frames:
            await ws.send(frame)
        if self.setup_delay_s:
            await asyncio.sleep(self.setup_delay_s)
        await send({"type": "session.created", "event_id": "event_1", "session": session})
        buf = bytearray()
        item = self._new_item()
        pre_idx = 0
        synth_sent = ""
        tasks: list[asyncio.Task] = []
        killed = {"done": False}

        def label_of(pcm: bytes) -> int:
            return struct.unpack("<h", pcm[:2])[0] if len(pcm) >= 2 else 0

        async def emit_pre(cur_item: str) -> None:
            nonlocal pre_idx, synth_sent
            ms = len(buf) / BYTES_PER_MS
            lab = label_of(bytes(buf))
            if lab in self.replay:
                pre = self.replay[lab]["pre"]
                while pre_idx < len(pre) and pre[pre_idx][0] <= ms:
                    _, ev, text = pre[pre_idx]
                    pre_idx += 1
                    if kind == "live" and ev == "intermediate":
                        continue
                    await send({"type": f"{TRANSCRIPTION}.{ev}", "item_id": cur_item, "content_index": 0,
                                ev: text})
                return
            text = self.labels.get(lab, "")
            words = text.split()
            if not words:
                return
            # synthetic: one more word every 240 ms of audio, confirmed (delta) 2 words behind;
            # MAI also sends the provisional rest (intermediate) after each delta / every 240 ms
            n = min(len(words), int(ms // 240))
            target = " ".join(words[:n])
            confirmed = " ".join(words[:max(0, n - 2)])
            if len(confirmed) > len(synth_sent):
                d = confirmed[len(synth_sent):]
                synth_sent = confirmed
                await send({"type": f"{TRANSCRIPTION}.delta", "item_id": cur_item, "content_index": 0, "delta": d})
            if kind == "mai" and target and int(ms) % 240 < 40:
                await send({"type": f"{TRANSCRIPTION}.intermediate", "item_id": cur_item, "content_index": 0,
                            "intermediate": target[len(synth_sent):]})

        async def finish(cur_item: str, pcm: bytes, no_final: bool) -> None:
            lab = label_of(pcm)
            await asyncio.sleep(0.03)
            await send({"type": "input_audio_buffer.committed", "item_id": cur_item, "previous_item_id": None})
            self.order.append(("committed", cur_item))
            if no_final:
                return
            if lab in self.replay:
                t0 = time.monotonic()
                for t_ms, ev, text in self.replay[lab]["post"]:
                    if ev == "committed" or (kind == "live" and ev == "intermediate"):
                        continue
                    d = t0 + t_ms / 1000.0 - time.monotonic()
                    if d > 0:
                        await asyncio.sleep(d)
                    msg = {"type": f"{TRANSCRIPTION}.{ev}", "item_id": cur_item, "content_index": 0}
                    msg["transcript" if ev == "completed" else ev] = text
                    if ev == "completed":
                        msg["usage"] = {"type": "duration", "seconds": math.ceil(len(pcm) / 48000)}
                        self.order.append(("completed", cur_item))
                    await send(msg)
                return
            text = self.labels.get(lab, "")
            await asyncio.sleep(self.final_delay_ms[kind] / 1000.0)
            rest = text[len(synth_sent_for[cur_item]):] if cur_item in synth_sent_for else text
            if rest:
                await send({"type": f"{TRANSCRIPTION}.delta", "item_id": cur_item, "content_index": 0, "delta": rest})
            self.order.append(("completed", cur_item))
            await send({"type": f"{TRANSCRIPTION}.completed", "item_id": cur_item, "content_index": 0,
                        "transcript": text, "usage": {"type": "duration", "seconds": math.ceil(len(pcm) / 48000)}})

        synth_sent_for: dict[str, str] = {}
        try:
            async for raw in ws:
                msg = json.loads(raw)
                typ = msg.get("type")
                rec.types.append(typ)
                if typ == "session.update":
                    rec.session_updates.append(msg)
                    err = self._validate_update(kind, msg)
                    if err:
                        await send({"type": "error", "error": {"type": "invalid_request_error", **err}})
                        continue
                    upd = dict(session)
                    upd["audio"] = msg["session"]["audio"]
                    await send({"type": "session.updated", "event_id": "event_2", "session": upd})
                elif typ == "input_audio_buffer.append":
                    data = base64.b64decode(msg.get("audio") or "")
                    if not buf:
                        self.order.append(("first_append", item))
                    buf += data
                    rec.append_bytes += len(data)
                    k = self.kill_after_ms.get(kind)
                    if k is not None and len(buf) / BYTES_PER_MS >= k and not killed["done"]:
                        killed["done"] = True
                        self.kill_after_ms[kind] = None
                        ws.transport.abort()
                        return
                    kt = self.kill_after_total_ms.get(kind)
                    if kt is not None and rec.append_bytes / BYTES_PER_MS >= kt:
                        self.kill_after_total_ms[kind] = None
                        ws.transport.abort()
                        return
                    await emit_pre(item)
                elif typ == "input_audio_buffer.commit":
                    rec.commits += 1
                    if len(buf) < 100 * BYTES_PER_MS:
                        await send({"type": "error", "error": {
                            "type": "invalid_request_error", "code": "input_audio_buffer_commit_empty",
                            "message": "Error committing input audio buffer: buffer too small. Expected at least "
                                       f"100ms of audio, but buffer only has {len(buf) / 48:.2f}ms of audio."}})
                        continue
                    if self.no_commit_ack.get(kind, 0) > 0:
                        self.no_commit_ack[kind] -= 1
                        buf = bytearray()
                        item = self._new_item()
                        pre_idx = 0
                        synth_sent = ""
                        continue
                    if self.commit_error.get(kind):
                        await send({"type": "error", "error": {"type": "server_error",
                                                               "code": self.commit_error[kind],
                                                               "message": "injected"}})
                        continue
                    no_final = self.no_final.get(kind, 0) > 0
                    if no_final:
                        self.no_final[kind] -= 1
                    synth_sent_for[item] = synth_sent
                    tasks.append(asyncio.create_task(finish(item, bytes(buf), no_final)))
                    buf = bytearray()
                    item = self._new_item()
                    pre_idx = 0
                    synth_sent = ""
                elif typ == "input_audio_buffer.clear":
                    rec.clears += 1
                    old = item
                    buf = bytearray()
                    item = self._new_item()
                    pre_idx = 0
                    synth_sent = ""
                    await send({"type": "input_audio_buffer.cleared"})
                    if self.late_event_after_clear:
                        await send({"type": f"{TRANSCRIPTION}.intermediate", "item_id": old,
                                    "content_index": 0, "intermediate": "STALE TEXT FROM A CLEARED ITEM"})
        except ConnectionClosed:
            pass
        finally:
            rec.closed_at = time.monotonic()
            for t in tasks:
                if not t.done():
                    t.cancel()

    @staticmethod
    def _validate_update(kind: str, msg: dict) -> dict | None:
        try:
            inp = msg["session"]["audio"]["input"]
            tr = inp["transcription"]
        except (KeyError, TypeError):
            return {"code": "invalid_value", "message": "bad session.update"}
        if msg["session"].get("type") != "transcription":
            return {"code": "invalid_value", "message": "session.type must be transcription"}
        if inp.get("format", {}).get("rate") != 24000 and kind == "live":
            return {"code": "invalid_value", "message": "PCM input rate must be 24000, or 16000 for MAI transcription."}
        if inp.get("turn_detection") is not None:
            return {"code": "invalid_value", "message": "Turn detection is not supported for this transcription model."}
        if kind == "mai":
            for k in ("languages", "delay", "prompt", "keywords"):
                if k in tr:
                    return {"code": "invalid_parameter", "message": f"The '{k}' parameter is not supported for this model."}
        else:
            if "language" in tr and "languages" in tr:
                return {"code": "invalid_value", "message": "The 'language' and 'languages' parameters cannot be used together."}
            for lang in tr.get("languages") or []:
                if "-" in lang:
                    return {"code": "invalid_value", "message": f"Invalid value: '{lang}'."}
            if tr.get("delay") not in (None, "minimal", "low", "medium", "high", "xhigh"):
                return {"code": "invalid_value", "message": "bad delay"}
            if "keywords" in tr and not isinstance(tr["keywords"], list):
                return {"code": "invalid_type", "message": "keywords must be an array of strings"}
        return None


# =============================================================================================
# Chat Completions SSE bodies (shape captured from gpt-5.6-luna, 2026-11-20)
# =============================================================================================
def _chunk(content: str | None = None, finish: str | None = None, role: bool = False) -> dict:
    delta: dict = {}
    if role:
        delta = {"content": "", "refusal": None, "role": "assistant"}
    elif content is not None:
        delta = {"content": content}
    return {"choices": [{"content_filter_results": {}, "delta": delta, "finish_reason": finish, "index": 0,
                         "logprobs": None}], "created": 1795119724, "id": "chatcmpl-fake",
            "model": "gpt-5.6-luna-2026-07-09", "object": "chat.completion.chunk", "usage": None}


def sse_events(text: str, finish: str = "stop", pieces: int = 4) -> list[dict]:
    evs: list[dict] = [{"choices": [], "created": 0, "id": "", "model": "", "object": "",
                        "prompt_filter_results": [{"prompt_index": 0, "content_filter_results": {
                            "jailbreak": {"detected": False, "filtered": False}}}]},
                       _chunk(role=True)]
    if text:
        step = max(1, math.ceil(len(text) / pieces))
        for i in range(0, len(text), step):
            evs.append(_chunk(text[i:i + step]))
    evs.append(_chunk(None, finish=finish))
    evs.append({"choices": [], "id": "chatcmpl-fake", "object": "chat.completion.chunk",
                "usage": {"prompt_tokens": 600, "completion_tokens": 20}})
    return evs


def sse_body(events: list[dict]) -> bytes:
    return b"".join(f"data: {json.dumps(e)}\n\n".encode() for e in events) + b"data: [DONE]\n\n"


def sse_stream(events: list[dict], *, first_delay: float = 0.0, gap: float = 0.0,
               tail_delay: float = 0.0):
    """Async byte stream: headers immediately, first event after `first_delay`, `gap` between events,
    `tail_delay` before [DONE]."""

    async def gen():
        if first_delay:
            await asyncio.sleep(first_delay)
        for i, e in enumerate(events):
            if i and gap:
                await asyncio.sleep(gap)
            yield f"data: {json.dumps(e)}\n\n".encode()
        if tail_delay:
            await asyncio.sleep(tail_delay)
        yield b"data: [DONE]\n\n"

    return gen()


@dataclass
class LLMScript:
    """httpx.MockTransport handler: answers each chat request with the next scripted reply.
    reply = dict(text=..., status=200, body=None, first_delay=0, gap=0, finish="stop")."""
    replies: list[dict] = field(default_factory=list)
    default: dict | None = None
    requests: list[dict] = field(default_factory=list)
    gets: int = 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            self.gets += 1
            return httpx.Response(200, text="ok")
        body = json.loads(request.content)
        self.requests.append({"url": str(request.url), "headers": dict(request.headers), "body": body})
        r = self.replies.pop(0) if self.replies else (self.default or {"text": "ok"})
        status = r.get("status", 200)
        if status != 200:
            return httpx.Response(status, json=r.get("body") or {"error": {"code": "x", "message": "x"}})
        if "raise" in r:
            raise r["raise"]
        evs = sse_events(r.get("text", ""), finish=r.get("finish", "stop"))
        return httpx.Response(200, headers={"content-type": "text/event-stream; charset=utf-8"},
                              content=sse_stream(evs, first_delay=r.get("first_delay", 0.0), gap=r.get("gap", 0.0),
                                                 tail_delay=r.get("tail_delay", 0.0)))


def mock_http_transcription(text: str = "", status: int = 200, delay: float = 0.0,
                            seen: list | None = None) -> Callable[[httpx.Request], Any]:
    """MockTransport handler for the HTTP transcription fallback."""

    async def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append({"url": str(request.url), "headers": dict(request.headers), "size": len(request.content)})
        if delay:
            await asyncio.sleep(delay)
        if status != 200:
            return httpx.Response(status, json={"error": {"code": "x"}})
        return httpx.Response(200, json={"text": text, "usage": {"type": "tokens"}})

    return handler
