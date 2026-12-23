"""Test doubles for murmurd's core tests (no Azure, no microphone, no backends track needed).

They follow the contracts in docs/DAEMON-INTERNALS.md §B: ``FakeSttEngine``/``FakeUtterance``
(SttEngine/Utterance), ``FakePolisher`` (Polisher), ``FakeTokens`` (TokenProvider) and
``FakeAudio`` (AudioCapture with manual, instant audio delivery).
"""
from .audio import FakeAudio
from .backends import (FakePolisher, FakePolishResult, FakeSttEngine, FakeSttError, FakeSttResult,
                       FakeUtterance)
from .recorder import Recorder
from .tokens import FakeTokens

__all__ = ["FakeAudio", "FakePolisher", "FakePolishResult", "FakeSttEngine", "FakeSttError",
           "FakeSttResult", "FakeUtterance", "FakeTokens", "Recorder"]
