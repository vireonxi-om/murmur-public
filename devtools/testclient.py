#!/usr/bin/env python3
"""Murmur headless-harness test client (GTK 4, PyGObject).

One window with a focused Gtk.Entry. Logs, as JSON lines, every mouse button press/release
it receives (Gtk.GestureClick with button=0, plus a raw Gtk.EventControllerLegacy cross-check),
key presses, entry text changes and focus changes.

Env:
  MURMUR_CLIENT_LOG   output JSONL (default $MURMUR_TEST_OUT/client.jsonl)
  MURMUR_CLIENT_CMD   command JSONL the client polls (default $MURMUR_TEST_OUT/client-cmd.jsonl)
  MURMUR_TEST_OUT     results dir (set by devtools/headless-shell.sh)

Commands (one JSON object per line, appended by the test driver, e.g. the probe extension):
  {"id": N, "cmd": "clear"}                      entry.set_text("")
  {"id": N, "cmd": "set_text", "text": "..."}
  {"id": N, "cmd": "select", "start": 0, "end": -1}
  {"id": N, "cmd": "focus"}                      present window + focus entry
  {"id": N, "cmd": "read_primary"} / {"id": N, "cmd": "read_clipboard"}
  {"id": N, "cmd": "state"}
  {"id": N, "cmd": "quit"}
Every command is answered with {"ev": "ack", "id": N, ...}.

Timestamps: t_us = CLOCK_MONOTONIC in microseconds (same clock as GLib.get_monotonic_time()
inside gnome-shell), so latencies can be computed across processes.
"""
import json
import os
import sys
import time

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
from gi.repository import Gdk, Gio, GLib, Gtk  # noqa: E402

OUT = os.environ.get("MURMUR_TEST_OUT", "/tmp")
LOG_PATH = os.environ.get("MURMUR_CLIENT_LOG") or os.path.join(OUT, "client.jsonl")
CMD_PATH = os.environ.get("MURMUR_CLIENT_CMD") or os.path.join(OUT, "client-cmd.jsonl")

_log_f = open(LOG_PATH, "a", buffering=1, encoding="utf-8")


def now_us() -> int:
    return time.monotonic_ns() // 1000


def log(ev: str, **kw) -> None:
    kw["ev"] = ev
    kw["t_us"] = now_us()
    _log_f.write(json.dumps(kw, ensure_ascii=False) + "\n")
    _log_f.flush()


def sel_bounds(editable):
    """PyGObject returns () when nothing is selected and (start, end) otherwise."""
    b = tuple(editable.get_selection_bounds() or ())
    if len(b) == 3:
        b = b[1:] if b[0] else ()
    return (True, b[0], b[1]) if len(b) == 2 else (False, 0, 0)


def dev_info(dev):
    if dev is None:
        return None
    try:
        return {"name": dev.get_name(), "source": dev.get_source().value_nick}
    except Exception as e:  # pragma: no cover
        return {"error": str(e)}


class Client:
    def __init__(self, app: Gtk.Application):
        self.app = app
        self.cmd_offset = 0
        win = Gtk.ApplicationWindow(application=app, title="Murmur Test Client")
        win.set_default_size(900, 520)
        self.win = win

        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        for side in ("top", "bottom", "start", "end"):
            getattr(box, f"set_margin_{side}")(24)
        title = Gtk.Label(label="Murmur headless harness - test client")
        title.add_css_class("title-2")
        self.entry = Gtk.Entry(hexpand=True)
        self.entry.set_placeholder_text("focused entry (paste target)")
        area = Gtk.Label(label="click area", vexpand=True, hexpand=True)
        area.add_css_class("dim-label")
        box.append(title)
        box.append(self.entry)
        box.append(area)
        win.set_child(box)

        # Every mouse button (button=0), seen in CAPTURE phase so the entry cannot hide it.
        click = Gtk.GestureClick(button=0)
        click.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        click.connect("pressed", self.on_click, "pressed")
        click.connect("released", self.on_click, "released")
        win.add_controller(click)
        self.click = click

        # Raw cross-check: every button event GDK delivers to the window.
        legacy = Gtk.EventControllerLegacy()
        legacy.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        legacy.connect("event", self.on_legacy)
        win.add_controller(legacy)

        keys = Gtk.EventControllerKey()
        keys.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        keys.connect("key-pressed", self.on_key, "key_pressed")
        keys.connect("key-released", self.on_key, "key_released")
        win.add_controller(keys)

        self.entry.connect("changed", lambda e: log("entry_changed", text=e.get_text()))
        win.connect("notify::is-active", lambda w, _p: log("window_active", active=w.is_active()))
        win.connect("close-request", lambda _w: (log("close_request"), False)[1])

        win.present()
        self.entry.grab_focus()
        log(
            "ready",
            pid=os.getpid(),
            gtk=f"{Gtk.get_major_version()}.{Gtk.get_minor_version()}.{Gtk.get_micro_version()}",
            wayland_display=os.environ.get("WAYLAND_DISPLAY"),
            gdk_display=type(Gdk.Display.get_default()).__name__,
        )
        GLib.timeout_add(10, self.poll_cmds)

    # ---- input logging
    def on_click(self, gesture, n_press, x, y, kind):
        ev = gesture.get_current_event()
        log(
            "button",
            via="gesture",
            kind=kind,
            button=gesture.get_current_button(),
            n_press=n_press,
            x=round(x, 1),
            y=round(y, 1),
            evtime_ms=ev.get_time() if ev else None,
            device=dev_info(gesture.get_current_event_device()),
        )

    def on_legacy(self, ctl, event):
        # PyGObject 3.56 passes event=None for this signal; ask the controller instead.
        event = event or ctl.get_current_event()
        if event is None:
            return False
        et = event.get_event_type()
        if et in (Gdk.EventType.BUTTON_PRESS, Gdk.EventType.BUTTON_RELEASE):
            log(
                "button",
                via="legacy",
                kind="pressed" if et == Gdk.EventType.BUTTON_PRESS else "released",
                button=event.get_button(),
                evtime_ms=event.get_time(),
                device=dev_info(event.get_device()),
            )
        return False  # never consume

    def on_key(self, ctl, keyval, keycode, state, kind):
        log(kind, keyval=keyval, name=Gdk.keyval_name(keyval), keycode=keycode, state=int(state))
        return False

    # ---- command channel (file polling keeps the client dependency-free)
    def poll_cmds(self):
        try:
            with open(CMD_PATH, "rb") as f:
                f.seek(self.cmd_offset)
                data = f.read()
        except FileNotFoundError:
            return True
        if not data:
            return True
        last_nl = data.rfind(b"\n")
        if last_nl < 0:
            return True
        self.cmd_offset += last_nl + 1
        for line in data[: last_nl + 1].decode("utf-8").splitlines():
            if line.strip():
                try:
                    self.handle(json.loads(line))
                except Exception as e:
                    log("cmd_error", line=line, error=repr(e))
        return True

    def handle(self, c):
        cid, cmd = c.get("id"), c.get("cmd")
        if cmd == "clear":
            self.entry.set_text("")
            if not c.get("silent"):
                self.entry.reset_im_context()
            log("ack", id=cid, cmd=cmd)
        elif cmd == "set_text":
            self.entry.set_text(c["text"])
            self.entry.set_position(-1)
            log("ack", id=cid, cmd=cmd, text=self.entry.get_text())
        elif cmd == "select":
            self.entry.grab_focus()
            self.entry.select_region(c.get("start", 0), c.get("end", -1))
            ok, s, e = sel_bounds(self.entry)
            log("ack", id=cid, cmd=cmd, has_selection=ok, start=s, end=e,
                selected=self.entry.get_text()[s:e] if ok else "")
        elif cmd == "focus":
            self.win.present()
            self.entry.grab_focus()
            log("ack", id=cid, cmd=cmd, active=self.win.is_active())
        elif cmd in ("read_primary", "read_clipboard"):
            disp = Gdk.Display.get_default()
            cb = disp.get_primary_clipboard() if cmd == "read_primary" else disp.get_clipboard()

            def done(clip, res, cid=cid, cmd=cmd):
                try:
                    text = clip.read_text_finish(res)
                    log("ack", id=cid, cmd=cmd, text=text, local=clip.is_local())
                except Exception as e:
                    log("ack", id=cid, cmd=cmd, text=None, error=str(e))

            cb.read_text_async(None, done)
        elif cmd == "state":
            ok, s, e = sel_bounds(self.entry)
            log("ack", id=cid, cmd=cmd, text=self.entry.get_text(), has_selection=ok, start=s, end=e,
                active=self.win.is_active(), entry_focus=self.entry.has_focus())
        elif cmd == "quit":
            log("ack", id=cid, cmd=cmd)
            self.app.quit()
        else:
            log("ack", id=cid, cmd=cmd, error="unknown command")


def main() -> int:
    app = Gtk.Application(application_id="dev.murmur.TestClient",
                          flags=Gio.ApplicationFlags.NON_UNIQUE)
    holder = {}
    app.connect("activate", lambda a: holder.setdefault("c", Client(a)))
    log("start", argv=sys.argv, log=LOG_PATH, cmd=CMD_PATH)
    rc = app.run([sys.argv[0]])
    log("exit", rc=rc)
    return rc


if __name__ == "__main__":
    sys.exit(main())
