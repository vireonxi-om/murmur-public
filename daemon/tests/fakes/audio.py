"""FakeAudio: the AudioCapture session API with manual, instant audio delivery."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field

from murmur.audio import CHUNK_BYTES, CaptureStats, MicError, ms_of


@dataclass
class _Cap:
    sid: str
    on_live: Callable[[], None] | None
    on_level: Callable[[float, float], None] | None
    state: str = "armed"
    held: bytearray = field(default_factory=bytearray)
    consumer: Callable[[bytes], None] | None = None
    carry: bytearray = field(default_factory=bytearray)
    delivered: int = 0
    buffers: int = 0


class FakeAudio:
    is_file = False

    def __init__(self, ok: bool = True, description: str = "Fake Mic") -> None:
        self.ok = ok
        self.description = description
        self.last_error = ""
        self.on_error = None
        self.on_eos = None
        self.caps: dict[str, _Cap] = {}
        self.arm_error: BaseException | None = None
        self.started = False
        self.primed = False
        self.closed = False
        self.playing = False
        self.transitions: list[str] = []
        self.armed_total = 0

    async def start(self, prime: bool = True) -> None:
        self.started = True
        self.primed = prime

    async def close(self) -> None:
        self.closed = True
        self.caps.clear()
        self._sync()

    def _sync(self) -> None:
        want = bool(self.caps)
        if want != self.playing:
            self.playing = want
            self.transitions.append("PLAYING" if want else "READY")

    def active(self, sid: str) -> bool:
        return sid in self.caps

    @property
    def sessions(self) -> list[str]:
        return list(self.caps)

    def arm(self, sid, on_live=None, on_level=None) -> None:
        if self.arm_error is not None:
            raise self.arm_error
        if sid in self.caps:
            raise ValueError(sid)
        self.caps[sid] = _Cap(sid, on_live, on_level)
        self.armed_total += 1
        self._sync()

    def begin(self, sid, consumer) -> int:
        cap = self.caps[sid]
        cap.consumer = consumer
        cap.state = "streaming"
        held = bytes(cap.held)
        cap.held.clear()
        self._deliver(cap, held)
        return ms_of(len(held))

    def _deliver(self, cap: _Cap, data: bytes) -> None:
        cap.carry += data
        while len(cap.carry) >= CHUNK_BYTES:
            chunk = bytes(cap.carry[:CHUNK_BYTES])
            del cap.carry[:CHUNK_BYTES]
            cap.delivered += len(chunk)
            cap.consumer(chunk)

    def stop(self, sid) -> CaptureStats:
        cap = self.caps.pop(sid, None)
        if cap is None:
            return CaptureStats()
        if cap.state == "streaming" and cap.carry:
            cap.delivered += len(cap.carry)
            cap.consumer(bytes(cap.carry))
            cap.carry.clear()
        self._sync()
        return CaptureStats(audio_ms=ms_of(cap.delivered), buffers=cap.buffers,
                            first_audio_ms=1.0 if cap.buffers else None)

    def cancel(self, sid) -> None:
        self.caps.pop(sid, None)
        self._sync()

    # ---- test controls
    def push(self, ms: int = 40, level: float = 0.5, sid: str | None = None) -> None:
        """Deliver ``ms`` of audio (one buffer) to every capture (or just ``sid``)."""
        data = b"\x01\x00" * (24 * ms)
        for cap in list(self.caps.values()):
            if sid is not None and cap.sid != sid:
                continue
            cap.buffers += 1
            if cap.buffers == 1 and cap.on_live:
                cap.on_live()
            if cap.on_level:
                cap.on_level(level, min(1.0, level + 0.2))
            if cap.state == "armed":
                cap.held += data
            else:
                self._deliver(cap, data)

    def fail(self, message: str = "device disconnected") -> None:
        affected = list(self.caps)
        self.caps.clear()
        self.ok = False
        self.last_error = message
        self._sync()
        if self.on_error:
            self.on_error(message, affected)


__all__ = ["FakeAudio", "MicError"]
