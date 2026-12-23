"""io.murmur.Daemon over a private bus: introspection = contract, method/signal round trips."""
import asyncio
import functools
import json
import re
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from dbus_fast import Message, Variant
from dbus_fast import introspection as intr
from dbus_fast.aio import MessageBus

from fakes import FakePolisher, FakeSttEngine, FakeSttError
from fakes.bus import PrivateBus
from fakes.core import make_rig
from murmur import __version__
from murmur.audio import AudioCapture
from murmur.config import AudioConfig
from murmur.service import BUS_NAME, INTERFACE, META_TYPES, OBJECT_PATH, STATUS_TYPES, serve

pytestmark = pytest.mark.dbus
ROOT = Path(__file__).resolve().parents[2]
CONTRACT = ROOT / "docs" / "INTERFACES.md"
CLIP = ROOT / "tests" / "audio" / "02-short-thanks.wav"


@pytest.fixture
def bus_address(monkeypatch):
    pb = PrivateBus()
    try:
        addr = pb.start()
    except RuntimeError as e:
        pytest.skip(str(e))
    monkeypatch.setenv("DBUS_SESSION_BUS_ADDRESS", addr)
    yield addr
    pb.stop()


def _canon(iface: intr.Interface):
    return {
        "methods": {m.name: [(a.name, a.signature, a.direction.value) for a in m.in_args + m.out_args]
                    for m in iface.methods},
        "signals": {s.name: [(a.name, a.signature) for a in s.args] for s in iface.signals},
        "properties": [p.name for p in iface.properties],
    }


def contract_interface() -> intr.Interface:
    text = CONTRACT.read_text()
    xml = re.search(r"```xml\n(.*?)```", text, re.S).group(1)
    return next(i for i in intr.Node.parse(xml).interfaces if i.name == INTERFACE)


async def name_owned(bus: MessageBus) -> bool:
    r = await bus.call(Message(destination="org.freedesktop.DBus", path="/org/freedesktop/DBus",
                               interface="org.freedesktop.DBus", member="NameHasOwner",
                               signature="s", body=[BUS_NAME]))
    return bool(r.body[0])


class Running:
    """serve() in-process on the private bus + a dbus-fast client proxy recording signals."""

    def __init__(self, rig, address):
        self.rig, self.address = rig, address
        self.events: list[tuple[float, str, tuple]] = []

    async def __aenter__(self):
        self.stop = asyncio.Event()
        self.task = asyncio.create_task(serve(self.rig.core, stop=self.stop, handle_signals=False,
                                              bus_address=self.address))
        self.client = await MessageBus(bus_address=self.address).connect()
        for _ in range(300):
            if await name_owned(self.client):
                break
            await asyncio.sleep(0.01)
        node = await self.client.introspect(BUS_NAME, OBJECT_PATH)
        self.node = node
        self.iface = self.client.get_proxy_object(BUS_NAME, OBJECT_PATH, node).get_interface(INTERFACE)
        for name in ("live", "level", "partial", "result", "error", "status_changed"):
            getattr(self.iface, f"on_{name}")(functools.partial(self._on, name))
        await self.rig.core.wait_started(3)
        return self

    def _on(self, name, *args):
        self.events.append((time.monotonic(), name, args))

    async def __aexit__(self, *exc):
        self.stop.set()
        self.rc = await asyncio.wait_for(self.task, 10)
        self.client.disconnect()

    def kinds(self, sid):
        return [k for _, k, a in self.events if a and a[0] == sid]

    def outcomes(self, sid):
        return [(k, a) for _, k, a in self.events if k in ("result", "error") and a[0] == sid]

    async def outcome(self, sid, timeout=5.0):
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            outs = self.outcomes(sid)
            if outs:
                return outs[0]
            await asyncio.sleep(0.005)
        raise TimeoutError(sid)


def v(x):
    return x.value if isinstance(x, Variant) else x


def speak(rig, ms, step=40):
    for _ in range(ms // step):
        rig.audio.push(step)


# ------------------------------------------------------------------------------ contract
async def test_introspection_matches_contract(bus_address, tmp_path):
    rig = make_rig(tmp_path)
    async with Running(rig, bus_address) as svc:
        live = next(i for i in svc.node.interfaces if i.name == INTERFACE)
        assert _canon(live) == _canon(contract_interface())
        raw = await svc.client.call(Message(destination=BUS_NAME, path=OBJECT_PATH,
                                            interface="org.freedesktop.DBus.Introspectable", member="Introspect"))
        root = ET.fromstring(raw.body[0])
        ifc = next(i for i in root.iter("interface") if i.get("name") == INTERFACE)
        gs = next(m for m in ifc.iter("method") if m.get("name") == "GetStatus")
        assert [(a.get("name"), a.get("type"), a.get("direction")) for a in gs.iter("arg")] == [("status", "a{sv}", "out")]
        lv = next(m for m in ifc.iter("signal") if m.get("name") == "Level")
        assert [(a.get("name"), a.get("type")) for a in lv.iter("arg")] == [("session", "s"), ("rms", "d"), ("peak", "d")]
    assert svc.rc == 0


async def test_ping_status_history(bus_address, tmp_path):
    rig = make_rig(tmp_path, remap=True)
    async with Running(rig, bus_address) as svc:
        assert await svc.iface.call_ping() == __version__
        st = await svc.iface.call_get_status()
        assert set(st) == set(STATUS_TYPES)
        assert {k: x.signature for k, x in st.items()} == STATUS_TYPES
        assert st["ready"].value is True and st["remap_installed"].value is True
        assert json.loads(await svc.iface.call_get_history(5)) == []


# ------------------------------------------------------------------------------ sessions
async def test_full_session_over_dbus(bus_address, tmp_path):
    rig = make_rig(tmp_path)
    async with Running(rig, bus_address) as svc:
        sid = "1730000000000-1"
        ctx = {"app_id": Variant("s", "org.gnome.Ptyxis.desktop"), "wm_class": Variant("s", "org.gnome.Ptyxis"),
               "title": Variant("s", "~/src"), "is_terminal": Variant("b", True), "polish": Variant("s", "always")}
        await svc.iface.call_arm(sid, "dictate", ctx)
        speak(rig, 280)
        await svc.iface.call_begin(sid)
        speak(rig, 720)
        await svc.iface.call_finish(sid, {"hands_free": Variant("b", False)})
        kind, (s, text, meta) = await svc.outcome(sid)
        assert kind == "result" and text == "Hello world."
        assert {k: x.signature for k, x in meta.items()} == META_TYPES
        assert v(meta["kind"]) == "insert" and v(meta["audio_ms"]) == 1000 and v(meta["polished"]) is True
        kinds = svc.kinds(sid)
        assert kinds[0] == "live" and kinds[-1] == "result"
        assert kinds.count("level") == 25 and "partial" in kinds
        call = rig.polisher.calls[0]
        assert call["context"] == {"app_id": "org.gnome.Ptyxis.desktop", "wm_class": "org.gnome.Ptyxis",
                                   "title": "~/src", "is_terminal": True, "polish": "always"}
        assert call["polish_mode"] == "always"
        hist = json.loads(await svc.iface.call_get_history(0))
        assert len(hist) == 1 and hist[0]["text"] == "Hello world." and hist[0]["app"] == "org.gnome.Ptyxis.desktop"
        await svc.iface.call_pasted(sid, True, 23)
        assert rig.history.recent(1)[0]["paste_ms"] == 23


async def test_methods_return_immediately(bus_address, tmp_path):
    rig = make_rig(tmp_path, stt=FakeSttEngine(finish_delay=1.0), polisher=FakePolisher(delay=0.2))
    async with Running(rig, bus_address) as svc:
        rtt = []
        for call, args in (("arm", ("s1", "dictate", {})), ("begin", ("s1",))):
            t0 = time.monotonic()
            await getattr(svc.iface, f"call_{call}")(*args)
            rtt.append(time.monotonic() - t0)
            speak(rig, 400)
        t0 = time.monotonic()
        await svc.iface.call_finish("s1", {})
        rtt.append(time.monotonic() - t0)
        assert max(rtt) < 0.05, rtt                  # fire-and-forget: replies never wait for work
        kind, _ = await svc.outcome("s1", timeout=5)
        assert kind == "result" and time.monotonic() - t0 >= 1.0


async def test_cancel_error_and_exactly_one_outcome(bus_address, tmp_path):
    rig = make_rig(tmp_path)
    async with Running(rig, bus_address) as svc:
        # cancelled while armed and while recording: nothing at all
        await svc.iface.call_arm("c1", "dictate", {})
        speak(rig, 120)
        await svc.iface.call_cancel("c1")
        await svc.iface.call_arm("c2", "command", {})
        await svc.iface.call_begin("c2")
        speak(rig, 200)
        await svc.iface.call_cancel("c2")
        # a failing one
        rig.stt.finish_error = FakeSttError("network", "socket closed")
        await svc.iface.call_arm("e1", "dictate", {})
        await svc.iface.call_begin("e1")
        speak(rig, 200)
        await svc.iface.call_finish("e1", {})
        kind, args = await svc.outcome("e1")
        assert kind == "error" and args[1] == "network"
        rig.stt.finish_error = None
        # command mode with a selection, then late duplicate calls
        rig.stt.text = "make it formal"
        await svc.iface.call_arm("k1", "command", {})
        await svc.iface.call_begin("k1")
        speak(rig, 400)
        await svc.iface.call_finish("k1", {"selection": Variant("s", "hey there")})
        await svc.iface.call_finish("k1", {})          # duplicate while processing: ignored
        kind, (_, text, meta) = await svc.outcome("k1")
        assert kind == "result" and v(meta["mode"]) == "command" and "hey there" in text
        await svc.iface.call_cancel("k1")              # after the Result: nothing happens
        await svc.iface.call_begin("k1")
        await asyncio.sleep(0.2)
        assert svc.outcomes("c1") == [] and svc.outcomes("c2") == []
        assert len(svc.outcomes("e1")) == 1 and len(svc.outcomes("k1")) == 1


async def test_status_changed_signal(bus_address, tmp_path):
    rig = make_rig(tmp_path)
    async with Running(rig, bus_address) as svc:
        rig.tokens.set("expired", "Run az login")
        t0 = time.monotonic()
        while time.monotonic() - t0 < 2:
            sc = [a for _, k, a in svc.events if k == "status_changed"]
            if sc and v(sc[-1][0]["auth"]) == "expired":
                break
            await asyncio.sleep(0.01)
        st = sc[-1][0]
        assert v(st["auth"]) == "expired" and v(st["auth_message"]) == "Run az login" and v(st["ready"]) is False
        assert {k: x.signature for k, x in st.items()} == STATUS_TYPES


async def test_second_instance_refuses_name(bus_address, tmp_path):
    rig = make_rig(tmp_path)
    async with Running(rig, bus_address):
        other = make_rig(tmp_path / "other")
        rc = await asyncio.wait_for(serve(other.core, handle_signals=False, bus_address=bus_address), 5)
        assert rc == 2


@pytest.mark.skipif(not CLIP.exists(), reason="corpus clip missing")
async def test_file_capture_session_over_dbus(bus_address, tmp_path):
    audio = AudioCapture(AudioConfig(source=f"file:{CLIP}"))
    rig = make_rig(tmp_path, audio=audio)
    async with Running(rig, bus_address) as svc:
        dur = audio.duration_s
        t_arm = time.monotonic()
        await svc.iface.call_arm("f1", "dictate", {"app_id": Variant("s", "x")})
        await asyncio.sleep(0.3)
        await svc.iface.call_begin("f1")
        await asyncio.sleep(dur - 0.3 + 0.05)
        await svc.iface.call_finish("f1", {})
        kind, (_, text, meta) = await svc.outcome("f1")
        assert kind == "result"
        assert abs(v(meta["audio_ms"]) - dur * 1000) <= 2
        live_t = next(t for t, k, a in svc.events if k == "live" and a[0] == "f1")
        assert live_t - t_arm < 0.05
        levels = [t for t, k, a in svc.events if k == "level" and a[0] == "f1"]
        rate = (len(levels) - 1) / (levels[-1] - levels[0])
        assert 35 <= rate <= 45, rate
        assert len(rig.stt.utterances["f1"].fed) == round(dur * 48000)


@pytest.mark.parametrize("bad", ["nul\x00byte in transcript", "emoji half \ud83d in transcript"])
async def test_unmarshallable_text_still_gets_exactly_one_outcome(bus_address, tmp_path, bad):
    """DR-5: a transcript with NUL or a lone surrogate reaches the client as a (cleaned) Result instead
    of no signal at all (the extension used to wait for its 20 s timeout)."""
    rig = make_rig(tmp_path, stt=FakeSttEngine(text=bad))
    async with Running(rig, bus_address) as svc:
        await svc.iface.call_arm("u1", "dictate", {})
        await svc.iface.call_begin("u1")
        speak(rig, 600)
        await svc.iface.call_finish("u1", {})
        kind, (_, text, meta) = await svc.outcome("u1", timeout=3)
        assert kind == "result" and "\x00" not in text and "\x00" not in v(meta["raw"])
        await asyncio.sleep(0.1)
        assert len(svc.outcomes("u1")) == 1
