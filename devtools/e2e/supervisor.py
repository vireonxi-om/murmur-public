#!/usr/bin/env python3
"""E2E daemon supervisor (TEST ONLY): runs the REAL murmurd (`python -m murmur`) on the PRIVATE
session bus of devtools/headless-shell.sh and (re)starts / signals it on command.

Started by devtools/e2e/run-e2e.sh as a harness `--client`, so it inherits the private
DBUS_SESSION_BUS_ADDRESS and MURMUR_HX_TAG (the harness sweeps every tagged process at the end).
Refuses to run unless the session bus is a harness bus (/tmp/murmur-hx.*): the real daemon must
never register on the desktop session bus.

Every daemon gets
  PYTHONPATH=<repo>/daemon, MURMUR_AUDIO_SOURCE=file:<clip>  (each Arm plays the clip from its start)
  XDG_CONFIG_HOME / XDG_DATA_HOME / XDG_CACHE_HOME / XDG_STATE_HOME under --xdg (history, config)
  a config.toml there that points polish.dictionary_path into --xdg as well
  MURMUR_DEBUG / MURMUR_CONFIG removed (no transcripts in the log, no foreign config)
stdout+stderr -> <out>/daemon.log (appended; one header line per start).

Protocol (same style as the GTK test clients; t_us = CLOCK_MONOTONIC us, the clock of
GLib.get_monotonic_time() in gnome-shell):
  commands  <out>/sup-cmd.jsonl  {"id": N, "cmd": "start", "clip": "/abs/x.wav" [, "env": {"MURMUR_CONFIG": ...}]}
                                 {"id": N, "cmd": "signal", "sig": "KILL"|"TERM"|"INT"}
                                 {"id": N, "cmd": "stop"}   (TERM, KILL after 5 s)
                                 {"id": N, "cmd": "quit"}
  events    <out>/sup.jsonl      ready, ack{id,...}, spawned{pid,clip,n}, signalled{pid,sig},
                                 exited{pid,rc,alive_ms}
"""
import argparse
import json
import os
import signal
import subprocess
import sys
import time

ap = argparse.ArgumentParser()
ap.add_argument("--out", required=True)
ap.add_argument("--py", required=True, help="python of the daemon venv")
ap.add_argument("--daemon-dir", required=True, help="<repo>/daemon (PYTHONPATH + cwd)")
ap.add_argument("--xdg", required=True, help="base dir for the daemon's XDG dirs")
ARGS = ap.parse_args()

OUT = os.path.abspath(ARGS.out)
CMD_PATH = os.path.join(OUT, "sup-cmd.jsonl")
LOG_PATH = os.path.join(OUT, "sup.jsonl")
DAEMON_LOG = os.path.join(OUT, "daemon.log")
_log = open(LOG_PATH, "a", buffering=1, encoding="utf-8")


def now_us() -> int:
    return time.monotonic_ns() // 1000


def log(ev: str, **kw) -> None:
    kw["ev"] = ev
    kw["t_us"] = now_us()
    _log.write(json.dumps(kw, ensure_ascii=False) + "\n")


bus = os.environ.get("DBUS_SESSION_BUS_ADDRESS", "")
if "/tmp/murmur-hx." not in bus:
    log("refused", reason="DBUS_SESSION_BUS_ADDRESS is not a headless-shell private bus", bus=bus)
    print("supervisor: refusing to start murmurd outside the harness private bus", file=sys.stderr)
    sys.exit(2)

XDG = os.path.abspath(ARGS.xdg)
DIRS = {k: os.path.join(XDG, d) for k, d in (("XDG_CONFIG_HOME", "config"), ("XDG_DATA_HOME", "data"),
                                             ("XDG_CACHE_HOME", "cache"), ("XDG_STATE_HOME", "state"))}
for d in DIRS.values():
    os.makedirs(d, mode=0o700, exist_ok=True)
CONF_DIR = os.path.join(DIRS["XDG_CONFIG_HOME"], "murmur")
os.makedirs(CONF_DIR, mode=0o700, exist_ok=True)
CONF = os.path.join(CONF_DIR, "config.toml")
if not os.path.exists(CONF):
    with open(CONF, "w", encoding="utf-8") as fh:
        # The default dictionary path is ~/.config/murmur/dictionary.txt (expanduser, not
        # XDG_CONFIG_HOME): keep the test daemon away from the user's real dictionary.
        fh.write("[polish]\ndictionary_path = %s\n" % json.dumps(os.path.join(CONF_DIR, "dictionary.txt")))


class Daemon:
    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.clip = ""
        self.n = 0
        self.t_start = 0

    def env(self, clip: str, extra: dict | None = None) -> dict:
        env = dict(os.environ)
        for k in ("MURMUR_DEBUG", "MURMUR_CONFIG", "PYTHONHOME", "PYTHONSTARTUP"):
            env.pop(k, None)
        env.update(DIRS)
        env["PYTHONPATH"] = ARGS.daemon_dir
        env["PYTHONUNBUFFERED"] = "1"
        env["MURMUR_AUDIO_SOURCE"] = f"file:{clip}"
        for k, v in (extra or {}).items():
            # per-start overrides, e.g. MURMUR_CONFIG=<a config inside --xdg>
            if not k.startswith("MURMUR_") or (k == "MURMUR_CONFIG" and not os.path.abspath(str(v)).startswith(XDG + os.sep)):
                raise ValueError(f"env override {k} not allowed")
            env[k] = str(v)
        return env

    def start(self, clip: str, extra: dict | None = None) -> dict:
        if self.proc is not None and self.proc.poll() is None:
            self.stop()
        self.n += 1
        self.clip = clip
        with open(DAEMON_LOG, "a", encoding="utf-8") as fh:
            fh.write(f"==== murmur-e2e start #{self.n} clip={os.path.basename(clip)} t_us={now_us()}\n")
        logf = open(DAEMON_LOG, "a", encoding="utf-8")
        self.t_start = now_us()
        env = self.env(clip, extra)
        self.proc = subprocess.Popen([ARGS.py, "-m", "murmur"], cwd=ARGS.daemon_dir, env=env,
                                     stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT)
        logf.close()
        log("spawned", pid=self.proc.pid, clip=os.path.basename(clip), n=self.n)
        return {"pid": self.proc.pid, "n": self.n, "spawned_us": self.t_start}

    def signal(self, sig: str) -> dict:
        if self.proc is None or self.proc.poll() is not None:
            return {"error": "no daemon running"}
        signum = getattr(signal, f"SIG{sig}")
        t = now_us()
        os.kill(self.proc.pid, signum)
        log("signalled", pid=self.proc.pid, sig=sig, at_us=t)
        return {"pid": self.proc.pid, "signalled_us": t}

    def stop(self, grace_s: float = 5.0) -> dict:
        if self.proc is None:
            return {"rc": None}
        if self.proc.poll() is None:
            self.signal("TERM")
            try:
                self.proc.wait(grace_s)
            except subprocess.TimeoutExpired:
                self.signal("KILL")
                self.proc.wait(3)
        self.reap()
        return {"rc": self.proc.returncode if self.proc else None}

    def reap(self) -> None:
        if self.proc is not None and self.proc.poll() is not None and not getattr(self.proc, "_e2e_logged", False):
            self.proc._e2e_logged = True
            log("exited", pid=self.proc.pid, rc=self.proc.returncode,
                alive_ms=round((now_us() - self.t_start) / 1000))


D = Daemon()
RUNNING = True


def on_term(_sig, _frm):
    global RUNNING
    RUNNING = False


signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGINT, on_term)


def handle(c: dict) -> bool:
    cid, cmd = c.get("id"), c.get("cmd")
    try:
        if cmd == "start":
            clip = os.path.abspath(c["clip"])
            if not os.path.isfile(clip):
                log("ack", id=cid, cmd=cmd, error=f"no such clip {clip}")
                return True
            log("ack", id=cid, cmd=cmd, **D.start(clip, c.get("env")))
        elif cmd == "signal":
            log("ack", id=cid, cmd=cmd, **D.signal(str(c.get("sig", "TERM")).upper()))
        elif cmd == "stop":
            log("ack", id=cid, cmd=cmd, **D.stop())
        elif cmd == "status":
            alive = D.proc is not None and D.proc.poll() is None
            log("ack", id=cid, cmd=cmd, alive=alive, pid=D.proc.pid if D.proc else None, n=D.n)
        elif cmd == "quit":
            log("ack", id=cid, cmd=cmd, **D.stop())
            return False
        else:
            log("ack", id=cid, cmd=cmd, error="unknown command")
    except Exception as e:  # keep the supervisor alive
        log("ack", id=cid, cmd=cmd, error=repr(e))
    return True


def main() -> int:
    offset = 0
    log("ready", pid=os.getpid(), xdg=XDG, py=ARGS.py)
    while RUNNING:
        D.reap()
        try:
            with open(CMD_PATH, "rb") as f:
                f.seek(offset)
                data = f.read()
        except FileNotFoundError:
            data = b""
        nl = data.rfind(b"\n")
        if nl >= 0:
            offset += nl + 1
            for line in data[: nl + 1].decode("utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    c = json.loads(line)
                except ValueError:
                    log("cmd_error", line=line)
                    continue
                if not handle(c):
                    return 0
        time.sleep(0.005)
    D.stop(grace_s=3.0)
    log("bye")
    return 0


if __name__ == "__main__":
    sys.exit(main())
