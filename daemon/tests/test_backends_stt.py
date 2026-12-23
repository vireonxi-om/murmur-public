"""SttEngine / Utterance against a local fake of the Azure realtime transcription service.

The fake (test_backends_support.FakeRealtimeServer) validates session.update like the real service,
replays event sequences recorded from MAI and gpt-live-transcribe on 2026-11-20, and injects faults.
No network access; runs in a few seconds.
"""
from __future__ import annotations

import asyncio
import json
import threading
import time

import httpx
import pytest

from murmur import stt as stt_mod
from murmur.auth import AuthError
from murmur.config import AzureConfig, SttConfig
from murmur.stt import SttEngine, SttError, SttResult
from test_backends_support import (RECORDED, FakeRealtimeServer, FakeTokens, chunks, feed_paced,
                                   labelled_audio, mock_http_transcription)


@pytest.fixture
async def server():
    async with FakeRealtimeServer() as s:
        yield s


def make_engine(server: FakeRealtimeServer, *, http=None, tokens=None, dictionary_path="/nonexistent/dict.txt",
                **cfg_kw) -> SttEngine:
    cfg = SttConfig(**cfg_kw)
    transport = httpx.MockTransport(http or mock_http_transcription("http text"))
    return SttEngine(cfg, AzureConfig(), tokens or FakeTokens(), dictionary_path=dictionary_path,
                     mai_url=server.url("mai"), live_url=server.url("live"),
                     http_base="https://fake-azure.invalid", http_transport=transport)


def force_fallback(e: SttEngine, seconds: float = 300.0) -> None:
    """Put the engine on gpt-live-transcribe (as after 2 MAI service failures) without the 30 s MAI retry."""
    e._fallback_until = e._next_mai_try = time.monotonic() + seconds


async def dictate(engine: SttEngine, pcm: bytes, *, speed: float = 0.0, partials: list | None = None,
                  sid: str = "s") -> SttResult:
    utt = engine.utterance(sid, on_partial=(partials.append if partials is not None else None))
    await utt.begin()
    await feed_paced(utt, pcm, speed=speed)
    return await utt.finish()


# --------------------------------------------------------------------------------------------- basics
async def test_warm_socket_reused_for_sequential_utterances(server):
    server.labels = {11: "first utterance here", 12: "second one", 13: "and a third"}
    e = make_engine(server)
    await e.start()
    try:
        assert e.warm and e.active_model == "MAI-Transcribe-2-Streaming"
        # session.update exactly as the research configured it (MAI rejects prompt/keywords/delay)
        upd = server.conns[0].session_updates[0]["session"]["audio"]["input"]
        assert upd["format"] == {"type": "audio/pcm", "rate": 24000}
        assert upd["transcription"] == {"model": "MAI-Transcribe-2-Streaming", "language": "en"}
        assert upd["turn_detection"] is None
        texts = []
        for lab in (11, 12, 13):
            r = await dictate(e, labelled_audio(lab, 1200))
            texts.append(r.text)
            assert not r.fallback_used and r.model == "MAI-Transcribe-2-Streaming"
            assert r.audio_ms == 1200 and r.final_ms < 1000
        assert texts == ["first utterance here", "second one", "and a third"]
        assert len(server.conns) == 1                    # one warm socket for everything
        c = server.conns[0]
        assert c.commits == 3 and c.append_bytes == 3 * 1200 * 48
        assert set(c.types) <= {"session.update", "input_audio_buffer.append", "input_audio_buffer.commit"}
    finally:
        await e.close()


async def test_audio_is_sent_in_40ms_chunks_and_buffered_before_begin(server):
    server.labels = {21: "hello there friend"}
    e = make_engine(server)
    await e.start()
    try:
        utt = e.utterance("pre")
        pcm = labelled_audio(21, 1000)
        for c in chunks(pcm)[:10]:                       # pre-roll fed BEFORE begin()
            utt.feed(c)
        await asyncio.sleep(0.05)
        assert server.conns[0].append_bytes == 0         # nothing streamed before Begin
        await utt.begin()
        for c in chunks(pcm)[10:]:
            utt.feed(c)
        r = await utt.finish()
        assert r.text == "hello there friend" and r.audio_ms == 1000
        assert server.conns[0].append_bytes == len(pcm)
        assert server.conns[0].types.count("input_audio_buffer.append") == 25      # 1000 ms / 40 ms
    finally:
        await e.close()


async def test_recorded_mai_replay_partials_and_final(server):
    """Replays the real MAI event sequence for corpus clip 09 (deltas + intermediates)."""
    server.replay = {31: RECORDED["mai_kubernetes"]}
    e = make_engine(server)
    await e.start()
    try:
        partials: list[str] = []
        r = await dictate(e, labelled_audio(31, 5500), partials=partials)
        assert r.text == ("the Kubernetes pods keep crashing. So can you check the logs and restart the "
                          "deployment before the demo?")
        # display = concat(deltas) + latest intermediate (azure-speech-apis.md §4.3)
        assert partials[0] == "The"
        assert "the Kubernetes pods keep crashing. So can you check the logs" in partials
        assert partials[-1] == r.text
        assert len(partials) >= 15
    finally:
        await e.close()


async def test_feed_from_another_thread(server):
    server.labels = {41: "threaded audio works"}
    e = make_engine(server)
    await e.start()
    try:
        utt = e.utterance("thr")
        await utt.begin()
        pcm = labelled_audio(41, 800)

        def worker() -> None:
            for c in chunks(pcm):
                utt.feed(c)
                time.sleep(0.002)

        th = threading.Thread(target=worker)
        th.start()
        await asyncio.to_thread(th.join)
        r = await utt.finish()
        assert r.text == "threaded audio works" and r.audio_ms == 800
    finally:
        await e.close()


async def test_partial_callback_exception_is_harmless(server):
    server.labels = {42: "callbacks may fail"}
    e = make_engine(server)
    await e.start()
    try:
        def bad(_t: str) -> None:
            raise RuntimeError("UI bug")

        utt = e.utterance("cb", on_partial=bad)
        await utt.begin()
        await feed_paced(utt, labelled_audio(42, 1500), speed=0)
        assert (await utt.finish()).text == "callbacks may fail"
    finally:
        await e.close()


# --------------------------------------------------------------------------------------------- short / cancel
async def test_less_than_100ms_is_never_committed(server):
    server.labels = {51: "should not appear", 52: "next one"}
    e = make_engine(server)
    await e.start()
    try:
        r = await dictate(e, labelled_audio(51, 80))
        assert r.text == "" and r.audio_ms == 80
        assert server.conns[0].commits == 0 and server.conns[0].clears == 1
        r0 = await dictate(e, b"")                         # nothing at all
        assert r0.text == "" and r0.audio_ms == 0
        assert (await dictate(e, labelled_audio(52, 600))).text == "next one"
        assert server.conns[0].commits == 1
    finally:
        await e.close()


async def test_cancel_clears_buffer_and_stale_events_are_ignored(server):
    server.labels = {61: "cancelled words must never show", 62: "the real text"}
    server.late_event_after_clear = True
    e = make_engine(server)
    await e.start()
    try:
        utt = e.utterance("c1")
        await utt.begin()
        await feed_paced(utt, labelled_audio(61, 900), speed=0)
        await asyncio.sleep(0.1)
        await utt.cancel()
        assert server.conns[0].clears == 1 and server.conns[0].commits == 0
        assert (await utt.finish()).text == ""               # finish after cancel: empty, no raise
        partials: list[str] = []
        r = await dictate(e, labelled_audio(62, 1200), partials=partials)
        assert r.text == "the real text"
        assert not any("STALE" in p or "cancelled" in p for p in partials)
        assert len(server.conns) == 1
    finally:
        await e.close()


async def test_cancel_before_begin_sends_nothing(server):
    e = make_engine(server)
    await e.start()
    try:
        utt = e.utterance("c0")
        utt.feed(labelled_audio(1, 500))
        await utt.cancel()
        await asyncio.sleep(0.05)
        assert server.conns[0].append_bytes == 0 and server.conns[0].clears == 0
    finally:
        await e.close()


async def test_commit_empty_error_from_server_means_nothing_heard(server):
    server.commit_error["mai"] = "input_audio_buffer_commit_empty"
    server.labels = {71: "x"}
    e = make_engine(server)
    await e.start()
    try:
        r = await dictate(e, labelled_audio(71, 500))
        assert r.text == ""
    finally:
        await e.close()


# --------------------------------------------------------------------------------------------- failures
async def test_socket_killed_mid_utterance_reconnects_and_resends(server):
    server.labels = {81: "every word survives the drop"}
    server.kill_after_ms["mai"] = 600                    # abort TCP after 600 ms of audio
    e = make_engine(server)
    await e.start()
    try:
        pcm = labelled_audio(81, 1500)
        r = await dictate(e, pcm, speed=4.0)
        assert r.text == "every word survives the drop"
        assert not r.fallback_used and r.model == "MAI-Transcribe-2-Streaming"
        mai = server.kinds("mai")
        assert len(mai) == 2
        assert mai[1].append_bytes == len(pcm)           # the whole utterance was resent
        assert e.stats["drops"] == 1 and e.stats["resends"] == 1
        assert not e.in_fallback                         # one failure is not enough to fall back
    finally:
        await e.close()


async def test_missing_final_times_out_then_retries(server, monkeypatch):
    monkeypatch.setattr(stt_mod, "FINAL_TIMEOUT_S", 0.4)
    server.labels = {91: "second attempt wins"}
    server.no_final["mai"] = 1
    e = make_engine(server)
    await e.start()
    try:
        r = await dictate(e, labelled_audio(91, 800))
        assert r.text == "second attempt wins" and not r.fallback_used
        assert len(server.kinds("mai")) == 2 and 400 <= r.final_ms < 2500
    finally:
        await e.close()


async def test_two_mai_failures_switch_to_gpt_live_transcribe_for_5_minutes(server):
    server.labels = {101: "fallback keeps working", 102: "still on the fallback"}
    server.reject["mai"] = 5                             # MAI handshakes fail (HTTP 503)
    server.final_delay_ms["live"] = 150.0
    e = make_engine(server)
    await e.start()                                      # warm connect: MAI failure 1
    try:
        await asyncio.sleep(1.4)                         # backoff retry: MAI failure 2 -> fallback window
        assert e.in_fallback
        for _ in range(40):
            if e.warm:
                break
            await asyncio.sleep(0.05)
        assert e.warm and e.active_model == "gpt-live-transcribe"
        r = await dictate(e, labelled_audio(101, 1200))
        assert r.text == "fallback keeps working"
        assert r.fallback_used and r.model == "gpt-live-transcribe"
        live = server.kinds("live")
        tr = live[0].session_updates[0]["session"]["audio"]["input"]["transcription"]
        assert tr["languages"] == ["en"] and tr["delay"] == "low"
        assert "The speaker always speaks English." in tr["prompt"]
        r2 = await dictate(e, labelled_audio(102, 900))
        assert r2.text == "still on the fallback" and len(server.kinds("live")) == 1    # warm reuse
        # after the window, MAI is tried again
        server.reject["mai"] = 0
        e._fallback_until = time.monotonic() - 1
        e.ensure_warm()
        e._wake.set()
        for _ in range(60):
            if e.active_model == "MAI-Transcribe-2-Streaming":
                break
            await asyncio.sleep(0.05)
        assert e.active_model == "MAI-Transcribe-2-Streaming"
        assert e.stats["fallback_switches"] == 1
    finally:
        await e.close()


async def test_mai_down_during_utterance_falls_back_within_the_utterance(server):
    """No warm socket and MAI rejects twice: the same utterance is transcribed by gpt-live."""
    server.labels = {111: "same utterance via live"}
    server.final_delay_ms["live"] = 150.0
    e = make_engine(server)
    await e.start()
    try:
        await e._conn.close()                            # socket gone (e.g. network blip) ...
        e._conn = None
        server.reject["mai"] = 2                         # ... and MAI refuses the next 2 handshakes
        utt = e.utterance("x")
        await utt.begin()
        await feed_paced(utt, labelled_audio(111, 1000), speed=0)
        r = await utt.finish()
        assert r.text == "same utterance via live" and r.fallback_used
        assert r.model == "gpt-live-transcribe"
        assert server.rejected["mai"] == 2 and e.in_fallback
    finally:
        await e.close()


async def test_live_speculative_final_after_400ms_without_deltas(server):
    """gpt-live-transcribe: completed comes ~0.9 s after commit; the deltas are final after 400 ms quiet."""
    server.replay = {121: RECORDED["live_short_reply"]}
    e = make_engine(server)
    force_fallback(e)                                    # force the fallback backend
    await e.start()
    try:
        assert e.active_model == "gpt-live-transcribe"
        r = await dictate(e, labelled_audio(121, 2600), speed=1.0)  # like a mic: no backlog
        assert r.text == "Sounds good. See you tomorrow."
        assert r.fallback_used and 380 <= r.final_ms < 800        # did not wait the 882 ms
    finally:
        await e.close()


async def test_live_with_big_backlog_races_http(server):
    """A resent / burst backlog on gpt-live (1x real time) would delay its final: HTTP races it."""
    server.replay = {122: RECORDED["live_short_reply"]}
    seen: list = []
    e = make_engine(server, http=mock_http_transcription("Sounds good, see you tomorrow.", delay=0.3, seen=seen))
    force_fallback(e)
    await e.start()
    try:
        r = await dictate(e, labelled_audio(122, 2600), speed=0)   # 2.6 s backlog at once
        assert r.text == "Sounds good, see you tomorrow." and r.model == "gpt-4o-mini-transcribe"
        assert r.fallback_used and len(seen) == 1 and r.final_ms < 800
    finally:
        await e.close()


async def test_realtime_exhausted_uses_http_fallback(server):
    seen: list = []
    server.reject["mai"] = 10
    server.reject["live"] = 10
    e = make_engine(server, http=mock_http_transcription("Text from the HTTP fallback.", seen=seen))
    await e.start()
    try:
        pcm = labelled_audio(131, 1000)
        r = await dictate(e, pcm)
        assert r.text == "Text from the HTTP fallback." and r.fallback_used
        assert r.model == "gpt-4o-mini-transcribe"
        assert len(seen) == 1
        assert "/openai/deployments/gpt-4o-mini-transcribe/audio/transcriptions?api-version=2025-04-01-preview" \
            in seen[0]["url"]
        assert seen[0]["headers"]["authorization"].startswith("Bearer ")
        assert seen[0]["size"] > len(pcm)                 # WAV + multipart
        assert e.stats["http_fallbacks"] == 1
    finally:
        await e.close()


async def test_everything_down_raises_stt_error(server):
    server.reject["mai"] = 10
    server.reject["live"] = 10
    e = make_engine(server, http=mock_http_transcription(status=503))
    await e.start()
    try:
        with pytest.raises(SttError) as ei:
            await dictate(e, labelled_audio(141, 600))
        assert ei.value.code in ("network", "stt")
    finally:
        await e.close()


async def test_auth_error_is_reported_as_auth(server):
    e = make_engine(server, tokens=FakeTokens(fail=AuthError("Run az login")))
    await e.start()                                      # does not raise
    try:
        assert not e.warm
        with pytest.raises(SttError) as ei:
            await dictate(e, labelled_audio(151, 600))
        assert ei.value.code == "auth"
    finally:
        await e.close()


async def test_handshake_401_maps_to_auth(server):
    server.reject["mai"] = 10
    server.reject["live"] = 10
    server.reject_status = 401
    e = make_engine(server, http=mock_http_transcription(status=401))
    await e.start()
    try:
        with pytest.raises(SttError) as ei:
            await dictate(e, labelled_audio(152, 600))
        assert ei.value.code == "auth"
    finally:
        await e.close()


# --------------------------------------------------------------------------------------------- overlap / rotation
async def test_overlapping_sessions_are_serialized_on_the_socket(server):
    server.labels = {161: "older session", 162: "newer session"}
    server.final_delay_ms["mai"] = 250.0
    e = make_engine(server)
    await e.start()
    try:
        a = e.utterance("a")
        await a.begin()
        await feed_paced(a, labelled_audio(161, 800), speed=0)
        fa = asyncio.create_task(a.finish())             # A is finishing ...
        await asyncio.sleep(0.01)
        b = e.utterance("b")                             # ... while B begins (overlap)
        await b.begin()
        await feed_paced(b, labelled_audio(162, 800), speed=0)
        rb = await b.finish()
        ra = await fa
        assert (ra.text, rb.text) == ("older session", "newer session")
        # B's audio reached the server only after A's final
        order = server.order
        a_done = order.index(("completed", order[1][1]))
        b_first = [i for i, (ev, _) in enumerate(order) if ev == "first_append"][1]
        assert b_first > a_done
        assert len(server.conns) == 1
    finally:
        await e.close()


async def test_idle_socket_is_rotated_before_expiry(server, monkeypatch):
    monkeypatch.setattr(stt_mod, "ROTATE_MIN_AGE_S", 0.2)
    monkeypatch.setattr(stt_mod, "IDLE_CHECK_S", 0.1)
    server.expires_in = [200.0]                          # < rotate_before_expiry_s (300 s)
    server.labels = {171: "after rotation"}
    e = make_engine(server)
    await e.start()
    try:
        first = e._conn
        for _ in range(50):
            if e._conn is not first and e._conn is not None:
                break
            await asyncio.sleep(0.05)
        assert e._conn is not first and e._conn.expires_in() > 3000
        assert first.closed.is_set()                     # make-before-break, old one closed
        assert (await dictate(e, labelled_audio(171, 600))).text == "after rotation"
        assert len(server.conns) == 2
    finally:
        await e.close()


async def test_long_dictation_splits_into_segments_before_expiry(server, monkeypatch):
    """A socket that would expire mid-dictation: commit a segment at a quiet chunk, continue on a new one."""
    monkeypatch.setattr(stt_mod, "SEGMENT_SPLIT_S", 30.0)
    monkeypatch.setattr(stt_mod, "SEGMENT_FORCE_S", 25.0)
    monkeypatch.setattr(stt_mod, "MIN_LIFE_FOR_UTTERANCE_S", 1.0)
    server.expires_in = [31.5]                           # passes the acquire check, enters the split window
    server.labels = {181: "first part of a long dictation", 182: "second part"}
    e = make_engine(server)
    await e.start()
    try:
        utt = e.utterance("long")
        await utt.begin()
        seg1 = labelled_audio(181, 2000, quiet_from_ms=1960, quiet_ms=40)   # one quiet 40 ms chunk
        seg2 = labelled_audio(182, 1500)
        await feed_paced(utt, seg1 + seg2, speed=1.0)
        r = await utt.finish()
        assert r.text == "first part of a long dictation second part"
        assert e.stats["segments"] == 1 and len(server.conns) == 2
        assert server.conns[0].commits == 1 and server.conns[1].commits == 1
        assert not r.fallback_used and e._mai_failures == 0
    finally:
        await e.close()


async def test_live_session_update_carries_dictionary_keywords(server, tmp_path):
    d = tmp_path / "dictionary.txt"
    d.write_text("Marian | virion\nPipeWire\nKoramangala\n", encoding="utf-8")
    server.labels = {191: "ok"}
    e = make_engine(server, dictionary_path=str(d))
    force_fallback(e)
    await e.start()
    try:
        tr = server.kinds("live")[0].session_updates[0]["session"]["audio"]["input"]["transcription"]
        assert tr["keywords"] == ["Marian", "PipeWire", "Koramangala"]
        assert tr["prompt"] == "Dictation in Indian English. The speaker always speaks English."
        assert "language" not in tr
    finally:
        await e.close()


async def test_listener_and_close(server):
    e = make_engine(server)
    seen: list[tuple] = []
    e.add_listener(lambda: seen.append((e.warm, e.active_model)))
    await e.start()
    assert seen and seen[-1] == (True, "MAI-Transcribe-2-Streaming")
    await e.close()
    assert not e.warm


def test_result_and_error_shapes():
    r = SttResult("hi", "m", 1, 2, False)
    assert (r.text, r.model, r.final_ms, r.audio_ms, r.fallback_used) == ("hi", "m", 1, 2, False)
    err = SttError("timeout", "slow")
    assert err.code == "timeout" and "slow" in str(err)
    wav = stt_mod.wav_bytes(b"\x00\x00" * 10)
    assert wav[:4] == b"RIFF" and len(wav) == 44 + 20
    assert json.dumps({"ok": True})


# ============================================================================================= review fixes
class _Tokens(FakeTokens):
    """FakeTokens with a TokenProvider-like status + listeners (sign-in comes back)."""

    def __init__(self, fail=None) -> None:
        super().__init__(fail)
        self.status = "error" if fail else "ok"
        self._listeners: list = []

    def add_listener(self, cb) -> None:
        self._listeners.append(cb)

    def login(self) -> None:
        self.fail = None
        self.status = "ok"
        for cb in self._listeners:
            cb()


def _quiet_end(label: int, ms: int) -> bytes:
    return labelled_audio(label, ms, quiet_from_ms=ms - 40, quiet_ms=40)


async def test_long_dictation_commits_segments_on_the_same_socket(server, monkeypatch):
    """DR-1: MAI commits a segment at a quiet chunk once the open segment is long enough, on the
    SAME socket; the texts are joined and the socket stays warm."""
    monkeypatch.setattr(stt_mod, "SEGMENT_MIN_S", 1.2)
    monkeypatch.setattr(stt_mod, "SEGMENT_MAX_S", 3.0)
    server.labels = {201: "alpha part one", 202: "beta part two", 203: "gamma three"}
    e = make_engine(server)
    await e.start()
    try:
        partials: list[str] = []
        pcm = _quiet_end(201, 1480) + _quiet_end(202, 1480) + labelled_audio(203, 1000)
        r = await dictate(e, pcm, speed=4.0, partials=partials)
        assert r.text == "alpha part one beta part two gamma three" and r.model == "MAI-Transcribe-2-Streaming"
        assert len(server.conns) == 1 and server.conns[0].commits == 3 and e.stats["segments"] == 2
        assert any(p.startswith("alpha part one beta") for p in partials)     # earlier segments stay shown
        assert e.warm
    finally:
        await e.close()


async def test_drop_after_segments_resends_only_the_open_segment(server, monkeypatch):
    """DR-1: a socket drop late in a long dictation resends only the open segment, not everything."""
    monkeypatch.setattr(stt_mod, "SEGMENT_MIN_S", 1.2)
    monkeypatch.setattr(stt_mod, "SEGMENT_MAX_S", 3.0)
    server.labels = {211: "first segment", 212: "second segment", 213: "the open part"}
    a, b, c = _quiet_end(211, 1480), _quiet_end(212, 1480), labelled_audio(213, 1200)
    server.kill_after_total_ms["mai"] = (len(a) + len(b)) / 48 + 600      # 600 ms into the open segment
    e = make_engine(server)
    await e.start()
    try:
        r = await dictate(e, a + b + c, speed=4.0)
        assert r.text == "first segment second segment the open part"
        mai = server.kinds("mai")
        assert len(mai) == 2 and mai[1].append_bytes == len(c)            # only the open segment again
        assert e.stats["drops"] == 1 and not e.in_fallback
    finally:
        await e.close()


async def test_drops_spread_over_a_dictation_keep_realtime(server):
    """DR-1: three drops while the user is still speaking: realtime reconnects every time (no
    per-utterance attempt cap while recording) and the result comes from MAI, not HTTP."""
    server.labels = {221: "still on realtime after three drops"}
    server.kill_conn_after_s = [0.6, 0.5, 0.5]          # warm socket + the next two die mid-dictation
    seen: list = []
    e = make_engine(server, http=mock_http_transcription("via http", seen=seen))
    await e.start()
    try:
        r = await dictate(e, labelled_audio(221, 2400), speed=1.5)
        assert r.text == "still on realtime after three drops" and r.model == "MAI-Transcribe-2-Streaming"
        assert seen == [] and len(server.kinds("mai")) >= 4
    finally:
        await e.close()


async def test_drop_at_release_with_a_big_backlog_races_http(server, monkeypatch):
    """DR-1: the socket dies at release with a long unsegmented backlog: the resend races an HTTP
    request, which wins when MAI would need seconds to work through the burst."""
    monkeypatch.setattr(stt_mod, "MAI_BURST_FACTOR", 0.5)       # a slow MAI: 6 s audio -> 3 s
    server.labels = {231: "realtime text"}
    seen: list = []
    e = make_engine(server, http=mock_http_transcription("the http text", delay=0.2, seen=seen))
    await e.start()
    try:
        utt = e.utterance("burst")
        await utt.begin()
        await feed_paced(utt, labelled_audio(231, 6000), speed=0)
        await asyncio.sleep(0.3)
        e._conn.abort()                                  # dies right at release
        server.final_delay_ms["mai"] = 3000.0            # the resent burst takes MAI ~3 s
        r = await utt.finish()
        assert r.text == "the http text" and r.model == "gpt-4o-mini-transcribe" and r.final_ms < 1500
        assert e.stats["races"] == 1 and len(seen) == 1
    finally:
        await e.close()


async def test_long_http_fallback_is_split_and_parallel(server):
    """DR-1: HTTP transcription of long audio is cut at quiet points and the pieces run in parallel."""
    seen: list = []
    e = make_engine(server, http=mock_http_transcription("piece", delay=0.3, seen=seen))
    try:
        quiet = bytes(stt_mod.CHUNK_BYTES * 3)
        pcm = labelled_audio(1, 55000) + quiet + labelled_audio(2, 58000) + quiet + labelled_audio(3, 30000)
        pieces = stt_mod.split_pcm(pcm, 60000)
        assert len(pieces) == 3 and b"".join(pieces) == pcm
        assert all(len(p) <= 60000 * 48 for p in pieces)
        assert abs(len(pieces[0]) / 48 - 55060) < 100                    # cut inside the quiet gap
        t0 = time.monotonic()
        text = await e.http_transcribe_long(pcm, timeout=5)
        assert text == "piece piece piece" and len(seen) == 3
        assert time.monotonic() - t0 < 0.8                               # parallel, not 3 x 0.3 s
    finally:
        await e.close()


async def test_failed_finish_keeps_the_audio_for_recover(server):
    """DR-1: when everything fails at release, the utterance keeps its audio; recover() transcribes it
    later (the service puts it in history)."""
    server.reject["mai"] = 50
    server.reject["live"] = 50
    state = {"up": False}

    async def http(request):
        if not state["up"]:
            return httpx.Response(503, json={"error": {"code": "x"}})
        return httpx.Response(200, json={"text": "recovered words"})

    e = make_engine(server, http=http)
    await e.start()
    try:
        utt = e.utterance("lost")
        await utt.begin()
        await feed_paced(utt, labelled_audio(9, 1500), speed=0)
        with pytest.raises(SttError):
            await utt.finish()
        await utt.cancel()
        state["up"] = True
        assert await utt.recover(timeout=5) == "recovered words"
    finally:
        await e.close()


async def test_release_text_is_the_mai_partial(server):
    """LAT-1: release_text() = the MAI partial (deltas + intermediate); "" on gpt-live-transcribe."""
    server.replay = {241: RECORDED["mai_kubernetes"]}
    e = make_engine(server)
    await e.start()
    try:
        utt = e.utterance("rt", on_partial=lambda t: None)
        await utt.begin()
        await feed_paced(utt, labelled_audio(241, 5500), speed=0)
        for _ in range(100):
            if utt.release_text().endswith("before the demo?"):
                break
            await asyncio.sleep(0.02)
        assert utt.release_text() == ("the Kubernetes pods keep crashing. So can you check the logs and restart "
                                      "the deployment before the demo?")
        r = await utt.finish()
        assert r.text == utt.release_text() or r.text.endswith("before the demo?")
        assert utt.release_text() == ""                  # finished: no socket any more
    finally:
        await e.close()
    e2 = make_engine(server)
    force_fallback(e2)
    await e2.start()
    try:
        u2 = e2.utterance("live")
        await u2.begin()
        await feed_paced(u2, labelled_audio(242, 600), speed=0)
        await asyncio.sleep(0.2)
        assert u2.release_text() == ""
        await u2.cancel()
    finally:
        await e2.close()


def _blackhole(conn) -> None:
    """The network path of `conn` silently dies: our writes vanish, nothing is read (no FIN/RST)."""
    conn.ws.transport.pause_reading()

    async def swallow(*a, **k):
        return None
    conn.ws.send = swallow


async def test_silently_dead_warm_socket_is_replaced_at_arm(server, monkeypatch):
    """LAT-3 / DR-11: ensure_warm() (Arm) pings a quiet warm socket; no pong -> replaced before Begin."""
    monkeypatch.setattr(stt_mod, "PROBE_IDLE_S", 0.0)
    server.labels = {251: "fresh socket words"}
    e = make_engine(server)
    await e.start()
    try:
        old = e._conn
        _blackhole(old)
        old.ws.ping = lambda *a, **k: asyncio.sleep(3600)              # the pong never comes
        t0 = time.monotonic()
        e.ensure_warm()
        for _ in range(100):
            if e._conn is not None and e._conn is not old and e.warm:
                break
            await asyncio.sleep(0.02)
        assert e._conn is not old and e.warm
        assert time.monotonic() - t0 < stt_mod.PROBE_TIMEOUT_S + 1.0
        assert e.stats["dead_sockets"] == 1 and not e.in_fallback
        r = await dictate(e, labelled_audio(251, 1000))
        assert r.text == "fresh socket words" and r.final_ms < 1000
    finally:
        await e.close()


async def test_socket_that_goes_silent_while_recording_is_replaced_before_release(server, monkeypatch):
    """DR-11: MAI sends an event every ~0.24 s while audio flows; silence while we send -> reconnect
    and resend while the user is still speaking, so the release is not delayed."""
    monkeypatch.setattr(stt_mod, "MAI_SILENT_S", 0.5)
    monkeypatch.setattr(stt_mod, "MAI_SILENT_BYTES", 300 * 48)
    server.labels = {261: "words survive a silent socket"}
    e = make_engine(server)
    await e.start()
    try:
        utt = e.utterance("silent")
        await utt.begin()
        pcm = labelled_audio(261, 3000)
        cs = chunks(pcm)
        t0 = time.monotonic()
        for i, c in enumerate(cs):
            await asyncio.sleep(max(0, t0 + (i + 1) * 0.02 - time.monotonic()))     # 2x real time
            utt.feed(c)
            if i == 20 and e._conn is not None:
                _blackhole(e._conn)
        t_rel = time.monotonic()
        r = await utt.finish()
        assert r.text == "words survive a silent socket"
        assert (time.monotonic() - t_rel) < 0.8 and e.stats["dead_sockets"] >= 1
        assert len(server.kinds("mai")) == 2 and not e.in_fallback
        for _ in range(150):                         # the dead socket is dropped at the TCP level too
            if server.kinds("mai")[0].closed_at is not None:
                break
            await asyncio.sleep(0.02)
        assert server.kinds("mai")[0].closed_at is not None
    finally:
        await e.close()


async def test_stalled_send_is_a_dead_socket(server, monkeypatch):
    """DR-11: in a TCP black hole websockets' send() blocks on drain(); a send deadline turns that
    into a reconnect + resend instead of a hang until finish() gives up."""
    monkeypatch.setattr(stt_mod, "SEND_TIMEOUT_S", 0.3)
    server.labels = {271: "send stall recovered"}
    e = make_engine(server)
    await e.start()
    try:
        c = e._conn

        async def stall(*a, **k):
            await asyncio.sleep(3600)
        c.ws.send = stall
        r = await dictate(e, labelled_audio(271, 1000))
        assert r.text == "send stall recovered" and r.final_ms < 2000
        assert e.stats["drops"] == 1 and len(server.kinds("mai")) == 2
    finally:
        await e.close()


async def test_missing_commit_ack_retries_quickly(server):
    """LAT-3: `committed` normally comes 45-60 ms after commit; without it the socket is treated as
    dead after COMMIT_ACK_S instead of waiting the whole FINAL_TIMEOUT_S."""
    server.labels = {281: "ack retry works"}
    server.no_commit_ack["mai"] = 1
    e = make_engine(server)
    await e.start()
    try:
        r = await dictate(e, labelled_audio(281, 800))
        assert r.text == "ack retry works"
        assert 900 <= r.final_ms < stt_mod.FINAL_TIMEOUT_S * 1000
        assert e.stats["drops"] == 1 and e._mai_failures == 0
    finally:
        await e.close()


async def test_network_failures_do_not_switch_models(server, monkeypatch):
    """LAT-2: connect errors / dropped sockets are network failures: MAI stays primary (a short
    outage must not put every dictation on the slower fallback for 5 minutes)."""
    monkeypatch.setattr(stt_mod, "IDLE_CHECK_S", 0.1)
    server.labels = {291: "back on mai"}
    e = make_engine(server)
    await e.start()
    try:
        orig = stt_mod.ws_connect

        async def refused(*a, **k):
            raise OSError(101, "Network is unreachable")

        monkeypatch.setattr(stt_mod, "ws_connect", refused)
        e._conn.abort()
        await asyncio.sleep(1.6)                         # backoff retries fail (1 s, then 2 s)
        assert e._mai_net_failures >= 1 and not e.in_fallback
        monkeypatch.setattr(stt_mod, "ws_connect", orig)  # the network is back
        e.ensure_warm()
        r = await dictate(e, labelled_audio(291, 800))
        assert r.model == "MAI-Transcribe-2-Streaming" and not r.fallback_used and not e.in_fallback
        assert e.stats["fallback_switches"] == 0 and e._mai_net_failures == 0
    finally:
        await e.close()


async def test_many_network_failures_in_a_row_still_fall_back(server):
    """LAT-2: a MAI host that stays unreachable (network fine otherwise) does fall back, after a
    streak of MAI_NET_FAILURES_FOR_FALLBACK network failures."""
    e = make_engine(server)
    e._mai = stt_mod._Backend("mai", e._mai.model, "ws://127.0.0.1:9/mai/v1/realtime?intent=transcription")
    for i in range(stt_mod.MAI_NET_FAILURES_FOR_FALLBACK):
        assert not e.in_fallback
        e._note_failure("mai", SttError("network", "connect failed (ConnectionRefusedError)"), "test")
    assert e.in_fallback and e.stats["fallback_switches"] == 1


async def test_mai_is_tried_again_while_on_the_fallback(server, monkeypatch):
    """LAT-2: on the fallback, MAI is retried every MAI_RETRY_S when idle and taken back at once
    (instead of waiting out the 300 s window)."""
    monkeypatch.setattr(stt_mod, "IDLE_CHECK_S", 0.1)
    server.reject["mai"] = 2                               # two service failures -> fallback
    e = make_engine(server)
    await e.start()
    try:
        for _ in range(100):
            if e.in_fallback and e.warm and e.active_model == "gpt-live-transcribe":
                break
            await asyncio.sleep(0.05)
        assert e.in_fallback and e.active_model == "gpt-live-transcribe"
        assert e._next_mai_try - time.monotonic() > stt_mod.MAI_RETRY_S - 5      # retry scheduled
        e._next_mai_try = time.monotonic()                 # ... MAI_RETRY_S later, MAI accepts again
        e._wake.set()
        for _ in range(100):
            if not e.in_fallback and e.active_model == "MAI-Transcribe-2-Streaming" and e.warm:
                break
            await asyncio.sleep(0.05)
        assert not e.in_fallback and e.active_model == "MAI-Transcribe-2-Streaming" and e.warm
        assert len(server.kinds("live")) == 1 and server.kinds("live")[0].commits == 0
    finally:
        await e.close()


async def test_sign_in_failures_never_switch_models_and_login_reconnects(server):
    """DR-10: auth failures are not MAI failures; after `az login` (token status -> ok) the engine
    reconnects to MAI at once."""
    tokens = _Tokens(fail=AuthError("Run az login"))
    e = make_engine(server, tokens=tokens)
    await e.start()
    try:
        for _ in range(2):
            with pytest.raises(SttError) as ei:
                await dictate(e, labelled_audio(5, 600))
            assert ei.value.code == "auth"
        assert not e.in_fallback and e.stats["fallback_switches"] == 0
        e._backoff = 60.0
        e._next_try = time.monotonic() + 60                 # a long backoff after the failures ...
        tokens.login()                                      # ... is skipped once sign-in is back
        for _ in range(60):
            if e.warm:
                break
            await asyncio.sleep(0.05)
        assert e.warm and e.active_model == "MAI-Transcribe-2-Streaming"
    finally:
        await e.close()


async def test_odd_session_payloads_are_tolerated(server):
    """DR-6: a non-numeric expires_at and non-object frames before session.created neither crash the
    connect nor leak sockets."""
    server.session_overrides = {"expires_at": "2026-11-20T12:00:00Z"}
    server.pre_created_frames = ["[1, 2, 3]", "42", "not json"]
    server.labels = {301: "odd payloads are fine"}
    e = make_engine(server)
    t0 = time.monotonic()
    await e.start()
    try:
        assert e.warm and time.monotonic() - t0 < 2 and 3000 < e._conn.expires_in() <= 3600
        assert (await dictate(e, labelled_audio(301, 800))).text == "odd payloads are fine"
        assert len(server.conns) == 1
    finally:
        await e.close()


async def test_unexpected_setup_error_closes_the_socket_and_backs_off(server, monkeypatch):
    """DR-6: any exception after the handshake closes the WebSocket and goes through the normal
    failure path (backoff), never a 5 s retry loop that leaks one socket per attempt."""
    monkeypatch.setattr(stt_mod, "IDLE_CHECK_S", 0.05)

    def boom(*a, **k):
        raise ValueError("unexpected payload shape")

    monkeypatch.setattr(stt_mod, "_RtConn", boom)
    e = make_engine(server)
    t0 = time.monotonic()
    await e.start()
    try:
        assert time.monotonic() - t0 < 2 and not e.warm          # start() did not wait 13 s
        await asyncio.sleep(1.2)
        assert len(server.conns) <= 3                            # backoff 1 s, 2 s: no tight loop
        assert e._backoff >= 2.0
        assert "unexpected session payload" in e.stats["last_error"]
    finally:
        await e.close()
    await asyncio.sleep(0.2)
    assert all(c.types == [] or "session.update" in c.types for c in server.conns)


async def test_cancelled_utterance_never_opens_another_socket(server):
    """DR-9: an utterance cancelled while it waits for the maintenance connect gives up at once: it
    does not swallow its cancellation and open a second socket while holding the engine."""
    server.setup_delay_s = 1.0
    server.labels = {311: "only one socket"}
    e = make_engine(server)
    start = asyncio.create_task(e.start())
    await asyncio.sleep(0.1)
    try:
        a = e.utterance("A")
        await a.begin()
        a.feed(labelled_audio(1, 400))
        await asyncio.sleep(0.2)
        t0 = time.monotonic()
        await a.cancel()
        assert time.monotonic() - t0 < 0.5 and a._task.done()
        b = e.utterance("B")
        await b.begin()
        await feed_paced(b, labelled_audio(311, 800), speed=0)
        r = await b.finish()
        assert r.text == "only one socket" and len(server.conns) == 1
        assert e._mai_net_failures == 0                           # a cancel is not a network failure
        await start
    finally:
        await e.close()


async def test_acquire_conn_propagates_its_own_cancellation(server):
    """DR-9: cancelling the caller of _acquire_conn while it awaits the shielded maintenance connect
    raises CancelledError in the caller (no fallback to a fresh connect)."""
    server.setup_delay_s = 0.6
    e = make_engine(server)
    start = asyncio.create_task(e.start())
    await asyncio.sleep(0.1)
    try:
        task = asyncio.create_task(e._acquire_conn(e._mai))
        await asyncio.sleep(0.1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await start
        assert len(server.conns) == 1
    finally:
        await e.close()


async def test_invalid_resource_host_never_sends_credentials():
    """SEC-7: a resource_host that is not an Azure resource name: no connect, no token fetched."""
    tokens = FakeTokens()
    seen: list = []
    e = SttEngine(SttConfig(), AzureConfig(resource_host="attacker.example.net"), tokens,
                  dictionary_path="/nonexistent", http_transport=httpx.MockTransport(
                      mock_http_transcription("x", seen=seen)))
    await e.start()
    try:
        assert not e.warm
        with pytest.raises(SttError) as ei:
            await dictate(e, labelled_audio(1, 600))
        assert ei.value.code == "stt" and "resource_host" in ei.value.message
        assert tokens.calls == 0 and seen == []
        assert not e._mai.url.startswith("wss://attacker")
    finally:
        await e.close()


async def test_stt_reads_the_configured_dictionary(server, tmp_path, monkeypatch):
    """DR-14 / E2E-6: "" = <XDG_CONFIG_HOME>/murmur/dictionary.txt, like the polisher."""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    (tmp_path / "murmur").mkdir()
    (tmp_path / "murmur" / "dictionary.txt").write_text("Zorblax\nQuixotron\n", encoding="utf-8")
    e = make_engine(server, dictionary_path="")
    try:
        assert e._dict.get().keywords() == ["Zorblax", "Quixotron"]
    finally:
        await e.close()
