"""Audio capture for murmurd: microphone (GStreamer/PipeWire) or a WAV file, 24 kHz S16LE mono.

Design (research/audio-capture.md, VERIFIED there):

* The mic pipeline is built once and parked in **NULL** (no PipeWire connection, no stream, so no
  GNOME mic indicator). ``arm()`` switches it to PLAYING (~10 ms, done on a worker thread so the
  event loop never blocks); when the last capture stops or is cancelled it goes back to NULL.
  NULL rather than READY (research measured READY saving only the ~2 ms core connect): a parked
  READY pipeline keeps a PipeWire connection that a PipeWire restart kills silently (no bus
  message), after which PLAYING blocks for pipewiresrc's 30 s start timeout. PAUSED is never used
  as an idle state (it lights the mic indicator, delivers nothing and the device is suspended anyway).
* No first buffer within FIRST_BUFFER_S of a start: the pipeline (and its worker thread, which may
  be stuck in set_state) is abandoned and a fresh one is started on a new thread; a second miss
  fails the captures with a mic error (instead of a 30 s hang that serialises every later request).
* ``start()`` primes the mic once (PLAYING until the first buffer, then NULL) because
  WirePlumber starts the C270 node suspended.
* Per-session capture: everything since ``arm()`` is kept (plus up to ``preroll_ms`` of audio
  captured *before* the arm when the pipeline was already running for someone else, never reaching
  back past the previous capture's stop). ``begin()`` flushes that pre-roll to the consumer, then
  streams live, always in 40 ms chunks (1920 bytes); ``stop()`` flushes the partial last chunk.
* ``Live``: first buffer of a session. ``Level``: DC-blocked (one-pole high-pass, ~60 Hz) RMS and
  peak over 25 ms windows (40 Hz), dB-mapped to 0..1: ``level = clamp((dBFS + 60) / 60, 0, 1)``,
  i.e. 0 = -60 dBFS or quieter, 1 = full scale. Inverse: ``dBFS = 60 * level - 60``.
* Bus errors (device gone, PipeWire restart) are reported through ``on_error(message, sids)``;
  the affected captures are dropped, the pipeline is set to NULL and rebuilt at the next ``arm()``;
  while idle, a rebuild is retried in the background (2 s, doubling up to 60 s) until it works, so
  the status "ready" comes back by itself.
* ``source = "file:/path.wav"``: test source. The file is decoded once (any format GStreamer reads,
  resampled to 24 kHz mono) and played from its start at real-time pace on every PLAYING period,
  in 10 ms buffers; ``on_eos()`` fires when it runs out.

Threading: GStreamer streaming/bus threads only stamp buffers and hand them to the asyncio loop
with ``call_soon_threadsafe``; all bookkeeping and every callback run on the loop thread.
Buffers carry a "generation" (one per PLAYING period) so late buffers of an old period can never
leak into a new session.
"""
from __future__ import annotations

import asyncio
import collections
import concurrent.futures
import itertools
import json
import logging
import math
import os
import re
import shutil
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from .config import AudioConfig

log = logging.getLogger("murmur.audio")

RATE = 24000
SAMPLE_BYTES = 2
CHUNK_MS = 40
CHUNK_BYTES = RATE * CHUNK_MS // 1000 * SAMPLE_BYTES      # 1920
LEVEL_HZ = 40
LEVEL_WINDOW = RATE // LEVEL_HZ                            # 600 samples = 25 ms
LEVEL_FLOOR_DB = -60.0
DC_CUTOFF_HZ = 60.0
ARMED_MAX_S = 30.0          # an armed (not begun) capture keeps at most this much audio
PRIME_TIMEOUT_S = 3.0
RECOVER_S = 2.0             # background pipeline rebuild after an idle-time error ...
RECOVER_MAX_S = 60.0        # ... retried with doubling delays up to this
FIRST_BUFFER_S = 1.5        # PLAYING without a first buffer this long = stuck source (USB resume ~0.76 s)
FILE_BUFFER_MS = 10

MIC_PIPELINE = (
    'pipewiresrc name=src client-name=Murmur '
    'stream-properties="props,node.latency=(string)256/48000" '
    '! audioconvert ! audioresample '
    f'! audio/x-raw,format=S16LE,rate={RATE},channels=1 '
    '! appsink name=sink emit-signals=true sync=false max-buffers=0 drop=false'
)

_Gst = None
_GENS = itertools.count(1)          # stream generations, unique across pipeline instances


def _gst():
    """Import and initialise GStreamer lazily (unit tests with fakes never need it)."""
    global _Gst
    if _Gst is None:
        import gi
        gi.require_version("Gst", "1.0")
        from gi.repository import Gst
        Gst.init(None)
        _Gst = Gst
    return _Gst


class MicError(Exception):
    """The capture source cannot deliver audio."""


def ms_of(nbytes: int) -> int:
    return int(round(nbytes * 1000 / (RATE * SAMPLE_BYTES)))


# ---------------------------------------------------------------------------------- level meter
def amplitude_to_level(amp: float) -> float:
    """Full-scale amplitude (0..1) -> perceptual 0..1 (linear in dB from -60 dBFS to 0 dBFS)."""
    if amp <= 1e-7:
        return 0.0
    db = 20.0 * math.log10(amp)
    return min(1.0, max(0.0, (db - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB))


class LevelMeter:
    """DC-blocked RMS/peak meter: one-pole high-pass y[n] = x[n] - x[n-1] + R*y[n-1]
    (R for ~60 Hz), evaluated over consecutive 25 ms windows."""

    _BLOCK = 256    # vectorised IIR in blocks (keeps R**-n well inside float64 precision)

    def __init__(self, rate: int = RATE, window: int = LEVEL_WINDOW, cutoff_hz: float = DC_CUTOFF_HZ) -> None:
        self.r = math.exp(-2.0 * math.pi * cutoff_hz / rate)
        self.window = window
        k = np.arange(self._BLOCK, dtype=np.float64)
        self._rpow = self.r ** k                 # R^n
        self._rinv = self.r ** -k                # R^-n
        self.reset()

    def reset(self) -> None:
        self._x1 = 0.0
        self._y1 = 0.0
        self._primed = False
        self._pend = np.empty(0, dtype=np.float64)

    def _hpf(self, x: np.ndarray) -> np.ndarray:
        if not self._primed and x.size:
            self._x1 = float(x[0])     # start without a step from 0 -> first sample
            self._primed = True
        out = np.empty_like(x)
        for i in range(0, x.size, self._BLOCK):
            blk = x[i:i + self._BLOCK]
            n = blk.size
            d = np.empty(n)
            d[0] = blk[0] - self._x1
            d[1:] = np.diff(blk)
            y = self._rpow[:n] * (np.cumsum(d * self._rinv[:n]) + self.r * self._y1)
            out[i:i + n] = y
            self._x1 = float(blk[-1])
            self._y1 = float(y[-1])
        return out

    def push(self, pcm: bytes) -> list[tuple[float, float]]:
        """Feed S16LE mono; returns (rms_level, peak_level) for every completed window."""
        if not pcm:
            return []
        x = np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0
        y = self._hpf(x)
        buf = np.concatenate((self._pend, y)) if self._pend.size else y
        out = []
        w = self.window
        n_full = buf.size // w
        for i in range(n_full):
            seg = buf[i * w:(i + 1) * w]
            rms = math.sqrt(float(np.dot(seg, seg)) / w)
            peak = float(np.max(np.abs(seg)))
            out.append((amplitude_to_level(rms), amplitude_to_level(peak)))
        self._pend = buf[n_full * w:].copy()
        return out


# ---------------------------------------------------------------------------------- sessions
@dataclass
class CaptureStats:
    audio_ms: int = 0                  # audio handed to the consumer (pre-roll + live)
    buffers: int = 0                   # source buffers received by this capture
    first_audio_ms: float | None = None  # arm() -> first buffer
    preroll_ms: int = 0                # audio held before begin()


@dataclass
class _Capture:
    sid: str
    arm_t: float
    on_live: Callable[[], None] | None
    on_level: Callable[[float, float], None] | None
    state: str = "armed"               # armed | streaming
    pending: collections.deque = field(default_factory=collections.deque)
    pending_bytes: int = 0
    consumer: Callable[[bytes], None] | None = None
    carry: bytearray = field(default_factory=bytearray)
    delivered: int = 0
    buffers: int = 0
    first_t: float | None = None
    live_sent: bool = False
    prearm_bytes: int = 0              # audio from before arm() (pipeline already running)
    held_at_begin: int = 0             # audio flushed by begin()


def _safe(cb: Callable | None, *args) -> None:
    if cb is None:
        return
    try:
        cb(*args)
    except Exception:  # noqa: BLE001 - a consumer bug must never stop the audio path
        log.exception("audio callback %r failed", getattr(cb, "__qualname__", cb))


# ---------------------------------------------------------------------------------- sources
class _MicSource:
    """GStreamer pipewiresrc pipeline; all state changes on one worker thread (FIFO)."""

    kind = "mic"

    def __init__(self, owner: "AudioCapture", desc: str) -> None:
        self.owner = owner
        self.desc = desc
        self.pipeline = None
        self.broken = False
        self.abandoned = False        # replaced by a fresh source: its late callbacks are ignored
        self.playing = False          # worker-thread view of the pipeline state
        self.stream_gen = 0           # read by the streaming thread (int assignment is atomic)
        self.exec = concurrent.futures.ThreadPoolExecutor(1, thread_name_prefix="murmur-gst")

    def _post(self, fn: Callable, *args) -> None:
        """Hand a callback to the loop; dropped there if this source was abandoned meanwhile."""
        self.owner._post(self._guarded, fn, *args)

    def _guarded(self, fn: Callable, *args) -> None:
        if not self.abandoned and self.owner._src is self:
            fn(*args)

    def abandon(self) -> None:
        """Replaced by a fresh source (this one may be stuck in set_state on its worker thread): its
        callbacks are ignored from now on and its pipeline is set to NULL once the thread is free."""
        self.abandoned = True
        try:
            self.exec.submit(self._null)
            self.exec.shutdown(wait=False)
        except RuntimeError:
            pass

    # ---- worker thread
    @staticmethod
    def _dispose(p) -> None:
        """Stop an old pipeline without letting its late bus messages reach the owner."""
        try:
            p.get_bus().set_sync_handler(None)
        except Exception:  # noqa: BLE001 - older PyGObject: keep the handler, gen check still applies
            pass
        p.set_state(_gst().State.NULL)

    def _build(self) -> None:
        Gst = _gst()
        if self.pipeline is not None:
            self._dispose(self.pipeline)
            self.pipeline = None
        p = Gst.parse_launch(self.desc)
        sink = p.get_by_name("sink")
        sink.connect("new-sample", self._on_sample)
        p.get_bus().set_sync_handler(self._on_bus)
        r = p.set_state(Gst.State.READY)          # connects to PipeWire: proves it is reachable
        p.set_state(Gst.State.NULL)               # ... then park without a connection (see above)
        if r == Gst.StateChangeReturn.FAILURE:
            raise MicError("cannot connect to PipeWire")
        self.pipeline = p
        self.broken = False

    def _apply(self, playing: bool) -> None:
        Gst = _gst()
        post = self._post
        try:
            if self.abandoned:
                return
            if playing != self.owner._requested:
                return      # superseded by a newer request (its job is queued): no NULL/PLAYING bounce
            if playing:
                if self.playing and not self.broken and self.pipeline is not None:
                    return  # still running: the current period simply continues
                self._ensure_built()
                self.stream_gen = next(_GENS)
                gen = self.stream_gen
                post(self.owner._on_started, gen)
                r = self.pipeline.set_state(Gst.State.PLAYING)
                if r == Gst.StateChangeReturn.FAILURE:
                    post(self.owner._on_source_error, gen, "the microphone could not be started")
                else:
                    self.playing = True
            else:
                if not self.playing:
                    return
                gen = self.stream_gen
                if self.pipeline is not None:
                    self.pipeline.set_state(Gst.State.NULL)     # parked without a PipeWire connection
                self.playing = False
                post(self.owner._on_stopped, gen)
        except MicError as e:
            self.broken = True
            post(self.owner._on_source_error, self.stream_gen, str(e))
        except Exception as e:  # noqa: BLE001
            log.exception("pipeline state change failed")
            self.broken = True
            post(self.owner._on_source_error, self.stream_gen, f"pipeline failure: {e}")

    def _null(self) -> None:
        if self.pipeline is not None:
            self._dispose(self.pipeline)
            self.pipeline = None
        self.playing = False

    # ---- streaming thread
    def _on_sample(self, sink):
        Gst = _gst()
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.EOS
        buf = sample.get_buffer()
        data = buf.extract_dup(0, buf.get_size())
        t_start = time.monotonic() - len(data) / (RATE * SAMPLE_BYTES)
        self._post(self.owner._ingest, self.stream_gen, t_start, data)
        return Gst.FlowReturn.OK

    # ---- any thread (bus sync handler)
    def _on_bus(self, bus, msg, *user_data):
        Gst = _gst()
        t = msg.type
        if t == Gst.MessageType.ERROR:
            err, dbg = msg.parse_error()
            self.broken = True
            self._post(self.owner._on_source_error, self.stream_gen, err.message, dbg)
        elif t == Gst.MessageType.WARNING:
            w, _ = msg.parse_warning()
            log.warning("gstreamer warning: %s", w.message)
        elif t == Gst.MessageType.EOS:
            self._post(self.owner._on_eos_msg, self.stream_gen)
        return Gst.BusSyncReply.DROP      # nobody pops this bus: never let messages pile up

    def _ensure_built(self) -> None:
        if self.pipeline is None or self.broken:
            self._build()

    # ---- loop-facing API
    async def open(self) -> None:
        # idempotent: an Arm that raced start-up may already have built (and started) the pipeline
        await asyncio.wrap_future(self.exec.submit(self._ensure_built))

    def request(self, playing: bool) -> None:
        try:
            self.exec.submit(self._apply, playing)
        except RuntimeError:          # abandoned (executor shut down)
            pass

    async def drain(self) -> None:
        await asyncio.wrap_future(self.exec.submit(lambda: None))

    async def close(self) -> None:
        try:
            await asyncio.wrap_future(self.exec.submit(self._null))
        finally:
            self.exec.shutdown(wait=False)


def decode_file(path: str, rate: int = RATE, timeout_s: float = 30.0) -> bytes:
    """Decode an audio file with GStreamer into S16LE mono at ``rate`` (blocking, fast)."""
    Gst = _gst()
    if not os.path.isfile(path):
        raise MicError(f"audio file not found: {path}")
    p = Gst.Pipeline.new("murmur-decode")
    src = Gst.ElementFactory.make("filesrc")
    src.set_property("location", path)
    dec = Gst.ElementFactory.make("decodebin")
    conv = Gst.ElementFactory.make("audioconvert")
    res = Gst.ElementFactory.make("audioresample")
    caps = Gst.ElementFactory.make("capsfilter")
    caps.set_property("caps", Gst.Caps.from_string(
        f"audio/x-raw,format=S16LE,rate={rate},channels=1,layout=interleaved"))
    sink = Gst.ElementFactory.make("appsink")
    sink.set_property("sync", False)
    for e in (src, dec, conv, res, caps, sink):
        p.add(e)
    src.link(dec)
    conv.link(res)
    res.link(caps)
    caps.link(sink)
    dec.connect("pad-added", lambda _d, pad: pad.link(conv.get_static_pad("sink")))
    bus = p.get_bus()
    out = bytearray()
    deadline = time.monotonic() + timeout_s
    try:
        p.set_state(Gst.State.PLAYING)
        while time.monotonic() < deadline:
            s = sink.emit("try-pull-sample", 100 * Gst.MSECOND)
            if s is not None:
                b = s.get_buffer()
                out += b.extract_dup(0, b.get_size())
                continue
            m = bus.pop_filtered(Gst.MessageType.ERROR)
            if m is not None:
                raise MicError(f"cannot decode {path}: {m.parse_error()[0].message}")
            if sink.get_property("eos"):
                break
        else:
            raise MicError(f"decoding {path} timed out")
    finally:
        p.set_state(Gst.State.NULL)
    if not out:
        raise MicError(f"no audio in {path}")
    return bytes(out)


class _FileSource:
    """Plays a decoded file from its start at real-time pace on every PLAYING period."""

    kind = "file"

    def __init__(self, owner: "AudioCapture", path: str) -> None:
        self.owner = owner
        self.path = path
        self.pcm = b""
        self.gen = 0
        self.task: asyncio.Task | None = None
        self.broken = False

    async def open(self) -> None:
        loop = asyncio.get_running_loop()
        self.pcm = await loop.run_in_executor(None, decode_file, self.path)
        log.info("file source %s: %.2f s", self.path, len(self.pcm) / (RATE * SAMPLE_BYTES))

    def request(self, playing: bool) -> None:
        if self.task is not None:
            self.task.cancel()
            self.task = None
            self.owner._on_stopped(self.gen)
        if playing:
            self.gen += 1
            self.owner._on_started(self.gen)
            self.task = asyncio.get_running_loop().create_task(self._play(self.gen),
                                                               name="murmur-file-source")

    async def _play(self, gen: int) -> None:
        step = RATE * SAMPLE_BYTES * FILE_BUFFER_MS // 1000
        loop = asyncio.get_running_loop()
        t0 = loop.time()
        mono0 = time.monotonic()
        for i, off in enumerate(range(0, len(self.pcm), step)):
            due = t0 + (i + 1) * FILE_BUFFER_MS / 1000.0     # a buffer arrives once it is "recorded"
            delay = due - loop.time()
            if delay > 0:
                await asyncio.sleep(delay)
            self.owner._ingest(gen, mono0 + i * FILE_BUFFER_MS / 1000.0, self.pcm[off:off + step])
        self.owner._on_eos_msg(gen)

    async def drain(self) -> None:
        return None

    async def close(self) -> None:
        if self.task is not None:
            self.task.cancel()
            self.task = None


# ---------------------------------------------------------------------------------- capture
class AudioCapture:
    """Mic/file capture shared by all sessions (see module docstring)."""

    def __init__(self, cfg: AudioConfig, *,
                 on_error: Callable[[str, list[str]], None] | None = None,
                 on_eos: Callable[[], None] | None = None,
                 pipeline_desc: str = MIC_PIPELINE) -> None:
        self.cfg = cfg
        self.preroll_s = max(0, cfg.preroll_ms) / 1000.0
        self.on_error = on_error
        self.on_eos = on_eos
        self.on_recovered: Callable[[], None] | None = None
        src = (cfg.source or "").strip()
        if src.startswith("file:"):
            path = os.path.abspath(os.path.expanduser(src[5:]))
            self.source_name = "file:" + path
            self.description = "file:" + os.path.basename(path)
            self._src: _MicSource | _FileSource = _FileSource(self, path)
        else:
            if src:
                log.warning("audio.source=%r not understood; using the default PipeWire source", src)
            self.source_name = "mic"
            self.description = ""
            self._src = _MicSource(self, pipeline_desc)
        self.ok = False
        self.last_error = ""
        self.prime_ms: float | None = None
        self.eos = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._caps: dict[str, _Capture] = {}
        self._ring: collections.deque[tuple[float, bytes]] = collections.deque()
        self._accept_gen: int | None = None
        self._requested = False
        self._priming = False
        self._prime_waiter: asyncio.Future | None = None
        self._last_stop_t = 0.0
        self._meter = LevelMeter()
        self._closed = False
        self._first_timer: asyncio.TimerHandle | None = None
        self._awaiting_audio = False                # PLAYING requested, no buffer since
        self._restarts = 0                          # stuck-source restarts in this capture period
        self._recover_handle: asyncio.TimerHandle | None = None
        self._recover_delay = RECOVER_S

    # ------------------------------------------------------------------ lifecycle
    @property
    def is_file(self) -> bool:
        return isinstance(self._src, _FileSource)

    @property
    def duration_s(self) -> float | None:
        """Length of the file source once decoded (None for the mic)."""
        if isinstance(self._src, _FileSource) and self._src.pcm:
            return len(self._src.pcm) / (RATE * SAMPLE_BYTES)
        return None

    async def start(self, prime: bool = True) -> None:
        """Build the source (READY). For the mic, optionally prime it once (PLAYING -> READY)."""
        self._loop = asyncio.get_running_loop()
        try:
            await self._src.open()
            self.ok = True
            self.last_error = ""
        except (MicError, Exception) as e:  # noqa: BLE001
            self.ok = False
            self.last_error = str(e)
            log.error("audio source unavailable: %s", e)
            if isinstance(self._src, _MicSource):
                self._src.broken = True
            return
        if prime and isinstance(self._src, _MicSource):
            await self.prime()

    async def prime(self) -> float | None:
        """Open the stream until the first buffer arrives, then park in READY again.
        Returns ms to the first buffer (None on timeout)."""
        loop = asyncio.get_running_loop()
        self._loop = loop
        self._priming = True
        self._prime_waiter = loop.create_future()
        t0 = time.monotonic()
        self._reconcile()
        try:
            await asyncio.wait_for(asyncio.shield(self._prime_waiter), PRIME_TIMEOUT_S)
            self.prime_ms = (time.monotonic() - t0) * 1000.0
            log.info("microphone primed: first audio after %.0f ms", self.prime_ms)
        except asyncio.TimeoutError:
            self.prime_ms = None
            log.warning("microphone priming: no audio within %.1f s", PRIME_TIMEOUT_S)
        except MicError as e:
            self.prime_ms = None
            log.warning("microphone priming failed: %s", e)
        finally:
            self._priming = False
            self._prime_waiter = None
            self._reconcile()
        return self.prime_ms

    async def close(self) -> None:
        self._closed = True
        self._caps.clear()
        self._priming = False
        for h in (self._first_timer, self._recover_handle):
            if h is not None:
                h.cancel()
        await self._src.close()

    async def drain(self) -> None:
        """Wait until every requested pipeline state change has been applied (tests)."""
        await self._src.drain()
        await asyncio.sleep(0)

    # ------------------------------------------------------------------ thread hand-off
    def _post(self, fn: Callable, *args) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(fn, *args)
        except RuntimeError:      # loop closed during shutdown
            pass

    def _reconcile(self) -> None:
        if self._closed:
            return
        want = self._priming or bool(self._caps)
        if not want:
            self._restarts = 0
        if want != self._requested:
            self._requested = want
            self._src.request(want)
            if want:
                self._watch_first_buffer()
            else:
                self._unwatch_first_buffer()

    def _watch_first_buffer(self) -> None:
        """Started on the loop thread when PLAYING is requested, so it fires even when the worker
        thread is stuck (in set_state or in a rebuild)."""
        self._unwatch_first_buffer()
        if isinstance(self._src, _MicSource) and self._loop is not None and not self._closed:
            self._awaiting_audio = True
            self._first_timer = self._loop.call_later(FIRST_BUFFER_S, self._first_buffer_missing)

    def _unwatch_first_buffer(self) -> None:
        self._awaiting_audio = False
        if self._first_timer is not None:
            self._first_timer.cancel()
            self._first_timer = None

    def _on_started(self, gen: int) -> None:
        self._accept_gen = gen
        self._ring.clear()
        self._meter.reset()
        self.eos = False

    def _on_stopped(self, gen: int) -> None:
        if self._accept_gen == gen:
            self._accept_gen = None
        self._ring.clear()

    def _first_buffer_missing(self) -> None:
        """PLAYING was requested FIRST_BUFFER_S ago and no audio came: the source is stuck (e.g. a
        PipeWire that lost its session manager; pipewiresrc would block for 30 s). Abandon it and
        start a fresh pipeline on a new worker thread; on a second miss fail the captures."""
        self._first_timer = None
        if (self._closed or not self._awaiting_audio or not isinstance(self._src, _MicSource)
                or not (self._caps or self._priming)):
            return
        self._restarts += 1
        log.warning("microphone: no audio %.1f s after start; restarting the capture pipeline (%d)",
                    FIRST_BUFFER_S, self._restarts)
        self._replace_source()
        if self._restarts >= 2:
            self._on_source_error(None, "the microphone did not start")
            return
        self._reconcile()                             # PLAYING again on the fresh pipeline

    def _replace_source(self) -> None:
        old = self._src
        if not isinstance(old, _MicSource):
            return
        self._src = _MicSource(self, old.desc)
        old.abandon()
        self._requested = False
        self._accept_gen = None
        self._ring.clear()

    def _on_eos_msg(self, gen: int) -> None:
        if gen != self._accept_gen:
            return
        self.eos = True
        log.debug("audio source reached end of stream")
        _safe(self.on_eos)

    def _on_source_error(self, gen: int | None, message: str, debug: str | None = None) -> None:
        if self._closed:
            return
        self._unwatch_first_buffer()
        if debug:
            log.debug("gstreamer error detail: %s", debug)
        log.error("microphone error: %s", message)
        self.ok = False
        self.last_error = message
        if isinstance(self._src, _MicSource):
            self._src.broken = True
        self._accept_gen = None
        self._ring.clear()
        affected = list(self._caps)
        self._caps.clear()
        if self._prime_waiter is not None and not self._prime_waiter.done():
            self._prime_waiter.set_exception(MicError(message))
            self._prime_waiter.exception()      # mark retrieved
        # park the broken pipeline in NULL; the next arm() rebuilds it, and background rebuilds
        # (RECOVER_S, doubling up to RECOVER_MAX_S) restore `ok` (status "ready") while idle
        self._requested = False
        self._restarts = 0
        self._src.request(False)
        if isinstance(self._src, _MicSource) and self._loop is not None:
            self._recover_delay = RECOVER_S
            self._schedule_recover()
        _safe(self.on_error, message, affected)

    def _schedule_recover(self) -> None:
        if self._recover_handle is not None:
            self._recover_handle.cancel()
        if self._loop is not None and not self._closed:
            self._recover_handle = self._loop.call_later(self._recover_delay, self._try_recover)

    def _try_recover(self) -> None:
        self._recover_handle = None
        src = self._src
        if self._closed or not isinstance(src, _MicSource) or not src.broken:
            return
        if self._caps or self._priming:
            return                      # arm() rebuilds (and reports) by itself

        def rebuild() -> None:
            if src.broken and not src.playing and not self._requested:
                try:
                    src._build()
                except Exception as e:  # noqa: BLE001 - stays broken; retried later and at arm()
                    log.info("microphone still unavailable: %s", e)
                    src._post(self._recover_failed)
                    return
                src._post(self._recovered)

        try:
            src.exec.submit(rebuild)
        except RuntimeError:
            pass

    def _recover_failed(self) -> None:
        if self._closed or not self._src.broken:
            return
        self._recover_delay = min(RECOVER_MAX_S, self._recover_delay * 2.0)
        self._schedule_recover()

    def _recovered(self) -> None:
        if not self._closed and not self._src.broken:
            log.info("microphone pipeline rebuilt")
            self.ok = True
            self.last_error = ""
            _safe(self.on_recovered)

    # ------------------------------------------------------------------ ingest (loop thread)
    def _ingest(self, gen: int, t_start: float, data: bytes) -> None:
        if gen != self._accept_gen or not data:
            return
        if self._awaiting_audio:
            self._unwatch_first_buffer()
            self._restarts = 0
        if not self.ok and not self._closed:
            self.ok = True
            self.last_error = ""
        if self._prime_waiter is not None and not self._prime_waiter.done():
            self._prime_waiter.set_result(True)
        now = time.monotonic()
        ring = self._ring
        ring.append((t_start, data))
        keep_from = now - self.preroll_s - 0.05
        while ring and ring[0][0] < keep_from:
            ring.popleft()
        if not self._caps:
            return
        levels = self._meter.push(data)
        for cap in list(self._caps.values()):
            cap.buffers += 1
            if not cap.live_sent:
                cap.live_sent = True
                cap.first_t = now
                _safe(cap.on_live)
            if cap.state == "armed":
                self._hold(cap, data)
            else:
                self._deliver(cap, data)
            if cap.on_level is not None:
                for rms, peak in levels:
                    _safe(cap.on_level, rms, peak)

    @staticmethod
    def _hold(cap: _Capture, data: bytes) -> None:
        cap.pending.append(data)
        cap.pending_bytes += len(data)
        limit = int(ARMED_MAX_S * RATE * SAMPLE_BYTES)
        while cap.pending_bytes > limit and cap.pending:
            cap.pending_bytes -= len(cap.pending.popleft())

    @staticmethod
    def _deliver(cap: _Capture, data: bytes) -> None:
        cap.carry += data
        while len(cap.carry) >= CHUNK_BYTES:
            chunk = bytes(cap.carry[:CHUNK_BYTES])
            del cap.carry[:CHUNK_BYTES]
            cap.delivered += CHUNK_BYTES
            _safe(cap.consumer, chunk)

    # ------------------------------------------------------------------ session API
    def active(self, sid: str) -> bool:
        return sid in self._caps

    @property
    def sessions(self) -> list[str]:
        return list(self._caps)

    def arm(self, sid: str, on_live: Callable[[], None] | None = None,
            on_level: Callable[[float, float], None] | None = None) -> None:
        """Start capturing for ``sid`` (PLAYING if needed). Raises MicError if the source is
        unusable (file missing / failed to decode); mic failures arrive via ``on_error``."""
        if self._closed:
            raise MicError("audio capture is shut down")
        if sid in self._caps:
            raise ValueError(f"capture {sid!r} already armed")
        if isinstance(self._src, _FileSource) and not self._src.pcm:
            raise MicError(self.last_error or "audio file not loaded")
        if self._loop is None:
            self._loop = asyncio.get_running_loop()
        now = time.monotonic()
        cap = _Capture(sid=sid, arm_t=now, on_live=on_live, on_level=on_level)
        if self._accept_gen is not None and self._ring and self.preroll_s > 0:
            start = max(now - self.preroll_s, self._last_stop_t)
            for t, d in self._ring:
                if t >= start:
                    self._hold(cap, d)
            cap.prearm_bytes = cap.pending_bytes
            if cap.pending:
                cap.live_sent = True
                cap.first_t = now
                cap.buffers = len(cap.pending)
                self._loop.call_soon(_safe, on_live)
        self._caps[sid] = cap
        if len(self._caps) == 1:
            self._meter.reset()
        self._reconcile()

    def begin(self, sid: str, consumer: Callable[[bytes], None]) -> int:
        """Flush the audio held since arm() to ``consumer`` (40 ms chunks), then stream live.
        Returns the pre-roll length in ms."""
        cap = self._caps.get(sid)
        if cap is None:
            raise KeyError(sid)
        if cap.state == "streaming":
            return 0
        cap.consumer = consumer
        cap.state = "streaming"
        held = cap.held_at_begin = cap.pending_bytes
        while cap.pending:
            self._deliver(cap, cap.pending.popleft())
        cap.pending_bytes = 0
        return ms_of(held)

    def _finish_cap(self, cap: _Capture, flush: bool) -> CaptureStats:
        if flush and cap.state == "streaming" and cap.carry:
            tail = bytes(cap.carry)
            cap.carry.clear()
            cap.delivered += len(tail)
            _safe(cap.consumer, tail)
        held = cap.pending_bytes if cap.state == "armed" else cap.held_at_begin
        self._last_stop_t = time.monotonic()
        return CaptureStats(
            audio_ms=ms_of(cap.delivered),
            buffers=cap.buffers,
            first_audio_ms=None if cap.first_t is None else (cap.first_t - cap.arm_t) * 1000.0,
            preroll_ms=ms_of(held),
        )

    def stop(self, sid: str) -> CaptureStats:
        """End the capture: flush the last partial chunk to the consumer, detach, READY if idle."""
        cap = self._caps.pop(sid, None)
        if cap is None:
            return CaptureStats()
        stats = self._finish_cap(cap, flush=True)
        self._reconcile()
        return stats

    def cancel(self, sid: str) -> None:
        """Drop the capture and its audio; READY if nobody else is capturing."""
        cap = self._caps.pop(sid, None)
        if cap is None:
            return
        self._finish_cap(cap, flush=False)
        self._reconcile()


# ---------------------------------------------------------------------------------- mic info
_WPCTL_LINE = re.compile(r'^\s*\*?\s*([\w.\-]+)\s*=\s*"?(.*?)"?\s*$')


async def _run(*argv: str, timeout: float = 5.0) -> tuple[int, str]:
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)
    except OSError:
        return 127, ""
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, ""
    return proc.returncode or 0, out.decode(errors="replace")


async def default_source_info() -> dict[str, str]:
    """Read-only facts about the default PipeWire source via ``wpctl`` / ``pw-dump``:
    id, description, name, state (idle|running|suspended|...), suspend_timeout. {} if none."""
    if not shutil.which("wpctl"):
        return {}
    rc, out = await _run("wpctl", "inspect", "@DEFAULT_AUDIO_SOURCE@")
    if rc != 0 or not out.strip():
        return {}
    info: dict[str, str] = {}
    first = out.splitlines()[0]
    m = re.match(r"\s*id\s+(\d+)", first)
    if m:
        info["id"] = m.group(1)
    for line in out.splitlines()[1:]:
        mm = _WPCTL_LINE.match(line)
        if not mm:
            continue
        key, val = mm.group(1), mm.group(2)
        if key == "node.description":
            info["description"] = val
        elif key == "node.name":
            info["name"] = val
        elif key == "session.suspend-timeout-seconds":
            info["suspend_timeout"] = val
        elif key == "media.class":
            info["media_class"] = val
    if info.get("id") and shutil.which("pw-dump"):
        rc, out = await _run("pw-dump", info["id"])
        if rc == 0 and out.strip():
            try:
                for obj in json.loads(out):
                    if str(obj.get("id")) == info["id"]:
                        st = (obj.get("info") or {}).get("state")
                        if st:
                            info["state"] = str(st)
            except ValueError:
                pass
    return info


def wav_duration_s(path: str | os.PathLike) -> float:
    """Duration of a decodable audio file in seconds (decodes it; for CLI/tests)."""
    return len(decode_file(str(Path(path)))) / (RATE * SAMPLE_BYTES)
