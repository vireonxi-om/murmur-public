# Murmur devtools: headless GNOME Shell test harness

Test GNOME Shell 50 extensions in an **isolated, headless, nested shell** without logging out and
without touching the live session. Verified on Ubuntu 26.04 / GNOME Shell 50.1 / Mutter 18 / GJS 1.88.
Startup takes about 0.2 s to the compositor and 0.65 s to `startup-complete`. The full probe plan runs in about 30 s.

| File | Purpose |
|---|---|
| `headless-shell.sh` | Starts the isolated shell, installs the extensions, runs clients, enforces the timeout, cleans up |
| `probe@murmur/` | Probe extension (ESM, shell-version 50): the experiments, a sample LEFT-box indicator with a waveform, reusable helpers |
| `testclient.py` | GTK4 test client: a focused `Gtk.Entry`, logs button/key/text/focus events as JSONL, file-based command channel |
| `runs/` | Evidence from the runs behind `research/harness-results.md` (`final/` is the reference run) |

## Quick start

```bash
cd ~/SETUPS/murmur/devtools
PY=./.venv/bin/python

# full probe plan + GTK4 client (about 30 s); results in runs/final/
./headless-shell.sh --ext ./probe@murmur --out runs/final --timeout 150 \
    --wait-file probe-ready --client "$PY $PWD/testclient.py"

# just a few steps
./headless-shell.sh --ext ./probe@murmur --out /tmp/t --timeout 60 --wait-file probe-ready \
    --env MURMUR_PROBE_PLAN=client,paste,copy --client "$PY $PWD/testclient.py"

# realistic look for screenshots: user's theme/fonts/wallpaper + panel-shaping extensions
./headless-shell.sh --ext ./probe@murmur --out /tmp/look --timeout 90 --mirror-look \
    --mirror-ext just-perfection-desktop@just-perfection --mirror-ext blur-my-shell@aunetx \
    --mirror-ext logomenu@aryan_k --env MURMUR_PROBE_PLAN=info,indicator,screenshot \
    --env MURMUR_PROBE_SHOT_DELAY_MS=1500

# your own extension under development (end early by writing $MURMUR_TEST_OUT/DONE)
./headless-shell.sh --ext ../extension/murmur@local --out /tmp/m --timeout 60

# match the real monitor (DP-1 2560x1440 @ 180 Hz) for frame-rate-sensitive tests
./headless-shell.sh --ext ./probe@murmur --out /tmp/p --size 2560x1440@180 --timeout 90 \
    --env MURMUR_PROBE_PLAN=perf
```

Exit codes: `0` means the done-file appeared, `2` means timeout, `3` means the shell died or failed to start, `64` means a usage error.

## Options

| Option | Meaning |
|---|---|
| `--ext PATH` (repeatable) | Extension dir. It is copied into the private `XDG_DATA_HOME` and its schemas are compiled in the copy. `--link` symlinks it instead. |
| `--out DIR` | Results dir, exported as `MURMUR_TEST_OUT` to the shell, extensions and clients |
| `--timeout S` | Hard wall-clock limit (startup + test). An outer watchdog adds 30 s. |
| `--client "CMD"` (repeatable) | Wayland client started after readiness, with `WAYLAND_DISPLAY=<private>`, `GDK_BACKEND=wayland` and `GDK_DEBUG=no-portals` |
| `--env K=V` (repeatable) | Extra env for the shell and the clients (e.g. `MUTTER_DEBUG=input,focus`, `MURMUR_PROBE_PLAN=...`) |
| `--setting "schema.path key=GVARIANT"` | Extra keyfile setting, e.g. `--setting "org.gnome.desktop.interface color-scheme='prefer-dark'"` |
| `--wait-file NAME` | Wait for `$OUT/NAME` (written by your extension) before starting clients. The probe writes `probe-ready`. |
| `--done-file NAME` | End the run as soon as `$OUT/NAME` exists (default `DONE`) |
| `--mode MODE` | gnome-shell `--mode` (default `user`) |
| `--size WxH[@R]` | Virtual monitor (default `1600x900`, 60 Hz) |
| `--mirror-look` | Read-only copy of the real session look into the keyfile: interface fonts, colour scheme, clock, icons, cursor, wallpaper, and the User Themes extension with its theme name. Links `~/.local/share/{icons,fonts}`. |
| `--mirror-ext UUID` | Load one of the user's installed extensions (copied) with its settings read by `dconf dump`. Opt-in: it runs third-party code in the test shell. |
| `--allow-service NAME` | Let the private bus D-Bus-activate this service (default: none) |
| `--animations` / `--x11` / `--keep-tmp` / `--shell-arg A` | Enable animations / allow Xwayland / keep the temp dir / pass an extra gnome-shell argument |

## Outputs (`--out DIR`)

* `harness.json`: tag, temp dir, Wayland display name, shell PID, end reason, startup timings, leftover processes swept, and the **foreign-shell check** (the real `gnome-shell --mode=ubuntu` PID plus any other agent's shell, with start time before and after: `untouched`).
* `shell.log` (gnome-shell stdout/stderr), `session.log` (private dbus-daemon and harness inner log), `client-N.log`, `keyfile.used`.
* Probe: `probe.jsonl` (one record per step), `probe-summary.json` (all results plus a `verdicts` map), `panel.png`, `indicator.png`, `fullscreen.png`.
* Client: `client.jsonl` (events), `client-cmd.jsonl` (commands sent to it).

## Isolation and safety design

* `dbus-run-session --config-file=<generated>`: private session bus with its socket in the private runtime dir and an **empty activation allowlist**. Without the allowlist, the default config auto-started xdg-desktop-portal (which FUSE-mounted `$XDG_RUNTIME_DIR/doc`), gnome-keyring and evolution.
* A private `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and `XDG_STATE_HOME` under `/tmp/murmur-hx.XXXXXX`. `GSETTINGS_BACKEND=keyfile` with a pre-written keyfile: only the extensions under test are enabled, the welcome tour is suppressed, start-in-overview is off, lock and idle are off, the input source is `us`, and animations are off.
* `XDG_SESSION_ID` is set to a bogus id, so the test shell **cannot bind the real logind session**. Otherwise ScreenShield would call `SetLockedHint()` on the real session and follow its Lock/Unlock signals. The shell logs an expected `NoSuchSession` CRITICAL and an unhandled-rejection warning for this.
* `GIO_USE_VFS=local`, `GVFS_DISABLE_FUSE=1`, `GIO_USE_VOLUME_MONITOR=unix`, `NO_AT_BRIDGE=1`, `GTK_A11Y=none`, `--no-x11`.
* Cleanup: the inner script sends SIGTERM to the clients and the shell (SIGKILL after 5 s). Then the outer script kills **only processes whose environment contains its unique `MURMUR_HX_TAG`** (verified to catch a `setsid`-escaped child), refuses to signal the recorded foreign shells, unmounts any mount under the temp dir, and removes it with `rm --one-file-system`. It never uses `pkill` or `killall`.
* Remaining, harmless system-bus contact (the shell does this unconditionally): `RegisterSession` and `RegisterDisplay` calls to GDM (idempotent; no journal reaction observed), and a polkit agent registration that fails (`Failed to register AuthenticationAgent`). Nothing is written to dconf, and no real-session extension is touched.

## Writing tests in an extension

```js
const out = GLib.getenv('MURMUR_TEST_OUT');            // null outside the harness
const seat = Clutter.get_default_backend().get_default_seat();
const ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);   // create in enable()
const kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);  // so wl_seat has caps early
// The headless pointer starts at (0,0), the HOT CORNER. Warp first, or the first absolute motion
// gets clamped to x=0 by the hot-corner barrier and opens the overview, which steals focus:
seat.warp_pointer(x, y); ptr.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
ptr.notify_button(GLib.get_monotonic_time(), 8, Clutter.ButtonState.PRESSED);    // Clutter numbering: 8 -> BTN_SIDE
kbd.notify_keyval(t, Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);            // layout-independent
kbd.notify_key(t, 47 /* KEY_V */, Clutter.KeyState.PRESSED);                      // evdev code, layout-dependent
GLib.file_set_contents(`${out}/DONE`, '');             // end the run
```

The probe's own helpers (in `probe@murmur/util.js`): `sleep`, `waitFor`, `ClientChannel` (send commands to `testclient.py` and read its events), `clipboardGetText`, `cpuSample` / `cpuDelta`, and `summarize`. Screenshots are taken with `new Shell.Screenshot()`, using `screenshot_area(x, y, w, h, stream)` or `screenshot(false, stream)` after `Gio._promisify`. See `_shoot()` in `probe.js`.

Probe env: `MURMUR_PROBE_PLAN` (comma list, default `info,indicator,client,filter,filterui,reinject,accel,paste,pastesrc,restore,copy,primary,screenshot,perf`; `diag` is extra), `MURMUR_PROBE_KEEP_RUNNING=1` (don't write DONE), `MURMUR_PROBE_SHOT_DELAY_MS`, `MURMUR_PROBE_PERF_SECONDS`.

## Test client protocol (`testclient.py`)

The client appends JSON lines to `$MURMUR_TEST_OUT/client.jsonl`: `ready`, `button` (`via: gesture|legacy`, `kind`, `button`, `evtime_ms`, `device`), `key_pressed` / `key_released`, `entry_changed` (`text`), `window_active`, and `ack`. `t_us` is CLOCK_MONOTONIC in µs, the same clock as `GLib.get_monotonic_time()` in the shell. The driver appends commands to `$MURMUR_TEST_OUT/client-cmd.jsonl`, which the client polls every 10 ms: `clear`, `set_text`, `select {start,end}`, `focus`, `read_primary`, `read_clipboard`, `state`, `quit`, each with an `id` echoed in the `ack`.

PyGObject 3.56 quirks handled in the client: `Gtk.EventControllerLegacy::event` passes `None` (use `ctl.get_current_event()`), and `Editable.get_selection_bounds()` returns `()` or `(start, end)`.

## Known gaps vs. the real session

* No gnome-settings-daemon, so Quick Settings content differs (the right side of the panel).
* No `blur-my-shell` panel blur in screenshots, even with `--mirror-ext`. Wallpaper loads asynchronously: use `MURMUR_PROBE_SHOT_DELAY_MS>=1000` with `--mirror-look`.
* `--mode=user` uses `gnome-shell-dark.css` and Adwaita Sans 11 with a 32 px panel. The real session uses `--mode=ubuntu` (Yaru) overridden by User Themes `WhiteSur-Dark-solid`, with Inter 10 and a 28 px panel (just-perfection). `--mirror-look` plus `--mirror-ext` reproduces these.
* `logomenu` reports state ERROR in the test shell but still draws its Apple logo.
* The headless renderer is GBM/EGL on the NVIDIA render node (hardware), so CPU numbers are comparable but not identical to the real session.

## Troubleshooting

`--env MUTTER_DEBUG=input,focus` logs every virtual button with its evdev code, and focus changes. Use `--keep-tmp` to inspect the keyfile and runtime dir. Use `--env MURMUR_PROBE_PLAN=client,diag` for a pointer, focus and overview trace.
