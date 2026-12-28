# Murmur

Live dictation for GNOME on Wayland. Hold the rear mouse button and speak to type at
the cursor. Hold the front button to give a command about selected text.

Murmur is made for one desk: Ubuntu 26.04 with GNOME Shell 50, a Logitech G203 LIGHTSYNC mouse,
a Logitech C270 webcam microphone, and either Harbor or a direct Azure connection.

## Configure your provider

For Azure, set `resource_host` in the `[azure]` section of
`~/.config/murmur/config.toml` to your own Azure resource name before use.
The names shown below are examples.

For Harbor, use your own trusted gateway. Run `systemctl --user edit murmurd`
and add the following lines, replacing the example with your gateway host and route
without the scheme. Murmur connects over TLS.

```ini
[Service]
Environment=MURMUR_HARBOR_BASE=harbor.example.invalid/r/chatgpt
```


Set `auth = "harbor"` in the `[azure]` section of `~/.config/murmur/config.toml`.
Murmur reads the route token from `~/.config/harbor/chatgpt.token` when connecting.
Restart with `systemctl --user restart murmurd`. Check connectivity with
`~/.local/share/murmur/venv/bin/murmurd doctor`.

After installing a changed GNOME extension, log out and back in once. GNOME Shell caches
its JavaScript until the next login.

- **Rear button** streams speech to GPT-Live 1.2. Murmur asks Live to skip hesitation sounds
  and descriptions of background noise. A local filter catches leftover “um”, “uh”, “erm”
  and labels such as `[laughter]` as you speak. It leaves words like “umbrella” and “I laughed”
  alone. No extra model call is needed. For verbatim input, turn off **Skip fillers**
  in the Murmur menu. The change applies to the next recording.
- **Suggestions** that an app fills in behind the caret, like Chrome's address bar completing "what",
  don't stop live typing. Your next words replace them, and Murmur removes one that is still
  selected at the end, so Enter searches for what you said.
- **Switching apps, windows or tabs** stops live typing. Keep speaking, then release
  the button. When you see **Copied**, paste the entire dictation with a rear click
  or Ctrl+V. In a terminal, use Ctrl+Shift+V or G-Shift plus a rear click. Any words already
  typed stay in the original field.
- **Front button** uses the same speech path. GPT-6.3 Astra receives the resulting command
  text, relevant app context and any selected text for rewriting, answering or drafting.
- Each recording gets its own Live session. Idle status shows `warm=false` by design.
  Before the first transcript arrives, a network failure can trigger one retry. Long failed dictations can be
  retried in the background for history. There is no separate batch transcription deployment.

The model settings for this Harbor route are fixed. The direct Azure setup and measurements
below apply when using the original backend.

## How you use it

| You do | Rear side button | Front side button |
|---|---|---|
| **Click** before the hold time | Paste (Ctrl+V), as before | Copy (Ctrl+C), as before |
| **Hold** until the start tick | **Dictate.** Speak and watch words appear in the focused app. | **AI command.** Say what to do with the selected text ("make this more formal"). With nothing selected it writes new text ("write a short reply saying I'll join in ten minutes"). |
| Hold **G-Shift** (top button) and click | Terminal paste (Ctrl+Shift+V) | Terminal copy (Ctrl+Shift+C) |
| Hold **Ctrl** or **Shift** on the keyboard and click | Ctrl+V or Ctrl+Shift+V right away | Ctrl+C or Ctrl+Shift+C right away |

- **Timing.** After 0.3 s the microphone opens and Murmur starts connecting. A soft tick
  signals the start of dictation at your configured hold time (1 s by default). Let go to
  finish. A second tick confirms. Clicks paste or copy when you release the button.
- **Hands-free.** While holding one side button, click the other: recording continues after you let
  go. Press Enter or click either side button to finish. Limits: 5 minutes holding, 15 minutes hands-free.
- **Enter** stops a dictation and sends it. Recording ends at once, Murmur types the last words
  still on their way (usually about half a second), then passes your Enter to the app. If the words
  take longer than 2.5 s, Enter goes through anyway and the full text is copied. Stay in the window
  until it sends: if you switch away first, Enter is dropped and the full text is copied.
  Enter in another window, Shift+Enter and Ctrl+Enter are left alone, and AI commands ignore Enter.
- **Stop** with Esc while recording. Words already typed stay in the editor.
- **Paused, or any fullscreen window** (a game or a video, but also a browser or terminal you put
  in fullscreen with F11): no dictation. A click still pastes or copies; a hold sends a single
  Ctrl+V or Ctrl+C the moment you press, with no key repeat (the mouse on its own would repeat it
  for as long as you hold). In fullscreen the top bar, and the capsule with it, is hidden, so
  nothing shows that Murmur is standing aside. Pause and resume from the capsule's menu.

Where the text goes:

- Typed straight into the app through GNOME's input method when the app supports it, so your
  clipboard is not touched. Otherwise Murmur pastes through the clipboard and puts your previous
  clipboard text back 0.8 s later.
- During live dictation, a focus change, a tab change, a click or a navigation shortcut can
  switch delivery to the clipboard, even in hands-free mode. Murmur also copies the full result
  if it detects an insertion failure. If the connection fails, it copies the last usable partial
  and marks it as incomplete. Esc cancels without copying.
- GNOME cannot see every app's tab identity or confirm every Ctrl+V. If an app ignores a paste
  silently, the full result is also in the capsule's history.
- Never into password fields, as far as Murmur can tell: it relies on the app reporting the field
  as a password field through GNOME's input method, which Wayland-native GTK and Qt apps do. In an
  app that can't (an X11 app, for example), Murmur can't tell, and pastes as it would anywhere else.
- In terminals, line breaks become spaces and Murmur never presses Enter on its own; it only passes
  on an Enter you pressed to stop a dictation. That covers the terminal
  apps Murmur recognizes: GNOME Terminal, Ptyxis, Console, kitty, Alacritty, WezTerm, foot,
  Ghostty, Konsole, Tilix, xterm and others, or any app that says it is a terminal. A terminal
  inside another app (VS Code's terminal panel, a web console in a browser) gets the text with its
  line breaks, and there a line break acts like Enter.
- AI commands that ask a question about the selection ("what's the total?") show the answer instead
  of replacing your text.
- Direct Azure defaults to English. Harbor requests speech in the speaker's original language.

### The capsule

A small glass capsule sits in the top bar's left corner, right after the logo menu. At rest it is a
quiet five-bar glyph. It gathers a soft glow while you hold, turns into blue glass with a live
waveform while you dictate (iridescent glass with a sparkle for AI commands), shows a timer in
hands-free mode, shimmers while Murmur works, and draws a check when the text lands. An amber
triangle means something went wrong; a flat dotted line means the background service isn't running.
Click it for the menu: recent dictations, cleanup, sounds, pause, and the hold time.

## Requirements

- **GNOME Shell 50 on Wayland** (Ubuntu 26.04). The extension is built for GNOME Shell 50.
- **Logitech G203 LIGHTSYNC** whose onboard profile makes the side buttons type Ctrl+V (rear) and
  Ctrl+C (front), with G-Shift macros Ctrl+Shift+V / Ctrl+Shift+C.
- **A microphone** through PipeWire; tuned for the C270 webcam mic (see [Microphone](#microphone)).
- **System Python 3.12+ with PyGObject, GStreamer** (`pipewiresrc`) **and setuptools** (it builds
  the daemon). On Ubuntu:
  `sudo apt install python3-gi python3-setuptools gir1.2-gstreamer-1.0 gstreamer1.0-pipewire gstreamer1.0-plugins-base gstreamer1.0-plugins-good`
  (already installed on this machine).
- **[uv](https://docs.astral.sh/uv/)** to build the daemon's virtualenv.
- **For direct Azure only**, Azure CLI signed in (`az login`) with an account that can use the Azure AI resource
  `example-southindia` and its deployments `MAI-Transcribe-2-Streaming` and `gpt-5.6-luna`
  (fallbacks: `gpt-live-transcribe`, `gpt-4o-mini-transcribe`). Murmur borrows the
  CLI's Microsoft Entra ID token; it stores no API key.
- **sudo, once**, for the side-button remap.

## Install

```bash
git clone https://github.com/vireonxi-om/murmur-public.git
cd murmur-public
./install.sh --dry-run   # optional: shows every step, changes nothing
./install.sh
```

The installer checks the requirements above, then:

1. builds `~/.local/share/murmur/venv` (uv, with the system's PyGObject and GStreamer) and installs the
   daemon with exactly the dependency versions in `packaging/requirements.txt`, each download
   checked against its sha256 hash there (see [Development](#development) to change them);
2. writes `~/.config/murmur/config.toml` and `dictionary.txt`, only if they don't exist yet;
3. installs the extension to `~/.local/share/gnome-shell/extensions/murmur@local` and adds it to your
   enabled extensions (your other extensions are left exactly as they are);
4. installs and starts the `murmurd` systemd user service, plus its D-Bus activation file (the
   service runs in `~/.local/share/murmur`, never imports Python files from there, and has a few
   kernel-enforced limits: see `packaging/murmurd.service`);
5. checks the side-button remap and tells you what is left to do.

It never runs sudo and never overwrites your config. Run it again any time to upgrade.

Then finish with the steps it prints:

1. **Install the side-button remap** (one time, below).
2. **Log out and back in once.** GNOME on Wayland loads new or updated extensions only at login.
3. **Check everything:** `~/.local/share/murmur/venv/bin/python -m murmur doctor` tests the
   microphone, the provider credential, the speech and language connections, and the remap.

### The side-button remap (one time, with sudo)

GNOME 50 doesn't let extensions see mouse buttons or keys that go to app windows, but an extension
can claim a key nobody else uses. So Murmur gives the side buttons their own keys. A udev rule
changes only the mouse's built-in keyboard interface ("Logitech G203 LIGHTSYNC Gaming Mouse
Keyboard"): it drops the Ctrl and turns V into F14 and C into F15. Murmur claims F14 and F15 and
turns quick clicks back into Ctrl+V and Ctrl+C. Shift passes through, so the G-Shift macros arrive
as Shift+F14 / Shift+F15 and become Ctrl+Shift+V / Ctrl+Shift+C. The mouse's memory is not changed
(it still copies and pastes on other computers), and your keyboard is a separate device, untouched.

```bash
sudo install -m 644 packaging/70-murmur-g203.hwdb /etc/udev/hwdb.d/
sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input
```

Then log out and back in. Between these two steps the side buttons do nothing.

With the remap installed, the side buttons copy and paste only while Murmur's extension is running.
If you uninstall or disable Murmur, remove the remap to get the mouse's own copy and paste back:

```bash
sudo rm /etc/udev/hwdb.d/70-murmur-g203.hwdb
sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input
```

## Uninstall

```bash
./uninstall.sh            # keeps ~/.config/murmur and your history
./uninstall.sh --purge    # also deletes them, the extension's settings and the mic wake rule
./uninstall.sh --dry-run  # shows every step, changes nothing
```

It disables and removes the extension (GNOME turns it off at once; no need to log out), stops and
removes the service, and deletes the virtualenv. If the side-button remap is installed, it prints
the two sudo commands that remove it.

## Settings

The capsule menu lets you change **Skip fillers** on Harbor, **AI polish** on direct Azure,
sounds, pause and the hold time. You can also change these settings in a terminal.

```bash
S=~/.local/share/gnome-shell/extensions/murmur@local/schemas
gsettings --schemadir $S list-recursively org.gnome.shell.extensions.murmur
gsettings --schemadir $S set org.gnome.shell.extensions.murmur hold-threshold-ms 800
```

| Key | Default | Meaning |
|---|---|---|
| `hold-threshold-ms` | `1000` | hold longer than this to record; shorter is a click |
| `arm-delay-ms` | `300` | when the mic opens during a hold |
| `clean-dictation` | `true` | **Skip fillers** for Harbor. Setting `clean_dictation = false` in the service's `[stt]` config disables cleanup and hides the switch. |
| `polish-mode` | `smart` | Direct Azure only. |
| `sounds` | `true` | start, stop and error ticks |
| `restore-clipboard` | `true` | put your clipboard back after a paste |
| `paused` | `false` | no dictation: a click pastes or copies, a hold sends one Ctrl+V / Ctrl+C (no key repeat) |
| `dictate-key` / `command-key` | `XF86Launch5` / `XF86Launch6` | the keys the remap produces (F14 / F15) |

**Daemon:** `~/.config/murmur/config.toml` lists every option, commented out at its default: the
Azure resource, speech and language models, timeouts and the audio source. Apply changes with
`systemctl --user restart murmurd`.

**Dictionary:** `~/.config/murmur/dictionary.txt`, one word or name per line: people, products,
jargon. The AI cleanup spells them your way. The main speech model takes no word list; the
fallback speech models (`gpt-live-transcribe`, `gpt-4o-mini-transcribe`) get the words as spelling
hints. It starts with Marian, Alex, Azure, GNOME, PipeWire, Kubernetes, Claude, Codex, Ubuntu, MAI,
gpt-live-transcribe and Murmur. Apply changes with `systemctl --user restart murmurd`.

## Microphone

Murmur records from your default input (GNOME Settings, Sound, Input).

The C270 is a USB microphone that powers down a few seconds after the last recording. Waking it
takes about 0.76 s, enough to swallow your first word. A WirePlumber rule keeps it awake, so audio
starts about 15 ms after Murmur asks for it. No app receives audio unless it opens a stream, and
GNOME's microphone indicator stays off while Murmur is idle.
`~/.config/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf`:

```
monitor.alsa.rules = [
  {
    matches = [
      { node.name = "~alsa_input.usb-046d_C270_HD_WEBCAM*" }
    ]
    actions = {
      update-props = {
        session.suspend-timeout-seconds = 0
      }
    }
  }
]
```

Apply it with `systemctl --user restart wireplumber` (sound may glitch for a moment). To undo it,
delete the file and restart WirePlumber again, or run `./uninstall.sh --purge`.

## Privacy

Murmur opens the microphone and prepares the connection after the arm delay (0.3 s by default).
For an AI command, it also copies the selection locally. Murmur sends audio and selected text
only after you reach the configured hold time. A shorter click discards them.

On Harbor, GPT-Live 1.2 receives the recording. Ordinary dictation skips any further AI cleanup.
Only an explicit front-button command sends text to GPT-6.3 Astra, as described in
[Harbor setup](#configure-your-provider).

**Direct Azure** uses the following services.

- **Audio** of the recording, streamed to your Azure AI resource `example-southindia`
  (South India) for transcription by `MAI-Transcribe-2-Streaming`. When that model fails, a
  fallback on the same resource gets the audio instead: `gpt-live-transcribe` (streamed; after two
  failures in a row Murmur uses it for 5 minutes) or, as a last resort, `gpt-4o-mini-transcribe`
  (the recording as one file). The fallbacks also get your dictionary words as spelling hints;
  `gpt-live-transcribe` gets them as soon as Murmur connects to it, before any recording.
- **Text** for the AI cleanup by `gpt-5.6-luna` on the same resource: the transcript, the name and
  kind of the app you are typing into (for example "Slack, chat"), and your dictionary words; when
  it writes new text for you, also today's date. With `polish-mode` set to `off`, dictation sends
  no text at all (AI commands still do).
- **The selected text**, in AI command mode. Murmur copies it with a quick Ctrl+C at 0.3 s into
  the hold and then puts your clipboard back.

Window titles stay on your computer: Murmur uses them to tell what kind of app you are in (a
browser tab titled Gmail counts as email, a terminal running Claude Code as an AI chat) and sends
only that kind and the app's name. Murmur sends no name for email sign-offs unless you set the
`MURMUR_USER_NAME` environment variable for the service. Never sent: screenshots, your clipboard
(other than that selection), or any audio from a click. Requests are signed with your own
`az login` token; Murmur stores no key. Azure handles the data under your subscription's terms. The
deployments are Global Standard, which, according to Azure's terms, may process requests outside
South India (not verified here). `MAI-Transcribe-2-Streaming` is a preview model.

**What stays on your computer:**

- `~/.local/share/murmur/history.jsonl`: your last 500 dictations and AI commands (time, mode,
  app, what you said, the text Murmur produced, latency), readable only by you. Delete it whenever
  you like; `./uninstall.sh --purge` removes it.
- The service log (`journalctl --user -u murmurd`, which Ubuntu also copies to `/var/log/syslog`)
  holds status, timings and the apps you dictated into, never what you said, unless you turn on
  debug logging: then see [Logs and debugging](docs/TROUBLESHOOTING.md#logs-and-debugging) to keep
  your words out of the system logs.
- Clipboard managers such as Clipboard Indicator record what passes through the clipboard: the
  dictated text when Murmur pastes it, the selection an AI command copies, and the AI answers and
  focus-changed results that Murmur leaves on the clipboard.
- GNOME's microphone indicator lights up whenever Murmur has the microphone open.

## Speed

Historical direct Azure measurements on this machine:

| Step | Time |
|---|---|
| Mic: first audio after the mic is asked for | ~15 ms with the wake rule (~760 ms without) |
| Speech to text: release to final transcript | median 145 ms, p90 215 ms (one always-open WebSocket) |
| AI cleanup with `gpt-5.6-luna` | median ~0.7 s, p90 ~0.85 s; after 3 s Murmur inserts a plain cleanup instead |
| Accuracy on the 25-clip test corpus | 0.2 % word error rate |

Release to text in the app: about a second.

## Troubleshooting

Start with `~/.local/share/murmur/venv/bin/python -m murmur doctor` and the capsule's menu. Then:

- **Side buttons do nothing at all:** log out and back in after installing; Murmur's extension may
  be disabled (`gnome-extensions info murmur@local`).
- **Clicks copy and paste, but holding does nothing:** the remap isn't installed; run the sudo
  commands above.
- **Dotted line in the capsule:** the service is down: `systemctl --user status murmurd`,
  `journalctl --user -u murmurd -n 50`.
- **"Azure sign-in expired":** run `az login`.

More in [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Development

- `./install.sh --dev` links the extension to `extension/murmur@local` (schemas compiled in place)
  and installs the daemon editable. After daemon changes: `systemctl --user restart murmurd`.
  Extension changes need a fresh login, or test them without one in the isolated headless GNOME
  Shell: [devtools/README.md](devtools/README.md).
- Try a dictation without the mouse:
  `~/.local/share/murmur/venv/bin/python -m murmur simulate tests/audio/07-tech-azure-gnome.wav`
  (`--mode command --selection "…"` for AI commands).
- Test material: `tests/audio/` (25 clips + `corpus.json`), `tests/polish-cases.json` (59 cases)
  with the evaluation harness in `tests/polish-eval/`.
- Daemon dependencies are pinned, with sha256 hashes, in `packaging/requirements.txt`; the installer
  installs exactly those and nothing newer. Change them on purpose: after editing the dependencies
  in `daemon/pyproject.toml`, or to move to newer releases, regenerate the lock (add
  `--upgrade-package NAME` or `--upgrade` to take newer versions), put the dev venv on it, and run
  the daemon tests before installing:
  ```bash
  uv pip compile daemon/pyproject.toml --universal --python-version 3.12 --generate-hashes -o packaging/requirements.txt
  uv pip install --python .venv/bin/python --require-hashes -r packaging/requirements.txt
  ```
- Installer tests (throwaway HOME, stand-ins for `gsettings`, `systemctl` and friends, a private
  session bus; never your real session): `packaging/tests/run.sh`.

## Architecture

```
 GNOME Shell extension murmur@local                           murmurd (Python, systemd user service)
 ┌────────────────────────────────────────────┐               ┌──────────────────────────────────────────────┐
 │ trigger.js    F14/F15 grabs, click vs hold │               │ audio    mic -> 24 kHz PCM, pre-roll, levels │
 │ inject.js     typing, paste, selection     │    session    │ stt      MAI-Transcribe-2-Streaming (warm)   │
 │ daemon.js     D-Bus client                 │ ◄── D-Bus ──► │ polish   gpt-5.6-luna cleanup and commands   │
 │ indicator.js  capsule + menu (draw.js)     │   io.murmur.  │ service  D-Bus API, sessions, history        │
 │ sounds.js     start / stop / error ticks   │     Daemon    │ auth     Entra token from the Azure CLI      │
 └────────────────────────────────────────────┘               └──────────────────────────────────────────────┘
```

The extension owns everything you touch: the keys, typing, the clipboard, the capsule. Copy and
paste keep working even when the daemon is down. The daemon owns the microphone, Azure and history,
and is started by systemd (or on demand through D-Bus activation).

| Document | What it covers |
|---|---|
| [docs/INTERFACES.md](docs/INTERFACES.md) | The contract: D-Bus API, the gesture state machine, insertion and selection rules, settings |
| [docs/DAEMON-INTERNALS.md](docs/DAEMON-INTERNALS.md) | Daemon modules, config, CLI (`doctor`, `simulate`), the indicator API |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Problems and fixes |

## Credits

- The idea of hold-to-talk dictation that cleans up what you say was inspired by Wispr Flow. Murmur
  is unaffiliated and shares no code, names or artwork with it.
- The capsule's look follows the spirit of Apple's Liquid Glass (macOS 26); every pixel is drawn by
  Murmur's own code.
- Speech and language models: Microsoft Azure AI (`MAI-Transcribe-2-Streaming`, `gpt-5.6-luna`).
- Built on GNOME Shell, Mutter and GJS; PipeWire, WirePlumber and GStreamer; PyGObject; and the
  Python libraries websockets, httpx, dbus-fast and numpy, installed with uv.
- The interface sounds were synthesized for Murmur (`extension-assets/sounds/make_sounds.py`).
