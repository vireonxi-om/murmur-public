"""AudioCapture: level meter, file source, pre-roll/chunking, GStreamer mic path, errors."""
import asyncio
import math
import os
import time
import wave

import numpy as np
import pytest

from murmur.audio import (CHUNK_BYTES, LEVEL_HZ, RATE, AudioCapture, LevelMeter, MicError,
                          amplitude_to_level, decode_file, default_source_info)
from murmur.config import AudioConfig

BPMS = 48
TEST_SRC = ("audiotestsrc name=src is-live=true samplesperbuffer=128 wave=sine freq=440 volume=0.25 "
            f"! audio/x-raw,format=S16LE,rate={RATE},channels=1 "
            "! appsink name=sink emit-signals=true sync=false max-buffers=0 drop=false")


def write_wav(path, samples: np.ndarray, rate=RATE):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(np.asarray(samples, dtype="<i2").tobytes())
    return path


def ramp_wav(path, seconds=1.0):
    """Sample i has value (i % 30000) - 15000: lets tests check exact positions in the stream."""
    n = int(seconds * RATE)
    return write_wav(path, (np.arange(n) % 30000) - 15000)


class Collector:
    def __init__(self):
        self.chunks = []
        self.t = []

    def __call__(self, b):
        self.chunks.append(b)
        self.t.append(time.monotonic())

    @property
    def data(self):
        return b"".join(self.chunks)


# ------------------------------------------------------------------------------ meter
def test_amplitude_mapping():
    assert amplitude_to_level(0.0) == 0.0
    assert amplitude_to_level(10 ** (-60 / 20)) == pytest.approx(0.0, abs=1e-9)
    assert amplitude_to_level(10 ** (-30 / 20)) == pytest.approx(0.5)
    assert amplitude_to_level(1.0) == pytest.approx(1.0)
    assert amplitude_to_level(2.0) == 1.0


def test_meter_blocks_dc_and_reports_40hz():
    t = np.arange(RATE) / RATE
    sine = 0.1 * np.sin(2 * np.pi * 300 * t)
    with_dc = ((sine + 0.4) * 32767).astype("<i2").tobytes()     # 0.4 FS offset (USB resume artefact x6)
    clean = (sine * 32767).astype("<i2").tobytes()
    a, b = LevelMeter().push(with_dc), LevelMeter().push(clean)
    assert len(a) == LEVEL_HZ                                       # 1 s -> 40 windows
    assert np.allclose(np.array(a[2:]), np.array(b[2:]), atol=0.01)
    assert a[-1][0] == pytest.approx(amplitude_to_level(0.1 / math.sqrt(2)), abs=0.01)
    assert a[-1][1] == pytest.approx(amplitude_to_level(0.1), abs=0.01)


def test_meter_silence_and_piecewise():
    assert LevelMeter().push(bytes(2 * 1200)) == [(0.0, 0.0), (0.0, 0.0)]
    rng = np.random.default_rng(1)
    pcm = (rng.normal(0, 3000, RATE // 2)).astype("<i2").tobytes()
    whole = LevelMeter().push(pcm)
    m = LevelMeter()
    parts = []
    for i in range(0, len(pcm), 256):           # 5.3 ms buffers like the real mic
        parts += m.push(pcm[i:i + 256])
    assert np.allclose(np.array(whole), np.array(parts))


# ------------------------------------------------------------------------------ file source
async def test_file_source_preroll_chunks_and_eos(tmp_path):
    wav = ramp_wav(tmp_path / "ramp.wav", 1.0)
    eos = asyncio.Event()
    cap = AudioCapture(AudioConfig(source=f"file:{wav}"), on_eos=eos.set)
    await cap.start()
    assert cap.ok and cap.is_file and cap.description == "file:ramp.wav"
    live, levels = [], []
    t_arm = time.monotonic()
    cap.arm("s", on_live=lambda: live.append(time.monotonic() - t_arm), on_level=lambda r, p: levels.append(r))
    await asyncio.sleep(0.3)
    col = Collector()
    pre_ms = cap.begin("s", col)
    assert 270 <= pre_ms <= 330                     # everything since arm was held
    assert len(col.chunks) == pre_ms * BPMS // CHUNK_BYTES
    await asyncio.wait_for(eos.wait(), 3)
    stats = cap.stop("s")
    assert col.data == decode_file(str(wav))        # complete and in order
    assert all(len(c) == CHUNK_BYTES for c in col.chunks[:-1])
    assert stats.audio_ms == 1000 and stats.preroll_ms == pre_ms
    assert len(live) == 1 and live[0] < 0.03
    assert 37 <= len(levels) <= 41
    assert not cap.sessions and cap._accept_gen is None
    await cap.close()


async def test_file_source_restarts_on_each_arm_and_cancel_drops(tmp_path):
    wav = ramp_wav(tmp_path / "ramp.wav", 0.5)
    pcm = decode_file(str(wav))
    cap = AudioCapture(AudioConfig(source=f"file:{wav}"))
    await cap.start()
    for sid in ("a", "b"):
        cap.arm(sid)
        await asyncio.sleep(0.1)
        col = Collector()
        cap.begin(sid, col)
        await asyncio.sleep(0.1)
        cap.stop(sid)
        assert pcm.startswith(col.data) and len(col.data) >= 150 * BPMS
    cap.arm("c")
    col = Collector()
    cap.begin("c", col)
    await asyncio.sleep(0.1)
    cap.cancel("c")
    n = len(col.chunks)
    await asyncio.sleep(0.1)
    assert len(col.chunks) == n                     # nothing after cancel, no tail flush
    await cap.close()


async def test_overlap_preroll_never_reaches_past_previous_stop(tmp_path):
    wav = ramp_wav(tmp_path / "ramp.wav", 2.0)
    pcm = decode_file(str(wav))
    cap = AudioCapture(AudioConfig(source=f"file:{wav}", preroll_ms=500))
    await cap.start()
    cap.arm("keep")                                 # keeps the source playing throughout
    await asyncio.sleep(0.2)
    cap.arm("b")                                    # joins a running period: gets pre-arm audio
    col_b = Collector()
    pre_b = cap.begin("b", col_b)
    assert 170 <= pre_b <= 230
    assert pcm.startswith(col_b.data)               # ring held the start of the stream
    await asyncio.sleep(0.2)
    cap.stop("b")
    await asyncio.sleep(0.05)
    cap.arm("c")                                    # 50 ms after b stopped: pre-roll limited to that
    col_c = Collector()
    pre_c = cap.begin("c", col_c)
    assert 30 <= pre_c <= 80, pre_c
    cap.stop("c")
    cap.cancel("keep")
    await cap.close()


async def test_missing_file_fails_cleanly(tmp_path):
    cap = AudioCapture(AudioConfig(source=f"file:{tmp_path}/nope.wav"))
    await cap.start()
    assert not cap.ok and "not found" in cap.last_error
    with pytest.raises(MicError):
        cap.arm("x")
    await cap.close()


def test_decode_resamples_any_rate(tmp_path):
    t = np.arange(48000) / 48000
    wav = write_wav(tmp_path / "48k.wav", 8000 * np.sin(2 * np.pi * 200 * t), rate=48000)
    pcm = decode_file(str(wav))
    assert abs(len(pcm) - RATE * 2) <= 8           # 1 s at 24 kHz S16


# ------------------------------------------------------------------------------ GStreamer "mic" path
async def test_gst_path_ready_playing_ready(tmp_path):
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC)
    await cap.start(prime=True)
    assert cap.ok and cap.prime_ms is not None and cap.prime_ms < 500
    await cap.drain()
    Gst = __import__("murmur.audio", fromlist=["_gst"])._gst()
    pipe = cap._src.pipeline
    assert pipe.get_state(Gst.SECOND)[1] == Gst.State.NULL         # parked without a PipeWire connection
    live = []
    cap.arm("m1", on_live=lambda: live.append(1))
    await asyncio.sleep(0.25)
    assert pipe.get_state(Gst.SECOND)[1] == Gst.State.PLAYING
    col = Collector()
    pre = cap.begin("m1", col)
    assert pre >= 150
    await asyncio.sleep(0.2)
    stats = cap.stop("m1")
    await cap.drain()
    assert pipe.get_state(Gst.SECOND)[1] == Gst.State.NULL
    assert live == [1] and stats.buffers > 50 and stats.first_audio_ms < 100
    assert all(len(c) == CHUNK_BYTES for c in col.chunks[:-1])
    assert 380 <= stats.audio_ms <= 520
    await cap.close()


async def test_gst_quick_rearm_keeps_the_running_period(tmp_path):
    Gst = __import__("murmur.audio", fromlist=["_gst"])._gst()
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC)
    await cap.start(prime=True)                       # prime -> READY is queued ...
    cap.arm("q1")                                     # ... and superseded by this arm: no bounce
    await cap.drain()
    gen = cap._accept_gen
    col = Collector()
    cap.begin("q1", col)
    await asyncio.sleep(0.1)
    cap.stop("q1")
    cap.arm("q2")                                     # stop + immediate re-arm: same period
    await cap.drain()
    assert cap._accept_gen == gen and cap._src.playing
    assert cap._src.pipeline.get_state(Gst.SECOND)[1] == Gst.State.PLAYING
    cap.cancel("q2")
    await cap.drain()
    assert not cap._src.playing and cap._accept_gen is None
    await cap.close()


async def test_gst_arm_racing_startup_keeps_the_capture(tmp_path):
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC)
    cap.arm("early")                                  # D-Bus activation: Arm before start() ran
    col = Collector()
    cap.begin("early", col)
    await cap.start(prime=True)                       # must not rebuild under the live capture
    pipe = cap._src.pipeline
    await asyncio.sleep(0.2)
    stats = cap.stop("early")
    assert cap._src.pipeline is pipe and cap.ok
    assert stats.audio_ms >= 150 and len(col.data) >= 150 * BPMS
    await cap.close()


async def test_gst_stale_generation_is_dropped(tmp_path):
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC)
    await cap.start(prime=False)
    cap.arm("g1")
    await asyncio.sleep(0.1)
    old_gen = cap._accept_gen
    cap.stop("g1")
    await cap.drain()                                 # READY applied: the next arm is a new period
    cap.arm("g2")
    await cap.drain()
    await asyncio.sleep(0.05)
    assert cap._accept_gen is not None and cap._accept_gen != old_gen
    col = Collector()
    cap.begin("g2", col)
    before = len(col.data)
    cap._ingest(old_gen, time.monotonic(), b"\x7f\x7f" * 2000)     # late buffer of the old period
    assert len(col.data) == before
    cap.stop("g2")
    await cap.close()


async def test_gst_bus_error_reports_and_recovers(tmp_path):
    Gst = __import__("murmur.audio", fromlist=["_gst"])._gst()
    from gi.repository import GLib
    errors = []
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC,
                       on_error=lambda msg, sids: errors.append((msg, sids)))
    await cap.start(prime=False)
    cap.arm("e1")
    await asyncio.sleep(0.15)
    pipe = cap._src.pipeline
    src = pipe.get_by_name("src")
    gerr = GLib.Error.new_literal(Gst.ResourceError.quark(), "Device disconnected", int(Gst.ResourceError.READ))
    pipe.post_message(Gst.Message.new_error(src, gerr, "test injection"))
    for _ in range(50):
        if errors:
            break
        await asyncio.sleep(0.01)
    assert errors and errors[0][1] == ["e1"] and "disconnected" in errors[0][0].lower()
    assert not cap.ok and not cap.sessions
    await cap.drain()
    assert pipe.get_state(Gst.SECOND)[1] == Gst.State.NULL        # broken pipeline parked in NULL
    # next arm rebuilds the pipeline and audio flows again
    cap.arm("e2")
    col = Collector()
    cap.begin("e2", col)
    await asyncio.sleep(0.2)
    stats = cap.stop("e2")
    assert cap._src.pipeline is not pipe
    assert stats.audio_ms > 100 and cap.ok
    await cap.close()


async def test_gst_start_failure_is_reported_on_arm(tmp_path):
    errors = []
    bad = ("filesrc location=/nonexistent/murmur.raw ! rawaudioparse format=pcm pcm-format=s16le "
           f"sample-rate={RATE} num-channels=1 ! appsink name=sink emit-signals=true")
    cap = AudioCapture(AudioConfig(), pipeline_desc=bad, on_error=lambda m, s: errors.append((m, s)))
    await cap.start(prime=False)
    cap.arm("f1")
    for _ in range(100):
        if errors:
            break
        await asyncio.sleep(0.01)
    assert errors and errors[0][1] == ["f1"]
    assert not cap.sessions
    await cap.close()


# ------------------------------------------------------------------------------ the real microphone (opt-in)
@pytest.mark.realmic
@pytest.mark.skipif(os.environ.get("MURMUR_TEST_REAL_MIC") != "1", reason="set MURMUR_TEST_REAL_MIC=1")
async def test_real_mic_smoke():
    """Opens the default PipeWire source for < 1 s (GNOME's mic icon flashes). Nothing is stored."""
    cap = AudioCapture(AudioConfig())
    await cap.start(prime=True)
    assert cap.ok, cap.last_error
    assert cap.prime_ms is not None and cap.prime_ms < 1500
    levels, live = [], []
    t0 = time.monotonic()
    cap.arm("real", on_live=lambda: live.append((time.monotonic() - t0) * 1000), on_level=lambda r, p: levels.append(r))
    await asyncio.sleep(0.3)
    col = Collector()
    cap.begin("real", col)
    await asyncio.sleep(0.3)
    stats = cap.stop("real")
    await cap.drain()
    await cap.close()
    print(f"\nreal mic: prime {cap.prime_ms:.0f} ms, Live after {live[0]:.1f} ms, "
          f"audio {stats.audio_ms} ms, {stats.buffers} buffers, {len(levels)} levels, "
          f"max rms level {max(levels):.2f}")
    assert live and live[0] < 300
    assert 500 <= stats.audio_ms <= 700
    assert levels and max(levels) > 0.0


async def test_default_source_info_is_read_only_and_tolerant():
    info = await default_source_info()
    assert isinstance(info, dict)
    if info:
        assert "description" in info


async def test_gst_error_recovers_in_background(tmp_path, monkeypatch):
    """A capture error leaves the source broken; it is rebuilt in the background (status ready again,
    without an Arm) and parked in NULL. (A parked pipeline holds no PipeWire connection, so an idle
    PipeWire restart cannot break it at all: see test_gst_stuck_start_is_abandoned_and_restarted.)"""
    Gst = __import__("murmur.audio", fromlist=["_gst"])._gst()
    from gi.repository import GLib
    import murmur.audio as A
    monkeypatch.setattr(A, "RECOVER_S", 0.1)
    recovered, errors = [], []
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC, on_error=lambda m, s: errors.append(s))
    cap.on_recovered = lambda: recovered.append(1)
    await cap.start(prime=False)
    cap.arm("x")
    await asyncio.sleep(0.15)
    pipe = cap._src.pipeline
    gerr = GLib.Error.new_literal(Gst.ResourceError.quark(), "PipeWire went away", int(Gst.ResourceError.READ))
    pipe.post_message(Gst.Message.new_error(pipe, gerr, "test"))
    for _ in range(100):
        if recovered:
            break
        await asyncio.sleep(0.01)
    assert errors == [["x"]]
    assert recovered and cap.ok and cap._src.pipeline is not pipe and not cap._src.broken
    await cap.drain()
    assert cap._src.pipeline.get_state(Gst.SECOND)[1] == Gst.State.NULL    # parked, no connection
    await cap.close()


async def test_gst_recovery_retries_until_the_source_is_back(monkeypatch):
    """DR-12: the background rebuild is retried with backoff, not just once 2 s after the error."""
    Gst = __import__("murmur.audio", fromlist=["_gst"])._gst()
    from gi.repository import GLib
    import murmur.audio as A
    monkeypatch.setattr(A, "RECOVER_S", 0.05)
    monkeypatch.setattr(A, "RECOVER_MAX_S", 0.2)
    real_build = A._MicSource._build
    state = {"down_until": 0.0, "builds": 0}

    def flaky_build(self):
        state["builds"] += 1
        if time.monotonic() < state["down_until"]:
            raise MicError("cannot connect to PipeWire")          # PipeWire still restarting
        return real_build(self)

    monkeypatch.setattr(A._MicSource, "_build", flaky_build)
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC, on_error=lambda m, s: None)
    await cap.start(prime=False)
    cap.arm("x")
    await asyncio.sleep(0.15)
    pipe = cap._src.pipeline
    state["down_until"] = time.monotonic() + 0.8
    gerr = GLib.Error.new_literal(Gst.ResourceError.quark(), "PipeWire went away", int(Gst.ResourceError.READ))
    pipe.post_message(Gst.Message.new_error(pipe, gerr, "test"))
    t0 = time.monotonic()
    while time.monotonic() - t0 < 4 and not (cap.ok and not cap._src.broken):
        await asyncio.sleep(0.02)
    assert cap.ok and not cap._src.broken, state
    assert state["builds"] >= 4                       # failed attempts while down, then the good one
    assert time.monotonic() - t0 < 2.0
    await cap.close()


class _StuckFirstSource:
    """Patches _MicSource._apply: the first source instance blocks its worker thread on PLAYING for
    `block_s` (like pipewiresrc on a dead PipeWire connection: a 30 s start timeout)."""

    def __init__(self, monkeypatch, block_s: float):
        import murmur.audio as A
        self.first = None
        self.block_s = block_s
        real = A._MicSource._apply
        outer = self

        def apply(src, playing):
            if outer.first is None:
                outer.first = src
            if playing and src is outer.first:
                time.sleep(outer.block_s)
            return real(src, playing)

        monkeypatch.setattr(A._MicSource, "_apply", apply)


async def test_gst_stuck_start_is_abandoned_and_restarted(monkeypatch):
    """DR-2: a start that delivers nothing (stale PipeWire connection, 30 s pipewiresrc timeout) is
    abandoned after FIRST_BUFFER_S; a fresh pipeline on a NEW worker thread captures the audio, and
    later requests never queue behind the stuck thread."""
    import murmur.audio as A
    monkeypatch.setattr(A, "FIRST_BUFFER_S", 0.3)
    stuck = _StuckFirstSource(monkeypatch, block_s=3.0)
    errors = []
    cap = AudioCapture(AudioConfig(), pipeline_desc=TEST_SRC, on_error=lambda m, s: errors.append((m, s)))
    await cap.start(prime=False)
    t0 = time.monotonic()
    live = []
    cap.arm("s1", on_live=lambda: live.append(time.monotonic() - t0))
    col = Collector()
    cap.begin("s1", col)
    while not live and time.monotonic() - t0 < 2.5:
        await asyncio.sleep(0.01)
    assert live and live[0] < 1.0, live                 # not 3 s (the stuck thread) and not 30 s
    assert cap._src is not stuck.first and stuck.first.abandoned
    await asyncio.sleep(0.2)
    stats = cap.stop("s1")
    assert stats.audio_ms >= 100 and not errors
    t1 = time.monotonic()                               # the old thread is still blocked: a new Arm
    cap.arm("s2")                                       # must not queue behind it
    await cap.drain()
    assert time.monotonic() - t1 < 0.5
    cap.cancel("s2")
    await cap.close()


async def test_gst_source_that_never_delivers_fails_fast(monkeypatch):
    """DR-2: a source that never produces audio is reported as a mic error after two short waits
    (FIRST_BUFFER_S each), not after pipewiresrc's 30 s timeout."""
    import murmur.audio as A
    monkeypatch.setattr(A, "FIRST_BUFFER_S", 0.25)
    silent = ("appsrc name=src is-live=true format=time "
              f"caps=audio/x-raw,format=S16LE,rate={RATE},channels=1,layout=interleaved "
              "! appsink name=sink emit-signals=true sync=false max-buffers=0 drop=false")
    errors = []
    cap = AudioCapture(AudioConfig(), pipeline_desc=silent, on_error=lambda m, s: errors.append((m, s)))
    await cap.start(prime=False)
    t0 = time.monotonic()
    cap.arm("s")
    while not errors and time.monotonic() - t0 < 3:
        await asyncio.sleep(0.01)
    assert errors and errors[0][1] == ["s"] and "did not start" in errors[0][0]
    assert 0.4 < time.monotonic() - t0 < 1.5
    assert not cap.sessions and not cap.ok
    await cap.close()
