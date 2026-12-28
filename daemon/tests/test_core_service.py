"""MurmurCore session state machine with fakes (no bus, no mic, no Azure)."""
import asyncio
import json
import math
import os
import stat
import wave

import pytest

from fakes import FakePolisher, FakeSttEngine, FakeSttError, FakeTokens
from fakes.core import make_rig
from murmur import service as service_mod
from murmur.audio import CHUNK_BYTES, AudioCapture, MicError, decode_file
from murmur.auth import AuthError
from murmur.config import AudioConfig
from murmur.service import META_TYPES, STATUS_TYPES

BPMS = 48          # bytes per ms of 24 kHz S16 mono


def speak(rig, ms, sid=None, step=40):
    for _ in range(ms // step):
        rig.audio.push(step, sid=sid)


async def started(rig):
    await rig.core.start()
    assert await rig.core.wait_started(3)
    return rig


async def run_dictation(rig, sid, ms=1000, mode="dictate", ctx=None, extra=None, held_ms=280):
    rig.core.arm(sid, mode, ctx if ctx is not None else
                 {"app_id": "org.gnome.TextEditor.desktop", "polish": "smart", "is_terminal": False})
    speak(rig, held_ms, sid)
    rig.core.begin(sid)
    speak(rig, ms - held_ms, sid)
    rig.core.finish(sid, extra or {})
    return await rig.rec.wait_outcome(sid)


async def no_outcome(rig, sid, wait=0.2):
    await asyncio.sleep(wait)
    return rig.rec.outcomes(sid) == []


# ------------------------------------------------------------------------------ happy paths
async def test_dictate_happy_path(tmp_path):
    rig = await started(make_rig(tmp_path))
    kind, args = await run_dictation(rig, "100-1", ms=1000)
    assert kind == "Result"
    sid, text, meta = args
    assert text == "Hello world."
    assert set(meta) == set(META_TYPES)
    assert meta["kind"] == "insert" and meta["mode"] == "dictate" and meta["raw"] == "hello world"
    assert meta["polished"] is True and meta["stt_model"] == "fake-stt" and meta["llm_model"] == "fake-llm"
    assert meta["audio_ms"] == 1000
    assert 0 <= meta["stt_final_ms"] <= meta["total_ms"] < 2000
    assert meta["llm_ms"] >= 5
    # audio reached the utterance completely, in 40 ms chunks (pre-roll first)
    utt = rig.stt.utterances["100-1"]
    assert len(utt.fed) == 1000 * BPMS
    assert utt.events[:2] == ["begin", "finish"]
    # signal order: Live first, Result last, Partial in between, no Level after Finish
    kinds = rig.rec.kinds("100-1")
    assert kinds[0] == "Live" and kinds[-1] == "Result"
    assert "Partial" in kinds and "Level" in kinds
    assert kinds.index("Partial") < kinds.index("Result")
    assert rig.audio.transitions == ["PLAYING", "READY"]
    # polisher got the contract arguments
    call = rig.polisher.calls[0]
    assert call["mode"] == "dictate" and call["selection"] is None and call["polish_mode"] == "smart"
    assert call["context"]["app_id"] == "org.gnome.TextEditor.desktop"
    # history (0600, contract keys via GetHistory)
    hist = json.loads(rig.core.get_history(10))
    assert len(hist) == 1 and set(hist[0]) == {"ts", "mode", "app", "raw", "text", "total_ms"}
    assert hist[0]["text"] == "Hello world." and hist[0]["app"] == "org.gnome.TextEditor.desktop"
    assert stat.S_IMODE(os.stat(rig.history.path).st_mode) == 0o600
    assert rig.core.get_status()["last_total_ms"] == round(meta["total_ms"])
    await rig.core.close()


async def test_level_and_live_only_while_capturing(tmp_path):
    rig = await started(make_rig(tmp_path))
    await run_dictation(rig, "1-1", ms=400)
    n_levels = len(rig.rec.of("Level", "1-1"))
    assert n_levels == 10          # one per pushed buffer while armed/recording
    rig.audio.push(40)              # capture is stopped: nothing more for this session
    assert len(rig.rec.of("Level", "1-1")) == n_levels
    assert len(rig.rec.of("Live", "1-1")) == 1
    await rig.core.close()


@pytest.mark.parametrize("selection,expect_mode,expect_sel", [
    ("The quick brown fox", "command", "The quick brown fox"),
    ("", "write", None),
    (None, "write", None),
])
async def test_command_modes(tmp_path, selection, expect_mode, expect_sel):
    rig = await started(make_rig(tmp_path))
    rig.stt.text = "make this formal"
    extra = {} if selection is None else {"selection": selection}
    kind, (sid, text, meta) = await run_dictation(rig, "c-1", mode="command", extra=extra)
    assert kind == "Result" and meta["mode"] == expect_mode
    assert rig.polisher.calls[0]["mode"] == expect_mode
    assert rig.polisher.calls[0]["selection"] == expect_sel
    await rig.core.close()


async def test_command_answer_kind_passes_through(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.stt.text = "what is this about?"
    kind, (_, text, meta) = await run_dictation(rig, "a-1", mode="command", extra={"selection": "x"})
    assert meta["kind"] == "answer" and text
    assert json.loads(rig.core.get_history(1))[0]["mode"] == "command"
    await rig.core.close()


@pytest.mark.parametrize("value,expected", [("off", "off"), ("always", "always"), ("bogus", "smart"), (None, "smart")])
async def test_polish_mode_from_context(tmp_path, value, expected):
    rig = await started(make_rig(tmp_path))
    ctx = {"app_id": "x"} if value is None else {"app_id": "x", "polish": value}
    await run_dictation(rig, "p-1", ctx=ctx)
    assert rig.polisher.calls[0]["polish_mode"] == expected
    await rig.core.close()


async def test_finish_without_begin_uses_held_audio(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("f-1", "dictate", {})
    speak(rig, 600)
    rig.core.finish("f-1", {})
    kind, (_, _, meta) = await rig.rec.wait_outcome("f-1")
    assert kind == "Result" and meta["audio_ms"] == 600
    assert len(rig.stt.utterances["f-1"].fed) == 600 * BPMS
    await rig.core.close()


# ------------------------------------------------------------------------------ cancel
async def test_cancel_while_armed(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("x-1", "dictate", {})
    speak(rig, 120)
    rig.core.cancel("x-1")
    assert await no_outcome(rig, "x-1")
    assert rig.audio.transitions == ["PLAYING", "READY"]
    assert "x-1" not in rig.stt.utterances
    assert rig.core.session_state("x-1") == "cancelled"
    await rig.core.close()


async def test_cancel_while_recording(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("x-2", "dictate", {})
    speak(rig, 300)
    rig.core.begin("x-2")
    speak(rig, 300)
    rig.core.cancel("x-2")
    assert await no_outcome(rig, "x-2")
    assert rig.stt.utterances["x-2"].cancelled
    assert not rig.audio.playing
    assert rig.polisher.calls == []
    await rig.core.close()


async def test_cancel_while_finishing_emits_nothing(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_delay=0.5)))
    rig.core.arm("x-3", "dictate", {})
    rig.core.begin("x-3")
    speak(rig, 600)
    rig.core.finish("x-3", {})
    await asyncio.sleep(0.05)
    rig.core.cancel("x-3")
    assert await no_outcome(rig, "x-3", 0.8)
    assert rig.stt.utterances["x-3"].cancelled
    assert rig.polisher.calls == []
    await rig.core.close()


async def test_cancel_after_result_and_late_calls_are_ignored(tmp_path):
    rig = await started(make_rig(tmp_path))
    await run_dictation(rig, "l-1")
    rig.core.cancel("l-1")
    rig.core.finish("l-1", {})
    rig.core.begin("l-1")
    rig.core.arm("l-1", "dictate", {})       # duplicate id: ignored
    await asyncio.sleep(0.1)
    assert len(rig.rec.outcomes("l-1")) == 1
    assert rig.audio.armed_total == 1
    await rig.core.close()


async def test_unknown_session_calls_do_nothing(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.begin("nope")
    rig.core.finish("nope", {})
    rig.core.cancel("nope")
    rig.core.pasted("nope", True, 5)
    await asyncio.sleep(0.05)
    assert rig.rec.outcomes("nope") == []
    await rig.core.close()


async def test_finish_twice_gives_one_result(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("t-1", "dictate", {})
    rig.core.begin("t-1")
    speak(rig, 400)
    rig.core.finish("t-1", {})
    rig.core.finish("t-1", {})
    await rig.rec.wait_outcome("t-1")
    await asyncio.sleep(0.1)
    assert len(rig.rec.outcomes("t-1")) == 1
    await rig.core.close()


# ------------------------------------------------------------------------------ overlap
async def test_overlap_arm_while_previous_is_finishing(tmp_path):
    rig = await started(make_rig(tmp_path, polisher=FakePolisher(delay=0.3)))
    rig.stt.texts = {"A": "first one", "B": "second one"}
    rig.core.arm("A", "dictate", {})
    rig.core.begin("A")
    speak(rig, 600)
    rig.core.finish("A", {})
    # A is now finishing (polish takes 300 ms): a new hold starts
    rig.core.arm("B", "dictate", {})
    rig.core.begin("B")
    speak(rig, 400)
    rig.core.finish("B", {})
    ka, a = await rig.rec.wait_outcome("A")
    kb, b = await rig.rec.wait_outcome("B")
    assert (ka, kb) == ("Result", "Result")
    assert a[1] == "First one." and b[1] == "Second one."
    # no crosstalk: each utterance got exactly its own audio
    assert len(rig.stt.utterances["A"].fed) == 600 * BPMS
    assert len(rig.stt.utterances["B"].fed) == 400 * BPMS
    order = [args[0] for _, k, args in rig.rec.events if k == "Result"]
    assert order == ["A", "B"]
    await rig.core.close()


async def test_newer_arm_supersedes_orphaned_armed_session(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("old", "dictate", {})
    speak(rig, 100)
    rig.core.arm("new", "dictate", {})
    kind, args = await rig.rec.wait_outcome("old")
    assert kind == "Error" and args[1] == "busy"
    rig.core.begin("new")
    speak(rig, 400)
    rig.core.finish("new", {})
    assert (await rig.rec.wait_outcome("new"))[0] == "Result"
    await rig.core.close()


async def test_newer_arm_finishes_orphaned_recording(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("old", "dictate", {"app_id": "a"})
    rig.core.begin("old")
    speak(rig, 520)
    rig.core.arm("new", "dictate", {})
    kind, args = await rig.rec.wait_outcome("old")
    assert kind == "Result" and args[2]["audio_ms"] == 520
    entry = rig.history.recent(1)[0]
    assert entry["session"] == "old" and entry["interrupted"] == "superseded"
    rig.core.finish("old", {})                   # late client Finish: ignored
    rig.core.begin("new")
    speak(rig, 300)
    rig.core.finish("new", {})
    assert (await rig.rec.wait_outcome("new"))[0] == "Result"
    assert len(rig.rec.outcomes("old")) == 1
    await rig.core.close()


async def test_busy_when_too_many_in_flight(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_delay=0.5), max_sessions=2))
    for sid in ("b1", "b2"):
        rig.core.arm(sid, "dictate", {})
        rig.core.begin(sid)
        speak(rig, 200, sid)
        rig.core.finish(sid, {})
    rig.core.arm("b3", "dictate", {})
    kind, args = await rig.rec.wait_outcome("b3")
    assert kind == "Error" and args[1] == "busy"
    assert (await rig.rec.wait_outcome("b1"))[0] == "Result"
    assert (await rig.rec.wait_outcome("b2"))[0] == "Result"
    await rig.core.close()


# ------------------------------------------------------------------------------ timeouts / caps
async def test_finish_watchdog(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_delay=5.0), finish_timeout_s=0.3))
    rig.core.arm("w-1", "dictate", {})
    rig.core.begin("w-1")
    speak(rig, 400)
    t0 = asyncio.get_running_loop().time()
    rig.core.finish("w-1", {})
    kind, args = await rig.rec.wait_outcome("w-1")
    dt = asyncio.get_running_loop().time() - t0
    assert kind == "Error" and args[1] == "timeout" and 0.25 < dt < 0.6
    await asyncio.sleep(0.1)
    assert rig.stt.utterances["w-1"].cancelled
    assert len(rig.rec.outcomes("w-1")) == 1
    await rig.core.close()


async def test_watchdog_covers_slow_polish(tmp_path):
    rig = await started(make_rig(tmp_path, polisher=FakePolisher(delay=3.0), finish_timeout_s=0.3))
    kind, args = await run_dictation(rig, "w-2", ms=400)
    assert kind == "Error" and args[1] == "timeout"
    await rig.core.close()


async def test_armed_timeout_releases_mic(tmp_path):
    rig = await started(make_rig(tmp_path, armed_timeout_s=0.2))
    rig.core.arm("z-1", "dictate", {})
    speak(rig, 80)
    kind, args = await rig.rec.wait_outcome("z-1", timeout=2)
    assert kind == "Error" and args[1] == "timeout"
    assert not rig.audio.playing
    await rig.core.close()


async def test_max_session_length_auto_finishes(tmp_path, monkeypatch):
    monkeypatch.setattr(service_mod, "MAX_SESSION_GRACE_S", 0.0)
    rig = await started(make_rig(tmp_path, max_session_s=0.3))
    rig.core.arm("m-1", "dictate", {})
    rig.core.begin("m-1")
    speak(rig, 400)
    kind, args = await rig.rec.wait_outcome("m-1", timeout=2)
    assert kind == "Result" and args[2]["audio_ms"] == 400
    rig.core.finish("m-1", {})
    await asyncio.sleep(0.05)
    assert len(rig.rec.outcomes("m-1")) == 1
    assert rig.history.recent(1)[0]["interrupted"] == "max_length"
    await rig.core.close()


# ------------------------------------------------------------------------------ errors
@pytest.mark.parametrize("err,code", [
    (FakeSttError("network", "socket closed"), "network"),
    (FakeSttError("auth", "401"), "auth"),
    (FakeSttError("stt", "bad audio"), "stt"),
    (FakeSttError("timeout", "no final"), "timeout"),
    (AuthError("Run az login"), "auth"),
    (RuntimeError("weird"), "stt"),
    (ConnectionResetError("reset"), "network"),
])
async def test_stt_errors_map_to_codes(tmp_path, err, code):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_error=err)))
    kind, args = await run_dictation(rig, "e-1", ms=400)
    assert kind == "Error" and args[1] == code, args
    assert rig.polisher.calls == []
    assert len(rig.history) == 0
    await rig.core.close()


async def test_polisher_crash_is_polish_error(tmp_path):
    rig = await started(make_rig(tmp_path, polisher=FakePolisher(error=ValueError("boom"))))
    kind, args = await run_dictation(rig, "e-2", ms=400)
    assert kind == "Error" and args[1] == "polish"
    await rig.core.close()


async def test_error_message_never_contains_tokens(tmp_path):
    jwt = "eyJ" + "a" * 30 + "." + "b" * 30 + "." + "c" * 20
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(
        finish_error=FakeSttError("auth", f"401 for Bearer {jwt}"))))
    kind, args = await run_dictation(rig, "e-3", ms=400)
    assert kind == "Error" and jwt not in args[2] and "eyJ" not in args[2]
    await rig.core.close()


async def test_begin_failure_reported_only_at_finish(tmp_path):
    err = FakeSttError("network", "cannot connect")
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(begin_error=err, finish_error=err)))
    rig.core.arm("e-4", "dictate", {})
    rig.core.begin("e-4")
    speak(rig, 400)
    await asyncio.sleep(0.05)
    assert rig.rec.outcomes("e-4") == []           # user is still holding: no error yet
    rig.core.finish("e-4", {})
    kind, args = await rig.rec.wait_outcome("e-4")
    assert kind == "Error" and args[1] == "network"
    await rig.core.close()


async def test_begin_failure_recovered_by_finish(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(begin_error=FakeSttError("network"))))
    kind, _ = await run_dictation(rig, "e-5", ms=400)
    assert kind == "Result"
    await rig.core.close()


async def test_mic_error_mid_recording(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("mic-1", "dictate", {})
    rig.core.begin("mic-1")
    speak(rig, 200)
    rig.audio.fail("device disconnected")
    kind, args = await rig.rec.wait_outcome("mic-1")
    assert kind == "Error" and args[1] == "mic" and "disconnected" in args[2]
    rig.core.finish("mic-1", {})
    await asyncio.sleep(0.05)
    assert len(rig.rec.outcomes("mic-1")) == 1
    assert rig.stt.utterances["mic-1"].cancelled
    assert rig.core.get_status()["ready"] is False
    # the next session works once the source delivers again
    rig.audio.ok = True
    kind, _ = await run_dictation(rig, "mic-2", ms=400)
    assert kind == "Result"
    await rig.core.close()


async def test_mic_error_at_arm(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.audio.arm_error = MicError("no microphone")
    rig.core.arm("mic-3", "dictate", {})
    kind, args = await rig.rec.wait_outcome("mic-3")
    assert kind == "Error" and args[1] == "mic"
    await rig.core.close()


async def test_no_audio_at_all_is_mic_error(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("mic-4", "dictate", {})
    rig.core.begin("mic-4")
    rig.core.finish("mic-4", {})
    kind, args = await rig.rec.wait_outcome("mic-4")
    assert kind == "Error" and args[1] == "mic" and "No audio" in args[2]
    await rig.core.close()


async def test_unknown_mode_is_internal_error(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("u-1", "shout", {})
    kind, args = await rig.rec.wait_outcome("u-1")
    assert kind == "Error" and args[1] == "internal"
    assert rig.audio.armed_total == 0
    await rig.core.close()


# ------------------------------------------------------------------------------ empty results
async def test_empty_transcript_is_empty_result_without_llm(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(text="  ")))
    kind, (_, text, meta) = await run_dictation(rig, "n-1", ms=400)
    assert kind == "Result" and text == "" and meta["kind"] == "empty"
    assert meta["llm_ms"] == 0 and meta["polished"] is False and meta["llm_model"] == ""
    assert rig.polisher.calls == [] and len(rig.history) == 0
    await rig.core.close()


async def test_too_short_audio_gives_empty(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("n-2", "dictate", {})
    speak(rig, 40)
    rig.core.begin("n-2")
    speak(rig, 40)
    rig.core.finish("n-2", {})
    kind, (_, text, meta) = await rig.rec.wait_outcome("n-2")
    assert kind == "Result" and meta["kind"] == "empty" and text == ""
    await rig.core.close()


async def test_polisher_empty_kind_forces_empty_text(tmp_path):
    rig = await started(make_rig(tmp_path, polisher=FakePolisher(kind="empty")))
    kind, (_, text, meta) = await run_dictation(rig, "n-3", ms=400)
    assert text == "" and meta["kind"] == "empty" and len(rig.history) == 0
    await rig.core.close()


# ------------------------------------------------------------------------------ status / misc
async def test_status_keys_types_and_changes(tmp_path):
    rig = await started(make_rig(tmp_path, remap=True))
    st = rig.core.get_status()
    assert set(st) == set(STATUS_TYPES)
    assert st["ready"] is True and st["auth"] == "ok" and st["warm"] is True
    assert st["mic"] == "Fake Mic" and st["remap_installed"] is True
    assert st["stt_model"] == "MAI-Transcribe-2-Streaming" and st["llm_model"] == "gpt-5.6-luna"
    assert st["region"] == "southindia"
    n0 = len(rig.rec.of("StatusChanged"))
    rig.tokens.set("expired", "Run az login")
    changed = rig.rec.of("StatusChanged")[-1][0]
    assert len(rig.rec.of("StatusChanged")) == n0 + 1
    assert changed["auth"] == "expired" and changed["auth_message"] == "Run az login" and changed["ready"] is False
    rig.tokens.set("expired", "Run az login")       # unchanged: no new signal
    assert len(rig.rec.of("StatusChanged")) == n0 + 1
    await rig.core.close()


async def test_startup_primes_and_starts_backends(tmp_path):
    rig = await started(make_rig(tmp_path))
    assert rig.tokens.primed == 1 and rig.tokens.refreshing
    assert rig.stt.started == 1 and rig.polisher.started and rig.audio.started and rig.audio.primed
    await rig.core.close()
    assert rig.stt.closed and rig.polisher.closed and rig.audio.closed and rig.tokens.closed


async def test_backend_start_is_retried(tmp_path, monkeypatch):
    rig = make_rig(tmp_path, stt=FakeSttEngine(start_error=FakeSttError("network", "down")))
    orig_sleep = asyncio.sleep
    monkeypatch.setattr(service_mod.asyncio, "sleep", lambda d, *a: orig_sleep(min(d, 0.01), *a))
    await rig.core.start()
    assert await rig.core.wait_started(3)
    assert rig.stt.started == 2 and rig.stt.warm
    await rig.core.close()


async def test_auth_failure_at_startup_is_not_fatal(tmp_path):
    rig = await started(make_rig(tmp_path, tokens=FakeTokens(status="expired", message="Run az login",
                                                               fail_prime=True)))
    st = rig.core.get_status()
    assert st["auth"] == "expired" and st["ready"] is False
    assert rig.stt.started == 1
    await rig.core.close()


async def test_pasted_updates_history(tmp_path):
    rig = await started(make_rig(tmp_path))
    await run_dictation(rig, "h-1")
    rig.core.pasted("h-1", True, 37)
    entry = rig.history.recent(1)[0]
    assert entry["pasted"] is True and entry["paste_ms"] == 37
    on_disk = [json.loads(l) for l in open(rig.history.path)]
    assert on_disk[-1]["paste_ms"] == 37
    await rig.core.close()


async def test_close_fails_inflight_sessions(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_delay=2.0)))
    rig.core.arm("c-1", "dictate", {})
    rig.core.begin("c-1")
    speak(rig, 200)
    rig.core.arm("c-2", "dictate", {})   # supersedes c-1 (finished) ... then close everything
    await asyncio.sleep(0.02)
    await rig.core.close()
    for sid in ("c-1", "c-2"):
        outs = rig.rec.outcomes(sid)
        assert len(outs) == 1, (sid, outs)
    assert rig.rec.outcomes("c-2")[0][1][1] == "internal"
    rig.core.arm("c-3", "dictate", {})
    assert rig.rec.outcomes("c-3")[0][1][1] == "internal"


async def test_partials_are_forwarded_and_stop_after_cancel(tmp_path):
    rig = await started(make_rig(tmp_path))
    rig.core.arm("pp", "dictate", {})
    rig.core.begin("pp")
    speak(rig, 600)
    n = len(rig.rec.of("Partial", "pp"))
    assert n >= 2
    utt = rig.stt.utterances["pp"]
    rig.core.cancel("pp")
    utt.on_partial("late partial")
    assert len(rig.rec.of("Partial", "pp")) == n
    await rig.core.close()


# ------------------------------------------------------------------------------ with the real AudioCapture
def _tone_wav(path, seconds=1.2, rate=16000):
    n = int(seconds * rate)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"".join(int(8000 * math.sin(2 * math.pi * 300 * i / rate)).to_bytes(2, "little", signed=True)
                               for i in range(n)))


async def test_core_with_real_file_capture(tmp_path):
    wav = tmp_path / "tone.wav"
    _tone_wav(wav, 1.2, 16000)        # resampled to 24 kHz by the file source
    audio = AudioCapture(AudioConfig(source=f"file:{wav}"))
    eos = asyncio.Event()
    audio.on_eos = eos.set
    rig = await started(make_rig(tmp_path, audio=audio))
    rig.core.arm("r-1", "dictate", {})
    await asyncio.sleep(0.3)
    rig.core.begin("r-1")
    await asyncio.wait_for(eos.wait(), 5)
    rig.core.finish("r-1", {})
    kind, (_, text, meta) = await rig.rec.wait_outcome("r-1")
    assert kind == "Result"
    fed = rig.stt.utterances["r-1"].fed
    pcm = decode_file(str(wav))                    # 16 kHz file resampled to 24 kHz
    assert abs(len(pcm) - 1200 * BPMS) <= 4
    assert bytes(fed) == pcm                       # every sample of the file, in order, nothing more
    assert abs(meta["audio_ms"] - 1200) <= 1
    feeds = rig.stt.utterances["r-1"].feeds
    assert feeds == math.ceil(len(fed) / CHUNK_BYTES)
    levels = rig.rec.of("Level", "r-1")
    assert 40 <= len(levels) <= 50                 # ~40 Hz over 1.2 s
    assert max(l[1] for l in levels) > 0.7         # -12 dBFS tone -> ~0.75
    assert len(rig.rec.of("Live", "r-1")) == 1
    await rig.core.close()


# ------------------------------------------------------------------------------ backend hooks
async def test_arm_warms_backends(tmp_path):
    rig = await started(make_rig(tmp_path))
    warmed = rig.polisher.warmed
    rig.core.arm("wb", "dictate", {})
    await asyncio.sleep(0.02)
    assert rig.polisher.warmed == warmed + 1 and rig.stt.ensure_calls == 1
    rig.core.cancel("wb")
    await rig.core.close()


async def test_stt_listener_triggers_status_changed(tmp_path):
    rig = await started(make_rig(tmp_path))
    n = len(rig.rec.of("StatusChanged"))
    rig.stt.set_warm(False)
    assert len(rig.rec.of("StatusChanged")) == n + 1
    assert rig.rec.of("StatusChanged")[-1][0]["warm"] is False
    await rig.core.close()


@pytest.mark.parametrize("reason,code", [("content_filter", "polish"), ("error", "polish"), ("timeout", "timeout")])
async def test_failed_command_becomes_error(tmp_path, reason, code):
    msg = {"content_filter": "Request blocked by the content filter", "error": "AI request failed",
           "timeout": "The AI took too long"}[reason]
    rig = await started(make_rig(tmp_path, polisher=FakePolisher(fail_reason=reason, fail_message=msg)))
    kind, args = await run_dictation(rig, "cf-1", mode="command", extra={"selection": "abc"})
    assert kind == "Error" and args[1] == code and args[2] == msg
    await rig.core.close()


async def test_backend_timeout_is_not_reported_as_watchdog(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_error=TimeoutError())))
    kind, args = await run_dictation(rig, "to-1", ms=400)
    assert kind == "Error" and args[1] == "timeout" and "No result within" not in args[2]
    await rig.core.close()


# ------------------------------------------------------------------------------ review fixes
async def test_speculative_polish_is_used_when_the_final_equals_the_release_text(tmp_path):
    """LAT-1: the LLM request starts at release on the release-time text; used when the final matches."""
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(text="hello world", finish_delay=0.2),
                                 polisher=FakePolisher(delay=0.2)))
    rig.stt.release_text = "hello world"
    t0 = asyncio.get_running_loop().time()
    kind, (_, text, meta) = await run_dictation(rig, "sp-1")
    took = asyncio.get_running_loop().time() - t0
    assert kind == "Result" and text == "Hello world." and meta["raw"] == "hello world"
    assert len(rig.polisher.calls) == 1                 # the speculative call was the only one
    assert took < 0.38                                   # STT 0.2 s and LLM 0.2 s overlapped
    await rig.core.close()


async def test_speculative_polish_is_dropped_when_the_final_differs(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(text="hello world again", finish_delay=0.1),
                                 polisher=FakePolisher(delay=0.2)))
    rig.stt.release_text = "hello world"
    kind, (_, text, meta) = await run_dictation(rig, "sp-2")
    assert kind == "Result" and text == "Hello world again." and meta["raw"] == "hello world again"
    assert [c["transcript"] for c in rig.polisher.calls] == ["hello world", "hello world again"]
    await rig.core.close()


@pytest.mark.parametrize("bad,clean", [("nul\x00byte", "nulbyte"), ("emoji half \ud83d here", "emoji half � here"),
                                       ("pair 😀 ok", "pair \U0001f600 ok")])
def test_dbus_safe_strings(bad, clean):
    """DR-5: text D-Bus cannot marshal is cleaned once (no NUL, lone surrogates -> U+FFFD)."""
    assert service_mod.dbus_safe(bad) == clean
    clean.encode("utf-8")


async def test_unsendable_result_becomes_an_error(tmp_path):
    """DR-5: if the Result cannot be sent, the client still gets exactly one outcome (Error)."""
    class Flaky(type(make_rig(tmp_path).rec)):
        def result(self, sid, text, meta):
            raise ValueError("marshal failed")
    rec = Flaky()
    rig = await started(make_rig(tmp_path, emitter=rec))
    rig.core.arm("u-1", "dictate", {})
    rig.core.begin("u-1")
    speak(rig, 400)
    rig.core.finish("u-1", {})
    kind, args = await rec.wait_outcome("u-1")
    assert kind == "Error" and args[1] == "internal"
    await asyncio.sleep(0.05)
    assert len(rec.outcomes("u-1")) == 1 and rig.core.session_state("u-1") == "done"
    await rig.core.close()


async def test_nul_and_surrogates_are_sanitised_before_emit_and_history(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(text="alpha\x00beta \ud83d gamma")))
    kind, (_, text, meta) = await run_dictation(rig, "nul-1")
    assert kind == "Result" and "\x00" not in text and "\x00" not in meta["raw"]
    text.encode("utf-8")
    meta["raw"].encode("utf-8")
    entry = rig.history.recent(1)[0]
    assert "\x00" not in entry["text"] and entry["raw"] == meta["raw"]
    await rig.core.close()


async def test_superseded_command_recording_is_dropped_not_run_as_write(tmp_path):
    """DR-15: without the client's Finish a command has no selection: it must never become a write
    request (and nothing lands in history)."""
    rig = await started(make_rig(tmp_path))
    rig.stt.text = "make this more formal"
    rig.core.arm("cmd", "command", {})
    rig.core.begin("cmd")
    speak(rig, 600, "cmd")
    rig.core.arm("next", "dictate", {})
    kind, args = await rig.rec.wait_outcome("cmd")
    assert kind == "Error" and args[1] == "busy"
    await asyncio.sleep(0.05)
    assert rig.polisher.calls == [] and len(rig.history) == 0
    assert rig.stt.utterances["cmd"].cancelled
    rig.core.cancel("next")
    await rig.core.close()


async def test_max_length_command_recording_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(service_mod, "MAX_SESSION_GRACE_S", 0.0)
    rig = await started(make_rig(tmp_path, max_session_s=0.3))
    rig.core.arm("mc", "command", {})
    rig.core.begin("mc")
    speak(rig, 400)
    kind, args = await rig.rec.wait_outcome("mc", timeout=2)
    assert kind == "Error" and args[1] == "timeout" and rig.polisher.calls == []
    await rig.core.close()


@pytest.mark.parametrize("err,code,message", [
    (FakeSttError("network", "gpt-4o-mini-transcribe: ConnectError"), "network",
     "Can't reach Azure. Check the internet connection"),
    (FakeSttError("timeout", "no final transcript in time"), "timeout", "Azure took too long. Try again"),
    (AuthError("az get-access-token failed: AADSTS700082"), "auth", "Azure sign-in needed. Run az login"),
])
async def test_backend_errors_reach_the_user_as_plain_copy(tmp_path, caplog, err, code, message):
    """E2E-5: no "gpt-4o-mini-transcribe: ConnectError" in the UI; the detail stays in the log."""
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_error=err)))
    kind, args = await run_dictation(rig, "fe-1", ms=400)
    assert kind == "Error" and args[1] == code and args[2] == message
    assert str(err)[:20] in caplog.text
    await rig.core.close()


async def test_long_dictation_lost_by_stt_is_recovered_into_history(tmp_path, monkeypatch):
    """DR-1: an STT failure at the end of a long dictation keeps its audio; a background HTTP
    transcription puts the words into history (the extension shows them in the menu)."""
    monkeypatch.setattr(service_mod, "RECOVER_DELAYS_S", (0.05, 0.05))
    stt = FakeSttEngine(finish_error=FakeSttError("timeout", "no final transcript in time"))
    stt.recover_error = FakeSttError("network", "still offline")
    stt.recover_fail_times = 1                              # first retry fails, the second works
    rig = await started(make_rig(tmp_path, stt=stt))
    kind, args = await run_dictation(rig, "long-1", ms=12000)
    assert kind == "Error" and args[1] == "timeout" and args[2] == service_mod.RECOVERING_MESSAGE
    for _ in range(100):
        if len(rig.history):
            break
        await asyncio.sleep(0.02)
    entry = rig.history.recent(1)[0]
    assert entry["session"] == "long-1" and entry["interrupted"] == "recovered"
    assert entry["raw"] == "recovered transcript" and stt.recover_calls == 2
    assert entry["text"] == "Recovered transcript."           # deterministic cleanup ("off")
    assert rig.polisher.calls[-1]["polish_mode"] == "off"
    await rig.core.close()


async def test_short_dictation_is_not_recovered(tmp_path, monkeypatch):
    monkeypatch.setattr(service_mod, "RECOVER_DELAYS_S", (0.01,))
    stt = FakeSttEngine(finish_error=FakeSttError("network", "x"))
    rig = await started(make_rig(tmp_path, stt=stt))
    kind, args = await run_dictation(rig, "short-1", ms=1000)
    assert kind == "Error" and args[2] != service_mod.RECOVERING_MESSAGE
    await asyncio.sleep(0.1)
    assert stt.recover_calls == 0 and len(rig.history) == 0
    await rig.core.close()


async def test_watchdog_follows_the_stt_budget(tmp_path):
    """The watchdog covers the STT's own (longer, for long dictations) deadline: a final at 0.5 s is
    not cut off by a 0.3 s base watchdog when the utterance says it may take 2 s."""
    stt = FakeSttEngine(finish_delay=0.5)
    stt.finish_budget = 2.0
    rig = await started(make_rig(tmp_path, stt=stt, finish_timeout_s=0.3))
    kind, _ = await run_dictation(rig, "wd-1", ms=400)
    assert kind == "Result"
    await rig.core.close()


async def test_polisher_gets_the_time_left_before_the_extension_gives_up(tmp_path):
    rig = await started(make_rig(tmp_path, stt=FakeSttEngine(finish_delay=0.3)))
    await run_dictation(rig, "bd-1", ms=400)
    b = rig.polisher.calls[0]["budget_s"]
    assert b is not None and service_mod.EXTENSION_TIMEOUT_S - 1.5 < b < service_mod.EXTENSION_TIMEOUT_S - 1.2
    await rig.core.close()


async def test_quality_reaches_the_polisher(tmp_path):
    rig = await started(make_rig(tmp_path))
    await run_dictation(rig, "q-1", ctx={"app_id": "x", "quality": "accurate"})
    assert rig.polisher.calls[0]["context"]["quality"] == "accurate"
    await rig.core.close()


def test_make_backends_gives_stt_the_configured_dictionary(tmp_path):
    """DR-14: the STT fallbacks read polish.dictionary_path like the polisher."""
    from murmur.config import Config as _Config
    from murmur.service import make_backends
    d = tmp_path / "words.txt"
    d.write_text("Zorblax\n", encoding="utf-8")
    cfg = _Config()
    cfg.polish.dictionary_path = str(d)

    class T:
        status = "ok"

        def add_listener(self, cb):
            pass

    async def build():
        stt, pol = make_backends(cfg, T())
        try:
            return stt._dict.get().keywords(), pol.vocabulary
        finally:
            await stt.close()
            await pol.close()
    assert asyncio.run(build()) == (["Zorblax"], ["Zorblax"])


@pytest.mark.parametrize("enabled,context", [(False, {}), (True, {"clean_dictation": False}),
                                              (False, {"clean_dictation": True})])
@pytest.mark.parametrize("auth", ["harbor", "entra"])
async def test_live_typing_bypasses_all_dictation_processing(tmp_path, enabled, context, auth):
    raw = " um,   hello Uh .we  "
    stt = FakeSttEngine(text=raw, model="gpt-live-1.2")
    stt.release_text = raw
    rig = make_rig(tmp_path, stt=stt)
    rig.core.cfg.azure.auth = auth
    rig.core.cfg.stt.live_typing = auth == "entra"
    rig.core.cfg.stt.clean_dictation = enabled
    await started(rig)
    try:
        assert rig.core.get_status()["live_typing"]
        kind, (_, text, meta) = await run_dictation(rig, "live", ctx={"polish": "always", **context})
        assert kind == "Result" and text == meta["raw"] == raw
        assert meta["llm_ms"] == 0 and not meta["llm_model"] and not meta["polished"]
        assert not rig.polisher.calls
        assert json.loads(rig.core.get_history(1))[0]["text"] == raw
    finally:
        await rig.core.close()


@pytest.mark.parametrize("mode,raw,expected", [
    ("dictate", "Um, we could, uh, meet [laughs] tomorrow.", "we could meet tomorrow."),
    ("dictate", "Um, uh, [laughter].", ""),
    ("command", "Um, what does [laughs] mean?", None),
])
async def test_live_filter_at_the_service_boundary(tmp_path, monkeypatch, mode, raw, expected):
    from fakes.backends import FakeUtterance

    stt = FakeSttEngine(text=raw, model="gpt-live-1.2", partial_every_bytes=0)
    stt.harbor = True
    armed = []
    monkeypatch.setattr(FakeUtterance, "prepare", lambda u: armed.append(u.clean_dictation), raising=False)
    rig = make_rig(tmp_path, stt=stt)
    rig.core.cfg.azure.auth = "harbor"
    await started(rig)
    try:
        assert rig.core.get_status()["clean_dictation"]
        rig.core.arm("stream", mode, {})
        assert armed == [mode == "dictate"]
        rig.core.begin("stream")
        speak(rig, 600, "stream")
        for i in range(1, len(raw) + 1):
            stt.utterances["stream"].on_partial(raw[:i])
        rig.core.finish("stream", {"selection": "Original"})
        kind, (_, text, meta) = await rig.rec.wait_outcome("stream")
        assert kind == "Result" and meta["raw"] == raw
        partials = [partial for _, partial in rig.rec.of("Partial", "stream")]
        if mode == "command":
            assert partials[-1] == raw
            assert rig.polisher.calls[0]["mode"] == "command"
            return
        assert text == expected
        assert meta["kind"] == ("insert" if expected else "empty")
        assert not rig.polisher.calls and meta["llm_ms"] == 0
        assert all(expected.startswith(p) and p for p in partials)
        assert len(partials) == len(set(partials))
        if expected:
            assert partials[-1] == expected
            history = json.loads(rig.core.get_history(1))[0]
            assert history["text"] == expected and history["raw"] == raw
        else:
            assert not partials
    finally:
        await rig.core.close()
