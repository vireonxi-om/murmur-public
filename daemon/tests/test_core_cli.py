"""CLI: --help/--version, doctor (private bus, key auth), simulate (in-process, fakes)."""
import argparse
import contextlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from fakes import FakePolisher, FakeSttEngine, FakeTokens
from fakes.bus import PrivateBus
from murmur import __main__ as cli
from murmur import __version__
from murmur import service as service_mod
from murmur.config import Config

DAEMON = Path(__file__).resolve().parents[1]
ROOT = DAEMON.parent
CLIP = ROOT / "tests" / "audio" / "02-short-thanks.wav"


def run_cli(*args, env=None, timeout=60):
    e = dict(os.environ)
    e.update(env or {})
    e["PYTHONPATH"] = str(DAEMON)
    return subprocess.run([sys.executable, "-m", "murmur", *args], cwd=DAEMON, env=e,
                          capture_output=True, text=True, timeout=timeout)


def test_help_and_version():
    r = run_cli("--help")
    assert r.returncode == 0 and "doctor" in r.stdout and "simulate" in r.stdout
    r = run_cli("--version")
    assert r.returncode == 0 and __version__ in r.stdout
    r = run_cli("simulate", "--help")
    assert r.returncode == 0 and "--selection" in r.stdout and "--mode" in r.stdout


@pytest.mark.dbus
def test_doctor_on_private_bus_never_prints_the_key():
    pb = PrivateBus()
    try:
        addr = pb.start()
    except RuntimeError as e:
        pytest.skip(str(e))
    try:
        secret = "k" * 32
        r = run_cli("doctor", "--no-azure", "--json",
                    env={"DBUS_SESSION_BUS_ADDRESS": addr, "MURMUR_AZURE_AUTH": "key", "MURMUR_AZURE_KEY": secret,
                         "MURMUR_CONFIG": "/nonexistent/murmur.toml"})
    finally:
        pb.stop()
    assert r.returncode in (0, 1), r.stderr
    assert secret not in r.stdout + r.stderr
    rows = {x["check"]: x for x in json.loads(r.stdout)}
    assert set(rows) >= {"microphone", "azure token", "stt / llm", "d-bus name", "g203 remap"}
    assert rows["azure token"]["status"] == "OK"
    assert rows["stt / llm"]["status"] == "SKIP"
    assert rows["d-bus name"]["status"] == "OK" and "free" in rows["d-bus name"]["detail"]
    assert rows["g203 remap"]["status"] in ("OK", "WARN")


def _sim_args(file, **kw):
    ns = dict(file=str(file), mode="dictate", selection=None, hold_ms=300, tail_ms=0, polish="smart", quality="fast",
              app="org.gnome.TextEditor.desktop", terminal=False, json=True, verbose=False)
    ns.update(kw)
    return argparse.Namespace(**ns)


@pytest.mark.skipif(not CLIP.exists(), reason="corpus clip missing")
@pytest.mark.parametrize("mode,selection,expect_mode", [("dictate", None, "dictate"),
                                                        ("command", "Some text", "command"),
                                                        ("command", "", "write")])
async def test_simulate_with_fakes(monkeypatch, tmp_path, mode, selection, expect_mode):
    stt, pol = FakeSttEngine(text="okay thanks"), FakePolisher()
    monkeypatch.setattr(service_mod, "make_backends", lambda cfg, tokens: (stt, pol))
    monkeypatch.setattr(service_mod, "TokenProvider", lambda azure: FakeTokens())
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = await cli.simulate(Config(), _sim_args(CLIP, mode=mode, selection=selection))
    assert not (tmp_path / "xdg").exists()               # simulate never writes the user's history
    rep = json.loads(out.getvalue())
    assert rc == 0 and rep["outcome"] == "Result"
    assert rep["mode"] == expect_mode and rep["raw"] == "okay thanks"
    assert rep["reference_verbatim"] == "Okay, thanks!"
    assert abs(rep["audio_ms"] - 1820) <= 2              # the whole clip reached the STT
    assert rep["arm_to_live_ms"] is not None and rep["arm_to_live_ms"] < 50
    assert rep["levels"] > 60 and rep["partials"] >= 1
    assert pol.calls[0]["selection"] == (selection or None)


async def test_simulate_resolves_corpus_names_and_missing_files(capsys):
    if CLIP.exists():
        assert cli._resolve_audio("02-short-thanks") == CLIP
        assert cli._resolve_audio("02") == CLIP
    rc = await cli.simulate(Config(), _sim_args("/nonexistent/x.wav"))
    assert rc == 2 and "not found" in capsys.readouterr().err


def test_build_core_keeps_an_empty_history(monkeypatch, tmp_path):
    from murmur.history import History
    monkeypatch.setattr(service_mod, "make_backends", lambda cfg, tokens: (FakeSttEngine(), FakePolisher()))
    h = History(tmp_path / "h.jsonl")
    assert len(h) == 0                                    # falsy, must still be used
    core = service_mod.build_core(Config(), history=h, prime_mic=False)
    assert core.history is h
