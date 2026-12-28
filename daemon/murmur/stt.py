"""Streaming speech-to-text for murmurd (backends track).

Contract: docs/DAEMON-INTERNALS.md §B (SttEngine / Utterance / SttResult / SttError).
Protocol and numbers: research/azure-speech-apis.md (§1, §4, §7) and research/stt-bench.md (§5).
Protocol code is a hardened copy of bench/clients/realtime_transcribe.py + http_transcribe.py.

Primary: MAI-Transcribe-2-Streaming over ONE warm WebSocket that lives as long as the daemon:
    wss://<resource>.services.ai.azure.com/mai/v1/realtime?intent=transcription
    -> session.created
    <- session.update {type: transcription, audio.input: {format {audio/pcm, 24000},
                       transcription {model, language "en"}, turn_detection null}}
    -> session.updated
    <- input_audio_buffer.append {audio: base64 PCM16LE}   40 ms chunks
    -> ...intermediate {intermediate} (provisional suffix) / ...delta {delta} (confirmed, append-only)
    <- input_audio_buffer.commit                            at Finish (>= 100 ms of audio)
    -> input_audio_buffer.committed {item_id}; ...completed {item_id, transcript}   (~145 ms)
  Partial display = concat(deltas) + latest intermediate. Utterances are strictly sequential on the
  socket (one owner at a time); events are matched by item_id and stale items are ignored.

Maintenance (background task): WebSocket pings every cfg.ping_s; the idle socket is rotated
(make-before-break) when it expires within cfg.rotate_before_expiry_s; a dropped idle socket is
reopened with backoff; ensure_warm() (call it at Arm) reconnects immediately, and pings a warm socket
that has been quiet (pong within PROBE_TIMEOUT_S, else it is dropped and replaced before Begin). A
resume from suspend (CLOCK_BOOTTIME jumps against CLOCK_MONOTONIC) triggers the same check.

Liveness while streaming (a network change can leave the socket dead without FIN/RST): every send
has a deadline (SEND_TIMEOUT_S; a TCP black hole blocks it); MAI sends an event every ~0.24 s while
audio flows, even in silence (verified live), so on a connection that has streamed partials, no event
for MAI_SILENT_S while audio is sent means a dead socket; after commit, `committed` must come within COMMIT_ACK_S (45-60 ms normally) of
the commit or of the last event. Each of these reconnects and resends at once instead of waiting
for the final timeout.

Long dictations: MAI commits a segment on the SAME socket at a quiet 40 ms chunk once the open
segment holds SEGMENT_MIN_S of audio (at the latest SEGMENT_MAX_S), keeping its text, so a dropped
socket only ever resends the open segment (MAI processes a resend burst at ~7x real time); a socket
that would expire mid-dictation is split the same way and the rest continues on a new socket.
Progress (a finished segment) resets the retry counter, and while the user is still speaking a lost
socket is reconnected indefinitely (backoff to 2 s).

Failures:
  * socket lost / server error mid-utterance -> reconnect and resend the open segment; a resend
    backlog over MAI_RACE_BACKLOG_MS races an HTTP request at commit (LIVE_RACE_BACKLOG_MS on the
    gpt-live-transcribe fallback, which consumes audio at 1x real time);
  * the model fallback counts only failures where MAI itself answered with one (handshake HTTP
    4xx/5xx except 401/403, `error` / `transcription.failed` events, an error close frame, a final
    that never came after `committed`): 2 of them -> cfg.fallback_model (gpt-live-transcribe,
    /openai/v1/realtime, languages ["en"], delay "low", prompt "...The speaker always speaks English."
    + dictionary keywords) for 5 minutes. Network failures (connect errors and timeouts, silent or
    reset sockets) need MAI_NET_FAILURES_FOR_FALLBACK in a row; sign-in failures never count. While
    on the fallback, MAI is tried again every MAI_RETRY_S when idle and taken back at once when it
    answers. Its final is taken speculatively once no delta arrived for 400 ms after commit;
  * realtime exhausted -> HTTP cfg.fallback_http_model (gpt-4o-mini-transcribe) with the buffered
    audio as WAV on /openai/deployments/<d>/audio/transcriptions?api-version=2025-04-01-preview;
    audio longer than HTTP_CHUNK_S is cut at quiet points and the pieces are sent in parallel;
  * a failed finish() keeps the audio: Utterance.recover() transcribes it later over HTTP (the
    service retries long dictations in the background and puts the text in history);
  * < 100 ms of audio is never committed: empty result (the server would answer
    input_audio_buffer_commit_empty).
Tokens and keys only travel in the WebSocket upgrade / HTTP headers; nothing here logs them, and
transcripts are logged only at DEBUG with MURMUR_DEBUG=1.
"""
from __future__ import annotations

import asyncio
import base64
import collections
import itertools
import json
import logging
import math
import os
import struct
import threading
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable

import httpx
import numpy as np
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake, InvalidStatus, InvalidURI

from . import textproc as tp
from .config import azure_account, resolve_dictionary_path

if TYPE_CHECKING:  # pragma: no cover - typing only
    from .auth import TokenProvider
    from .config import AzureConfig, SttConfig

log = logging.getLogger("murmur.stt")
DEBUG_TEXT = os.environ.get("MURMUR_DEBUG") == "1"

COGNITIVE_SCOPE = "https://cognitiveservices.azure.com/.default"
SAMPLE_RATE = 24000
BYTES_PER_MS = SAMPLE_RATE * 2 // 1000            # 48
CHUNK_BYTES = 40 * BYTES_PER_MS                    # 40 ms = 1,920 bytes
MIN_COMMIT_MS = 100
MAI_PATH = "/mai/v1/realtime?intent=transcription"
OPENAI_RT_PATH = "/openai/v1/realtime?intent=transcription"
HTTP_API_VERSION = "2025-04-01-preview"
LIVE_PROMPT = "Dictation in Indian English. The speaker always speaks English."

OPEN_TIMEOUT_S = 6.0          # DNS + TCP + TLS + upgrade
SETUP_TIMEOUT_S = 5.0         # session.created / session.updated
PING_TIMEOUT_S = 20.0
SEND_TIMEOUT_S = 3.0          # one WebSocket send stuck this long = dead path (a TCP black hole blocks it)
PROBE_TIMEOUT_S = 0.6         # Arm-time ping on a quiet warm socket (idle RTT ~40 ms to South India)
PROBE_IDLE_S = 1.0            # ... only when nothing was received for this long
MAI_SILENT_S = 2.0            # MAI sends an event every ~0.24 s while audio flows (also in silence)
MAI_SILENT_BYTES = 1000 * BYTES_PER_MS   # ... judged once this much audio went out since the last event
COMMIT_ACK_S = 1.0            # `committed` after commit (45-60 ms; 0.7 s after a 30 s burst) or last event
FINAL_TIMEOUT_S = 2.5         # commit -> completed when the audio was streamed live
MAI_BURST_FACTOR = 0.15       # + seconds per second of audio sent as a burst (MAI runs 5-7x real time)
LIVE_BURST_FACTOR = 1.0       # gpt-live-transcribe consumes audio at ~1x real time
SPECULATIVE_QUIET_S = 0.4     # gpt-live-transcribe speculative final (stt-bench §4.4)
LIVE_RACE_BACKLOG_MS = 1500   # live fallback with a bigger backlog: race an HTTP request at commit
MAI_RACE_DEBT_S = 0.75        # MAI still has this much of a resend burst to work through at commit
                              # (~5 s of audio at ~7x real time): race an HTTP request too
FINISH_DEADLINE_S = 10.0      # finish() -> result, all fallbacks included ...
FINISH_DEADLINE_MAX_S = 16.0  # ... longer when a long open segment may have to be resent
HTTP_TIMEOUT_S = 8.0
HTTP_RESERVE_S = 2.0          # keep this much of the finish budget for the HTTP fallback
HTTP_CHUNK_S = 60.0           # HTTP fallback: longer audio is cut at quiet points, pieces in parallel
HTTP_PARALLEL = 4
CLEAR_ACK_TIMEOUT_S = 1.0
MAI_FAILURES_FOR_FALLBACK = 2         # failures where MAI answered (service failures)
MAI_NET_FAILURES_FOR_FALLBACK = 5     # consecutive network failures (connect errors, dead sockets)
FALLBACK_WINDOW_S = 300.0
MAI_RETRY_S = 30.0            # on the fallback: try MAI again this often while idle
MAX_FINISH_RETRIES = 2        # realtime reconnects after Finish before the HTTP fallback
RECONNECT_MAX_S = 2.0         # still recording: reconnect forever, backoff 0.25 s doubling to this
MIN_LIFE_FOR_UTTERANCE_S = 30.0   # a warm socket closer than this to expiry is replaced first
ROTATE_MIN_AGE_S = 30.0           # never rotate a socket younger than this (no rotation loops)
SEGMENT_SPLIT_S = 120.0           # long dictation: split when the socket expires within this
SEGMENT_FORCE_S = 45.0            # ... and split even without a quiet chunk below this
SEGMENT_MIN_S = 20.0              # MAI: commit a segment at a quiet chunk once it holds this much audio
SEGMENT_MAX_S = 40.0              # ... the quiet threshold relaxes up to here, then it is forced
LIVE_EDGE_BYTES = 300 * BYTES_PER_MS   # segment only at the live edge (not while catching up a backlog)
ABANDON_IDLE_S = 60.0             # no audio, no finish/cancel for this long -> release the socket
IDLE_CHECK_S = 5.0
RESUME_JUMP_S = 2.0               # CLOCK_BOOTTIME - CLOCK_MONOTONIC grew this much: we were suspended


class SttError(Exception):
    """code: "network" | "auth" | "stt" | "timeout" (message is safe to show).
    service: the service itself answered with this failure (counts towards the model fallback)."""

    def __init__(self, code: str, message: str = "", *, service: bool = False) -> None:
        super().__init__(message or code)
        self.code = code
        self.message = message or code
        self.service = service


@dataclass
class SttResult:
    text: str                     # final transcript ("" if nothing recognized)
    model: str                    # deployment that produced it
    final_ms: int                 # finish() call -> final text
    audio_ms: int                 # audio fed
    fallback_used: bool


@dataclass(frozen=True)
class _Backend:
    kind: str                     # "mai" | "live"
    model: str
    url: str


class _Retry(Exception):
    """The realtime attempt failed; reconnect and resend (err.service: counts towards the fallback)."""

    def __init__(self, err: SttError, split: bool = False) -> None:
        super().__init__(err.message)
        self.err = err
        self.split = split          # planned segment rotation, not a failure


class _ConnLost(Exception):
    pass


class _Cancelled(Exception):
    """The utterance was cancelled while it waited for a socket."""


_WAKE = ("wake",)
_conn_ids = itertools.count(1)


def _b64(b: bytes) -> str:
    return base64.b64encode(b).decode("ascii")


def wav_bytes(pcm16: bytes, rate: int = SAMPLE_RATE) -> bytes:
    """44-byte PCM16 mono WAV header + data."""
    n = len(pcm16)
    return (b"RIFF" + struct.pack("<I", 36 + n) + b"WAVEfmt " +
            struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16) + b"data" + struct.pack("<I", n) + pcm16)


def _rms(chunk: bytes) -> float:
    n = len(chunk) // 2
    if n == 0:
        return 0.0
    x = np.frombuffer(chunk[: n * 2], dtype="<i2").astype(np.float64)
    return float(math.sqrt(float(np.mean(x * x))))


def _parse_expiry(value: Any) -> float:
    """session.expires_at (epoch seconds) from a number or numeric string; anything else (an ISO
    string, a value already in the past) -> now + 1 h, the documented session lifetime."""
    now = time.time()
    if isinstance(value, bool):
        return now + 3600.0
    try:
        exp = float(value)
    except (TypeError, ValueError):
        return now + 3600.0
    return exp if math.isfinite(exp) and exp > now else now + 3600.0


def split_pcm(pcm: bytes, max_ms: float, search_ms: float = 10000.0) -> list[bytes]:
    """Cut PCM16 into pieces of at most `max_ms`, each cut at the quietest 40 ms chunk of the last
    `search_ms` before the limit (so words are not split)."""
    max_b = int(max_ms * BYTES_PER_MS) // CHUNK_BYTES * CHUNK_BYTES
    search_b = min(max_b // 2, int(search_ms * BYTES_PER_MS) // CHUNK_BYTES * CHUNK_BYTES)
    if max_b <= 0 or len(pcm) <= max_b:
        return [pcm]
    out: list[bytes] = []
    start = 0
    while len(pcm) - start > max_b:
        best, best_rms = start + max_b, math.inf
        for off in range(start + max_b - search_b, start + max_b, CHUNK_BYTES):
            r = _rms(pcm[off:off + CHUNK_BYTES])
            if r < best_rms:
                best, best_rms = off + CHUNK_BYTES // 2, r
        out.append(pcm[start:best])
        start = best
    out.append(pcm[start:])
    return out


def _boot_drift() -> float:
    """CLOCK_BOOTTIME - CLOCK_MONOTONIC: grows by the time spent suspended."""
    try:
        return time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()
    except (AttributeError, OSError):  # pragma: no cover - non-Linux
        return 0.0


# =============================================================================================
# One realtime transcription WebSocket session
# =============================================================================================
class _RtConn:
    def __init__(self, backend: _Backend, ws: Any, session: dict, on_close: Callable[[], None]) -> None:
        self.id = next(_conn_ids)
        self.backend = backend
        self.kind = backend.kind
        self.model = backend.model
        self.ws = ws
        self.session_id = str(session.get("id") or "")
        self.expires_at = _parse_expiry(session.get("expires_at"))
        self.opened_at = time.monotonic()
        self.last_rx = self.opened_at       # last frame received (event or pong)
        self.partials_seen = False          # sent intermediate/delta events (the silence rule applies)
        self.sink: asyncio.Queue | None = None
        self.stray: collections.deque = collections.deque(maxlen=256)
        self.closed = asyncio.Event()
        self.close_info = ""
        self.server_error_close = False     # the server closed with an error close code
        self._on_close = on_close
        self._reader = asyncio.get_running_loop().create_task(self._read_loop(), name=f"murmur-stt-rx-{self.id}")

    def __repr__(self) -> str:
        return f"<_RtConn #{self.id} {self.model} open={self.is_open} expires_in={self.expires_in():.0f}s>"

    @property
    def is_open(self) -> bool:
        return not self.closed.is_set()

    def expires_in(self) -> float:
        return self.expires_at - time.time()

    def attach(self, inbox: asyncio.Queue) -> list[dict]:
        """Route events to `inbox`; returns the stray events that arrived while idle."""
        self.sink = inbox
        stray = list(self.stray)
        self.stray.clear()
        if self.closed.is_set():
            inbox.put_nowait(("closed", self.id, self.close_info))
        return stray

    def detach(self, inbox: asyncio.Queue) -> None:
        if self.sink is inbox:
            self.sink = None

    def _deliver(self, item: tuple) -> None:
        if self.sink is not None:
            self.sink.put_nowait(item)
        elif item[0] == "ev":
            self.stray.append(item[2])

    async def _read_loop(self) -> None:
        try:
            async for m in self.ws:
                self.last_rx = time.monotonic()
                if not isinstance(m, str):
                    continue
                try:
                    msg = json.loads(m)
                except ValueError:
                    continue
                if isinstance(msg, dict):
                    self._deliver(("ev", self.id, msg))
            self.close_info = f"closed {getattr(self.ws, 'close_code', None)}"
        except ConnectionClosed as e:
            code = getattr(e.rcvd, "code", None) if e.rcvd else None
            self.close_info = f"closed {code if code is not None else 'abnormally'}"
            self.server_error_close = code is not None and code not in (1000, 1001)
        except asyncio.CancelledError:
            self.close_info = "cancelled"
            raise
        except Exception as e:  # noqa: BLE001
            self.close_info = f"reader error {type(e).__name__}"
        finally:
            self.closed.set()
            self._deliver(("closed", self.id, self.close_info))
            try:
                self._on_close()
            except Exception:  # noqa: BLE001
                pass

    async def send(self, obj: dict) -> None:
        if self.closed.is_set():
            raise _ConnLost(self.close_info or "closed")
        try:
            await asyncio.wait_for(self.ws.send(json.dumps(obj)), SEND_TIMEOUT_S)
        except TimeoutError:
            self.abort()                    # a send that cannot drain: the path is dead
            raise _ConnLost(f"send stalled for {SEND_TIMEOUT_S:.0f} s") from None
        except ConnectionClosed as e:
            raise _ConnLost(str(e)) from None
        except OSError as e:
            raise _ConnLost(type(e).__name__) from None

    async def probe(self, timeout: float = PROBE_TIMEOUT_S) -> bool:
        """WebSocket ping; True when the pong came back within `timeout`."""
        if self.closed.is_set():
            return False
        try:
            async with asyncio.timeout(timeout):
                waiter = await self.ws.ping()
                await waiter
        except (TimeoutError, ConnectionClosed, OSError, RuntimeError):
            return False
        except Exception:  # noqa: BLE001 - e.g. a concurrency error: treat as unknown, not dead
            return True
        self.last_rx = time.monotonic()
        return True

    async def close(self) -> None:
        try:
            await asyncio.wait_for(self.ws.close(), 2.0)
        except Exception:  # noqa: BLE001 - no close handshake (dead path): drop the TCP connection
            self.abort()
        if not self._reader.done():
            self._reader.cancel()
            try:
                await self._reader
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self.closed.set()

    def abort(self) -> None:
        """Drop the TCP connection without a close handshake (dead path, tests / fault injection)."""
        transport = getattr(self.ws, "transport", None)
        if transport is not None:
            transport.abort()


# =============================================================================================
# Engine
# =============================================================================================
class SttEngine:
    def __init__(self, cfg: "SttConfig", azure: "AzureConfig", tokens: "TokenProvider", *,
                 dictionary_path: str | None = None,
                 http_transport: httpx.AsyncBaseTransport | None = None,
                 mai_url: str | None = None, live_url: str | None = None,
                 http_base: str | None = None) -> None:
        self.cfg = cfg
        self.azure = azure
        self.tokens = tokens
        acct = azure_account(azure)
        account, cloud = acct if acct else ("invalid-resource-host", "azure.com")
        self.account = account
        # SEC-7: never send credentials to a host derived from an unvalidated resource_host
        self._bad_host = azure.auth != "harbor" and acct is None and not (mai_url and live_url and http_base)
        lang = (cfg.language or "en").strip() or "en"
        self.language = lang
        self._mai = _Backend("mai", cfg.model, mai_url or f"wss://{account}.services.ai.{cloud}{MAI_PATH}")
        self._live = _Backend("live", cfg.fallback_model,
                              live_url or f"wss://{account}.openai.{cloud}{OPENAI_RT_PATH}")
        self._http_base = http_base or f"https://{account}.openai.{cloud}"
        self.harbor = azure.auth == "harbor"
        self._http_transport = http_transport
        self._http: httpx.AsyncClient | None = None
        self._dict = tp.DictionaryFile(resolve_dictionary_path(dictionary_path))
        self._conn: _RtConn | None = None
        self._own = asyncio.Lock()
        self._wake = asyncio.Event()
        self._attempted = asyncio.Event()
        self._connecting: tuple[str, asyncio.Task] | None = None
        self._maint: asyncio.Task | None = None
        self._probe_task: asyncio.Task | None = None
        self._closed = False
        self._mai_failures = 0            # service failures in a row
        self._mai_net_failures = 0        # network failures in a row
        self._fallback_until = 0.0
        self._next_mai_try = 0.0
        self._next_try = 0.0
        self._backoff = 1.0
        self._dead_q: collections.deque = collections.deque(maxlen=128)
        self._dead: set[str] = set()
        self._listeners: list[Callable[[], None]] = []
        self._last_warm: tuple[bool, str] | None = None
        self.stats: dict[str, Any] = {"connects": 0, "connect_failures": 0, "drops": 0, "resends": 0,
                                      "fallback_switches": 0, "http_fallbacks": 0, "segments": 0,
                                      "dead_sockets": 0, "probes": 0, "races": 0,
                                      "last_connect_ms": None, "last_error": ""}
        add = getattr(tokens, "add_listener", None)
        if callable(add):
            add(self._on_token_status)

    # ------------------------------------------------------------------ public API
    async def start(self) -> None:
        """Open + keep the warm socket (pings, rotation, reconnect). Waits for the first connect
        attempt (bounded); never raises for network/auth problems (see `warm`)."""
        if self._closed:
            raise RuntimeError("SttEngine is closed")
        if self.harbor:
            return  # Live sessions are billed while open. Connect only on Begin.
        if self._maint is None or self._maint.done():
            self._maint = asyncio.get_running_loop().create_task(self._maintain(), name="murmur-stt-maintain")
        if not self.warm:
            self.ensure_warm()
            try:
                await asyncio.wait_for(self._attempted.wait(), OPEN_TIMEOUT_S + SETUP_TIMEOUT_S + 2.0)
            except TimeoutError:
                pass

    def ensure_warm(self) -> None:
        """Non-blocking (call it at Arm): (re)connect now if no usable socket is open; a warm socket
        that has been quiet gets a ping and is replaced if the pong does not come back within
        PROBE_TIMEOUT_S (a silently dead socket after a network change). Resets the reconnect backoff."""
        if self.harbor:
            return
        self._next_try = 0.0
        self._backoff = 1.0
        if self._closed:
            return
        if self.warm:
            self._maybe_probe()
            return
        self._attempted.clear()
        self._wake.set()

    async def close(self) -> None:
        self._closed = True
        if self._connecting is not None:
            self._connecting[1].cancel()
        for task in (self._maint, self._probe_task):
            if task:
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass
        self._maint = self._probe_task = None
        conn, self._conn = self._conn, None
        if conn:
            await conn.close()
        client, self._http = self._http, None
        if client:
            try:
                await client.aclose()
            except Exception:  # noqa: BLE001
                pass

    def utterance(self, session_id: str, on_partial: Callable[[str], None] | None = None) -> "Utterance":
        return Utterance(self, session_id, on_partial)

    @property
    def warm(self) -> bool:
        c = self._conn
        return c is not None and c.is_open and c.expires_in() > 0

    @property
    def active_model(self) -> str:
        """Deployment the next utterance will use (status display)."""
        c = self._conn
        if c is not None and c.is_open:
            return c.model
        return self._backend().model

    @property
    def in_fallback(self) -> bool:
        return time.monotonic() < self._fallback_until

    def add_listener(self, cb: Callable[[], None]) -> None:
        """cb() runs on the loop when `warm` or `active_model` changes."""
        self._listeners.append(cb)

    def set_dictionary_path(self, path: str) -> None:
        self._dict = tp.DictionaryFile(resolve_dictionary_path(path))

    # ------------------------------------------------------------------ internals
    def _notify(self) -> None:
        state = (self.warm, self.active_model)
        if state == self._last_warm:
            return
        self._last_warm = state
        for cb in list(self._listeners):
            try:
                cb()
            except Exception:  # noqa: BLE001
                log.exception("stt listener failed")

    def _backend(self) -> _Backend:
        # Live-only mode: model empty or equal to the fallback (resource without MAI) -> never touch MAI
        if self.cfg.fallback_model and (not self.cfg.model or self.cfg.model == self.cfg.fallback_model):
            return self._live
        if self.cfg.fallback_model and time.monotonic() < self._fallback_until:
            return self._live
        return self._mai

    def _note_failure(self, kind: str, err: SttError | str, where: str = "") -> None:
        msg = err.message if isinstance(err, SttError) else str(err)
        self.stats["last_error"] = f"{kind}: {msg}"
        at = f" ({where})" if where else ""
        if kind != "mai":
            log.warning("stt %s failure%s: %s", kind, at, msg)
            return
        code = err.code if isinstance(err, SttError) else "network"
        if code == "auth":
            log.warning("stt MAI%s: %s (Azure sign-in problem; MAI itself is not blamed)", at, msg)
            return
        if isinstance(err, SttError) and err.service:
            self._mai_failures += 1
            n, limit, what = self._mai_failures, MAI_FAILURES_FOR_FALLBACK, "service failure"
        else:
            self._mai_net_failures += 1
            n, limit, what = self._mai_net_failures, MAI_NET_FAILURES_FOR_FALLBACK, "network failure"
        log.warning("stt MAI %s %d%s: %s", what, n, at, msg)
        if n >= limit and self.cfg.fallback_model:
            self._mai_failures = self._mai_net_failures = 0
            now = time.monotonic()
            self._fallback_until = now + FALLBACK_WINDOW_S
            self._next_mai_try = now + MAI_RETRY_S
            self.stats["fallback_switches"] += 1
            log.warning("stt: %d MAI %ss in a row -> %s for up to %.0f s (MAI is retried every %.0f s)",
                        limit, what, self.cfg.fallback_model, FALLBACK_WINDOW_S, MAI_RETRY_S)
            self._wake.set()
            self._notify()

    def _note_success(self, kind: str) -> None:
        if kind == "mai":
            self._mai_failures = 0
            self._mai_net_failures = 0

    def _on_token_status(self) -> None:
        """TokenProvider listener: after a sign-in problem is fixed (`az login`), reconnect now and
        forget earlier failures (sign-in failures never count, but the socket may be gone)."""
        if getattr(self.tokens, "status", "") != "ok" or self._closed:
            return
        self._mai_failures = self._mai_net_failures = 0
        if self._fallback_until:
            self._fallback_until = 0.0
            self._notify()
        self._next_try = 0.0
        self._backoff = 1.0
        self._wake.set()

    def _mark_dead(self, item_id: str | None) -> None:
        if not item_id or item_id in self._dead:
            return
        if len(self._dead_q) == self._dead_q.maxlen:
            self._dead.discard(self._dead_q[0])
        self._dead_q.append(item_id)
        self._dead.add(item_id)

    def _is_dead(self, item_id: str | None) -> bool:
        return bool(item_id) and item_id in self._dead

    def _on_conn_close(self) -> None:
        self._wake.set()
        try:
            asyncio.get_running_loop().call_soon(self._notify)
        except RuntimeError:
            pass

    def _maybe_probe(self, force: bool = False) -> None:
        c = self._conn
        if c is None or not c.is_open or self._closed or self._own.locked():
            return                       # an utterance streaming on it checks liveness itself
        if self._probe_task is not None and not self._probe_task.done():
            return
        if not force and time.monotonic() - c.last_rx < PROBE_IDLE_S:
            return
        self._probe_task = asyncio.get_running_loop().create_task(self._probe(c), name="murmur-stt-probe")

    async def _probe(self, c: _RtConn) -> None:
        self.stats["probes"] += 1
        if await c.probe(PROBE_TIMEOUT_S) or not c.is_open or self._closed:
            return
        self.stats["dead_sockets"] += 1
        log.warning("stt: the warm socket did not answer a ping within %.1f s; replacing it", PROBE_TIMEOUT_S)
        c.abort()                        # reader ends -> closed -> maintenance reconnects at once

    async def _auth_headers(self) -> dict[str, str]:
        from .auth import AuthError  # local import keeps this module importable in isolation

        if self._bad_host:
            raise SttError("stt", "azure.resource_host is not an Azure resource name")
        try:
            cred = await self.tokens.get(COGNITIVE_SCOPE)
        except AuthError as e:
            raise SttError("auth", str(e) or "Azure sign-in needed") from None
        mode = getattr(self.tokens, "mode", None) or getattr(self.azure, "auth", "entra")
        if mode == "key":
            return {"api-key": cred}
        return {"Authorization": "Bearer " + cred}

    def _session_update(self, backend: _Backend) -> dict:
        tr: dict[str, Any] = {"model": backend.model}
        if backend.kind == "mai":
            tr["language"] = self.language
        else:
            tr["languages"] = [self.language.split("-")[0].lower() or "en"]
            tr["delay"] = "low"
            words = self._dict.get().keywords()
            tr["prompt"] = LIVE_PROMPT
            if words:
                tr["keywords"] = words
        return {"type": "session.update", "session": {"type": "transcription", "audio": {"input": {
            "format": {"type": "audio/pcm", "rate": SAMPLE_RATE},
            "transcription": tr,
            "turn_detection": None,
            "noise_reduction": None}}}}

    async def _open(self, backend: _Backend) -> _RtConn:
        """Connect + configure one transcription session. Raises SttError (and only SttError)."""
        if self._closed:
            raise SttError("network", "engine closed")
        t0 = time.monotonic()
        headers = await self._auth_headers()
        try:
            ws = await asyncio.wait_for(
                ws_connect(backend.url, additional_headers=headers, compression=None, max_size=2 ** 22,
                           open_timeout=OPEN_TIMEOUT_S, ping_interval=(self.cfg.ping_s or None),
                           ping_timeout=PING_TIMEOUT_S, close_timeout=2.0,
                           user_agent_header="murmurd (websockets)"),
                OPEN_TIMEOUT_S + 1.0)
        except InvalidStatus as e:
            status = e.response.status_code
            self.stats["connect_failures"] += 1
            if status in (401, 403):
                raise SttError("auth", f"{backend.model}: handshake HTTP {status}") from None
            raise SttError("stt" if status in (400, 404) else "network",
                           f"{backend.model}: handshake HTTP {status}", service=True) from None
        except (OSError, TimeoutError, InvalidHandshake, InvalidURI) as e:
            self.stats["connect_failures"] += 1
            raise SttError("network", f"{backend.model}: connect failed ({type(e).__name__})") from None
        try:
            created = await self._recv_type(ws, "session.created")
            await asyncio.wait_for(ws.send(json.dumps(self._session_update(backend))), SEND_TIMEOUT_S)
            updated = await self._recv_type(ws, "session.updated")
            session: dict = {}
            for part in (created.get("session"), updated.get("session")):
                if isinstance(part, dict):
                    session.update(part)
            conn = _RtConn(backend, ws, session, self._on_conn_close)
        except SttError:
            self.stats["connect_failures"] += 1
            await _close_quietly(ws)
            raise
        except ConnectionClosed as e:
            self.stats["connect_failures"] += 1
            await _close_quietly(ws)
            code = getattr(e.rcvd, "code", None) if e.rcvd else None
            raise SttError("network", f"{backend.model}: closed during setup ({code or 'abnormally'})",
                           service=code is not None and code not in (1000, 1001)) from None
        except (OSError, TimeoutError) as e:
            self.stats["connect_failures"] += 1
            await _close_quietly(ws)
            raise SttError("network", f"{backend.model}: setup failed ({type(e).__name__})") from None
        except Exception as e:  # noqa: BLE001 - an unexpected payload must not leak the socket
            self.stats["connect_failures"] += 1
            await _close_quietly(ws)
            log.warning("stt: unexpected session payload from %s (%s)", backend.model, type(e).__name__)
            raise SttError("stt", f"{backend.model}: unexpected session payload", service=True) from None
        except BaseException:
            await asyncio.shield(_close_quietly(ws))
            raise
        ms = int((time.monotonic() - t0) * 1000)
        self.stats["connects"] += 1
        self.stats["last_connect_ms"] = ms
        if backend.kind == "mai":
            self._mai_net_failures = 0         # MAI is reachable again
        log.info("stt: connected %s in %d ms (session expires in %.0f s)", backend.model, ms, conn.expires_in())
        return conn

    @staticmethod
    async def _recv_type(ws: Any, want: str) -> dict:
        deadline = time.monotonic() + SETUP_TIMEOUT_S
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise SttError("network", f"timeout waiting for {want}")
            try:
                raw = await asyncio.wait_for(ws.recv(), rem)
            except TimeoutError:
                raise SttError("network", f"timeout waiting for {want}") from None
            try:
                msg = json.loads(raw)
            except (ValueError, TypeError):
                continue
            if not isinstance(msg, dict):
                continue
            typ = msg.get("type")
            if typ == want:
                return msg
            if typ == "error":
                err = msg.get("error")
                err = err if isinstance(err, dict) else {"message": str(err)}
                raise SttError("stt", f"{err.get('code')}: {str(err.get('message'))[:200]}", service=True)

    async def _acquire_conn(self, backend: _Backend) -> _RtConn:
        """Socket for the utterance that owns the engine (caller holds self._own)."""
        if self._closed:
            raise SttError("network", "engine closed")
        c = self._conn
        if c is not None and c.is_open and c.kind == backend.kind and \
                c.expires_in() > max(MIN_LIFE_FOR_UTTERANCE_S, SEGMENT_SPLIT_S):
            return c   # (maintenance rotates idle sockets at rotate_before_expiry_s; a long dictation
                       # on a socket that is about to expire is split into segments, see _stream_on)
        pending = self._connecting
        new: _RtConn | None = None
        if pending is not None and pending[0] == backend.kind:
            t = pending[1]
            try:
                new = await asyncio.shield(t)
            except asyncio.CancelledError:
                cur = asyncio.current_task()
                if (cur is not None and cur.cancelling()) or not t.cancelled():
                    raise                       # our own cancellation: never swallow it
                new = None                      # the maintenance connect was cancelled (close())
            except Exception:  # noqa: BLE001 - its failure is reported by maintenance
                new = None
            if new is not None and not new.is_open:
                new = None
        if new is None:
            new = await self._open(backend)
        old, self._conn = self._conn, new
        if old is not None and old is not new:
            asyncio.get_running_loop().create_task(old.close())
        self._notify()
        return new

    def _discard(self, conn: _RtConn) -> None:
        if self._conn is conn:
            self._conn = None
        asyncio.get_running_loop().create_task(conn.close())
        self._wake.set()
        self._notify()

    # ------------------------------------------------------------------ maintenance
    async def _maintain(self) -> None:
        drift = _boot_drift()
        while not self._closed:
            self._wake.clear()
            d = _boot_drift()
            if d - drift > RESUME_JUMP_S:
                log.info("stt: resumed after %.0f s of suspend; checking the warm socket", d - drift)
                self._next_try = 0.0
                self._backoff = 1.0
                self._maybe_probe(force=True)
            drift = d
            try:
                await self._maintain_once()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - never let maintenance die
                log.exception("stt maintenance crashed")
                self._next_try = time.monotonic() + self._backoff
                self._backoff = min(self._backoff * 2.0, 60.0)
                self._attempted.set()
            timeout = IDLE_CHECK_S
            wait_for_backoff = self._next_try - time.monotonic()
            if 0 < wait_for_backoff < timeout:
                timeout = wait_for_backoff
            try:
                await asyncio.wait_for(self._wake.wait(), max(0.05, timeout))
            except TimeoutError:
                pass

    async def _maintain_once(self) -> None:
        if self._own.locked():
            return                      # an utterance owns the socket and manages it
        if self.in_fallback and self.cfg.fallback_model and time.monotonic() >= self._next_mai_try:
            if await self._try_mai_back():
                return
        want = self._backend()
        c = self._conn
        need = (c is None or not c.is_open or c.kind != want.kind
                or (c.expires_in() < self.cfg.rotate_before_expiry_s
                    and time.monotonic() - c.opened_at > ROTATE_MIN_AGE_S))
        if not need:
            self._attempted.set()
            return
        if time.monotonic() < self._next_try:
            return
        task = asyncio.get_running_loop().create_task(self._open(want))
        self._connecting = (want.kind, task)
        try:
            new = await task
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - SttError, or anything unexpected: same backoff path
            err = e if isinstance(e, SttError) else SttError("stt", f"connect crashed ({type(e).__name__})",
                                                             service=True)
            self._note_failure(want.kind, err, "warm connect")
            self._next_try = time.monotonic() + self._backoff
            self._backoff = min(self._backoff * 2.0, 60.0)
            self._attempted.set()
            self._notify()
            return
        finally:
            self._connecting = None
        self._backoff = 1.0
        self._next_try = 0.0
        await self._install(new)

    async def _install(self, new: _RtConn) -> None:
        """Make `new` the warm socket (only while no utterance streams on the old one)."""
        try:
            await self._own.acquire()
        except asyncio.CancelledError:
            if self._conn is not new:
                await asyncio.shield(new.close())
            raise
        try:
            cur = self._conn
            if cur is new:
                pass                    # an utterance already took it
            elif self._closed:
                await new.close()
            elif (cur is not None and cur.is_open and cur.kind == new.kind
                  and cur.expires_in() >= self.cfg.rotate_before_expiry_s):
                await new.close()       # an utterance opened a fresh one meanwhile
            else:
                self._conn = new
                if cur is not None:
                    await cur.close()
        finally:
            self._own.release()
        self._attempted.set()
        self._notify()

    async def _try_mai_back(self) -> bool:
        """On the fallback: try MAI again (idle only); True when it answered and is warm again."""
        self._next_mai_try = time.monotonic() + MAI_RETRY_S
        try:
            new = await self._open(self._mai)
        except SttError as e:
            log.info("stt: MAI still unavailable (%s); staying on %s", e.message, self.cfg.fallback_model)
            return False
        log.info("stt: MAI answers again; leaving the %s fallback", self.cfg.fallback_model)
        self._fallback_until = 0.0
        self._mai_failures = self._mai_net_failures = 0
        await self._install(new)
        return True

    # ------------------------------------------------------------------ HTTP fallback
    def _http_client(self) -> httpx.AsyncClient:
        if self._http is None:
            self._http = httpx.AsyncClient(
                http2=True, transport=self._http_transport,
                limits=httpx.Limits(max_connections=HTTP_PARALLEL + 2, max_keepalive_connections=2,
                                    keepalive_expiry=600.0),
                timeout=httpx.Timeout(connect=5.0, read=HTTP_TIMEOUT_S, write=10.0, pool=5.0))
        return self._http

    async def http_transcribe(self, pcm16: bytes, timeout: float = HTTP_TIMEOUT_S) -> str:
        """Whole-utterance transcription over HTTP (cfg.fallback_http_model). Raises SttError."""
        if self.harbor:
            raise SttError("stt", "Batch transcription unavailable on Harbor")
        model = self.cfg.fallback_http_model
        if not model:
            raise SttError("stt", "no HTTP fallback model configured")
        headers = await self._auth_headers()
        words = self._dict.get().keywords(40)
        prompt = "The speaker always speaks English." + (f" Vocabulary: {', '.join(words)}." if words else "")
        data = {"model": model, "language": self.language.split("-")[0].lower() or "en",
                "response_format": "json", "prompt": prompt}
        files = {"file": ("audio.wav", wav_bytes(pcm16), "audio/wav")}
        url = f"{self._http_base}/openai/deployments/{model}/audio/transcriptions?api-version={HTTP_API_VERSION}"
        t = max(0.5, timeout)
        try:
            r = await asyncio.wait_for(self._http_client().post(
                url, headers=headers, data=data, files=files,
                timeout=httpx.Timeout(connect=5.0, read=t, write=max(10.0, t), pool=5.0)), t)
        except TimeoutError:
            raise SttError("timeout", f"{model}: HTTP transcription timed out") from None
        except httpx.TimeoutException:
            raise SttError("timeout", f"{model}: HTTP transcription timed out") from None
        except httpx.HTTPError as e:
            raise SttError("network", f"{model}: {type(e).__name__}") from None
        if r.status_code != 200:
            code = "auth" if r.status_code in (401, 403) else ("network" if r.status_code >= 500 else "stt")
            raise SttError(code, f"{model}: HTTP {r.status_code}", service=r.status_code not in (401, 403))
        try:
            body = r.json()
            return str((body.get("text") if isinstance(body, dict) else "") or "").strip()
        except ValueError:
            raise SttError("stt", f"{model}: bad response") from None

    async def http_transcribe_long(self, pcm16: bytes, timeout: float = HTTP_TIMEOUT_S) -> str:
        """http_transcribe() for any length: audio longer than HTTP_CHUNK_S is cut at quiet points and
        the pieces are transcribed in parallel (HTTP_PARALLEL at a time) within `timeout`."""
        pieces = split_pcm(pcm16, HTTP_CHUNK_S * 1000)
        if len(pieces) == 1:
            return await self.http_transcribe(pcm16, timeout=timeout)
        deadline = time.monotonic() + timeout
        sem = asyncio.Semaphore(HTTP_PARALLEL)

        async def one(p: bytes) -> str:
            async with sem:
                left = deadline - time.monotonic()
                if left < 0.5:
                    raise SttError("timeout", "HTTP transcription timed out")
                if len(p) < MIN_COMMIT_MS * BYTES_PER_MS:
                    return ""
                return await self.http_transcribe(p, timeout=left)

        texts = await asyncio.gather(*(one(p) for p in pieces))
        return " ".join(t for t in texts if t).strip()


async def _close_quietly(ws: Any) -> None:
    try:
        await asyncio.wait_for(ws.close(), 2.0)
    except Exception:  # noqa: BLE001 - no close handshake: drop the TCP connection
        transport = getattr(ws, "transport", None)
        if transport is not None:
            transport.abort()


# =============================================================================================
# Utterance
# =============================================================================================
class Utterance:
    """One push-to-talk utterance. feed() is non-blocking (buffers until connected); begin() starts
    streaming; finish() commits and returns the final text; cancel() never raises."""

    def __init__(self, engine: SttEngine, session_id: str, on_partial: Callable[[str], None] | None) -> None:
        self._e = engine
        self.session_id = session_id
        self._on_partial = on_partial
        self._loop = asyncio.get_running_loop()
        self._loop_thread = threading.get_ident()
        self._buf = bytearray()
        self._buf_lock = threading.Lock()
        self._inbox: asyncio.Queue = asyncio.Queue()
        self._task: asyncio.Task | None = None
        self._result: asyncio.Future = self._loop.create_future()
        self._finish_t0: float | None = None
        self._begin_gate = asyncio.Event()
        self.clean_dictation = False  # opted in by the service for dictation only
        self._finish_req = False
        self._finish_ev = asyncio.Event()      # finish() or cancel() happened
        self._budget_s = FINISH_DEADLINE_S
        self._cancelled = False
        self._last_partial = ""
        self._segments: list[str] = []
        self._seg_start = 0            # byte offset where the current (open) segment starts
        self._last_feed = time.monotonic()
        self._cur_kind = ""            # backend kind of the socket being streamed on ("" = none)
        self._ref_rms = 0.0            # recent speech level (quiet-chunk threshold for segments)
        self._ref_at = -1
        self.model = ""
        self.attempts = 0              # realtime connection attempts (stats)
        self._fails = 0                # realtime failures since the last progress
        self._finish_fails = 0         # ... after Finish
        self.resent_bytes = 0

    # ------------------------------------------------------------------ public API
    def feed(self, pcm16: bytes) -> None:
        if not pcm16 or self._cancelled or self._finish_req:
            return
        with self._buf_lock:
            self._buf += pcm16
        self._last_feed = time.monotonic()
        self._poke()

    def prepare(self) -> None:
        """Start the transport. Harbor waits for Begin before requesting a Live session."""
        if self._task is None and not self._cancelled and not self._result.done():
            self._task = self._loop.create_task(self._run(), name=f"murmur-stt-utt-{self.session_id}")
            self._e.ensure_warm()

    async def begin(self) -> None:
        self._begin_gate.set()
        self.prepare()

    async def finish(self) -> SttResult:
        if self._finish_t0 is None:
            self._finish_t0 = time.monotonic()
            self._budget_s = self.finish_budget_s()
        self._finish_req = True
        self._finish_ev.set()
        if self._cancelled:
            return self._empty()
        if not self._begin_gate.is_set() and not self._result.done():
            await self.begin()
        self._poke()
        # wait() leaves the shared result intact on cancellation without a
        # shield future that could report a second exception after timeout.
        done, _ = await asyncio.wait({self._result},
                                     timeout=self._finish_t0 + self._budget_s - time.monotonic())
        if done:
            return self._result.result()
        if self._task and not self._task.done():
            self._task.cancel()
        raise SttError("timeout", "no final transcript in time")

    def finish_budget_s(self) -> float:
        """Seconds finish() may take: FINISH_DEADLINE_S, longer when a long open segment would have
        to be resent after a drop (MAI processes a burst at ~7x real time)."""
        if self._finish_t0 is not None:
            return self._budget_s
        open_s = max(0, self._buf_len() - self._seg_start) / (BYTES_PER_MS * 1000.0)
        return min(FINISH_DEADLINE_MAX_S, FINISH_DEADLINE_S + max(0.0, open_s * MAI_BURST_FACTOR - 3.0))

    async def cancel(self) -> None:
        try:
            if self._cancelled or self._result.done():
                return
            self._cancelled = True
            if self._e.harbor and self._task:
                self._task.cancel()
            self._finish_ev.set()
            self._poke()
            if self._task is not None:
                try:
                    await asyncio.wait_for(asyncio.shield(self._task), CLEAR_ACK_TIMEOUT_S + 1.0)
                except (TimeoutError, asyncio.CancelledError, Exception):  # noqa: BLE001
                    if not self._task.done():
                        self._task.cancel()
            if not self._result.done():
                self._result.set_result(self._empty())
        except Exception:  # noqa: BLE001 - never raises
            log.debug("cancel failed", exc_info=True)

    def release_text(self) -> str:
        """Best guess of the final transcript right now, for speculative work at release: on MAI,
        concat(deltas) + the latest intermediate already holds the whole utterance in most cases.
        "" when there is no reliable guess (gpt-live-transcribe deltas lag by 1-2 s, no socket)."""
        if self._cancelled or self._cur_kind != "mai":
            return ""
        return self._last_partial

    async def recover(self, timeout: float = 60.0) -> str:
        """After a failed finish(): transcribe the audio that has no final yet over HTTP (no release
        deadline, pieces in parallel) and return the whole transcript (finished segments included).
        Raises SttError."""
        if self._e.harbor:
            from .harbor import transcribe
            async with asyncio.timeout(timeout):
                return await transcribe(self, replay=True)
        pcm = self._slice(self._seg_start, self._buf_len())
        text = ""
        if len(pcm) >= MIN_COMMIT_MS * BYTES_PER_MS:
            if self._e.cfg.fallback_http_model:
                text = await self._e.http_transcribe_long(pcm, timeout=timeout)
            elif self._e.cfg.live_typing:
                # Replay separately so a long recovery never holds the foreground socket.
                engine = SttEngine(self._e.cfg, self._e.azure, self._e.tokens,
                                   live_url=self._e._live.url)
                replay = engine.utterance(self.session_id + "-recover")
                try:
                    async with asyncio.timeout(timeout):
                        await engine.start()
                        await replay.begin()
                        replay.feed(pcm)
                        await asyncio.sleep(len(pcm) / (1000 * BYTES_PER_MS))
                        text = (await replay.finish()).text
                finally:
                    await replay.cancel()
                    await engine.close()
            else:
                raise SttError("stt", "no recovery model configured")
        return " ".join(s for s in self._segments + [text] if s).strip()

    @property
    def audio_ms(self) -> int:
        return len(self._buf) // BYTES_PER_MS

    # ------------------------------------------------------------------ helpers
    def _poke(self) -> None:
        try:
            if threading.get_ident() == self._loop_thread:
                self._inbox.put_nowait(_WAKE)
            else:
                self._loop.call_soon_threadsafe(self._inbox.put_nowait, _WAKE)
        except RuntimeError:
            pass

    def _buf_len(self) -> int:
        with self._buf_lock:
            return len(self._buf)

    def _slice(self, a: int, b: int) -> bytes:
        with self._buf_lock:
            return bytes(self._buf[a:b])

    def _final_ms(self) -> int:
        return int((time.monotonic() - self._finish_t0) * 1000) if self._finish_t0 else 0

    def _empty(self, model: str = "", fallback: bool = False) -> SttResult:
        return SttResult("", model or self.model or self._e._backend().model, self._final_ms(),
                         self.audio_ms, fallback)

    def _make(self, text: str, model: str, fallback: bool) -> SttResult:
        parts = [s for s in self._segments if s] + ([text] if text else [])
        full = text if self._e.harbor else " ".join(parts).strip()
        if DEBUG_TEXT:
            log.debug("utterance %s final (%s): %r", self.session_id, model, full)
        return SttResult(full, model, self._final_ms(), self.audio_ms, fallback)

    def _emit_partial(self, current: str) -> None:
        text = current if self._e.harbor else " ".join(
            [s for s in self._segments if s] + ([current] if current else [])).strip()
        if text == self._last_partial:
            return
        self._last_partial = text
        if self._on_partial is None:
            return
        try:
            self._on_partial(text)
        except Exception:  # noqa: BLE001
            log.debug("on_partial callback failed", exc_info=True)

    def _set(self, value: SttResult | BaseException) -> None:
        if self._result.done():
            return
        if isinstance(value, BaseException):
            self._result.set_exception(value)
            # avoid "exception was never retrieved" when nobody awaits finish()
            self._result.add_done_callback(lambda f: f.exception())
        else:
            self._result.set_result(value)

    async def _next(self, timeout: float | None) -> tuple:
        if timeout is not None and timeout <= 0:
            if self._inbox.empty():
                raise TimeoutError
            return self._inbox.get_nowait()
        return await asyncio.wait_for(self._inbox.get(), timeout)

    # ------------------------------------------------------------------ the pump
    async def _run(self) -> None:
        e = self._e
        try:
            if e.harbor:
                # Each recording has its own socket. Don't wait for the previous tail.
                from .harbor import transcribe
                self.model = e.cfg.model
                self._set(self._make(await transcribe(self), self.model, False))
                return
            async with e._own:
                if self._cancelled:
                    self._set(self._empty())
                    return
                self._set(await self._run_owned())
        except asyncio.CancelledError:
            self._set(SttError("timeout", "transcription cancelled"))
            raise
        except SttError as err:
            self._set(err)
        except Exception as ex:  # noqa: BLE001
            log.exception("stt utterance crashed")
            self._set(SttError("stt", f"internal error ({type(ex).__name__})"))
        finally:
            self._cur_kind = ""
            e._wake.set()           # let maintenance re-check the socket now that it is free

    def _deadline(self) -> float | None:
        return self._finish_t0 + self._budget_s if self._finish_t0 is not None else None

    def _failed(self) -> None:
        self._fails += 1
        if self._finish_req:
            self._finish_fails += 1

    async def _pause(self, seconds: float) -> None:
        """Sleep before the next reconnect, but wake up at Finish/Cancel."""
        try:
            await asyncio.wait_for(self._finish_ev.wait(), seconds)
        except TimeoutError:
            pass

    async def _acquire(self, backend: _Backend) -> _RtConn:
        """e._acquire_conn(), but a connect that hangs never eats the finish budget: once Finish
        arrives it gets at most what is left before the HTTP reserve."""
        task = asyncio.ensure_future(self._e._acquire_conn(backend))
        try:
            while True:
                if self._cancelled:
                    raise _Cancelled
                if self._finish_req:
                    dl = self._deadline()
                    left = 0.0 if dl is None else dl - HTTP_RESERVE_S - time.monotonic()
                    if left > 0:
                        await asyncio.wait({task}, timeout=left)
                    if not task.done():
                        raise SttError("timeout", f"{backend.model}: connect took too long")
                    return task.result()
                waiter = asyncio.ensure_future(self._finish_ev.wait())
                try:
                    await asyncio.wait({task, waiter}, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    waiter.cancel()
                if task.done():
                    return task.result()
        finally:
            if not task.done():
                task.cancel()

    async def _run_owned(self) -> SttResult:
        e = self._e
        last: SttError | None = None
        while not self._cancelled:
            if self._finish_req and self._finish_fails > MAX_FINISH_RETRIES:
                break
            dl = self._deadline()
            if dl is not None and dl - time.monotonic() < HTTP_RESERVE_S:
                break
            backend = e._backend()
            self.attempts += 1
            try:
                conn = await self._acquire(backend)
            except _Cancelled:
                break
            except SttError as err:
                last = err
                e._note_failure(backend.kind, err, "connect")
                if err.code == "auth":
                    raise
                self._failed()
                if not self._finish_req:       # the user is still speaking: keep trying, gently
                    await self._pause(min(RECONNECT_MAX_S, 0.25 * 2 ** min(self._fails - 1, 4)))
                continue
            try:
                out = await self._stream_on(conn)
            except _Retry as r:
                e._discard(conn)
                if r.split:
                    continue
                last = r.err
                e.stats["drops"] += 1
                e._note_failure(conn.kind, r.err, "mid-utterance")
                if self._buf_len() > self._seg_start:
                    e.stats["resends"] += 1
                self._failed()
                continue
            if out is None:                     # cancelled
                return self._empty()
            return out
        if self._cancelled:
            return self._empty()
        # realtime exhausted: wait for Finish, then HTTP with the audio that has no final yet
        while not self._finish_req and not self._cancelled:
            if time.monotonic() - self._last_feed > ABANDON_IDLE_S:
                self._cancelled = True
                break
            try:
                await self._next(IDLE_CHECK_S)
            except TimeoutError:
                pass
        if self._cancelled:
            return self._empty()
        pcm = self._slice(self._seg_start, self._buf_len())
        model = e.cfg.fallback_http_model
        if len(pcm) < MIN_COMMIT_MS * BYTES_PER_MS:
            return self._make("", self.model or model, True)
        dl = self._deadline() or (time.monotonic() + FINISH_DEADLINE_S)
        e.stats["http_fallbacks"] += 1
        log.warning("stt: realtime failed (%s); HTTP fallback %s for %.1f s of audio",
                    last.message if last else "?", model, len(pcm) / (BYTES_PER_MS * 1000))
        text = await e.http_transcribe_long(pcm, timeout=dl - time.monotonic())
        self.model = model
        return self._make(text, model, True)

    def _closed_err(self, conn: _RtConn, what: str = "") -> SttError:
        return SttError("network", f"{conn.model}: {what or 'connection'} {conn.close_info}".strip(),
                        service=conn.server_error_close)

    def _recent_rms(self, sent: int) -> float:
        """Speech level of the last 5 s sent (recomputed once per second of audio)."""
        if self._ref_at < 0 or sent - self._ref_at >= 1000 * BYTES_PER_MS:
            self._ref_rms = _rms(self._slice(max(self._seg_start, sent - 5000 * BYTES_PER_MS), sent))
            self._ref_at = sent
        return self._ref_rms

    def _split_kind(self, conn: _RtConn, chunk: bytes, sent: int, end: int, server_ready_t: float) -> str | None:
        """Commit the open segment after this chunk? "rotate" (socket expiring: continue on a new
        one), "segment" (MAI, long open segment: continue on the same socket) or None."""
        if self._finish_req:
            return None
        if conn.expires_in() < SEGMENT_SPLIT_S and sent - self._seg_start >= 1000 * BYTES_PER_MS:
            quiet = max(150.0, 0.25 * self._recent_rms(sent))
            return "rotate" if _rms(chunk) < quiet or conn.expires_in() < SEGMENT_FORCE_S else None
        if conn.kind != "mai":
            return None
        seg_s = (end - self._seg_start) / (BYTES_PER_MS * 1000.0)
        if seg_s < SEGMENT_MIN_S or time.monotonic() < server_ready_t:
            return None                         # short, or MAI is still working through a burst
        if self._buf_len() - end > LIVE_EDGE_BYTES:
            return None                         # catching up: commit at the live edge only
        if seg_s >= SEGMENT_MAX_S:
            return "segment"
        frac = 0.25 + 0.5 * (seg_s - SEGMENT_MIN_S) / (SEGMENT_MAX_S - SEGMENT_MIN_S)
        return "segment" if _rms(chunk) < max(150.0, frac * self._recent_rms(sent)) else None

    async def _stream_on(self, conn: _RtConn) -> SttResult | None:
        """Stream this utterance on `conn` until its final. Returns None when cancelled; raises
        _Retry when the connection/server failed (the caller reconnects and resends)."""
        e = self._e
        self.model = conn.model
        self._cur_kind = conn.kind
        for msg in conn.attach(self._inbox):
            e._mark_dead(msg.get("item_id") if isinstance(msg.get("item_id"), str) else None)
        t_attach = time.monotonic()
        sent = self._seg_start
        backlog_ms = max(0, self._buf_len() - sent) // BYTES_PER_MS
        resend = self._fails > 0                # this attach resends audio a lost socket had taken
        if sent > 0 or resend:
            self.resent_bytes += self._buf_len() - sent
        factor = MAI_BURST_FACTOR if conn.kind == "mai" else LIVE_BURST_FACTOR
        server_ready_t = t_attach + factor * backlog_ms / 1000.0   # MAI has worked through the burst
        acc: dict[str, list[str]] = {}          # item_id -> [confirmed, provisional]
        bound: str | None = None
        committed_id: str | None = None
        committed = False
        acked = False
        commit_t = 0.0
        final_deadline = 0.0
        last_text_t = 0.0
        last_ev_t = t_attach                    # liveness: last event received on this connection
        sent_at_ev = sent
        speculative_ok = conn.kind == "live"
        race: asyncio.Task | None = None
        try:
            while True:
                # ---- 1. send everything we have (full 40 ms chunks; the tail at finish)
                n = self._buf_len()
                while sent < n and not self._cancelled:
                    end = min(sent + CHUNK_BYTES, n)
                    if end - sent < CHUNK_BYTES and not self._finish_req:
                        break
                    chunk = self._slice(sent, end)
                    split = self._split_kind(conn, chunk, sent, end, server_ready_t)
                    try:
                        await conn.send({"type": "input_audio_buffer.append", "audio": _b64(chunk)})
                    except _ConnLost as x:
                        raise _Retry(SttError("network", f"send failed: {x}")) from None
                    sent = end
                    if split:
                        await self._split_segment(conn, sent, bound)
                        e.stats["segments"] += 1
                        if split == "rotate":
                            raise _Retry(SttError("network", "segment rotation"), split=True)
                        # same socket: the next segment starts at `sent` (progress: fresh retries)
                        acc.clear()
                        bound = None
                        self._ref_at = -1
                        self._fails = self._finish_fails = 0
                        last_ev_t, sent_at_ev = time.monotonic(), sent
                        n = self._buf_len()
                if self._cancelled:
                    if committed:
                        await self._drain_committed(conn, committed_id or bound)
                    else:
                        await self._clear(conn, sent, bound)
                    return None
                # ---- 2. commit at finish
                if self._finish_req and not committed and sent >= self._buf_len():
                    seg_ms = (sent - self._seg_start) // BYTES_PER_MS
                    if seg_ms < MIN_COMMIT_MS:
                        if sent > self._seg_start:
                            await self._clear(conn, sent, bound)
                        return self._make("", conn.model, conn.model != e.cfg.model)
                    try:
                        await conn.send({"type": "input_audio_buffer.commit"})
                    except _ConnLost as x:
                        raise _Retry(SttError("network", f"commit failed: {x}")) from None
                    committed = True
                    commit_t = time.monotonic()
                    final_deadline = commit_t + FINAL_TIMEOUT_S + factor * backlog_ms / 1000.0
                    dl = self._deadline()
                    if dl is not None:
                        final_deadline = min(final_deadline, dl - HTTP_RESERVE_S)
                    if e.cfg.fallback_http_model and (
                            (conn.kind == "live" and backlog_ms > LIVE_RACE_BACKLOG_MS)
                            or (conn.kind == "mai" and resend and server_ready_t - commit_t > MAI_RACE_DEBT_S)):
                        race = self._start_race(dl)
                # ---- 3. wait for an event / new audio / finish / cancel
                timeout: float | None = None
                now = time.monotonic()
                if committed:
                    timeout = final_deadline - now
                    if not acked:
                        timeout = min(timeout, max(commit_t, last_ev_t) + COMMIT_ACK_S - now)
                    cur = acc.get(committed_id or bound or "", ["", ""])
                    if speculative_ok and cur[0].strip():
                        timeout = min(timeout, max(commit_t, last_text_t) + SPECULATIVE_QUIET_S - now)
                elif not self._finish_req:
                    timeout = IDLE_CHECK_S
                    if conn.kind == "mai" and conn.partials_seen and sent - sent_at_ev >= MAI_SILENT_BYTES:
                        timeout = min(timeout, last_ev_t + MAI_SILENT_S - now)
                try:
                    item = await self._next(timeout)
                except TimeoutError:
                    now = time.monotonic()
                    if committed:
                        cur = acc.get(committed_id or bound or "", ["", ""])
                        if speculative_ok and cur[0].strip() and now < final_deadline:
                            e._mark_dead(committed_id or bound)
                            return self._make(cur[0].strip(), conn.model, conn.model != e.cfg.model)
                        if not acked:
                            e.stats["dead_sockets"] += 1
                            raise _Retry(SttError("network", f"{conn.model}: commit not acknowledged"))
                        raise _Retry(SttError("timeout", f"{conn.model}: no final transcript", service=True))
                    if conn.kind == "mai" and conn.partials_seen and sent - sent_at_ev >= MAI_SILENT_BYTES \
                            and now - last_ev_t >= MAI_SILENT_S:
                        e.stats["dead_sockets"] += 1
                        raise _Retry(SttError("network", f"{conn.model}: silent for {now - last_ev_t:.1f} s "
                                                         "while audio was sent"))
                    if now - self._last_feed > ABANDON_IDLE_S:
                        log.warning("stt: utterance %s abandoned (no audio, no finish)", self.session_id)
                        self._cancelled = True
                    continue
                if item is _WAKE:
                    continue
                tag = item[0]
                if tag == "race":
                    if isinstance(item[1], str):
                        e._mark_dead(committed_id or bound)
                        self.model = e.cfg.fallback_http_model
                        return self._make(item[1], e.cfg.fallback_http_model, True)
                    continue                     # HTTP race failed: keep waiting for realtime
                if item[1] != conn.id:
                    continue                     # event from an older connection
                if tag == "closed":
                    raise _Retry(self._closed_err(conn))
                msg = item[2]
                last_ev_t, sent_at_ev = time.monotonic(), sent
                typ = msg.get("type")
                mid = msg.get("item_id")
                if not isinstance(mid, str):
                    mid = None
                if mid and e._is_dead(mid):
                    continue
                if typ in ("conversation.item.input_audio_transcription.delta",
                           "conversation.item.input_audio_transcription.intermediate"):
                    conn.partials_seen = True
                    if not mid:
                        continue
                    slot = acc.setdefault(mid, ["", ""])
                    if bound is None:
                        bound = mid
                    if typ.endswith(".delta"):
                        d = msg.get("delta")
                        d = d if isinstance(d, str) else ""
                        slot[0] += d
                        slot[1] = ""
                        if d:
                            last_text_t = time.monotonic()
                    else:
                        v = msg.get("intermediate")
                        slot[1] = v if isinstance(v, str) else ""
                    if mid == (committed_id or bound):
                        self._emit_partial((slot[0] + slot[1]).strip())
                elif typ == "input_audio_buffer.committed":
                    if committed:
                        acked = True
                    if mid:
                        if bound is not None and bound != mid:
                            speculative_ok = False   # deltas were bound to a stale item
                        committed_id = mid
                elif typ == "conversation.item.input_audio_transcription.completed":
                    if committed_id is not None and mid != committed_id:
                        continue
                    if committed_id is None and bound is not None and mid != bound:
                        continue
                    if not committed:
                        continue                 # cannot be ours: we have not committed yet
                    e._mark_dead(mid)
                    e._note_success(conn.kind)
                    t = msg.get("transcript")
                    text = t.strip() if isinstance(t, str) else ""
                    return self._make(text, conn.model, conn.model != e.cfg.model)
                elif typ == "conversation.item.input_audio_transcription.failed":
                    if mid and mid not in (committed_id, bound):
                        continue
                    err = msg.get("error")
                    code = err.get("code") if isinstance(err, dict) else err
                    raise _Retry(SttError("stt", f"{conn.model}: transcription failed ({code})", service=True))
                elif typ == "error":
                    err = msg.get("error")
                    err = err if isinstance(err, dict) else {"message": str(err)}
                    code = str(err.get("code") or "")
                    if code == "input_audio_buffer_commit_empty":
                        return self._make("", conn.model, conn.model != e.cfg.model)
                    raise _Retry(SttError("stt", f"{conn.model}: server error {code or '?'}", service=True))
        finally:
            conn.detach(self._inbox)
            if race is not None and not race.done():
                race.cancel()

    def _start_race(self, dl: float | None) -> asyncio.Task:
        pcm = self._slice(self._seg_start, self._buf_len())
        self._e.stats["races"] += 1
        timeout = (dl - time.monotonic()) if dl is not None else HTTP_TIMEOUT_S

        async def go() -> None:
            try:
                text = await self._e.http_transcribe_long(pcm, timeout=max(0.5, timeout))
                self._inbox.put_nowait(("race", text))
            except SttError as err:
                self._inbox.put_nowait(("race", err))

        return self._loop.create_task(go(), name=f"murmur-stt-race-{self.session_id}")

    async def _clear(self, conn: _RtConn, sent: int, bound: str | None) -> None:
        """input_audio_buffer.clear, then wait for `cleared` so late events of this item are known
        and ignored by the next utterance. A socket that does not confirm is replaced."""
        if sent <= self._seg_start:
            return
        try:
            await conn.send({"type": "input_audio_buffer.clear"})
        except _ConnLost:
            self._e._discard(conn)
            return
        self._e._mark_dead(bound)
        deadline = time.monotonic() + CLEAR_ACK_TIMEOUT_S
        while True:
            try:
                item = await self._next(deadline - time.monotonic())
            except TimeoutError:
                self._e._discard(conn)
                return
            if item is _WAKE or item[0] == "race" or item[1] != conn.id:
                continue
            if item[0] == "closed":
                return
            msg = item[2]
            mid = msg.get("item_id")
            self._e._mark_dead(mid if isinstance(mid, str) else None)
            if msg.get("type") == "input_audio_buffer.cleared":
                return

    async def _drain_committed(self, conn: _RtConn, item_id: str | None) -> None:
        """Cancelled after commit: wait (bounded) for that item's final so it cannot leak into the
        next utterance; a socket that stays silent is replaced."""
        e = self._e
        e._mark_dead(item_id)
        deadline = time.monotonic() + CLEAR_ACK_TIMEOUT_S
        while True:
            try:
                item = await self._next(deadline - time.monotonic())
            except TimeoutError:
                e._discard(conn)
                return
            if item is _WAKE or item[0] == "race" or item[1] != conn.id:
                continue
            if item[0] == "closed":
                return
            msg = item[2]
            mid = msg.get("item_id")
            mid = mid if isinstance(mid, str) else None
            if msg.get("type") == "input_audio_buffer.committed" and mid:
                e._mark_dead(mid)
                item_id = item_id or mid
            if msg.get("type") in ("conversation.item.input_audio_transcription.completed",
                                   "conversation.item.input_audio_transcription.failed", "error") \
                    and (not mid or mid == item_id or e._is_dead(mid)):
                e._mark_dead(mid)
                return

    async def _split_segment(self, conn: _RtConn, sent: int, bound: str | None) -> None:
        """Commit what was sent as a segment, wait for its final (the next audio waits in the buffer
        meanwhile, ~0.1-0.25 s for MAI at the live edge), keep its text and move the segment start to
        `sent`. Raises _Retry (the open segment is then resent) when the socket fails."""
        e = self._e
        try:
            await conn.send({"type": "input_audio_buffer.commit"})
        except _ConnLost as x:
            raise _Retry(SttError("network", f"segment commit failed: {x}")) from None
        t0 = time.monotonic()
        ack_deadline = t0 + COMMIT_ACK_S
        deadline = t0 + FINAL_TIMEOUT_S + 1.0
        committed_id: str | None = None
        while True:
            limit = deadline if committed_id else min(deadline, ack_deadline)
            try:
                item = await self._next(limit - time.monotonic())
            except TimeoutError:
                if committed_id is None:
                    e.stats["dead_sockets"] += 1
                    raise _Retry(SttError("network", "segment commit not acknowledged")) from None
                raise _Retry(SttError("timeout", "segment final timed out", service=True)) from None
            if item is _WAKE or item[0] == "race" or item[1] != conn.id:
                continue
            if item[0] == "closed":
                raise _Retry(self._closed_err(conn, "closed during segment commit"))
            msg = item[2]
            ack_deadline = time.monotonic() + COMMIT_ACK_S       # events flow: the socket is alive
            typ = msg.get("type")
            mid = msg.get("item_id")
            mid = mid if isinstance(mid, str) else None
            if typ == "input_audio_buffer.committed":
                committed_id = mid or committed_id
            elif typ == "conversation.item.input_audio_transcription.completed" and \
                    mid and mid == (committed_id or bound):
                e._mark_dead(mid)
                e._note_success(conn.kind)
                t = msg.get("transcript")
                self._segments.append(t.strip() if isinstance(t, str) else "")
                self._seg_start = sent
                log.info("stt: long dictation: segment %d committed (%s)", len(self._segments),
                         "socket expiring" if conn.expires_in() < SEGMENT_SPLIT_S else "same socket")
                return
            elif typ == "conversation.item.input_audio_transcription.failed" and mid in (committed_id, bound):
                raise _Retry(SttError("stt", "segment transcription failed", service=True))
            elif typ == "error":
                err = msg.get("error")
                code = err.get("code") if isinstance(err, dict) else None
                raise _Retry(SttError("stt", f"segment commit error {code or '?'}", service=True))
