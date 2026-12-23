"""Fake STT engine and polisher following docs/DAEMON-INTERNALS.md §B."""
from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any


class FakeSttError(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


@dataclass
class FakeSttResult:
    text: str
    model: str
    final_ms: int
    audio_ms: int
    fallback_used: bool = False


class FakeUtterance:
    def __init__(self, engine: "FakeSttEngine", sid: str, on_partial: Callable[[str], None] | None) -> None:
        self.engine = engine
        self.sid = sid
        self.on_partial = on_partial
        self.fed = bytearray()
        self.feeds = 0
        self.began = False
        self.finished = False
        self.cancelled = False
        self.events: list[str] = []
        self._partials_sent = 0
        if engine.finish_budget is not None:     # the service sizes its watchdog with it
            self.finish_budget_s = lambda: engine.finish_budget

    async def begin(self) -> None:
        self.events.append("begin")
        if self.engine.begin_delay:
            await asyncio.sleep(self.engine.begin_delay)
        if self.engine.begin_error is not None:
            raise self.engine.begin_error
        self.began = True

    def feed(self, pcm16: bytes) -> None:
        assert isinstance(pcm16, (bytes, bytearray)), type(pcm16)
        if self.finished:
            self.engine.late_feeds += 1
        self.fed += pcm16
        self.feeds += 1
        every = self.engine.partial_every_bytes
        if self.on_partial and every and len(self.fed) // every > self._partials_sent:
            self._partials_sent = len(self.fed) // every
            self.on_partial(f"partial {self._partials_sent}")

    async def finish(self) -> FakeSttResult:
        self.events.append("finish")
        t0 = time.monotonic()
        if self.engine.finish_delay:
            await asyncio.sleep(self.engine.finish_delay)
        if self.engine.finish_error is not None:
            raise self.engine.finish_error
        self.finished = True
        text = self.engine.texts.get(self.sid, self.engine.text)
        if len(self.fed) < 4800:          # < 100 ms of audio: nothing to commit
            text = ""
        return FakeSttResult(text=text, model=self.engine.model,
                             final_ms=int((time.monotonic() - t0) * 1000),
                             audio_ms=len(self.fed) * 1000 // 48000)

    async def cancel(self) -> None:
        self.events.append("cancel")
        self.cancelled = True

    @property
    def audio_ms(self) -> int:
        return len(self.fed) * 1000 // 48000

    def release_text(self) -> str:                 # LAT-1: "" = no speculative polish
        return self.engine.release_texts.get(self.sid, self.engine.release_text)

    async def recover(self, timeout: float = 60.0) -> str:
        self.events.append("recover")
        self.engine.recover_calls += 1
        if self.engine.recover_error is not None:
            err = self.engine.recover_error
            if self.engine.recover_fail_times > 0:
                self.engine.recover_fail_times -= 1
                raise err
        return self.engine.recover_text


class FakeSttEngine:
    def __init__(self, text: str = "hello world", model: str = "fake-stt", *,
                 begin_delay: float = 0.0, finish_delay: float = 0.01,
                 begin_error: BaseException | None = None, finish_error: BaseException | None = None,
                 partial_every_bytes: int = 9600, start_error: BaseException | None = None) -> None:
        self.text = text
        self.texts: dict[str, str] = {}
        self.model = model
        self.begin_delay = begin_delay
        self.finish_delay = finish_delay
        self.begin_error = begin_error
        self.finish_error = finish_error
        self.start_error = start_error
        self.partial_every_bytes = partial_every_bytes
        self.utterances: dict[str, FakeUtterance] = {}
        self.started = 0
        self.closed = False
        self.late_feeds = 0
        self.ensure_calls = 0
        self.finish_budget: float | None = None  # set: utterances expose finish_budget_s() like the real one
        self.release_text = ""                   # LAT-1 speculative text (all utterances) ...
        self.release_texts: dict[str, str] = {}  # ... or per session
        self.recover_text = "recovered transcript"
        self.recover_error: BaseException | None = None
        self.recover_fail_times = 0
        self.recover_calls = 0
        self._warm = False
        self._listeners: list[Callable[[], None]] = []

    @property
    def warm(self) -> bool:
        return self._warm

    def set_warm(self, value: bool) -> None:
        self._warm = value
        for cb in self._listeners:
            cb()

    def add_listener(self, cb: Callable[[], None]) -> None:      # like the real engine (optional hook)
        self._listeners.append(cb)

    def ensure_warm(self, wait: bool = False):                     # sync unless wait=True, like the real one
        self.ensure_calls += 1
        return None

    async def start(self) -> None:
        self.started += 1
        if self.start_error is not None:
            err, self.start_error = self.start_error, None   # fail once
            raise err
        self._warm = True

    async def close(self) -> None:
        self.closed = True
        self._warm = False

    def utterance(self, session_id: str, on_partial: Callable[[str], None] | None = None) -> FakeUtterance:
        u = FakeUtterance(self, session_id, on_partial)
        self.utterances[session_id] = u
        return u


@dataclass
class FakePolishResult:
    text: str
    kind: str = "insert"
    polished: bool = True
    model: str = "fake-llm"
    llm_ms: int = 0
    fallback_reason: str = ""
    message: str = ""


@dataclass
class FakePolisher:
    delay: float = 0.01
    error: BaseException | None = None
    kind: str | None = None
    fail_reason: str = ""          # e.g. "content_filter": return kind=empty + message like polish.py
    fail_message: str = ""
    calls: list[dict[str, Any]] = field(default_factory=list)
    started: bool = False
    closed: bool = False
    warmed: int = 0

    async def start(self) -> None:
        self.started = True

    async def close(self) -> None:
        self.closed = True

    async def warm(self) -> None:
        self.warmed += 1

    async def run(self, mode: str, transcript: str, context: dict, selection: str | None,
                  polish_mode: str = "smart", *, budget_s: float | None = None) -> FakePolishResult:
        self.calls.append({"mode": mode, "transcript": transcript, "context": dict(context),
                           "selection": selection, "polish_mode": polish_mode, "budget_s": budget_s})
        t0 = time.monotonic()
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error is not None:
            raise self.error
        if self.fail_reason:
            return FakePolishResult("", "empty", False, "fake-llm", int((time.monotonic() - t0) * 1000),
                                    self.fail_reason, self.fail_message)
        kind = self.kind or ("insert" if mode != "command" or "?" not in transcript else "answer")
        if mode == "dictate":
            text = transcript.capitalize().rstrip(".") + "."
        elif mode == "command":
            text = f"[{transcript}] applied to: {selection}"
        else:
            text = f"[write] {transcript}"
        return FakePolishResult(text=text, kind=kind, llm_ms=int((time.monotonic() - t0) * 1000))
