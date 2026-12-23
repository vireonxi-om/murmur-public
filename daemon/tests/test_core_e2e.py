"""End to end: the real ``python -m murmur`` service (real STT/LLM backends, Azure) on a private bus,
a WAV file as the microphone, driven over D-Bus exactly like the extension does.

Opt-in (uses Azure inference): MURMUR_TEST_AZURE=1. History goes to a temp XDG_DATA_HOME.
"""
import asyncio
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from dbus_fast import Message, Variant
from dbus_fast.aio import MessageBus

from fakes.bus import PrivateBus
from murmur.service import BUS_NAME, INTERFACE, OBJECT_PATH

pytestmark = [pytest.mark.azure, pytest.mark.dbus,
              pytest.mark.skipif(os.environ.get("MURMUR_TEST_AZURE") != "1", reason="set MURMUR_TEST_AZURE=1")]
DAEMON = Path(__file__).resolve().parents[1]
AUDIO = DAEMON.parent / "tests" / "audio"
CORPUS = {e["file"]: e for e in json.loads((AUDIO / "corpus.json").read_text())}


def v(x):
    return x.value if isinstance(x, Variant) else x


async def _owned(bus):
    r = await bus.call(Message(destination="org.freedesktop.DBus", path="/org/freedesktop/DBus",
                               interface="org.freedesktop.DBus", member="NameHasOwner", signature="s", body=[BUS_NAME]))
    return bool(r.body[0])


@pytest.mark.parametrize("clip,mode,selection", [
    ("03-fillers.wav", "dictate", None),
    ("19-command-formal.wav", "command", "hey can u send me the numbers by tmrw? need them for the deck. thx"),
])
async def test_daemon_over_dbus_with_azure(tmp_path, clip, mode, selection):
    wav = AUDIO / clip
    dur = CORPUS[clip]["duration_s"]
    pb = PrivateBus()
    addr = pb.start()
    env = dict(os.environ, DBUS_SESSION_BUS_ADDRESS=addr, MURMUR_AUDIO_SOURCE=f"file:{wav}",
               XDG_DATA_HOME=str(tmp_path / "data"), PYTHONPATH=str(DAEMON))
    log_path = tmp_path / "murmurd.log"
    proc = subprocess.Popen([sys.executable, "-m", "murmur"], cwd=DAEMON, env=env,
                            stdout=subprocess.DEVNULL, stderr=open(log_path, "w"))
    report = {"clip": clip, "mode": mode}
    try:
        bus = await MessageBus(bus_address=addr).connect()
        t0 = time.monotonic()
        while not await _owned(bus):
            assert proc.poll() is None, log_path.read_text()
            await asyncio.sleep(0.02)
        report["name_owned_ms"] = round((time.monotonic() - t0) * 1000)
        node = await bus.introspect(BUS_NAME, OBJECT_PATH)
        iface = bus.get_proxy_object(BUS_NAME, OBJECT_PATH, node).get_interface(INTERFACE)
        events = []
        for name in ("live", "level", "partial", "result", "error", "status_changed"):
            getattr(iface, f"on_{name}")(lambda *a, _n=name: events.append((time.monotonic(), _n, a)))
        # wait until the STT socket is warm (StatusChanged / GetStatus)
        while True:
            st = await iface.call_get_status()
            if v(st["warm"]) and v(st["ready"]):
                break
            assert time.monotonic() - t0 < 30, {k: v(x) for k, x in st.items()}
            await asyncio.sleep(0.05)
        report["warm_after_ms"] = round((time.monotonic() - t0) * 1000)
        results = []
        for i in range(2):                                  # second round = everything warm
            sid = f"{int(time.monotonic() * 1e6)}-{i + 1}"
            ctx = {"app_id": Variant("s", "org.gnome.TextEditor.desktop"), "is_terminal": Variant("b", False),
                   "polish": Variant("s", "smart")}
            t_arm = time.monotonic()
            await iface.call_arm(sid, mode, ctx)
            await asyncio.sleep(0.7)                        # HOLD_MS - ARM_MS
            await iface.call_begin(sid)
            await asyncio.sleep(max(0.0, dur - 0.7) + 0.03)
            extra = {} if selection is None else {"selection": Variant("s", selection)}
            t_fin = time.monotonic()
            await iface.call_finish(sid, extra)
            while not any(k in ("result", "error") and a[0] == sid for _, k, a in events):
                assert time.monotonic() - t_fin < 20
                await asyncio.sleep(0.002)
            t_out, kind, args = next((t, k, a) for t, k, a in events if k in ("result", "error") and a[0] == sid)
            assert kind == "result", args
            _, text, meta = args
            live = next(t for t, k, a in events if k == "live" and a[0] == sid)
            levels = [t for t, k, a in events if k == "level" and a[0] == sid]
            results.append({
                "text": text, "raw": v(meta["raw"]), "kind": v(meta["kind"]), "mode": v(meta["mode"]),
                "arm_to_live_ms": round((live - t_arm) * 1000, 1),
                "level_hz": round((len(levels) - 1) / (levels[-1] - levels[0]), 1),
                "partials": sum(1 for _, k, a in events if k == "partial" and a[0] == sid),
                "stt_final_ms": v(meta["stt_final_ms"]), "llm_ms": v(meta["llm_ms"]),
                "total_ms": v(meta["total_ms"]), "client_release_to_result_ms": round((t_out - t_fin) * 1000),
                "audio_ms": v(meta["audio_ms"]),
            })
            assert text and v(meta["audio_ms"]) >= dur * 1000 - 50
            await iface.call_pasted(sid, True, 12)
        report["sessions"] = results
        hist = json.loads(await iface.call_get_history(10))
        assert len(hist) == 2
        bus.disconnect()
    finally:
        proc.send_signal(signal.SIGTERM)
        rc = proc.wait(10)
        pb.stop()
    print("\nE2E " + json.dumps(report, ensure_ascii=False, indent=1))
    logtext = log_path.read_text()
    assert rc == 0, logtext
    assert "murmurd stopped" in logtext
    assert "Bearer" not in logtext and "eyJ" not in logtext
    hist_file = tmp_path / "data" / "murmur" / "history.jsonl"
    assert oct(hist_file.stat().st_mode & 0o777) == "0o600"
