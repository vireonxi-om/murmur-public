# murmurd — Murmur's dictation daemon

Python service on the session bus (`io.murmur.Daemon`, `/io/murmur/Daemon`, `io.murmur.Daemon1`).
The GNOME Shell extension calls it when a side button is held. In Harbor mode, the daemon
streams GPT-Live 1.2 input transcripts to GNOME as they arrive. The direct Azure backend
supports MAI transcription and optional text processing.

Contracts: `docs/INTERFACES.md` §1/§4 (D-Bus API, ordering rules) and `docs/DAEMON-INTERNALS.md`
(module ownership, core ↔ backends API, CLI). This README describes the core track
(`config`, `auth`, `audio`, `service`, `history`, `__main__`); `stt`, `polish`, `textproc` and
`prompts/` belong to the backends track.

## Layout

| module | role |
|---|---|
| `config.py` | dataclasses + `load_config()` (`~/.config/murmur/config.toml`, all keys optional, typos logged not fatal) |
| `harbor.py` | One GPT-Live 1.2 session per recording. Only input transcript deltas are used. Astra is reserved for command/write. |
| `dictation.py` | Local streaming cleanup of Harbor dictation. The Skip fillers switch controls both the prompt and the filter for the next hold. Set `clean_dictation = false` in `[stt]` to disable both service-wide. |
| `auth.py` | Harbor route token from `harbor/chatgpt.token` under the config directory, or `TokenProvider`: Entra token via `az account get-access-token` (async, cached, renewed ≥10 min before expiry) or `MURMUR_AZURE_KEY` |
| `audio.py` | `AudioCapture`: GStreamer `pipewiresrc` (or a WAV file), pre-roll, 40 ms chunks, DC-blocked level meter |
| `service.py` | `MurmurCore` (session state machine, transport-free) + `DaemonInterface` (dbus-fast) + `serve()` |
| `history.py` | `~/.local/share/murmur/history.jsonl` (last 500, mode 0600, dir 0700) |
| `__main__.py` | CLI: run / `doctor` / `simulate` |

## Running

```bash
cd daemon
../.venv/bin/python -m murmur                 # the service (logs to stderr / journald)
../.venv/bin/python -m murmur doctor          # health table (add --capture to time the mic, --json)
../.venv/bin/python -m murmur simulate ../tests/audio/03-fillers.wav
../.venv/bin/python -m murmur simulate 19-command-formal --mode command --selection "hey can u send me the numbers by tmrw?"
```

systemd: `Type=dbus`, `BusName=io.murmur.Daemon`, `ExecStart=<venv>/bin/python -m murmur` (or the
`murmurd` entry point). The name is requested right after start-up (~0.3 s); token, mic priming,
STT socket and LLM connection come up in the background (`ready`/`warm` in `GetStatus` and a
`StatusChanged` when they do). Exit codes: 0 stopped (SIGTERM/SIGINT), 1 bus lost, 2 name already
owned, 3 no session bus, 4 backends missing.

Environment: `MURMUR_CONFIG` (config path), `MURMUR_AUDIO_SOURCE` (`file:/x.wav` = test mic),
`MURMUR_AZURE_AUTH` (`entra`|`key`), `MURMUR_AZURE_KEY`, `MURMUR_DEBUG=1` (DEBUG logs incl.
transcripts; INFO never contains dictated text).

## Session state machine (service.py)

```
Arm(sid, mode, ctx)  -> armed      capture PLAYING; everything since Arm is held; STT ensure_warm(), LLM warm()
Begin(sid)           -> recording  utterance created; held audio flushed (40 ms chunks), then live
Finish(sid, extra)   -> finishing  capture stopped (partial last chunk flushed, no tail); STT final;
                                   polish/command/write; Result | Error; history append
Cancel(sid)          -> cancelled  capture + utterance dropped; nothing is emitted
```

* Methods return at once; work runs in tasks. Exactly one `Result` or `Error` per armed,
  non-cancelled session (guarded per session); late/duplicate calls are ignored (tombstones).
* Overlap: a new Arm while older sessions are *finishing* is normal (utterances queue on the warm
  socket). A session still *armed/recording* when a newer one is armed was lost by the client:
  armed or command → `Error(busy)` (a command without Finish has no selection and is never run as
  write); dictation recording → finished normally (Result + history entry `interrupted`).
* Release path: the LLM request starts on the utterance's release-time text (MAI partial) while
  the STT final is on its way and is used when the final equals it (else cancelled and redone).
* Watchdog: Finish → Result/Error ≤ 15 s (`Error(timeout)`), extended to each stage's own deadline
  (long dictations, command mode; never past 30 s); the polish step only gets the time left before
  the extension's 20 s timeout; armed without Begin/Finish/Cancel
  for 30 s → `Error(timeout)` and the mic closes; recording longer than `audio.max_session_s`
  (900 s, +5 s grace so the extension's own 5/15 min caps fire first) → finished automatically; more than 8 sessions in flight → `Error(busy)`.
* Finish without Begin processes the audio held since Arm.
* Mode: `dictate`; `command` with a non-empty `extra.selection`; `write` for command without one.
* Error codes: `SttError.code`/`.code` attributes pass through (`network|auth|stt|timeout`),
  `AuthError` → `auth`, `TimeoutError` → `timeout`, `OSError` → `network`, other STT failures →
  `stt`, polisher crashes → `polish`, mic → `mic`. A command/write request the polisher could not
  serve (`kind=empty` with a `message`, e.g. "Request blocked by the content filter") becomes
  `Error(polish|timeout, message)` instead of a silent empty result. An STT failure at Begin is
  reported only at Finish (the user is still holding; the backend may recover). Messages are
  scrubbed of tokens; network/timeout/auth failures reach the user as plain copy ("Can't reach Azure.
  Check the internet connection", …) with the detail in the log. A dictation ≥ 10 s lost by STT keeps
  its audio: it is transcribed again in the background and lands in history (`interrupted:
  "recovered"`). Every outgoing string is D-Bus-safe (no NUL, no lone surrogates); a Result that
  cannot be sent becomes `Error(internal)`.
* Empty transcript → `Result("", kind=empty)` without an LLM call; no audio at all → `Error(mic)`.

`Result.meta`: `kind raw mode polished stt_model llm_model audio_ms stt_final_ms llm_ms total_ms`
(exact contract types; `stt_final_ms` and `total_ms` are measured from the Finish call).

`GetStatus`/`StatusChanged`: the contract keys plus `remap_installed` (b): the G203 keyboard
interface carries udev `KEYBOARD_KEY_70019=f14` (falls back to "hwdb file installed" when the mouse
is unplugged). `StatusChanged` fires on auth changes, STT warm/model changes (backend listener),
mic errors/recovery, remap changes (10 s poll) and after each Result (`last_total_ms`).

## Audio (audio.py)

* Pipeline (research/audio-capture.md): `pipewiresrc client-name=Murmur
  stream-properties="props,node.latency=(string)256/48000" ! audioconvert ! audioresample !
  audio/x-raw,format=S16LE,rate=24000,channels=1 ! appsink`. Built once, parked in **NULL** (no
  PipeWire connection, no stream, no GNOME mic indicator), PLAYING while any capture is active, NULL
  again when the last one stops. (READY kept a PipeWire connection that a PipeWire restart killed
  silently, after which PLAYING blocked 30 s; NULL costs ~2 ms more per start.) **PAUSED is never
  used.** State changes run on one worker thread per pipeline (FIFO; a superseded transition is
  skipped, so stop + immediate re-arm keeps the stream instead of bouncing it). No first buffer 1.5 s
  after a start: the pipeline and its thread are abandoned and a fresh one starts; a second miss is
  `Error(mic)`.
* Start-up primes the mic once (PLAYING until the first buffer, then NULL): WirePlumber starts
  the C270 node suspended. Measured: first buffer 12 ms after PLAYING.
* Pre-roll: everything since Arm, plus up to `audio.preroll_ms` (500) of audio captured *before*
  Arm when the stream was already running (never reaching back past the previous capture's stop).
* `Live` on a session's first buffer; `Level(rms, peak)` every 25 ms (40 Hz) while armed/recording:
  one-pole DC blocker (~60 Hz) then RMS/peak, mapped `level = clamp((dBFS + 60) / 60, 0, 1)`
  (inverse: `dBFS = 60·level − 60`; 0 = −60 dBFS or quieter, digital silence = 0).
* Bus errors (device gone, PipeWire restart): affected sessions get `Error(mic)`, the pipeline is
  set to NULL and rebuilt at the next Arm (plus background rebuilds while idle, 2 s doubling up to
  60 s until one works, so `ready` recovers by itself); `ready=false` meanwhile.
* `file:/path` source (tests, `simulate`): decoded once by GStreamer (any format, resampled to
  24 kHz mono) and played from its start at real-time pace in 10 ms buffers on every PLAYING period.

## History (history.py)

JSONL, oldest first, last 500 entries (file rewritten when 50 over). Fields: `ts` (ISO 8601 local
time with offset, e.g. `2026-11-20T01:23:45.123+05:30`), `session`, `mode`, `app`, `kind`, `raw`,
`text`, `polished`, `stt_model`, `llm_model`, `audio_ms`, `stt_final_ms`, `llm_ms`, `total_ms`,
optional `interrupted`, and `pasted`/`paste_ms` after `Pasted()`. Only results with text
(`insert`/`answer`) are stored. `GetHistory(limit)` (0 = all) returns `[{ts, mode, app, raw, text,
total_ms}]`, newest first.

## Tests

```bash
cd daemon
dbus-run-session -- ../.venv/bin/python -m pytest            # core + backends suites
dbus-run-session -- ../.venv/bin/python -m pytest -k core    # core only (~25 s)
MURMUR_TEST_REAL_MIC=1 ../.venv/bin/python -m pytest -k real_mic -s   # opens the mic < 1 s
MURMUR_TEST_AZURE=1 dbus-run-session -- ../.venv/bin/python -m pytest tests/test_core_e2e.py -s
```

D-Bus tests start their own throw-away `dbus-daemon` (no service directories) even when run
outside `dbus-run-session`, so they never touch the desktop session bus. `tests/fakes/` has
contract-shaped fakes (`FakeSttEngine`, `FakePolisher`, `FakeTokens`, `FakeAudio`, `Recorder`,
`PrivateBus`, `make_rig`) for the core tests. The GStreamer mic path is tested with an
`audiotestsrc` pipeline (threads, READY/PLAYING, injected bus error + rebuild).

Measured (2026-11-20, real daemon on a private bus, file source, warm, South India):
`03-fillers` (9.5 s) release→final transcript 94–128 ms, polish 643–667 ms, release→Result
762–772 ms; `19-command-formal` 755–820 ms; `Live` 10.8 ms after Arm; `Level` 40.0 Hz.
