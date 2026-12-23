#!/usr/bin/env python3
"""Fake murmurd for extension tests: io.murmur.Daemon1 on the (private) session bus.

Implements docs/INTERFACES.md section 1 without audio or Azure:
  * logs every method call and every emitted signal as JSON lines with
    t_us = CLOCK_MONOTONIC microseconds (the same clock as GLib.get_monotonic_time() in
    gnome-shell), so a test driver can measure Arm/Begin/Finish timings against key events;
  * Arm -> Live after `live_delay_ms`, then Level at `level_hz` until Finish/Cancel;
  * Begin -> one Partial after 250 ms;
  * Finish -> Result (or Error, or nothing) after `result_delay_ms`, taken from a script queue;
  * Cancel -> stops everything, emits nothing (contract: no Result/Error after Cancel).

A control object lets the test driver script it:
  bus name io.murmur.FakeControl, path /io/murmur/FakeControl, interface io.murmur.FakeControl
    Configure(s json)   merge settings, e.g. {"result_delay_ms": 120,
                        "queue": [{"text": "...", "kind": "insert"}, {"error": ["network", "msg"]},
                                  {"no_reply": true}]}   (one queue entry is consumed per Finish)
    ReleaseName()       give up io.murmur.Daemon (extension sees the daemon vanish)
    AcquireName()       own io.murmur.Daemon again
    EmitStatus()        emit StatusChanged with the current status
    EmitErrorNow(s code, s message) -> as   Error for every armed, unfinished session
    EmitResultNow(s text) -> as   Result for every begun, unfinished session, which is then
                        retired like murmurd's max-length auto-finish (a later Finish is ignored)
    Reset()             clear the queue and settings
    Calls() -> s        JSON list of all logged calls

A fake session manager for the extension's idle inhibitor (its bus name is a test seam):
  bus name io.murmur.FakeSession, path /org/gnome/SessionManager, interface
  org.gnome.SessionManager: Inhibit(s app_id, u xid, s reason, u flags) -> u cookie,
  Uninhibit(u cookie); both logged like daemon calls.

Usage (inside devtools/headless-shell.sh as a --client, or under dbus-run-session):
  python fake-daemon.py [--log FILE] [--no-own]
Never run it on the real session bus: it refuses unless DBUS_SESSION_BUS_ADDRESS points into a
private runtime dir (/tmp/...) or --i-know-this-is-private is given.
"""
import argparse
import asyncio
import datetime
import json
import math
import os
import signal as pysignal
import sys
import time

from dbus_fast import BusType, Variant
from dbus_fast.aio import MessageBus
from dbus_fast.constants import NameFlag, ReleaseNameReply, RequestNameReply
from dbus_fast.service import ServiceInterface, method, signal

BUS_NAME = "io.murmur.Daemon"
OBJECT_PATH = "/io/murmur/Daemon"
CONTROL_NAME = "io.murmur.FakeControl"
CONTROL_PATH = "/io/murmur/FakeControl"
SESSION_NAME = "io.murmur.FakeSession"
SESSION_PATH = "/org/gnome/SessionManager"
VERSION = "fake-0.4"

DEFAULTS = {
    "live_delay_ms": 15,
    "level_hz": 40,
    "result_delay_ms": 120,
    "default_text": "Hello from the fake Murmur daemon.",
    "partial_text": "hello from",
    "live_typing": False,
    "clean_dictation": False,
    "partials": [],
    "queue": [],
}


def now_us() -> int:
    return time.monotonic_ns() // 1000


def now_iso() -> str:
    """History timestamps like murmurd's (ISO 8601, local time with offset, ms)."""
    return datetime.datetime.now().astimezone().isoformat(timespec="milliseconds")


def plain(v):
    """dbus-fast values -> JSON-friendly values (Variants unwrapped recursively)."""
    if isinstance(v, Variant):
        return plain(v.value)
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, bytes):
        return v.hex()
    return v


class Log:
    def __init__(self, path: str | None):
        self.path = path
        self.calls: list[dict] = []
        self._f = open(path, "a", buffering=1, encoding="utf-8") if path else None

    def write(self, rec: dict) -> None:
        rec = {"t_us": now_us(), **rec}
        if rec.get("ev") == "call":
            self.calls.append(rec)
        line = json.dumps(rec, ensure_ascii=False)
        if self._f:
            self._f.write(line + "\n")
        else:
            print(line, flush=True)


class Daemon(ServiceInterface):
    def __init__(self, log: Log):
        super().__init__("io.murmur.Daemon1")
        self.log = log
        self.cfg = json.loads(json.dumps(DEFAULTS))
        self.sessions: dict[str, dict] = {}
        self.history: list[dict] = []
        self.last_total_ms = 0
        self._tasks: set[asyncio.Task] = set()

    # ---------------------------------------------------------------- helpers
    def _spawn(self, coro) -> asyncio.Task:
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    def _call(self, name: str, **args) -> None:
        self.log.write({"ev": "call", "method": name, "args": plain(args)})

    def _emitted(self, name: str, **args) -> None:
        self.log.write({"ev": "emit", "signal": name, "args": plain(args)})

    def _stop_levels(self, sid: str) -> None:
        s = self.sessions.get(sid)
        if s and s.get("levels"):
            s["levels"].cancel()
            s["levels"] = None

    async def _live_and_levels(self, sid: str) -> None:
        await asyncio.sleep(self.cfg["live_delay_ms"] / 1000)
        if sid not in self.sessions:
            return
        self.Live(sid)
        self._emitted("Live", session=sid)
        period = 1.0 / max(1, self.cfg["level_hz"])
        t0 = time.monotonic()
        n = 0
        while sid in self.sessions:
            t = time.monotonic() - t0
            rms = 0.35 + 0.3 * math.sin(t * 7.0) * math.sin(t * 2.3)
            peak = min(1.0, rms + 0.2)
            self.Level(sid, max(0.0, rms), peak)
            n += 1
            self.sessions[sid]["levels_sent"] = n
            await asyncio.sleep(period)

    async def _partial(self, sid: str) -> None:
        await asyncio.sleep(0.25)
        for text in self.cfg["partials"] or [self.cfg["partial_text"]]:
            if sid not in self.sessions or self.sessions[sid].get("finished"):
                break
            self.Partial(sid, text)
            self._emitted("Partial", session=sid, text=text)
            await asyncio.sleep(0.055)

    async def _finish(self, sid: str, extra: dict) -> None:
        s = self.sessions.get(sid)
        if not s:
            return
        plan = self.cfg["queue"].pop(0) if self.cfg["queue"] else {}
        delay = plan.get("delay_ms", self.cfg["result_delay_ms"])
        await asyncio.sleep(delay / 1000)
        if sid not in self.sessions:  # cancelled meanwhile
            return
        del self.sessions[sid]
        if plan.get("no_reply"):
            self._emitted("(none)", session=sid, reason="no_reply scripted")
            return
        if plan.get("error"):
            code, message = plan["error"]
            self.Error(sid, code, message)
            self._emitted("Error", session=sid, code=code, message=message)
            return
        text = plan.get("text", self.cfg["default_text"])
        selection = extra.get("selection")
        mode = s["mode"]
        if mode == "command" and not selection:
            mode = "write"
        kind = plan.get("kind", "insert" if text else "empty")
        total_ms = int((now_us() - s["finish_us"]) / 1000)
        accurate = s["ctx"].get("quality") == "accurate"
        meta = {
            "kind": Variant("s", kind),
            "raw": Variant("s", plan.get("raw", text)),
            "mode": Variant("s", plan.get("mode", mode)),
            "polished": Variant("b", True),
            "stt_model": Variant("s", "fake-stt"),
            "llm_model": Variant("s", "fake-llm-accurate" if accurate else "fake-llm"),
            "audio_ms": Variant("u", int((s["finish_us"] - s.get("begin_us", s["arm_us"])) / 1000)),
            "stt_final_ms": Variant("u", 40),
            "llm_ms": Variant("u", max(0, total_ms - 40)),
            "total_ms": Variant("u", total_ms),
        }
        self.Result(sid, text, meta)
        self._emitted("Result", session=sid, text=text, meta=meta)
        self.last_total_ms = total_ms
        self.add_history(mode, s, text, total_ms)

    def add_history(self, mode: str, s: dict, text: str, total_ms: int) -> None:
        app = s["ctx"].get("app_id") or s["ctx"].get("wm_class", "")
        self.history.insert(0, {"ts": now_iso(), "mode": mode, "app": app,
                                "raw": text, "text": text, "total_ms": total_ms})
        del self.history[50:]

    def status(self) -> dict:
        return {
            "version": Variant("s", VERSION),
            "ready": Variant("b", True),
            "auth": Variant("s", "ok"),
            "auth_message": Variant("s", ""),
            "mic": Variant("s", "Fake microphone"),
            "stt_model": Variant("s", "fake-stt"),
            "llm_model": Variant("s", "fake-llm"),
            "region": Variant("s", "Harbor" if self.cfg["live_typing"] else "nowhere"),
            "warm": Variant("b", True),
            "live_typing": Variant("b", self.cfg["live_typing"]),
            "clean_dictation": Variant("b", self.cfg["clean_dictation"]),
            "last_total_ms": Variant("u", int(self.last_total_ms)),
        }

    # ---------------------------------------------------------------- methods
    @method()
    def Arm(self, session: "s", mode: "s", context: "a{sv}"):
        ctx = plain(context)
        self._call("Arm", session=session, mode=mode, context=ctx)
        self.sessions[session] = {"mode": mode, "ctx": ctx, "arm_us": now_us(), "levels": None}
        self.sessions[session]["levels"] = self._spawn(self._live_and_levels(session))

    @method()
    def Begin(self, session: "s"):
        self._call("Begin", session=session)
        s = self.sessions.get(session)
        if s:
            s["begin_us"] = now_us()
            self._spawn(self._partial(session))

    @method()
    def Finish(self, session: "s", extra: "a{sv}"):
        ex = plain(extra)
        self._call("Finish", session=session, extra=ex)
        s = self.sessions.get(session)
        if not s:
            return
        s["finished"] = True
        s["finish_us"] = now_us()
        self._stop_levels(session)
        self._spawn(self._finish(session, ex))

    @method()
    def Cancel(self, session: "s"):
        self._call("Cancel", session=session)
        self._stop_levels(session)
        self.sessions.pop(session, None)

    @method()
    def Pasted(self, session: "s", ok: "b", paste_ms: "u"):
        self._call("Pasted", session=session, ok=ok, paste_ms=paste_ms)

    @method()
    def GetStatus(self) -> "a{sv}":
        self._call("GetStatus")
        return self.status()

    @method()
    def GetHistory(self, limit: "u") -> "s":
        self._call("GetHistory", limit=limit)
        return json.dumps(self.history[: int(limit)])

    @method()
    def Ping(self) -> "s":
        self._call("Ping")
        return VERSION

    # ---------------------------------------------------------------- signals
    @signal()
    def Live(self, session) -> "s":
        return session

    @signal()
    def Level(self, session, rms, peak) -> "sdd":
        return [session, rms, peak]

    @signal()
    def Partial(self, session, text) -> "ss":
        return [session, text]

    @signal()
    def Result(self, session, text, meta) -> "ssa{sv}":
        return [session, text, meta]

    @signal()
    def Error(self, session, code, message) -> "sss":
        return [session, code, message]

    @signal()
    def StatusChanged(self, status) -> "a{sv}":
        return status


class Control(ServiceInterface):
    def __init__(self, daemon: Daemon, bus: MessageBus, own: bool):
        super().__init__("io.murmur.FakeControl")
        self.daemon = daemon
        self.bus = bus
        self.owned = False
        self._own_initially = own

    async def acquire(self) -> str:
        reply = await self.bus.request_name(BUS_NAME, NameFlag.DO_NOT_QUEUE)
        self.owned = reply in (RequestNameReply.PRIMARY_OWNER, RequestNameReply.ALREADY_OWNER)
        self.daemon.log.write({"ev": "name", "action": "acquire", "reply": str(reply)})
        return str(reply)

    async def release(self) -> str:
        reply = await self.bus.release_name(BUS_NAME)
        self.owned = False
        # A daemon that dies drops its sessions: no Result/Error will ever come for them.
        for sid in list(self.daemon.sessions):
            self.daemon._stop_levels(sid)
        self.daemon.sessions.clear()
        self.daemon.log.write({"ev": "name", "action": "release", "reply": str(reply)})
        return str(reply)

    @method()
    def Configure(self, cfg: "s") -> "s":
        update = json.loads(cfg)
        self.daemon.cfg.update(update)
        self.daemon.log.write({"ev": "control", "method": "Configure", "update": update})
        return json.dumps(self.daemon.cfg)

    @method()
    async def ReleaseName(self) -> "s":
        return await self.release()

    @method()
    async def AcquireName(self) -> "s":
        return await self.acquire()

    @method()
    def EmitStatus(self):
        self.daemon.StatusChanged(self.daemon.status())
        self.daemon._emitted("StatusChanged")

    @method()
    def EmitErrorNow(self, code: "s", message: "s") -> "as":
        """Error for every armed session that is not finished yet (e.g. mic lost mid-recording)."""
        hit = []
        for sid, s in list(self.daemon.sessions.items()):
            if s.get("finished"):
                continue
            self.daemon._stop_levels(sid)
            del self.daemon.sessions[sid]
            self.daemon.Error(sid, code, message)
            self.daemon._emitted("Error", session=sid, code=code, message=message)
            hit.append(sid)
        return hit

    @method()
    def EmitResultNow(self, text: "s") -> "as":
        """Result for every begun, unfinished session (murmurd's _max_length: capture stops,
        exactly one Result, the session is retired so a later Finish is ignored)."""
        hit = []
        for sid, s in list(self.daemon.sessions.items()):
            if s.get("finished") or "begin_us" not in s:
                continue
            self.daemon._stop_levels(sid)
            del self.daemon.sessions[sid]
            mode = s["mode"]
            meta = {
                "kind": Variant("s", "insert" if text else "empty"),
                "raw": Variant("s", text), "mode": Variant("s", mode),
                "polished": Variant("b", True), "stt_model": Variant("s", "fake-stt"),
                "llm_model": Variant("s", "fake-llm"),
                "audio_ms": Variant("u", int((now_us() - s["begin_us"]) / 1000)),
                "stt_final_ms": Variant("u", 40), "llm_ms": Variant("u", 0), "total_ms": Variant("u", 40),
            }
            self.daemon.Result(sid, text, meta)
            self.daemon._emitted("Result", session=sid, text=text, meta=meta, reason="max_length")
            self.daemon.add_history(mode, s, text, 40)
            hit.append(sid)
        return hit

    @method()
    def Reset(self):
        self.daemon.cfg = json.loads(json.dumps(DEFAULTS))
        self.daemon.log.write({"ev": "control", "method": "Reset"})

    @method()
    def Calls(self) -> "s":
        return json.dumps(self.daemon.log.calls, ensure_ascii=False)


class FakeSessionManager(ServiceInterface):
    """org.gnome.SessionManager Inhibit/Uninhibit only (the extension's idle inhibitor)."""

    def __init__(self, log: Log):
        super().__init__("org.gnome.SessionManager")
        self.log = log
        self.next_cookie = 100
        self.active: set[int] = set()

    @method()
    def Inhibit(self, app_id: "s", toplevel_xid: "u", reason: "s", flags: "u") -> "u":
        self.next_cookie += 1
        self.active.add(self.next_cookie)
        self.log.write({"ev": "call", "method": "Inhibit", "args": {
            "app_id": app_id, "toplevel_xid": toplevel_xid, "reason": reason, "flags": flags,
            "cookie": self.next_cookie, "active": len(self.active)}})
        return self.next_cookie

    @method()
    def Uninhibit(self, cookie: "u"):
        known = cookie in self.active
        self.active.discard(cookie)
        self.log.write({"ev": "call", "method": "Uninhibit", "args": {
            "cookie": cookie, "known": known, "active": len(self.active)}})


def private_bus_ok(force: bool) -> bool:
    addr = os.environ.get("DBUS_SESSION_BUS_ADDRESS", "")
    if force:
        return True
    # devtools/headless-shell.sh and dbus-run-session test runs use sockets under /tmp.
    return addr.startswith("unix:path=/tmp/") or "/tmp/dbus-" in addr or "abstract=/tmp/" in addr


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--log", default=None, help="JSONL log file (default: stdout)")
    ap.add_argument("--no-own", action="store_true", help="start without owning io.murmur.Daemon")
    ap.add_argument("--i-know-this-is-private", action="store_true")
    args = ap.parse_args()
    if not private_bus_ok(args.i_know_this_is_private):
        print("fake-daemon: refusing to run on a non-private session bus "
              f"({os.environ.get('DBUS_SESSION_BUS_ADDRESS', '')!r})", file=sys.stderr)
        return 2

    log = Log(args.log)
    bus = await MessageBus(bus_type=BusType.SESSION).connect()
    daemon = Daemon(log)
    control = Control(daemon, bus, not args.no_own)
    bus.export(OBJECT_PATH, daemon)
    bus.export(CONTROL_PATH, control)
    bus.export(SESSION_PATH, FakeSessionManager(log))
    await bus.request_name(CONTROL_NAME, NameFlag.DO_NOT_QUEUE)
    await bus.request_name(SESSION_NAME, NameFlag.DO_NOT_QUEUE)
    if not args.no_own:
        await control.acquire()
    log.write({"ev": "ready", "pid": os.getpid(), "version": VERSION, "owned": control.owned})

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (pysignal.SIGTERM, pysignal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    disconnected = loop.create_task(bus.wait_for_disconnect())
    waiter = loop.create_task(stop.wait())
    await asyncio.wait({disconnected, waiter}, return_when=asyncio.FIRST_COMPLETED)
    log.write({"ev": "exit"})
    bus.disconnect()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
