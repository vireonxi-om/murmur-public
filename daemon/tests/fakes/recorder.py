"""Recorder: an Emitter that keeps every event (with a monotonic timestamp) for assertions."""
from __future__ import annotations

import asyncio
import time
from typing import Any


class Recorder:
    def __init__(self) -> None:
        self.events: list[tuple[float, str, tuple]] = []
        self._waiters: list[tuple[asyncio.Future, Any]] = []

    def _add(self, kind: str, *args: Any) -> None:
        self.events.append((time.monotonic(), kind, args))
        for fut, pred in list(self._waiters):
            if not fut.done() and pred(kind, args):
                fut.set_result((kind, args))

    # Emitter protocol
    def live(self, sid): self._add("Live", sid)
    def level(self, sid, rms, peak): self._add("Level", sid, rms, peak)
    def partial(self, sid, text): self._add("Partial", sid, text)
    def result(self, sid, text, meta): self._add("Result", sid, text, meta)
    def error(self, sid, code, message): self._add("Error", sid, code, message)
    def status_changed(self, status): self._add("StatusChanged", status)

    # queries
    def of(self, kind: str, sid: str | None = None) -> list[tuple]:
        return [a for _, k, a in self.events if k == kind and (sid is None or (a and a[0] == sid))]

    def kinds(self, sid: str) -> list[str]:
        return [k for _, k, a in self.events if a and a[0] == sid]

    def outcomes(self, sid: str) -> list[tuple[str, tuple]]:
        return [(k, a) for _, k, a in self.events if k in ("Result", "Error") and a[0] == sid]

    async def wait(self, kind: str, sid: str | None = None, timeout: float = 5.0) -> tuple:
        for _, k, a in self.events:
            if k == kind and (sid is None or a[0] == sid):
                return a
        fut = asyncio.get_running_loop().create_future()
        pred = lambda k, a: k == kind and (sid is None or a[0] == sid)  # noqa: E731
        self._waiters.append((fut, pred))
        try:
            return (await asyncio.wait_for(fut, timeout))[1]
        finally:
            self._waiters = [(f, p) for f, p in self._waiters if f is not fut]

    async def wait_outcome(self, sid: str, timeout: float = 5.0) -> tuple[str, tuple]:
        for _, k, a in self.events:
            if k in ("Result", "Error") and a[0] == sid:
                return k, a
        fut = asyncio.get_running_loop().create_future()
        pred = lambda k, a: k in ("Result", "Error") and a[0] == sid  # noqa: E731
        self._waiters.append((fut, pred))
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            self._waiters = [(f, p) for f, p in self._waiters if f is not fut]
