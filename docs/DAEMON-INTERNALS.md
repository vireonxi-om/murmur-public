# Murmur — internal module contracts (for parallel build tracks)

Read with `docs/INTERFACES.md` (external contract). File ownership is strict: a track edits only
its own files. If you need something from another track's file, code against the contract
below and leave a note in your report.

## A. Daemon package layout (`daemon/`)

```
daemon/pyproject.toml            core      (name "murmur", python >=3.12, deps below)
daemon/murmur/__init__.py        core      (__version__)
daemon/murmur/__main__.py        core      (CLI: `python -m murmur` = run service; subcommands below)
daemon/murmur/config.py          core      (dataclasses + TOML loading, defaults)
daemon/murmur/auth.py            core      (TokenProvider)
daemon/murmur/audio.py           core      (AudioCapture: GStreamer, pre-roll, levels, file source)
daemon/murmur/service.py         core      (D-Bus service io.murmur.Daemon1, session state machine)
daemon/murmur/history.py         core      (history.jsonl)
daemon/murmur/stt.py             backends  (SttEngine / Utterance: Harbor or direct Azure)
daemon/murmur/harbor.py          backends  (Live socket, input events, drain and recovery)
daemon/murmur/dictation.py       backends  (incremental cleanup of Live dictation)
daemon/murmur/polish.py          backends  (Polisher: polish/command/write, guard, fallbacks)
daemon/murmur/textproc.py        backends  (fast path, deterministic cleanup, post-processing)
daemon/murmur/prompts/*.txt      backends  (production prompts, loaded at startup)
daemon/tests/test_core_*.py      core
daemon/tests/test_backends_*.py  backends
```
Runtime deps (pyproject): `websockets>=15`, `httpx[http2]>=0.28`, `dbus-fast>=2.40`, `numpy>=2`.
GStreamer/PyGObject come from the system (venv created with `--system-site-packages`).
Dev venv: `./.venv` (add deps with `uv pip install --python .venv ...`).

## B. Contracts between core and backends

```python
# murmur/config.py  (core) — loaded from ~/.config/murmur/config.toml, all keys optional
@dataclass
class AzureConfig:
    resource_host: str = "example-southindia"      # resource name or <name>.{services.ai,openai,cognitiveservices}.azure.{com,us,cn}
    auth: str = "entra"                                  # "entra" | "key" (key from env MURMUR_AZURE_KEY)
def azure_account(azure: AzureConfig) -> tuple[str, str] | None   # (name, cloud domain); None = invalid host:
                                                         # STT/polish then send NO request (no credentials leave)
@dataclass
class SttConfig:
    model: str = "MAI-Transcribe-2-Streaming"
    language: str = "en"
    fallback_model: str = "gpt-live-transcribe"          # realtime transcription on /openai/v1/realtime
    fallback_http_model: str = "gpt-4o-mini-transcribe"  # deployments route + api-version
    ping_s: float = 20.0
    rotate_before_expiry_s: float = 300.0
    clean_dictation: bool = True                      # Harbor rear-button dictation only
@dataclass
class PolishConfig:
    model: str = "gpt-5.6-luna"
    fallback_model: str = ""
    command_model: str = "gpt-5.6-luna"
    first_token_timeout_s: float = 1.5
    total_timeout_s: float = 3.0                         # dictation budget for short text (grows with length)
    dictionary_path: str = ""                            # "" = resolve_dictionary_path(): <config dir>/dictionary.txt
@dataclass
class AudioConfig:
    source: str = ""            # "" = default PipeWire source; "file:/path.wav" = test source (real-time pace)
    preroll_ms: int = 500
    max_session_s: int = 900
@dataclass
class Config:
    azure: AzureConfig; stt: SttConfig; polish: PolishConfig; audio: AudioConfig
def load_config(path: str | None = None) -> Config
def resolve_dictionary_path(path: str | None) -> str    # "" -> $XDG_CONFIG_HOME/murmur/dictionary.txt (or ~/.config)

# murmur/auth.py  (core)
COGNITIVE_SCOPE = "https://cognitiveservices.azure.com/.default"
class AuthError(Exception): ...
class TokenProvider:
    def __init__(self, cfg: AzureConfig) -> None
    async def get(self, scope: str = COGNITIVE_SCOPE) -> str      # cached; never blocks on the hot path once primed
    async def prime(self) -> None                                   # fetch at startup (az account get-access-token)
    def start_background_refresh(self) -> None                      # refresh ≥10 min before expiry
    def headers(self) -> dict[str, str]                             # {"Authorization": "Bearer …"} or {"api-key": …}; raises AuthError if not primed
    status: str                                                     # "ok" | "checking" (before the first fetch) | "expired" | "error"; message: str

# murmur/stt.py  (backends)
class SttError(Exception):
    code: str                     # "network" | "auth" | "stt" | "timeout"
    service: bool                 # the service itself answered with this failure (counts towards the fallback)
@dataclass
class SttResult:
    text: str                     # final transcript ("" if nothing recognized)
    model: str                    # deployment that produced it
    final_ms: int                 # finish() call → final text
    audio_ms: int                 # audio fed
    fallback_used: bool
class SttEngine:
    def __init__(self, cfg: SttConfig, azure: AzureConfig, tokens: TokenProvider) -> None
    async def start(self) -> None                 # open + keep the warm MAI socket (pings, rotation, reconnect)
    async def close(self) -> None
    def utterance(self, session_id: str, on_partial: Callable[[str], None] | None = None) -> "Utterance"
    def ensure_warm(self) -> None                 # at Arm: reconnect now, or ping a quiet warm socket (pong <= 0.6 s
                                                  # else it is replaced before Begin); also after a resume from suspend
    async def http_transcribe_long(self, pcm16: bytes, timeout: float) -> str   # cut at quiet points, pieces in parallel
    @property
    def warm(self) -> bool
class Utterance:
    async def begin(self) -> None                 # called at Begin: ensure socket; flush anything fed so far
    def feed(self, pcm16: bytes) -> None          # 24 kHz mono S16LE; non-blocking; buffered until connected
    async def finish(self) -> SttResult           # commit (≥100 ms audio, else returns empty result) → final
    async def cancel(self) -> None                # clear server buffer if audio was sent; never raises
    def finish_budget_s(self) -> float            # finish()'s deadline: 10 s, up to 16 s for a long open segment
    def release_text(self) -> str                 # MAI partial at release (speculative polish); "" = no guess
    async def recover(self, timeout: float = 60.0) -> str   # after a failed finish(): HTTP transcript of the
                                                  # audio that has no final yet (+ finished segments)
# Harbor: prepare one socket at Arm, start the session at Begin, send PCM and consume
# input transcript deltas only. When clean_dictation is enabled, use a silent listening
# instruction and the same per-session LiveDictation filter for partials and final text.
# Finish flushes one silent block, allowing 500–1300 ms for decoding depending on the
# quiet tail, or 1600 ms for a replay or a recording without a partial. Reconnect once
# for short recordings only before the first partial. Long failed recordings can be
# recovered separately into history. No Astra call is made for dictation.
# Direct Azure: utterances are strictly sequential on the warm socket.
# Long dictations: MAI commits a segment on the same socket at a quiet chunk every 20-40 s of audio, so a
# socket failure only resends the open segment (a resend MAI cannot finish quickly races HTTP). On socket
# failure mid-utterance: reconnect and resend; while the user still speaks, reconnect indefinitely
# (backoff to 2 s); after Finish at most 2 more realtime tries, then HTTP. Liveness: send deadline 3 s,
# MAI silent for 2 s while audio flows (after it streamed partials), `committed` within 1 s of commit or
# of the last event. Model fallback: 2 service failures in a row (MAI answered with an error) or 5
# network failures in a row -> fallback_model for up to 5 minutes; sign-in failures never count; MAI is
# retried every 30 s while idle on the fallback and taken back when it answers.

# murmur/polish.py  (backends)
@dataclass
class PolishResult:
    text: str
    kind: str                     # "insert" | "answer" | "empty" | "need_selection"
    polished: bool                # LLM output used (False = fast path or raw fallback)
    model: str                    # "" when no LLM ran
    llm_ms: int
    fallback_reason: str          # "" | "timeout" | "content_filter" | "guard" | "error" | "fast_path" | "too_long"
    message: str = ""             # UI hint for a failed command/write ("Request blocked by the content filter")
class Polisher:
    def __init__(self, cfg: PolishConfig, azure: AzureConfig, tokens: TokenProvider) -> None
    async def start(self) -> None                 # create the HTTP/2 client; keepalive task (Azure drops idle ≥90 s)
    async def close(self) -> None
    async def warm(self) -> None                  # called at Arm: make sure a live connection exists (cheap)
    async def run(self, mode: str, transcript: str, context: dict, selection: str | None,
                  polish_mode: str = "smart", *, budget_s: float | None = None) -> PolishResult
    def budget_s(self, mode: str, transcript: str, context: dict | None = None) -> float   # its own deadline
    # mode: "dictate" | "command" (selection non-empty) | "write" (command with no selection)
    # polish_mode: "smart" (fast path for short clean utterances) | "always" | "off" (deterministic cleanup only)
    # context["quality"]: "fast" (default: cfg.model, then cfg.fallback_model) | "accurate" (cfg.fallback_model
    #   = optional alternate first, then the fast model; same body; dictation 2.0 s first token / 4.0 s total)
    # Dictation budget grows with the transcript (max(base, first + per_char x chars)); a transcript that
    #   cannot finish within 10 s gets the raw cleanup at once ("too_long"). budget_s caps the deadline (the
    #   service passes the time left before the extension's 20 s timeout).
    # A stream without finish_reason is an error; command/write replace the selection only on "stop".
    # Selected text is untrusted: instruction/request first, selection last, look-alike block tags
    #   neutralised; with a selection, a result adding a link / shell download-and-run / sudo / eval /
    #   account-like number not in the request or selection comes back as kind "answer" ("guard").
    # warm(): GET / with a 1 s deadline unless a response came within 5 s (CLOCK_BOOTTIME); a failed probe
    #   or a header-less timeout replaces the connection pool and opens a new connection at once.
    # Never raises for model problems: falls back to textproc cleanup of the raw transcript.
```

## C. Session flow inside `service.py` (core)

```
Arm(sid, mode, ctx)    → audio.arm(sid) (PLAYING, ring pre-roll); polisher.warm(); ensure stt warm
                         emit Live(sid) on first buffer; Level(sid, rms, peak) at ~40 Hz
Begin(sid)             → utt = stt.utterance(sid, on_partial=emit Partial); await utt.begin();
                         feed pre-roll + live chunks (40 ms) to utt.feed()
Finish(sid, extra)     → stop capture (no tail needed for MAI); spec = polisher.run(utt.release_text(), …)
                         started at once; r = await utt.finish(); p = await spec if r.text equals that
                         text, else spec cancelled and p = await polisher.run(mode', r.text, ctx,
                         extra.selection, ctx.polish, budget_s=time left before the extension's 20 s)
                         emit Result(sid, p.text, meta) or Error(sid, code, msg); append history
Cancel(sid)            → audio.cancel(); utt.cancel(); emit nothing
```
- Exactly one Result or Error per armed, non-cancelled session (a Result that cannot be sent becomes
  Error(internal); every string is D-Bus-safe). Watchdog: 15 s, extended to each stage's own deadline
  (utt.finish_budget_s(), polisher.budget_s()), never beyond 30 s.
- Backend errors reach the user as plain copy (network/timeout/auth); the detail goes to the log.
- A dictation ≥ 10 s whose STT failed: Error("…retrying in the background (see History)"); the audio is
  kept and utt.recover() is retried (5 s, 30 s, 120 s); the deterministic cleanup of the transcript is
  appended to history with interrupted "recovered".
- A command recording superseded by a newer Arm, or hitting the length cap, gets an Error (never a
  write request without the client's Finish).
- Overlap: a new Arm while an older session is in Finish is allowed (audio is per-session; STT
  utterances queue on the warm socket).
- Never log transcript text at INFO; DEBUG only when `MURMUR_DEBUG=1`.

## D. CLI (`python -m murmur …`, core)

- (no args) run the service (systemd: `Type=dbus`, `BusName=io.murmur.Daemon`).
- `doctor` — checks: mic present + node awake, Azure token, warm STT connect time, LLM ping time,
  D-Bus name free, G203 remap installed (udev property `KEYBOARD_KEY_70019=f14` on the mouse
  keyboard interface). Prints a short table.
- `simulate FILE.wav [--mode dictate|command] [--selection TEXT]` — runs Arm/Begin/Finish in-process
  with the file as the audio source at real-time pace; prints transcript, final text and timings.

## E. Extension module layout (`extension/murmur@local/`)

```
metadata.json, extension.js, schemas/…gschema.xml       ext-core
trigger.js    (accelerator grabs, hold state machine, click/shortcut injection)   ext-core
inject.js     (insert text: IM commit / clipboard+paste / copy-only; selection capture)  ext-core
daemon.js     (D-Bus proxy, name watching, signal fan-out)                    ext-core
sounds.js + sounds/*.wav (copied from extension-assets/sounds)                ext-core
indicator.js  (PanelMenu.Button capsule + menu)                               ext-ui
draw.js       (cairo/St rendering helpers, from research/design-spec-draw.js) ext-ui
stylesheet.css                                                                ext-ui
```

### Indicator API (ext-core calls ext-ui)

```js
// indicator.js
export const MurmurIndicator = GObject.registerClass({
    Signals: {'history-activated': {param_types: [GObject.TYPE_STRING]}},   // user clicked a history row (text)
}, class MurmurIndicator extends PanelMenu.Button {
    _init(extension)             // extension.getSettings() for toggles; builds capsule + menu; no timers yet
    setState(state, opts = {})   // state ∈ 'idle' | 'armed' | 'listening' | 'locked' | 'processing' |
                                 //   'success' | 'copied' | 'empty' | 'error' | 'offline'
                                 // opts: {mode: 'dictate'|'command', progress: 0..1 (armed fill),
                                 //        startedUs: GLib.get_monotonic_time() at Begin (locked timer),
                                 //        message: string (error / hints)}
                                 // success/copied/empty/error auto-return to idle (or offline) by themselves
    setLevel(rms, peak)          // 0..1, up to 60 Hz; ignored unless listening/locked
    setPartial(text)             // optional live transcript (menu header tooltip)
    setStatus(status)            // plain object from GetStatus/StatusChanged (menu header + error rows)
    setHistory(items)            // [{ts, mode, text, total_ms}] newest first, ≤5 shown
    setRemapInstalled(ok)        // false → menu row "Side-button remap not installed" + command
    destroy()
});
```
Mount: `Main.panel.addToStatusArea('murmur', indicator, <index of Activities button in _leftBox> + 1, 'left')`
(logomenu sits at index 0; just-perfection hides Activities but keeps it in the box).
Toggles in the menu read/write GSettings directly (`polish-mode`, `sounds`, `paused`,
`hold-threshold-ms`); ext-core listens to GSettings changes.
