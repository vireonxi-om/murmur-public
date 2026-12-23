"""murmurd command line (docs/DAEMON-INTERNALS.md §D).

    python -m murmur                 run the D-Bus service (systemd: Type=dbus, BusName=io.murmur.Daemon)
    python -m murmur doctor          health checks: mic, provider credential, STT/LLM warm-up, D-Bus name, G203 remap
    python -m murmur simulate F.wav [--mode dictate|command] [--selection TEXT]
                                     Arm/Begin/Finish in-process with F.wav as the mic (real-time pace);
                                     prints transcript, final text and timings

Global options: ``--config PATH`` (default ~/.config/murmur/config.toml), ``--debug`` (DEBUG logs;
``MURMUR_DEBUG=1`` also logs transcripts). Logs go to stderr (journald under systemd).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from . import __version__
from .config import Config, load_config

log = logging.getLogger("murmur")

PROJECT_AUDIO = Path(__file__).resolve().parents[2] / "tests" / "audio"


def setup_logging(debug: bool = False) -> None:
    level = logging.DEBUG if debug or os.environ.get("MURMUR_DEBUG") == "1" else logging.INFO
    if os.environ.get("JOURNAL_STREAM") or os.environ.get("INVOCATION_ID"):
        fmt = "%(levelname)s %(name)s: %(message)s"          # journald adds the time
    else:
        fmt = "%(asctime)s.%(msecs)03d %(levelname)s %(name)s: %(message)s"
    logging.basicConfig(level=level, format=fmt, datefmt="%H:%M:%S", stream=sys.stderr, force=True)
    for noisy in ("websockets", "httpx", "httpcore", "hpack", "h2", "asyncio"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


# ------------------------------------------------------------------------------------- run
async def _run(cfg: Config) -> int:
    from .service import build_core, serve
    try:
        core = build_core(cfg)
    except ImportError as e:
        log.error("STT/polish backends are not available (%s)", e)
        return 4
    return await serve(core)


# ------------------------------------------------------------------------------------- simulate
class _SimEmitter:
    """Collects the session's signals with timestamps (Emitter protocol)."""

    def __init__(self, verbose: bool = False) -> None:
        self.events: list[tuple[float, str, tuple]] = []
        self.verbose = verbose
        self._outcome: asyncio.Future | None = None

    def _add(self, kind: str, *args: Any) -> None:
        self.events.append((time.monotonic(), kind, args))
        if kind in ("Result", "Error") and self._outcome is not None and not self._outcome.done():
            self._outcome.set_result((kind, args))

    def live(self, sid): self._add("Live", sid)
    def level(self, sid, rms, peak): self._add("Level", sid, rms, peak)

    def partial(self, sid, text):
        self._add("Partial", sid, text)
        if self.verbose:
            print(f"  … {text}", file=sys.stderr)

    def result(self, sid, text, meta): self._add("Result", sid, text, meta)
    def error(self, sid, code, message): self._add("Error", sid, code, message)
    def status_changed(self, status): self._add("StatusChanged", status)

    def first(self, kind: str) -> tuple[float, tuple] | None:
        for t, k, a in self.events:
            if k == kind:
                return t, a
        return None

    def count(self, kind: str) -> int:
        return sum(1 for _, k, _ in self.events if k == kind)

    async def outcome(self, timeout: float) -> tuple[str, tuple]:
        for _, k, a in self.events:
            if k in ("Result", "Error"):
                return k, a
        self._outcome = asyncio.get_running_loop().create_future()
        return await asyncio.wait_for(self._outcome, timeout)


def _resolve_audio(name: str) -> Path:
    p = Path(name).expanduser()
    if p.is_file():
        return p.resolve()
    for cand in (PROJECT_AUDIO / name, PROJECT_AUDIO / (name + ".wav"), PROJECT_AUDIO / Path(name).name):
        if cand.is_file():
            return cand.resolve()
    hits = sorted(PROJECT_AUDIO.glob(Path(name).name + "*.wav"))
    if hits:
        return hits[0].resolve()
    raise FileNotFoundError(name)


def _corpus_entry(path: Path) -> dict[str, Any] | None:
    corpus = path.parent / "corpus.json"
    try:
        for e in json.loads(corpus.read_text()):
            if e.get("file") == path.name:
                return e
    except (OSError, ValueError):
        pass
    return None


async def simulate(cfg: Config, args: argparse.Namespace) -> int:
    from .history import History
    from .service import build_core
    try:
        path = _resolve_audio(args.file)
    except FileNotFoundError:
        print(f"audio file not found: {args.file}", file=sys.stderr)
        return 2
    cfg.audio.source = f"file:{path}"
    rec = _SimEmitter(verbose=args.verbose)
    tmp = tempfile.TemporaryDirectory(prefix="murmur-sim-")
    try:
        try:
            core = build_core(cfg, emitter=rec, prime_mic=False,
                              history=History(Path(tmp.name) / "history.jsonl"))
        except ImportError as e:
            print(f"STT/polish backends are not available: {e}", file=sys.stderr)
            return 4
        eos = asyncio.Event()
        core.audio.on_eos = eos.set
        t_start = time.monotonic()
        await core.start()
        started = await core.wait_started(timeout=45)
        t_ready = time.monotonic()
        status = core.get_status()
        if not started:
            print("warning: backends still starting after 45 s", file=sys.stderr)
        if status["auth"] != "ok":
            print(f"warning: provider auth {status['auth']}: {status['auth_message']}", file=sys.stderr)
        duration = core.audio.duration_s or 0.0
        sid = f"{int(time.monotonic() * 1e6)}-1"
        ctx = {"app_id": args.app, "polish": args.polish, "is_terminal": args.terminal,
               "title": "murmur simulate", "quality": getattr(args, "quality", "fast")}
        extra: dict[str, Any] = {}
        if args.selection is not None:
            extra["selection"] = args.selection
        t_arm = time.monotonic()
        core.arm(sid, args.mode, ctx)
        await asyncio.sleep(max(0, args.hold_ms) / 1000)
        t_begin = time.monotonic()
        core.begin(sid)
        try:
            await asyncio.wait_for(eos.wait(), duration + 10)
        except asyncio.TimeoutError:
            pass
        if args.tail_ms:
            await asyncio.sleep(args.tail_ms / 1000)
        t_finish = time.monotonic()
        core.finish(sid, extra)
        try:
            kind, out = await rec.outcome(timeout=30)
        except asyncio.TimeoutError:
            kind, out = "Error", (sid, "timeout", "no Result/Error within 30 s")
        t_out = time.monotonic()
        live = rec.first("Live")
        partial = rec.first("Partial")
        report: dict[str, Any] = {
            "file": str(path), "duration_s": round(duration, 3), "mode": args.mode,
            "startup_ms": {k: round(v) for k, v in core.startup_ms.items()},
            "ready_after_ms": round((t_ready - t_start) * 1000), "warm": status["warm"],
            "auth": status["auth"],
            "arm_to_live_ms": round((live[0] - t_arm) * 1000, 1) if live else None,
            "hold_ms": round((t_begin - t_arm) * 1000),
            "partials": rec.count("Partial"),
            "first_partial_after_begin_ms": round((partial[0] - t_begin) * 1000) if partial else None,
            "levels": rec.count("Level"),
            "wall_release_to_outcome_ms": round((t_out - t_finish) * 1000),
            "outcome": kind,
        }
        if kind == "Result":
            _, text, meta = out
            report.update({"raw": meta.get("raw", ""), "text": text,
                           **{k: (round(v) if isinstance(v, float) else v) for k, v in meta.items() if k != "raw"}})
        else:
            report.update({"code": out[1], "message": out[2]})
        ref = _corpus_entry(path)
        if ref:
            report["reference_verbatim"] = ref.get("verbatim", "")
            report["reference_polished"] = ref.get("expected_example") or ref.get("polished", "")
        await core.close()
    finally:
        tmp.cleanup()
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=1))
    else:
        _print_sim(report)
    return 0 if kind == "Result" else 1


def _print_sim(r: dict[str, Any]) -> None:
    print(f"file          {r['file']} ({r['duration_s']} s), mode {r['mode']}")
    print(f"startup       ready after {r['ready_after_ms']} ms {r['startup_ms']}, warm={r['warm']}, auth={r['auth']}")
    print(f"capture       Live {r['arm_to_live_ms']} ms after Arm; Begin at +{r['hold_ms']} ms; "
          f"{r['levels']} Level signals; {r['partials']} partials (first {r['first_partial_after_begin_ms']} ms after Begin)")
    if r["outcome"] == "Result":
        print(f"raw           {r['raw']!r}")
        print(f"text          {r['text']!r}")
        if r.get("reference_verbatim"):
            print(f"reference     {r['reference_verbatim']!r}")
            print(f"expected      {r['reference_polished']!r}")
        print(f"result        kind={r['kind']} mode={r['mode']} polished={r['polished']} "
              f"stt={r['stt_model']} llm={r['llm_model'] or '-'}")
        print(f"timings       release->final transcript {r['stt_final_ms']} ms, polish {r['llm_ms']} ms, "
              f"release->Result {r['total_ms']} ms (wall {r['wall_release_to_outcome_ms']} ms), audio {r['audio_ms']} ms")
    else:
        print(f"ERROR         {r['code']}: {r['message']} (after {r['wall_release_to_outcome_ms']} ms)")


# ------------------------------------------------------------------------------------- doctor
async def doctor(cfg: Config, args: argparse.Namespace) -> int:
    from .audio import AudioCapture, default_source_info
    from .auth import AuthError, TokenProvider
    from .service import BUS_NAME, G203_KBD_NAME, check_remap_installed

    rows: list[tuple[str, str, str]] = []

    def add(check: str, status: str, detail: str) -> None:
        rows.append((check, status, detail))
        if not args.json:
            print(f"  {check:<18} {status:<5} {detail}", flush=True)

    if not args.json:
        print(f"murmurd {__version__} doctor")
    # 1. microphone (read-only unless --capture)
    if cfg.audio.source.startswith("file:"):
        add("microphone", "WARN", f"audio.source is a test file ({cfg.audio.source})")
    else:
        info = await default_source_info()
        if not info.get("description"):
            add("microphone", "FAIL", "no default PipeWire source (wpctl inspect @DEFAULT_AUDIO_SOURCE@)")
        else:
            state = info.get("state", "?")
            awake = state in ("idle", "running")
            timeout = info.get("suspend_timeout")
            add("microphone", "OK" if awake else "WARN",
                f"{info['description']}: node {state}"
                + (", no-suspend rule active" if timeout == "0" else ", WirePlumber may suspend it (first audio ~760 ms)"))
        if args.capture:
            cap = AudioCapture(cfg.audio)
            await cap.start(prime=False)
            ms = await cap.prime() if cap.ok else None
            await cap.close()
            if ms is None:
                add("mic first audio", "FAIL", cap.last_error or "no audio within 3 s")
            else:
                add("mic first audio", "OK" if ms < 100 else "WARN", f"{ms:.0f} ms from READY to the first buffer")
    # 2. provider credential
    tokens = TokenProvider(cfg.azure)
    label = "Harbor token" if tokens.mode == "harbor" else "azure token"
    token_ok = False
    try:
        await tokens.prime()
        token_ok = True
        left = tokens.seconds_left()
        add(label, "OK", f"{tokens.mode}: valid for {left / 60:.0f} min"
            + (f" (az {tokens.last_fetch_ms:.0f} ms)" if tokens.last_fetch_ms else "")
            if left != float("inf") else ("chatgpt.token loaded" if tokens.mode == "harbor" else "key from MURMUR_AZURE_KEY"))
    except AuthError as e:
        add(label, "FAIL", tokens.message or str(e))
    # 3/4. backends
    if args.no_azure:
        add("stt / llm", "SKIP", "--no-azure")
    elif not token_ok:
        add("stt / llm", "SKIP", "no provider credentials")
    else:
        try:
            from .polish import Polisher
            from .stt import SttEngine
        except ImportError as e:
            add("backends", "FAIL", f"not importable: {e}")
        else:
            engine = SttEngine(cfg.stt, cfg.azure, tokens, dictionary_path=cfg.polish.dictionary_path)
            t0 = time.monotonic()
            try:
                if engine.harbor:
                    from .harbor import session
                    async with session(engine) as ws:
                        await ws.send('{"type":"session.close"}')
                    add("Live session", "OK", f"{cfg.stt.model} via Harbor")
                else:
                    await asyncio.wait_for(engine.start(), 20)
                    while not engine.warm and time.monotonic() - t0 < 10:
                        await asyncio.sleep(0.02)
                    dt = (time.monotonic() - t0) * 1000
                    add("stt warm connect", "OK" if engine.warm else "FAIL",
                        f"{cfg.stt.model}: {'warm' if engine.warm else 'not warm'} after {dt:.0f} ms")
            except Exception as e:  # noqa: BLE001
                add("stt warm connect", "FAIL", f"{cfg.stt.model}: {type(e).__name__}: {str(e)[:150]}")
            finally:
                await asyncio.wait_for(engine.close(), 5)
            llm = cfg.polish.command_model if engine.harbor else cfg.polish.model
            pol = Polisher(cfg.polish, cfg.azure, tokens)
            try:
                t0 = time.monotonic()
                await asyncio.wait_for(pol.start(), 15)          # opens TCP+TLS+HTTP/2
                first = (time.monotonic() - t0) * 1000
                ping = getattr(pol, "ping", None)
                rtt = await asyncio.wait_for(ping(), 15) if callable(ping) else None
                if callable(ping) and rtt is None:
                    add("llm ping", "FAIL", f"{llm}: {pol.base if hasattr(pol, 'base') else ''} unreachable")
                else:
                    add("llm ping", "OK", f"{llm}: connect {first:.0f} ms"
                        + (f", warm round trip {rtt:.0f} ms" if rtt is not None else ""))
            except Exception as e:  # noqa: BLE001
                add("llm ping", "FAIL", f"{llm}: {type(e).__name__}: {str(e)[:150]}")
            finally:
                await asyncio.wait_for(pol.close(), 5)
    await tokens.close()
    # 5. D-Bus name
    try:
        from dbus_fast import Message
        from dbus_fast.aio import MessageBus
        bus = await MessageBus().connect()
        reply = await bus.call(Message(destination="org.freedesktop.DBus", path="/org/freedesktop/DBus",
                                       interface="org.freedesktop.DBus", member="NameHasOwner",
                                       signature="s", body=[BUS_NAME]))
        owned = bool(reply.body and reply.body[0])
        if owned:
            pid = await bus.call(Message(destination="org.freedesktop.DBus", path="/org/freedesktop/DBus",
                                         interface="org.freedesktop.DBus", member="GetConnectionUnixProcessID",
                                         signature="s", body=[BUS_NAME]))
            add("d-bus name", "OK", f"{BUS_NAME} owned by pid {pid.body[0] if pid.body else '?'} (murmurd running)")
        else:
            add("d-bus name", "OK", f"{BUS_NAME} is free")
        bus.disconnect()
    except Exception as e:  # noqa: BLE001
        add("d-bus name", "FAIL", f"no session bus: {e}")
    # 6. G203 remap
    present = any(Path(p, "device/name").is_file() and Path(p, "device/name").read_text().strip() == G203_KBD_NAME
                  for p in map(str, Path("/sys/class/input").glob("event*")))
    if check_remap_installed():
        add("g203 remap", "OK", "KEYBOARD_KEY_70019=f14 applied" if present else "hwdb installed (mouse not plugged in)")
    else:
        add("g203 remap", "WARN", ("mouse present but " if present else "") +
            "remap not installed: sudo install -m 644 packaging/70-murmur-g203.hwdb /etc/udev/hwdb.d/ && "
            "sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input")
    # 7. G203 onboard mode (OpenRGB and similar tools switch it to host mode: buttons go plain)
    from . import g203
    try:
        mode = g203.get_mode()
        if mode is None:
            add("g203 mode", "OK", "mouse not plugged in")
        elif mode == g203.MODE_ONBOARD:
            add("g203 mode", "OK", "onboard (side buttons use the stored profile)")
        else:
            add("g203 mode", "WARN", "host mode: the side buttons are plain Back/Forward. "
                "Run: ~/.local/share/murmur/venv/bin/python -m murmur fix-mouse")
    except Exception as e:  # noqa: BLE001
        add("g203 mode", "WARN", f"could not read the mouse mode: {e}")
    if args.json:
        print(json.dumps([{"check": c, "status": s, "detail": d} for c, s, d in rows], indent=1))
    return 1 if any(s == "FAIL" for _, s, _ in rows) else 0


def fix_mouse() -> int:
    """Put the G203 back in onboard mode so the side buttons use the stored profile again."""
    from . import g203
    try:
        changed = g203.set_onboard()
    except Exception as e:  # noqa: BLE001
        print(f"could not fix the mouse: {e}")
        return 1
    print("mouse switched back to onboard mode" if changed else "mouse already in onboard mode")
    return 0


# ------------------------------------------------------------------------------------- main
def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m murmur", description="murmurd: Murmur dictation daemon")
    ap.add_argument("--version", action="version", version=f"murmurd {__version__}")
    ap.add_argument("--config", help="config file (default ~/.config/murmur/config.toml)")
    ap.add_argument("--debug", action="store_true", help="debug logging (MURMUR_DEBUG=1 also logs transcripts)")
    sub = ap.add_subparsers(dest="cmd", metavar="{run,doctor,simulate,fix-mouse}")
    sub.add_parser("run", help="run the D-Bus service (default)")
    sub.add_parser("fix-mouse", help="put the G203 back in onboard mode (after OpenRGB etc. switched it to host mode)")
    d = sub.add_parser("doctor", help="check mic, provider credential, STT/LLM warm-up, D-Bus name, G203 remap")
    d.add_argument("--capture", action="store_true", help="also open the mic briefly to time the first audio")
    d.add_argument("--no-azure", action="store_true", help="skip the STT/LLM connection checks")
    d.add_argument("--json", action="store_true")
    s = sub.add_parser("simulate", help="run one dictation in-process with a WAV file as the mic")
    s.add_argument("file", help="WAV (or any GStreamer-decodable) file; bare corpus names work too")
    s.add_argument("--mode", choices=("dictate", "command"), default="dictate")
    s.add_argument("--selection", default=None, help="command mode: the selected text ('' = write mode)")
    s.add_argument("--hold-ms", type=int, default=700, help="Arm -> Begin delay (default 700 = 1000-300)")
    s.add_argument("--tail-ms", type=int, default=0, help="wait after the file ends before Finish")
    s.add_argument("--polish", choices=("smart", "always", "off"), default="smart")
    s.add_argument("--quality", choices=("fast", "accurate"), default="fast",
                   help="Arm.context quality (accurate = GSettings accuracy-mode: longer cleanup deadline)")
    s.add_argument("--app", default="org.gnome.TextEditor.desktop", help="app_id in the Arm context")
    s.add_argument("--terminal", action="store_true", help="is_terminal=true in the Arm context")
    s.add_argument("--json", action="store_true")
    s.add_argument("-v", "--verbose", action="store_true", help="print partial transcripts")
    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    setup_logging(args.debug)
    cmd = args.cmd or "run"
    if cmd in ("doctor", "simulate") and not args.debug and os.environ.get("MURMUR_DEBUG") != "1":
        logging.getLogger().setLevel(logging.WARNING)       # keep the CLI output readable
    if cmd == "fix-mouse":
        return fix_mouse()
    cfg = load_config(args.config)
    try:
        if cmd == "run":
            return asyncio.run(_run(cfg))
        if cmd == "doctor":
            return asyncio.run(doctor(cfg, args))
        if cmd == "simulate":
            return asyncio.run(simulate(cfg, args))
    except KeyboardInterrupt:
        return 130
    return 64


if __name__ == "__main__":
    sys.exit(main())
