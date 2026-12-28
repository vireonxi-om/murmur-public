#!/usr/bin/env python3
"""ext-core test clients for the isolated headless GNOME Shell (devtools/headless-shell.sh).

  --kind textview   GTK4 window with a multi-line Gtk.TextView (paste / IM commit target)
  --kind password   GTK4 window with a focused Gtk.PasswordEntry (input purpose PASSWORD)
  --kind terminal   GTK3 window with a Vte.Terminal (input purpose TERMINAL) running
                    `stty raw -echo; cat > $OUT/term-<name>.bin`, so the file holds exactly the
                    bytes the terminal sent to the pty (a newline would show up as \\r). Like
                    Ptyxis, Ctrl+Shift+V pastes and Ctrl+Shift+C copies.

Set GTK_IM_MODULE=gtk-im-context-simple to disable text-input-v3 (forces Murmur's clipboard
path). --app-id sets the GApplication id / prgname (Wayland app_id = Mutter wm_class).

Log:  $MURMUR_TEST_OUT/client-<name>.jsonl  (ready, text_changed, key_pressed/released, commit,
      window_active, ack); t_us = CLOCK_MONOTONIC us (same clock as GLib.get_monotonic_time()).
Cmds: $MURMUR_TEST_OUT/client-<name>-cmd.jsonl, polled every 10 ms, each {"id": N, "cmd": ...}:
      clear | set_text{text} | select{start,end} | focus | state | read_clipboard | feed{text}
      | select_all | quit
      GTK4 only: set_clipboard{formats: {mime: text}, delay_ms} (take CLIPBOARD offering those
      formats; every read answered after delay_ms: a slow owner) | secret_copy{on} (Ctrl+C
      publishes the selection marked x-kde-passwordManagerHint, like a password manager)
"""
import argparse
import json
import os
import sys
import time

import gi

ap = argparse.ArgumentParser()
ap.add_argument("--kind", choices=["textview", "password", "terminal"], required=True)
ap.add_argument("--name", required=True)
ap.add_argument("--title", required=True)
ap.add_argument("--app-id", default=None)
ARGS = ap.parse_args()

if ARGS.kind == "terminal":
    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    gi.require_version("Vte", "2.91")
    from gi.repository import Gdk, Gio, GLib, Gtk, Vte  # noqa: E402
else:
    gi.require_version("Gtk", "4.0")
    gi.require_version("Gdk", "4.0")
    from gi.repository import Gdk, Gio, GLib, Gtk  # noqa: E402

OUT = os.environ.get("MURMUR_TEST_OUT", "/tmp")
LOG_PATH = os.path.join(OUT, f"client-{ARGS.name}.jsonl")
CMD_PATH = os.path.join(OUT, f"client-{ARGS.name}-cmd.jsonl")
TERM_BIN = os.path.join(OUT, f"term-{ARGS.name}.bin")
_log = open(LOG_PATH, "a", buffering=1, encoding="utf-8")


def now_us() -> int:
    return time.monotonic_ns() // 1000


def log(ev: str, **kw) -> None:
    kw["ev"] = ev
    kw["t_us"] = now_us()
    _log.write(json.dumps(kw, ensure_ascii=False) + "\n")


class Base:
    def __init__(self):
        self.cmd_offset = 0
        GLib.timeout_add(10, self.poll_cmds)

    def poll_cmds(self):
        try:
            with open(CMD_PATH, "rb") as f:
                f.seek(self.cmd_offset)
                data = f.read()
        except FileNotFoundError:
            return True
        nl = data.rfind(b"\n")
        if nl < 0:
            return True
        self.cmd_offset += nl + 1
        for line in data[: nl + 1].decode("utf-8").splitlines():
            if line.strip():
                try:
                    self.handle(json.loads(line))
                except Exception as e:  # keep the client alive
                    log("cmd_error", line=line, error=repr(e))
        return True

    def handle(self, c):
        raise NotImplementedError


# --------------------------------------------------------------------------- GTK4 clients
if ARGS.kind != "terminal":
    class SlowProvider(Gdk.ContentProvider):
        """Offers fixed formats; every read is served after delay_ms (a slow but working owner)."""

        def __init__(self, formats, delay_ms):
            super().__init__()
            self.formats = dict(formats)
            self.delay_ms = int(delay_ms)

        def do_ref_formats(self):
            return Gdk.ContentFormats.new(list(self.formats))

        def do_write_mime_type_async(self, mime_type, stream, io_priority, cancellable, callback, *args):
            log("clipboard_read", mime=mime_type, delay_ms=self.delay_ms)
            task = Gio.Task.new(self, cancellable, callback, *args)

            def serve():
                try:
                    stream.write_all(self.formats.get(mime_type, "").encode(), None)
                    log("clipboard_served", mime=mime_type)
                    task.return_boolean(True)
                except GLib.Error as e:
                    log("clipboard_failed", mime=mime_type, error=str(e))
                    task.return_boolean(False)
                return GLib.SOURCE_REMOVE

            GLib.timeout_add(max(0, self.delay_ms), serve)

        def do_write_mime_type_finish(self, result):
            return result.propagate_boolean()


class Gtk4Client(Base):
    def __init__(self, app):
        self.app = app
        win = Gtk.ApplicationWindow(application=app, title=ARGS.title)
        win.set_default_size(760, 420)
        self.win = win
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        for side in ("top", "bottom", "start", "end"):
            getattr(box, f"set_margin_{side}")(16)
        box.append(Gtk.Label(label=ARGS.title))
        if ARGS.kind == "textview":
            self.view = Gtk.TextView(vexpand=True, hexpand=True)
            self.buf = self.view.get_buffer()
            self.buf.connect("changed", lambda b: log("text_changed", text=self.text()))
            sw = Gtk.ScrolledWindow(vexpand=True, hexpand=True)
            sw.set_child(self.view)
            box.append(sw)
            self.focus_widget = self.view
        else:
            self.entry = Gtk.PasswordEntry(hexpand=True)
            self.entry.connect("changed", lambda e: log("text_changed", text=e.get_text()))
            box.append(self.entry)
            self.focus_widget = self.entry
        win.set_child(box)
        keys = Gtk.EventControllerKey()
        keys.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        keys.connect("key-pressed", self.on_key, "key_pressed")
        keys.connect("key-released", self.on_key, "key_released")
        win.add_controller(keys)
        win.connect("notify::is-active", lambda w, _p: log("window_active", active=w.is_active()))
        self.secret_copy = False
        self.suggest = None  # {"text", "delay_ms"}: inline completion like a browser's address bar
        self.typed = ""
        if ARGS.kind == "textview":
            self.buf.connect("changed", self.on_changed)
        self.providers = []
        win.present()
        self.focus_widget.grab_focus()
        super().__init__()
        log("ready", kind=ARGS.kind, name=ARGS.name, title=ARGS.title, pid=os.getpid(),
            gtk=f"{Gtk.get_major_version()}.{Gtk.get_minor_version()}",
            im_module=os.environ.get("GTK_IM_MODULE"))

    def on_key(self, _ctl, keyval, keycode, state, kind):
        name = Gdk.keyval_name(keyval)
        log(kind, keyval=keyval, name=name, keycode=keycode, state=int(state))
        ctrl = bool(state & Gdk.ModifierType.CONTROL_MASK)
        if kind == "key_pressed" and self.secret_copy and ctrl and name in ("c", "C"):
            ok, _s, _e, sel = self.selection()
            if ok:
                text = GLib.Bytes.new(sel.encode())
                provider = Gdk.ContentProvider.new_union([
                    Gdk.ContentProvider.new_for_bytes("text/plain;charset=utf-8", text),
                    Gdk.ContentProvider.new_for_bytes("x-kde-passwordManagerHint", GLib.Bytes.new(b"secret")),
                ])
                self.providers.append(provider)
                self.win.get_clipboard().set_content(provider)
                log("secret_copied", length=len(sel))
            return True
        return False

    def on_changed(self, _buf):
        if self.suggest:
            GLib.timeout_add(self.suggest.get("delay_ms", 0), self.complete)

    def complete(self):
        text, typed = self.text(), self.typed
        self.typed = text
        full = (self.suggest or {}).get("text", "")
        # only after typing: deleting never brings a suggestion up
        if len(typed) < len(text) < len(full) and full.lower().startswith(text.lower()):
            self.buf.insert(self.buf.get_end_iter(), full[len(text):])
            self.buf.select_range(self.buf.get_iter_at_offset(len(text)), self.buf.get_end_iter())
            self.typed = full
            log("suggested", text=self.text())
        return GLib.SOURCE_REMOVE

    def text(self):
        if ARGS.kind == "textview":
            return self.buf.get_text(self.buf.get_start_iter(), self.buf.get_end_iter(), True)
        return self.entry.get_text()

    def selection(self):
        if ARGS.kind != "textview":
            return (False, 0, 0, "")
        b = self.buf.get_selection_bounds()
        if not b:
            return (False, 0, 0, "")
        s, e = b
        return (True, s.get_offset(), e.get_offset(), self.buf.get_text(s, e, True))

    def handle(self, c):
        cid, cmd = c.get("id"), c.get("cmd")
        if cmd in ("clear", "set_text"):
            text = c.get("text", "") if cmd == "set_text" else ""
            if ARGS.kind == "textview":
                self.buf.set_text(text)
                self.buf.place_cursor(self.buf.get_end_iter())
                if not c.get("silent"):
                    self.view.reset_im_context()  # tell the IM (fresh surrounding text), like GTK apps that reset on programmatic edits
            else:
                self.entry.set_text(text)
                if not c.get("silent"):
                    self.entry.reset_im_context()
            log("ack", id=cid, cmd=cmd, text=self.text())
        elif cmd == "suggest":
            self.suggest = {"text": c["text"], "delay_ms": c.get("delay_ms", 0)} if c.get("text") else None
            self.typed = self.text()
            log("ack", id=cid, cmd=cmd)
        elif cmd == "blur_editor":
            self.win.set_focus(None)
            log("ack", id=cid, cmd=cmd)
        elif cmd == "set_title":
            self.win.set_title(c.get("title", ARGS.title))
            log("ack", id=cid, cmd=cmd)
        elif cmd == "select":
            if ARGS.kind == "textview":
                start = self.buf.get_iter_at_offset(c.get("start", 0))
                end = self.buf.get_end_iter() if c.get("end", -1) < 0 else self.buf.get_iter_at_offset(c["end"])
                self.view.grab_focus()
                self.buf.select_range(start, end)
            ok, s, e, sel = self.selection()
            log("ack", id=cid, cmd=cmd, has_selection=ok, start=s, end=e, selected=sel)
        elif cmd == "focus":
            self.win.present()
            self.focus_widget.grab_focus()
            log("ack", id=cid, cmd=cmd, active=self.win.is_active())
        elif cmd == "state":
            ok, s, e, sel = self.selection()
            log("ack", id=cid, cmd=cmd, text=self.text(), has_selection=ok, start=s, end=e,
                selected=sel, active=self.win.is_active(), focus=self.focus_widget.has_focus())
        elif cmd == "set_clipboard":
            provider = SlowProvider(c.get("formats", {}), c.get("delay_ms", 0))
            self.providers.append(provider)
            ok = self.win.get_clipboard().set_content(provider)
            log("ack", id=cid, cmd=cmd, ok=bool(ok), formats=list(c.get("formats", {})))
        elif cmd == "secret_copy":
            self.secret_copy = bool(c.get("on"))
            log("ack", id=cid, cmd=cmd, on=self.secret_copy)
        elif cmd == "read_clipboard":
            cb = Gdk.Display.get_default().get_clipboard()

            def done(clip, res, cid=cid):
                try:
                    log("ack", id=cid, cmd="read_clipboard", text=clip.read_text_finish(res))
                except Exception as e:
                    log("ack", id=cid, cmd="read_clipboard", text=None, error=str(e))

            cb.read_text_async(None, done)
        elif cmd == "quit":
            log("ack", id=cid, cmd=cmd)
            self.app.quit()
        else:
            log("ack", id=cid, cmd=cmd, error="unknown command")


# --------------------------------------------------------------------------- GTK3 VTE client
class TerminalClient(Base):
    def __init__(self, app):
        self.app = app
        win = Gtk.ApplicationWindow(application=app, title=ARGS.title)
        win.set_default_size(760, 420)
        self.win = win
        self.term = Vte.Terminal()
        self.term.connect("commit", lambda _t, text, size: log("commit", text=text, size=size))
        self.term.connect("key-press-event", self.on_key, "key_pressed")
        self.term.connect("key-release-event", self.on_key, "key_released")
        win.add(self.term)
        win.connect("notify::is-active", lambda w, _p: log("window_active", active=w.is_active()))
        open(TERM_BIN, "wb").close()
        # O_APPEND (>>): after `clear` truncates the file, cat keeps writing at offset 0.
        argv = ["/bin/sh", "-c", 'stty raw -echo; exec cat >> "$1"', "sh", TERM_BIN]
        self.term.spawn_async(Vte.PtyFlags.DEFAULT, OUT, argv, None, GLib.SpawnFlags.DEFAULT,
                              None, None, -1, None, self.on_spawned)
        win.show_all()
        self.term.grab_focus()
        super().__init__()

    def on_spawned(self, _term, pid, error):
        log("ready", kind=ARGS.kind, name=ARGS.name, title=ARGS.title, pid=os.getpid(), child=pid,
            error=str(error) if error else None, im_module=os.environ.get("GTK_IM_MODULE"),
            prgname=GLib.get_prgname())

    def on_key(self, _w, event, kind):
        state = int(event.state)
        name = Gdk.keyval_name(event.keyval)
        log(kind, keyval=event.keyval, name=name, keycode=event.hardware_keycode, state=state)
        if kind == "key_pressed":
            ctrl_shift = Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.SHIFT_MASK
            if (state & ctrl_shift) == ctrl_shift and name in ("V", "v"):
                self.term.paste_clipboard()
                log("action", action="paste-clipboard")
                return True
            if (state & ctrl_shift) == ctrl_shift and name in ("C", "c"):
                self.term.copy_clipboard_format(Vte.Format.TEXT)
                log("action", action="copy-clipboard")
                return True
        return False

    def handle(self, c):
        cid, cmd = c.get("id"), c.get("cmd")
        if cmd == "feed":
            self.term.feed(c.get("text", "").replace("\n", "\r\n").encode())
            log("ack", id=cid, cmd=cmd)
        elif cmd == "select_all":
            self.term.select_all()
            log("ack", id=cid, cmd=cmd, has_selection=self.term.get_has_selection())
        elif cmd == "focus":
            self.win.present()
            self.term.grab_focus()
            log("ack", id=cid, cmd=cmd, active=self.win.is_active())
        elif cmd == "state":
            with open(TERM_BIN, "rb") as f:
                data = f.read()
            log("ack", id=cid, cmd=cmd, bytes_hex=data.hex(), text=data.decode("utf-8", "replace"),
                active=self.win.is_active(), has_selection=self.term.get_has_selection())
        elif cmd == "clear":
            open(TERM_BIN, "wb").close()  # cat keeps writing at its offset; truncate = fresh file
            log("ack", id=cid, cmd=cmd)
        elif cmd == "quit":
            log("ack", id=cid, cmd=cmd)
            self.app.quit()
        else:
            log("ack", id=cid, cmd=cmd, error="unknown command")


def main() -> int:
    app_id = ARGS.app_id or f"dev.murmur.ExtCore.{ARGS.name.replace('-', '_')}"
    GLib.set_prgname(app_id)
    app = Gtk.Application(application_id=app_id, flags=Gio.ApplicationFlags.NON_UNIQUE)
    holder = {}
    cls = TerminalClient if ARGS.kind == "terminal" else Gtk4Client
    app.connect("activate", lambda a: holder.setdefault("c", cls(a)))
    log("start", argv=sys.argv, app_id=app_id)
    rc = app.run([sys.argv[0]])
    log("exit", rc=rc)
    return rc


if __name__ == "__main__":
    sys.exit(main())
