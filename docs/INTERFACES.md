# Murmur — component interfaces (contract)

This file is the contract between the parallel build tracks. Change it only through the
orchestrator. Anything marked **TBD(research)** is filled in from `research/*.md` before the
build starts.

```
 ┌──────────────────────── GNOME Shell (murmur@local) ────────────────────────┐
 │ input.js      Clutter event filter: side buttons 8/9, hold detection,       │
 │               click passthrough (virtual pointer), Esc cancel, hands-free   │
 │ paste.js      clipboard save/set/restore, Ctrl+V / Ctrl+Shift+V, selection  │
 │ daemon.js     D-Bus proxy + name watcher for io.murmur.Daemon               │
 │ indicator.js  top-bar LEFT capsule, waveform, states, popover menu          │
 │ sounds.js     start/stop/error cues                                         │
 │ extension.js  wiring + gesture state machine                                │
 └─────────────────────────────────┬───────────────────────────────────────────┘
                                   │ session D-Bus
 ┌─────────────────────────────────┴───────────────── murmurd (Python) ────────┐
 │ capture  mic → PCM16 mono 24 kHz, pre-roll from Arm, level meter            │
 │ stt      streaming STT client (warm connection), HTTP fallback              │
 │ polish   LLM polish / command / write (warm HTTP connection)                │
 │ service  D-Bus API, session state machine, history, config, auth            │
 └─────────────────────────────────────────────────────────────────────────────┘
```

## 1. D-Bus API (session bus)

- Bus name: `io.murmur.Daemon`
- Object path: `/io/murmur/Daemon`
- Interface: `io.murmur.Daemon1`
- D-Bus activation: `~/.local/share/dbus-1/services/io.murmur.Daemon.service` with
  `SystemdService=murmurd.service`. The extension never spawns the daemon itself.

### Introspection XML (authoritative)

```xml
<node>
  <interface name="io.murmur.Daemon1">
    <!-- Button pressed. Start mic capture (pre-roll) and pre-connect STT/LLM.
         mode: "dictate" | "command". Returns immediately. -->
    <method name="Arm">
      <arg name="session" type="s" direction="in"/>
      <arg name="mode" type="s" direction="in"/>
      <arg name="context" type="a{sv}" direction="in"/>
    </method>
    <!-- Hold threshold passed: this is a real recording; start streaming audio
         (including the pre-roll buffered since Arm) to STT. -->
    <method name="Begin">
      <arg name="session" type="s" direction="in"/>
    </method>
    <!-- Button released (or hands-free stop). Capture a short tail, finalize STT,
         run polish/command, then emit Result or Error. Returns immediately. -->
    <method name="Finish">
      <arg name="session" type="s" direction="in"/>
      <arg name="extra" type="a{sv}" direction="in"/>
    </method>
    <!-- Short click, Esc, or abort. Discard everything for this session. -->
    <method name="Cancel">
      <arg name="session" type="s" direction="in"/>
    </method>
    <!-- Extension reports the paste outcome (for history + latency stats). -->
    <method name="Pasted">
      <arg name="session" type="s" direction="in"/>
      <arg name="ok" type="b" direction="in"/>
      <arg name="paste_ms" type="u" direction="in"/>
    </method>
    <method name="GetStatus">
      <arg name="status" type="a{sv}" direction="out"/>
    </method>
    <!-- JSON array, newest first: [{ts, mode, app, raw, text, total_ms}] -->
    <method name="GetHistory">
      <arg name="limit" type="u" direction="in"/>
      <arg name="json" type="s" direction="out"/>
    </method>
    <method name="Ping">
      <arg name="version" type="s" direction="out"/>
    </method>

    <!-- First real audio buffer for this session reached the daemon (mic is live). -->
    <signal name="Live">
      <arg name="session" type="s"/>
    </signal>
    <!-- 0..1 perceptual mic level (dB-mapped RMS and peak, DC-blocked), 30-60 Hz while
         armed/listening. The extension interpolates at display rate. -->
    <signal name="Level">
      <arg name="session" type="s"/>
      <arg name="rms" type="d"/>
      <arg name="peak" type="d"/>
    </signal>
    <!-- Live partial transcript (best effort; UI may ignore). -->
    <signal name="Partial">
      <arg name="session" type="s"/>
      <arg name="text" type="s"/>
    </signal>
    <!-- Final text to insert. Empty text = nothing heard (no paste). -->
    <signal name="Result">
      <arg name="session" type="s"/>
      <arg name="text" type="s"/>
      <arg name="meta" type="a{sv}"/>
    </signal>
    <!-- code: mic | network | auth | stt | polish | timeout | busy | internal -->
    <signal name="Error">
      <arg name="session" type="s"/>
      <arg name="code" type="s"/>
      <arg name="message" type="s"/>
    </signal>
    <!-- Emitted when GetStatus() values change (auth expiry, warm/cold, mic). -->
    <signal name="StatusChanged">
      <arg name="status" type="a{sv}"/>
    </signal>
  </interface>
</node>
```

### Dictionaries

`Arm.context` (all optional):

| key | type | meaning |
|---|---|---|
| `app_id` | s | `Shell.WindowTracker` app id, e.g. `org.gnome.Ptyxis.desktop` |
| `wm_class` | s | focused window WM class |
| `title` | s | focused window title, truncated to 120 chars |
| `is_terminal` | b | extension's terminal detection |
| `clean_dictation` | b | On Harbor dictation, false requests raw input for this recording. Missing uses the service default. The client cannot override a disabled service setting. |
| `polish` | s | `smart` \| `always` \| `off` (from GSettings) |
| `quality` | s | `fast` \| `accurate` (GSettings `accuracy-mode`: `accurate` when on). `accurate` = direct Azure polish/command with the optional alternate model first, same request body, dictation budget 2.0 s first token / 4.0 s total (instead of 1.5 / 3.0); the smart fast path still applies. Missing or unknown = `fast` |

`Finish.extra` (all optional):

| key | type | meaning |
|---|---|---|
| `selection` | s | command mode: text selected in the focused app ("" = none → write mode) |
| `hands_free` | b | the session was locked hands-free |

`Result.meta`:

| key | type | meaning |
|---|---|---|
| `kind` | s | `insert` (type text) \| `answer` (show it, do NOT replace the selection, never type it: command mode answered a question, OR a command result was held back for review because it adds a link, a download-and-run / `sudo` / `eval` shell pattern or an account-like number found in neither the spoken request nor the selection) \| `empty` (nothing heard) \| `need_selection` |
| `raw` | s | STT transcript before polish |
| `mode` | s | `dictate` \| `command` \| `write` |
| `polished` | b | LLM polish was applied |
| `stt_model` / `llm_model` | s | deployments actually used (`llm_model` is the fallback model when the primary failed; "" when no LLM ran) |
| `audio_ms` | u | captured speech duration |
| `stt_final_ms` | u | Finish → final transcript |
| `llm_ms` | u | polish/command time (0 if skipped) |
| `total_ms` | u | Finish → Result emitted |

`GetStatus` / `StatusChanged`:

| key | type | meaning |
|---|---|---|
| `version` | s | daemon version |
| `ready` | b | can record now (mic + auth OK) |
| `auth` | s | `ok` \| `checking` \| `expired` \| `error`. `checking` = the first sign-in check has not finished yet (daemon start-up, ~0.3 s): render it neutrally (no "sign-in failed"); `ready` is false meanwhile |
| `auth_message` | s | human hint, e.g. "Run az login" |
| `mic` | s | input device description |
| `stt_model`, `llm_model`, `llm_accurate_model`, `region` | s | active backend. For Harbor both LLM fields name the command model only |
| `warm` | b | STT connection is pre-opened |
| `live_typing` | b | Harbor sends cumulative append-only `Partial` text. During dictation, insert the unseen suffix immediately and drain any remaining suffix on `Result`. Commands and older backends wait for the final result. |
| `clean_dictation` | b | The daemon offers live dictation cleanup. Show the Skip fillers switch when true. Absent or false means raw streaming. |
| `last_total_ms` | u | latency of the last completed dictation |

### Ordering guarantees

- The extension always calls `Arm` before `Begin`/`Finish`/`Cancel` for a session id.
- Calls are fire-and-forget from the extension (async; never block the Shell main loop).
- For each armed session the daemon emits **exactly one** of `Result` or `Error`, unless the
  session was cancelled (then it emits nothing). Every string it sends is D-Bus-safe (NUL removed,
  lone UTF-16 surrogates replaced by U+FFFD).
- `Error.message` is plain user copy for backend failures (`network`: "Can't reach Azure. Check the
  internet connection", `timeout`: "Azure took too long. Try again", `auth`: "Azure sign-in needed.
  Run az login"); the technical detail goes to the daemon log only.
- A recording that is still open when a newer session is armed was lost by the client: a dictation is
  finished normally (its text reaches history), an armed session or a **command** recording gets
  `Error(busy)` (without the client's `Finish` there is no selection; a command is never run as a
  write request).
- The daemon answers a session within the extension's 20 s `Finish` timeout: the polish step gets only
  the time left (the deterministic cleanup is inserted when too little is left).
- A long dictation (≥ 10 s) whose transcription failed gets `Error` with "…retrying in the background
  (see History)"; the daemon keeps its audio and later adds the transcript to history
  (`interrupted: "recovered"`), so it shows up in `GetHistory`.
- Session ids are opaque strings generated by the extension (`<monotonic_us>-<counter>`).
- The daemon tolerates a new `Arm` while an older session is still finishing (overlap).

## 2. Trigger: side buttons as grabbed keys (input.js + extension.js)

**Why not a Clutter event filter:** VERIFIED (mutter 50.1 source + headless harness) that
Mutter's own filter runs first and delivers pointer/key events over app windows to the
client, so an extension filter never sees them. Keys CAN be grabbed with
`global.display.grab_accelerator()`.

**The user's G203 (VERIFIED by reading its onboard profile over HID++):** the side buttons
are programmed in the mouse to type shortcuts through the mouse's own keyboard interface:
rear = Ctrl+V (paste), front = Ctrl+C (copy). Holding the top button (G-Shift) switches the
side buttons to stored macros: rear = Ctrl+Shift+V, front = Ctrl+Shift+C (terminal).
`packaging/70-murmur-g203.hwdb` (installed by the user with sudo) remaps ONLY the device
"Logitech G203 LIGHTSYNC Gaming Mouse Keyboard": Left Ctrl → dropped, V → **F14**
(keysym `XF86Launch5`), C → **F15** (`XF86Launch6`). Shift is kept, so the G-Shift macros
arrive as Shift+F14 / Shift+F15. The real keyboard is a different device and is untouched.

Grabs (all with `Meta.KeyBindingFlags.TRIGGER_RELEASE | IGNORE_AUTOREPEAT`, plus
`Main.wm.allowKeybinding(name, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW)`):

| accelerator | from | click (released before HOLD_MS) | hold ≥ HOLD_MS |
|---|---|---|---|
| `XF86Launch5` | rear | inject **Ctrl+V** | **dictate** |
| `XF86Launch6` | front | inject **Ctrl+C** | **command** |
| `<Shift>XF86Launch5` | G-Shift + rear (macro, ~250 ms) | inject **Ctrl+Shift+V** at once | never |
| `<Shift>XF86Launch6` | G-Shift + front (macro) | inject **Ctrl+Shift+C** at once | never |
| `<Control>XF86Launch5/6`, `<Control><Shift>…` | keyboard modifier held + side button | inject the same Ctrl(+Shift)+V/C at once | never |

`accelerator-activated(action, deviceId, timestamp)` = press, `accelerator-deactivated` =
release (VERIFIED: exact hold time, no autorepeat, the app sees no key events). Injected
shortcuts use a Clutter virtual keyboard with `notify_keyval` (layout-independent; VERIFIED
exact delivery). Quick clicks keep today's behaviour exactly: plain Ctrl+V / Ctrl+C
everywhere (the user handles terminals with G-Shift); no terminal smartness for clicks.

Timings (GSettings, defaults chosen with the user): `ARM_MS = 300` (start mic + pre-connect
STT/LLM; ordinary clicks are shorter, so they never open the mic), `HOLD_MS = 1000` (user asked
for "more than one second"). The capsule shows the armed glow filling from ARM_MS to HOLD_MS.

```
IDLE
  press F14/F15 (no Shift/Ctrl)   paused or fullscreen app → PASSTHROUGH (inject key down now,
                                   key up on release: exact old hold semantics, no dictation)
  press F14/F15 (no Shift/Ctrl)   otherwise → PRESSED(b, t0)
  press Shift/Ctrl variants       → inject the matching shortcut immediately; stay IDLE
PRESSED(b)
  release < HOLD_MS → inject Ctrl+V/Ctrl+C; if ARMED: Cancel() → IDLE
  t0+ARM_MS         → Arm(session, mode(b), ctx) (daemon online only); UI armed (fills)
  t0+HOLD_MS        → daemon online: HOLDING(b); Begin(); UI listening; start sound
                      daemon offline: UI error "Murmur daemon offline"; on release inject
                      nothing (it was a hold, not a click) → IDLE
HOLDING(b)
  release(b)        → Finish(); UI processing; stop sound → IDLE*
  press(other side) → swallow; LOCKED (hands-free); UI hands-free timer
  Esc               → Cancel(); UI idle → IDLE      (Escape grabbed only while recording)
  Enter             → Finish() → IDLE*; dictate only, see "Enter" below
LOCKED
  release(b)        → ignore (keep recording)
  click either side → Finish() → IDLE*
  Enter             → Finish() → IDLE*; dictate only, see "Enter" below
  Esc               → Cancel() → IDLE
IDLE* = IDLE with a pending session; its Result/Error drives UI done/error → idle.
```

Safety rules (non-negotiable):
1. Grabs exist only while the extension is enabled; `disable()` ungrabs every accelerator
   (including Escape and Enter) and destroys the virtual devices.
2. Every handler is wrapped in try/catch; on any exception the pending click is still
   injected (copy/paste must never be lost) and state resets to IDLE.
3. Daemon offline never blocks clicks: copy/paste injection is extension-only.
4. Caps: push-to-talk 5 min, hands-free 15 min → auto Finish().
5. A pending session with no Result/Error within 20 s after Finish → UI error `timeout`, idle.
6. If the accelerators cannot be grabbed (e.g. remap not installed), the menu shows
   "Side-button remap not installed" with the install command; nothing else changes.

During a live hold the input watch also checks for release of the original button's keycode.
A matching release finishes once, even if the switcher or a held modifier prevents normal
accelerator delivery. Locking hands-free disables this fallback.

**Enter.** Plain Return and KP_Enter are grabbed only while a dictation records and its target
window has focus. Taking one finishes the recording. The key is kept back until the result is
typed, then injected once, after its physical release (Mutter drops a press of a key that another
keyboard holds). Further taps meanwhile are swallowed. After `ENTER_WAIT_MS` (2.5 s) it is passed on
anyway: live typing is stopped first, so late words go to the clipboard and never into the emptied
field. If the target lost focus, the Enter is dropped. Murmur never injects an Enter that the user
did not press.

## 3. Paste & selection (inject.js)

- Live dictation binds to the window and input focus at press time. A change of window,
  document title or field, a click or navigation shortcut, or an unconfirmed insertion
  stops further typing. The session continues recording until release or hands-free stop.
  Copy the full result once, even if the original field already received some or all of it.
  Leave the original field untouched after a switch. On interruption, identify any copied
  partial as incomplete. Esc never requests a copy. Skip copying in a recognized secure field.
- For live input method commits with surrounding text, wait up to 180 ms for the editor
  to report the inserted suffix at the caret. A selection that starts right behind it and runs to
  the end of the field is an inline suggestion (Chrome's address bar), not a lost caret: typing goes
  on and replaces it, and one left at the end is removed with Delete. If the field had text behind
  the caret, a selection there is the user's and stops typing. For clipboard pastes, allow at least 150 ms
  for the app to read a suffix before replacing it. Some apps lack paste acknowledgements.
- `insert(text)`, in order of preference:
  1. **Input method commit** when the focused client has text-input focus and its content
     purpose is not PASSWORD: `Main.inputMethod.commit(text)` (no clipboard involved, so the
     user's clipboard-indicator history stays clean). Verify per app in the harness.
  2. **Clipboard + paste** otherwise: save current CLIPBOARD text, set CLIPBOARD = text,
     inject Ctrl+V (Ctrl+Shift+V when `is_terminal`) with `notify_keyval`, then restore the
     saved text after **800 ms** only if the clipboard still holds our text (VERIFIED: a
     synchronous restore pastes the OLD text; ≥2 ms was fine on GTK4).
  3. Focus changed to another window while processing → copy to clipboard only, UI "copied".
- Password fields (input purpose PASSWORD) → never insert; UI error "secure field".
- Terminals (content purpose TERMINAL or terminal WM class): newlines → spaces before inserting
  (a committed "\n" acts as Enter and would run the command).
- Command-mode selection (captured at ARM time, overlapping the hold): save CLIPBOARD, inject
  Ctrl+C (Ctrl+Shift+C in terminals), wait for the clipboard `owner-changed` (VERIFIED 2–4 ms;
  250 ms timeout = nothing selected → write mode), read the text inside the callback, then
  restore the saved clipboard. PRIMARY is NOT usable here (`gtk-enable-primary-paste` is false,
  VERIFIED) and IM surrounding text can be stale (VERIFIED) — don't rely on either.
- Remember the focused window at press time; if focus moved by Result time, copy instead of insert.
- Key injection: Clutter virtual keyboard, `notify_keyval` (layout-independent, VERIFIED).

## 4. Daemon internals (murmurd)

With `azure.auth = "harbor"`, each recording opens its own GPT-Live 1.2 session. Idle status
reports cold. With `stt.clean_dictation = true` (default), a Murmur-only listening instruction
and a local incremental filter suppress hesitation sounds and non-speech labels in dictation.
The raw transcript remains in history metadata. Turning this off restores raw input transcripts.
Command/write receives the original words and is the only mode that uses GPT-6.3 Astra.
The following defaults cover direct Azure.

- STT (research/stt-bench.md, VERIFIED): **MAI-Transcribe-2-Streaming** on `example-southindia`,
  `wss://example-southindia.services.ai.azure.com/mai/v1/realtime?intent=transcription`, Entra
  bearer (cognitiveservices scope). One warm socket reused for every utterance (ping 20 s, rotate when
  `expires_in` < 300 s). Release→final median 145 ms. Fallback: gpt-live-transcribe (speculative
  final after 400 ms without deltas), then HTTP gpt-4o-mini-transcribe. Details: docs/DAEMON-INTERNALS.md.
- Polish (research/llm-bench.md + final-prompts.md when present, else polish-prompts.md): default
  **gpt-5.6-luna** (South India, Chat Completions, reasoning_effort none, verbosity low, HTTP/2 warm),
  optional alternate deployment for retries, accuracy mode (`Arm.context.quality = "accurate"`) swaps the two; raw-transcript
  fallback on timeout/content-filter. The selected text is untrusted: it goes last in the prompt with
  look-alike block tags neutralised, and command results that add links/shell downloads/account
  numbers come back as `answer` (see `Result.meta.kind`).
- Mic (research/audio-capture.md, VERIFIED): GStreamer `pipewiresrc` pipeline parked in NULL (no
  PipeWire connection while idle, so a PipeWire restart cannot leave a stale one; READY saved only
  ~2 ms), PLAYING on Arm, 24 kHz S16LE mono, node.latency 256/48000; a start that delivers no audio
  within 1.5 s is restarted once on a fresh pipeline and thread, then reported as a mic error. The C270 no-suspend WirePlumber rule is
  installed (first audio ~15 ms) — the daemon primes the mic once at startup (WirePlumber starts
  with the node suspended).
- Auth: Entra ID token from `az account get-access-token` (cached, refreshed in the
  background ≥10 min before expiry). No API key is stored (matches the user's Codex setup).
- Config: `~/.config/murmur/config.toml`; dictionary: `~/.config/murmur/dictionary.txt` (both follow
  `$XDG_CONFIG_HOME`; STT fallbacks and polish read the same dictionary). `azure.resource_host` must be
  an Azure resource name or `<name>.{openai,services.ai,cognitiveservices}.azure.com`; anything else
  disables Azure requests (credentials are never sent to another host).
- History: `~/.local/share/murmur/history.jsonl` (last 500 entries).
- Logs: journald (`journalctl --user -u murmurd`). Never log transcripts at INFO level.

## 5. GSettings schema `org.gnome.shell.extensions.murmur`

| key | type | default |
|---|---|---|
| `dictate-key` | s | `XF86Launch5` (rear side button after the remap) |
| `command-key` | s | `XF86Launch6` (front side button after the remap) |
| `arm-delay-ms` | i | 300 |
| `hold-threshold-ms` | i | 1000 |
| `clean-dictation` | b | true (Skip fillers, sampled when the session arms) |
| `polish-mode` | s | `smart` |
| `accuracy-mode` | b | false (menu switch "Accuracy mode", under "AI polish"; sent as `Arm.context.quality`) |
| `sounds` | b | true |
| `restore-clipboard` | b | true |
| `paused` | b | false |
