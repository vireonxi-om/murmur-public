import asyncio
import base64
import json
from contextlib import asynccontextmanager

import httpx
import pytest

from murmur import harbor
from murmur.auth import AuthError, TokenProvider
from murmur.config import load_config
from murmur.polish import Polisher
from murmur.stt import SttEngine, SttError
from test_backends_support import LLMScript


@pytest.fixture
def profile(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    monkeypatch.delenv("MURMUR_AZURE_AUTH", raising=False)
    file = tmp_path / "test.toml"
    file.write_text('[azure]\nauth = "harbor"\n')
    token = tmp_path / "harbor/chatgpt.token"
    token.parent.mkdir()
    token.write_text("test-route")
    cfg = load_config(str(file))
    return cfg, TokenProvider(cfg.azure), token


async def test_route_token_rotation(profile):
    cfg, tokens, token = profile
    assert cfg.stt.model == "gpt-live-1.2"
    assert not cfg.stt.fallback_http_model
    assert not cfg.polish.fallback_model
    await tokens.prime()
    assert tokens.headers() == {"Authorization": "Bearer test-route"}
    token.unlink()
    with pytest.raises(AuthError):
        await tokens.get()
    assert tokens.status == "error"
    token.write_text("new-route")
    assert await tokens.get() == "new-route"
    assert tokens.status == "ok"


async def test_astra_request(profile):
    cfg, tokens, _ = profile
    script = LLMScript(replies=[{"text": "See you tomorrow."}])
    assert cfg.polish.model == ""
    pol = Polisher(cfg.polish, cfg.azure, tokens, transport=httpx.MockTransport(script))
    try:
        for mode in ("always", "smart", "off"):
            for quality in ("fast", "accurate"):
                result = await pol.run("dictate", "um see you tomorrow", {"quality": quality}, None, mode)
                assert result.text == "um see you tomorrow"
                assert not result.polished and result.model == ""
                assert script.requests == []
        result = await pol.run("command", "fix grammar", {"quality": "accurate"}, "see you tomorrow", "off")
        assert result.polished and result.model == "gpt-6.3-astra"
        request, = script.requests
        assert request["url"] == "https://harbor.example.invalid/r/chatgpt/openai/v1/chat/completions"
        assert request["headers"]["authorization"] == "Bearer test-route"
        assert "temperature" not in request["body"]
        assert request["body"]["reasoning_effort"] == "low"
    finally:
        await pol.close()


@pytest.mark.parametrize("clean", [True, False])
async def test_live_input_only(profile, monkeypatch, clean):
    cfg, tokens, _ = profile
    engine = SttEngine(cfg.stt, cfg.azure, tokens)
    sent, partials = [], []
    closed = asyncio.Event()

    class Socket:
        async def send(self, raw):
            sent.append(json.loads(raw))
            if sent[-1]["type"] == "session.close":
                closed.set()

        async def recv(self):
            return json.dumps({"type": "session.started", "session": {"model": cfg.stt.model}})

        async def __aiter__(self):
            yield '{"type":"session.input_transcript.delta","delta":"Um,  What time "}'
            yield '{"type":"session.output_transcript.delta","delta":"It is noon"}'
            yield '{"type":"session.delegation.created"}'
            await closed.wait()
            yield '{"type":"session.input_transcript.delta","delta":"is it? "}'
            yield '{"type":"session.closed","reason":"close_requested"}'

    @asynccontextmanager
    async def connect(url, **options):
        assert url == "wss://harbor.example.invalid/r/chatgpt/openai/v1/live/sessions"
        assert options["additional_headers"] == {"Authorization": "Bearer test-route"}
        yield Socket()

    monkeypatch.setattr(harbor, "_DirectConnect", connect)
    await engine.start()
    assert not sent
    utt = engine.utterance("test", partials.append)
    utt.clean_dictation = clean
    utt.feed(bytes(1920))
    result = await utt.finish()
    assert result.text == "Um,  What time is it? "
    assert partials == ["Um,  What time ", result.text]
    assert sent[0]["session"]["model"] == result.model == "gpt-live-1.2"
    assert sent[0]["session"]["instructions"] == (harbor._DICTATE if clean else harbor._LISTEN)
    assert [m["type"] for m in sent[1:]] == [
        "session.input_audio.append", "session.input_audio.append", "session.close"]
    assert base64.b64decode(sent[-2]["audio"]) == bytes(1600 * harbor.BYTES_PER_MS)
    with pytest.raises(SttError):
        await engine.http_transcribe(b"")
    await engine.close()


async def test_disconnect_does_not_insert_partial():
    async def events():
        yield '{"type":"session.input_transcript.delta","delta":"unfinished"}'
    with pytest.raises(SttError, match="disconnected"):
        await harbor._read(events(), None, True)


async def test_cancel_stops_live_socket(profile, monkeypatch):
    cfg, tokens, _ = profile
    engine = SttEngine(cfg.stt, cfg.azure, tokens)
    started = asyncio.Event()
    stopped = asyncio.Event()

    async def stream(utt, replay):
        started.set()
        try:
            await asyncio.Future()
        finally:
            stopped.set()

    monkeypatch.setattr(harbor, "_stream", stream)
    utt = engine.utterance("cancel")
    await utt.begin()
    await asyncio.wait_for(started.wait(), 1)
    await utt.cancel()
    assert stopped.is_set()
    assert (await utt.finish()).text == ""
    await engine.close()


async def test_capacity_retry_is_bounded(profile):
    cfg, tokens, _ = profile
    busy = {"status": 429, "body": {"error": {"code": "no_capacity"}}}
    script = LLMScript(replies=[busy, busy])
    pol = Polisher(cfg.polish, cfg.azure, tokens, transport=httpx.MockTransport(script))
    try:
        r = await pol.run("dictate", "I was thinking Uh .we could meet", {}, None, "always")
        assert r.text == "I was thinking Uh .we could meet"
        assert not script.requests
        result = await pol.run("write", "draft a short invitation", {}, None)
        assert "busy" in result.message
        assert len(script.requests) == 2
    finally:
        await pol.close()


async def test_click_opens_transport_without_starting_or_sending_audio(profile, monkeypatch):
    cfg, tokens, _ = profile
    engine = SttEngine(cfg.stt, cfg.azure, tokens)
    connected, closed = asyncio.Event(), asyncio.Event()
    sent = []

    class Socket:
        async def send(self, raw):
            sent.append(raw)

    @asynccontextmanager
    async def connect(url, **options):
        connected.set()
        try:
            yield Socket()
        finally:
            closed.set()

    monkeypatch.setattr(harbor, "_DirectConnect", connect)
    utt = engine.utterance("click")
    utt.prepare()
    await asyncio.wait_for(connected.wait(), 1)
    await utt.cancel()
    assert closed.is_set() and not sent
    await engine.close()


async def test_drain_credits_only_quiet_audio_after_speech(profile):
    cfg, tokens, _ = profile
    engine = SttEngine(cfg.stt, cfg.azure, tokens)
    utt = engine.utterance("quiet")
    quiet = bytes(harbor.CHUNK_BYTES)
    voice = b"\xff\x05" * (harbor.CHUNK_BYTES // 2)
    utt.feed(quiet * 25 + voice)
    assert harbor._drain_ms(utt) == 1600
    utt._emit_partial("Hi")
    assert harbor._drain_ms(utt) == 1300
    utt.feed(quiet * 3)
    assert harbor._drain_ms(utt) == 1180
    utt.feed(quiet * 25)
    assert harbor._drain_ms(utt) == 500
    assert harbor._drain_ms(utt, replay=True) == 1600
    await engine.close()


@pytest.mark.parametrize("failure", ["start", "close", "partial"])
async def test_stalled_session_retries_only_before_typing(profile, monkeypatch, failure):
    cfg, tokens, _ = profile
    engine = SttEngine(cfg.stt, cfg.azure, tokens)
    monkeypatch.setattr(harbor, "_START_TIMEOUT_S", 0.05)
    monkeypatch.setattr(harbor, "_CLOSE_TIMEOUT_S", 0.05)
    monkeypatch.setattr(harbor, "_drain_ms", lambda *args: 1)
    sockets, partials = [], []

    class Socket:
        def __init__(self):
            self.received = []
            self.closed = asyncio.Event()

        async def send(self, raw):
            event = json.loads(raw)
            if event["type"] == "session.close":
                self.closed.set()
            if "audio" in event:
                self.received.append(base64.b64decode(event["audio"]))

        async def recv(self):
            if len(sockets) == 1 and failure == "start":
                await asyncio.Future()
            return json.dumps({"type": "session.started", "session": {"model": cfg.stt.model}})

        async def __aiter__(self):
            await self.closed.wait()
            if len(sockets) == 1:
                if failure == "partial":
                    yield '{"type":"session.input_transcript.delta","delta":"Already typed"}'
                await asyncio.Future()
            yield '{"type":"session.input_transcript.delta","delta":"Thanks"}'
            yield '{"type":"session.closed","reason":"close_requested"}'

    @asynccontextmanager
    async def connect(url, **options):
        sockets.append(Socket())
        yield sockets[-1]

    monkeypatch.setattr(harbor, "_DirectConnect", connect)
    utt = engine.utterance("retry", partials.append)
    audio = b"\x00\x05" * 9600
    utt.feed(audio)
    try:
        if failure == "partial":
            with pytest.raises(SttError, match="did not confirm"):
                await asyncio.wait_for(utt.finish(), 2)
            assert partials == ["Already typed"] and len(sockets) == 1
        else:
            result = await asyncio.wait_for(utt.finish(), 2)
            assert len(sockets) == 2 and partials == [result.text] == ["Thanks"]
            assert b"".join(sockets[-1].received) == audio + harbor._SILENCE
    finally:
        await engine.close()


async def test_finish_timeout_stops_live_task_without_a_second_error(profile, monkeypatch):
    cfg, tokens, _ = profile
    engine = SttEngine(cfg.stt, cfg.azure, tokens)
    loop = asyncio.get_running_loop()
    previous = loop.get_exception_handler()
    reports = []
    loop.set_exception_handler(lambda _, context: reports.append(context))
    try:
        async def stalled(*args):
            await asyncio.Future()
        monkeypatch.setattr(harbor, "_stream", stalled)
        utt = engine.utterance("timeout")
        monkeypatch.setattr(utt, "finish_budget_s", lambda: 0.02)
        with pytest.raises(SttError, match="no final transcript"):
            await utt.finish()
        await asyncio.gather(utt._task, return_exceptions=True)
        assert utt._task.done() and not reports
    finally:
        loop.set_exception_handler(previous)
        await engine.close()
