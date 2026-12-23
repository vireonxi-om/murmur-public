"""Factory for a MurmurCore wired to fakes (used by the core service and D-Bus tests)."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from murmur.config import Config
from murmur.history import History
from murmur.service import MurmurCore

from .audio import FakeAudio
from .backends import FakePolisher, FakeSttEngine
from .recorder import Recorder
from .tokens import FakeTokens


@dataclass
class Rig:
    core: MurmurCore
    rec: Recorder
    audio: Any
    stt: FakeSttEngine
    polisher: FakePolisher
    tokens: FakeTokens
    history: History


def make_rig(tmp_path: Path, *, audio: Any = None, stt: FakeSttEngine | None = None,
             polisher: FakePolisher | None = None, tokens: FakeTokens | None = None,
             cfg: Config | None = None, emitter: Any = None, remap: bool = False, **core_kw: Any) -> Rig:
    rec = Recorder()
    audio = audio if audio is not None else FakeAudio()
    stt = stt or FakeSttEngine()
    polisher = polisher or FakePolisher()
    tokens = tokens or FakeTokens()
    history = History(tmp_path / "murmur" / "history.jsonl")

    async def mic_info():
        return {"description": getattr(audio, "description", "Fake Mic")}

    core = MurmurCore(cfg or Config(), tokens=tokens, audio=audio, stt=stt, polisher=polisher,
                      history=history, emitter=emitter if emitter is not None else rec, remap_check=lambda: remap,
                      mic_info=mic_info, **core_kw)
    return Rig(core, rec, audio, stt, polisher, tokens, history)
