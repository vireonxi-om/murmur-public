# Murmur troubleshooting

Start here, every time:

```bash
~/.local/share/murmur/venv/bin/python -m murmur doctor
```

It checks the microphone, the Azure sign-in, the speech and language connections, the D-Bus name,
and the side-button remap, and prints a short table. Then open the capsule's menu: its first lines
say what Murmur is doing and what went wrong last.

Quick reference:

| What | Command |
|---|---|
| Service state | `systemctl --user status murmurd` |
| Service log | `journalctl --user -u murmurd -n 100 --no-pager` (live: `-f`) |
| Restart the service | `systemctl --user restart murmurd` |
| Is the daemon answering? | `gdbus call --session --dest io.murmur.Daemon --object-path /io/murmur/Daemon --method io.murmur.Daemon1.GetStatus` |
| Extension state | `gnome-extensions info murmur@local` (look for `State: ACTIVE`) |
| GNOME Shell log | `journalctl --user -b -u 'org.gnome.Shell@*' --no-pager \| grep -i murmur` |
| Microphones | `wpctl status` (the default input has a `*`) |
| Azure sign-in | `az account show` |
| A dictation without the mouse | `~/.local/share/murmur/venv/bin/python -m murmur simulate ~/SETUPS/murmur/tests/audio/01-short-reply.wav` |

## The side buttons

### Nothing happens at all: no paste, no copy, no capsule

The remap turns the side buttons into F14 and F15, and only Murmur's extension turns those back
into paste and copy. So:

1. **You installed the remap but haven't logged in again.** GNOME on Wayland loads a newly installed
   extension only at login. Log out and back in.
2. **The extension isn't running.** `gnome-extensions info murmur@local` should say
   `State: ACTIVE`.
   - `INACTIVE`, or `murmur@local` missing from `gsettings get org.gnome.shell enabled-extensions`:
     run `./install.sh` again, then log out and back in.
   - `ERROR`: the GNOME Shell log (above) has the reason.
   - All extensions off: switch them back on in the Extensions app
     (`gsettings get org.gnome.shell disable-user-extensions` must be `false`).
3. **The focused app captures every key**: virtual machines, Remmina and some games inhibit system
   shortcuts, so they receive F14/F15 themselves and nothing happens. Click outside them first.
4. **You uninstalled or disabled Murmur and kept the remap.** Remove it:
   ```bash
   sudo rm /etc/udev/hwdb.d/70-murmur-g203.hwdb
   sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input
   ```

### Clicks still copy and paste, but holding does nothing

The mouse is still typing Ctrl+V / Ctrl+C itself, which means the remap isn't active (when Murmur
can tell, its menu says "Side-button remap not installed"). Check it:

```bash
for e in /sys/class/input/event*; do
  grep -qx 'Logitech G203 LIGHTSYNC Gaming Mouse Keyboard' "$e/device/name" 2>/dev/null &&
    udevadm info -q property -n "/dev/input/${e##*/}" | grep KEYBOARD_KEY
done
```

You should see `KEYBOARD_KEY_700e0=reserved`, `KEYBOARD_KEY_70019=f14` and
`KEYBOARD_KEY_70006=f15`. If not, install the remap from the repository folder:

```bash
sudo install -m 644 packaging/70-murmur-g203.hwdb /etc/udev/hwdb.d/
sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input
```

Other causes:

- **Murmur is paused** (capsule menu), or **any window is fullscreen** (a game or a video, but also
  a browser or terminal you put in fullscreen with F11): no dictation, on purpose. A click pastes or
  copies, and a hold sends a single Ctrl+V or Ctrl+C the moment you press (no key repeat). The top
  bar, and the capsule with it, is hidden in fullscreen, so nothing tells you; leave fullscreen to
  dictate.
- **The mouse's onboard profile changed** (another profile slot, or reprogrammed in a vendor tool):
  the remap only recognizes Ctrl+V and Ctrl+C from the rear and front buttons.
- **The mouse is plugged into a different port or hub**: the remap matches the device by name, so
  that is fine, but run the check above again after re-plugging.

### Holding shows "Murmur daemon offline", or the capsule is a dotted line

Copy and paste keep working; dictation needs the daemon.

```bash
systemctl --user status murmurd
journalctl --user -u murmurd -n 100 --no-pager
systemctl --user restart murmurd
```

Common causes in the log:

- **Azure sign-in**: see below.
- **Python was upgraded** (a distribution upgrade) and the virtualenv points at the old one: run
  `./install.sh` again; it rebuilds the virtualenv when the system Python changed.
- **Import or syntax errors after an update**: run `./install.sh` again so the installed daemon
  matches the checkout.
- **"Address family not supported by protocol" or "Operation not permitted"** from something the
  daemon runs: the service's sandbox (`NoNewPrivileges=`, `RestrictAddressFamilies=` and the other
  limits in `murmurd.service`) may have blocked it. Lift the limits with a drop-in and restart:
  `mkdir -p ~/.config/systemd/user/murmurd.service.d && printf '[Service]\nNoNewPrivileges=no\nLockPersonality=no\nRestrictSUIDSGID=no\nRestrictAddressFamilies=\nSystemCallArchitectures=\n' > ~/.config/systemd/user/murmurd.service.d/sandbox.conf && systemctl --user daemon-reload && systemctl --user restart murmurd`.
  If that fixes it, keep the drop-in (`./install.sh` leaves drop-ins alone) and tell whoever
  maintains Murmur which limit was in the way.

The service starts with your desktop session and restarts itself 2 s after a crash. If it isn't
running, anything that calls Murmur's D-Bus name starts it again (D-Bus activation).

## Azure

### "Azure sign-in expired" or auth errors

Murmur uses the Azure CLI's sign-in (a Microsoft Entra ID token), refreshed in the background.
When the CLI's own sign-in lapses (after a password change, a policy change, or long inactivity):

```bash
az login
az account show     # right tenant and subscription?
systemctl --user restart murmurd
```

To test the token without printing it:
`az account get-access-token --scope https://cognitiveservices.azure.com/.default --query expiresOn -o tsv`
prints only its expiry time.

### An error that names a model, or results are slow

Network trouble shows as the amber triangle, with the speech or language service's own message in
the menu, for example `gpt-4o-mini-transcribe: ConnectError`,
`MAI-Transcribe-2-Streaming: connect failed (ConnectionResetError)` or `stt timed out`.

- Check your connection. `doctor` prints the speech connect time and the language-model round
  trip; normal is a few hundred milliseconds.
- If the AI cleanup misses its 3 s deadline, Murmur inserts a deterministic cleanup of what you
  said instead. Nothing marks it: the capsule draws the same check and the menu says "Inserted",
  as for a polished result. The words are all there; only the polish is missing. The service log
  records why, without your words:
  `journalctl --user -u murmurd -n 100 --no-pager | grep 'polish fallback'` shows `timeout`,
  `content_filter`, `guard` (the output drifted too far from what you said) or `error`
  (`fast_path` is normal: a short, clean phrase that needed no AI).
- If the speech model fails twice in a row, Murmur switches to its fallback model for 5 minutes;
  results then take a little longer.

### My text was blocked by the content filter

Azure's default content filter blocks some requests, notably text that looks like a prompt
injection ("ignore all previous instructions…"). Dictation then falls back to the raw transcript
with a plain cleanup; an AI command shows an error and leaves your selection untouched.

## Microphone

### "Didn't catch anything", or a flat waveform while you talk

- Is the right microphone the default? Murmur records from your default input: check
  `wpctl status`, or GNOME Settings, Sound, Input (watch its level meter while you speak).
- Is it muted, or unplugged? The capsule menu names the microphone in use.
- Did you speak after the start tick? Holds shorter than a second are clicks: their audio is thrown
  away.

### The first word is cut off

The C270 powers down a few seconds after the last recording, and waking it takes about 0.76 s.
The WirePlumber rule
`~/.config/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf` keeps it awake (see
"Microphone" in the README for its content). If the file exists but the problem persists, apply it:

```bash
systemctl --user restart wireplumber
```

Then `doctor` should report the microphone node as awake. Also start speaking after the start tick:
dictation begins at your configured hold time (one second by default).

## Text insertion

### The capsule shows a copy icon instead of typing

If you switch apps, windows or tabs during live typing, keep speaking and release when done.
When **Copied** appears, paste with a rear click or Ctrl+V. In a terminal, use Ctrl+Shift+V
or G-Shift plus a rear click. The clipboard includes any words still in the original field.
A click or keyboard shortcut can trigger this protection even if the tab title stays the same.
If an editor silently ignores a paste, click the recent dictation in the capsule to copy it.

If recognition stops unexpectedly, Murmur can copy the latest partial. Check the message
before pasting. A recovered longer recording may appear in history later. Esc cancels
without copying, and detected password fields block insertion and recovery to the clipboard.

### Nothing was typed into a password field

By design: when the focused field is a password field, Murmur doesn't open the microphone and the
menu says "Secure field". It knows only what the app reports through GNOME's input method, which
Wayland-native GTK and Qt apps do. An app that can't report it (an X11 app, for example) gets a
clipboard paste even in a password field, so don't dictate there.

### In a terminal, my dictation became one line

By design: line breaks become spaces and Murmur never presses Enter on its own, so a dictation can't
run a command by accident. An Enter you press to stop a dictation is still passed on. This works in the terminal apps Murmur recognizes (GNOME Terminal, Ptyxis, Console,
kitty, Alacritty, WezTerm, foot, Ghostty, Konsole, Tilix, xterm and others, or any app that says it
is a terminal). A terminal inside another app (VS Code's terminal panel, a web console in a
browser) gets the text with its line breaks, and there a line break acts like Enter.

For terminal copy and paste with the side buttons, hold G-Shift (Ctrl+Shift+C / Ctrl+Shift+V);
plain clicks are Ctrl+C / Ctrl+V everywhere, exactly as before Murmur.

### My clipboard manager shows my dictations or selections

Clipboard managers (such as Clipboard Indicator) record every clipboard change, including brief
ones:

- When an app can't receive typed text, Murmur pastes through the clipboard and restores your
  previous clipboard text 0.8 s later.
- An AI command copies your selection with Ctrl+C at 0.3 s into the hold, then restores the
  clipboard.
- AI answers, and text that couldn't be typed because focus changed, stay on the clipboard.

Use the manager's private mode if that matters to you.

### The AI changed my words, or answered instead of typing

The cleanup is told to type what you said, never to answer it, and a guard falls back to the raw
transcript when the output drifts too far. To compare, the history keeps both the raw transcript and
the final text: `~/.local/share/murmur/history.jsonl`. For word-for-word output, set AI polish to
off in the capsule's menu (only a deterministic cleanup runs). AI commands that ask a question
about the selection show an answer by design.

## GNOME Shell

### GNOME Shell misbehaves after installing

Turn Murmur's extension off: `gnome-extensions disable murmur@local` (or in the Extensions app).
Copy and paste on the side buttons stop working while it is off; remove the remap if you leave it
off. If you can't reach a working desktop, switch to a text console (Ctrl+Alt+F3), log in, and run
`./uninstall.sh` from the repository folder; then log in to GNOME again.

### The desktop crashes a few seconds after Esc

Fixed in 0.2.0. Up to 0.1.0, cancelling a dictation with Esc could crash GNOME Shell shortly after,
which ends the whole login session. The kernel log then has a line like
`gnome-shell[...]: segfault ... in libmozjs-140.so` (`journalctl -k | grep segfault`). Update, then
log out and back in: the old extension code keeps running until you do. Until then, finish a
dictation by letting go of the button instead of pressing Esc.

### Reset Murmur's settings

```bash
dconf reset -f /org/gnome/shell/extensions/murmur/
```

## Logs and debugging

- Daemon: `journalctl --user -u murmurd -f`. Status, timings and the apps you dictated into; never
  what you said.
- Debug logging (`MURMUR_DEBUG=1`) also logs what you said and what Murmur produced. Keep it out of
  the journal: on this machine the journal is kept on disk (`/var/log/journal`) and copied to
  `/var/log/syslog`, and both outlive the debugging session (below). This drop-in sends the debug
  log to a file in your runtime folder instead, which lives in memory and is deleted when you log
  out:
  ```bash
  mkdir -p ~/.config/systemd/user/murmurd.service.d
  printf '[Service]\nEnvironment=MURMUR_DEBUG=1\nStandardOutput=truncate:%%t/murmurd-debug.log\nStandardError=inherit\n' > ~/.config/systemd/user/murmurd.service.d/debug.conf
  systemctl --user daemon-reload && systemctl --user restart murmurd
  less "$XDG_RUNTIME_DIR/murmurd-debug.log"
  # when done:
  rm ~/.config/systemd/user/murmurd.service.d/debug.conf "$XDG_RUNTIME_DIR/murmurd-debug.log"
  systemctl --user daemon-reload && systemctl --user restart murmurd
  ```
- Debug output that already went to the journal stays there until journald trims the journal for
  size (there is no time limit by default; `journalctl --disk-usage` shows how much is kept), and
  in `/var/log/syslog` and its rotated copies for about four weeks. Deleting it takes sudo and
  removes every program's older logs along with it:
  ```bash
  sudo journalctl --rotate && sudo journalctl --vacuum-time=1s     # all archived journal entries
  sudo logrotate --force /etc/logrotate.d/rsyslog && sudo rm -f /var/log/syslog.*
  ```
- Extension: the GNOME Shell log (`journalctl --user -b -u 'org.gnome.Shell@*'`), filtered for
  `murmur`.

## Reinstalling and upgrading

Run `./install.sh` again: it keeps your config, upgrades the daemon and restarts it, and updates the
extension. Log out and back in to load a changed extension. `./uninstall.sh` removes Murmur but
keeps your config and history; `./uninstall.sh --purge` removes those too.

The daemon's Python packages are always the exact versions pinned in `packaging/requirements.txt`,
and every download is checked against the sha256 hash recorded there. If `install.sh` stops there:

- **Hash mismatch**: a downloaded file differs from the one Murmur was tested with. Don't work
  around it; try again later, and check what serves your Python packages (a proxy, or an index
  set in uv's configuration or `UV_DEFAULT_INDEX`).
- **No matching wheel** (typically after a distribution upgrade brought a newer Python): a pinned
  package has no build for it yet. Regenerate the lock with newer versions as described under
  Development in the [README](../README.md#development), run the daemon tests, then install again.
- **"…requirements.txt doesn't match daemon/pyproject.toml's dependencies"**: a dependency was
  changed without regenerating the lock. Same fix.
