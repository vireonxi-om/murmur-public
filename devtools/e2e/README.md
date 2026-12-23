# Murmur end-to-end test (real extension + real daemon, live Azure)

`run-e2e.sh` runs the REAL `extension/murmur@local` (staged copy, real `indicator.js`) against the
REAL daemon (`python -m murmur`) inside the isolated headless GNOME Shell of
`devtools/headless-shell.sh`. Nothing touches the live session: private session bus, private XDG
dirs for the shell, and the daemon's history/config in `OUT/daemon-xdg/`.

```bash
devtools/e2e/run-e2e.sh                       # full plan, ~9 min, OUT = devtools/e2e/runs/main
devtools/e2e/run-e2e.sh --tag look --look --size 2560x1440@180 --publish-shots \
    --plan startup,dictation,command --clips 03-fillers,02-short-thanks --targets tvIm --extra ""
E2E_PATCH=$PWD/devtools/e2e/patches/offline-state.diff devtools/e2e/run-e2e.sh --tag patched \
    --plan startup,kill_recording,offline_clicks,restart,term_recording,kill_processing,recover --clips 03-fillers
```

Use absolute paths for `E2E_PATCH`. Exit code = the harness exit code (0 = the driver finished).
`analyze.py OUT` prints and writes `e2e-summary.{json,md}`.

| file | role |
|---|---|
| `run-e2e.sh` | stages the extension (optionally patched with `E2E_PATCH`, staged copy only), starts the harness with the driver, the GTK clients and the supervisor, then runs `analyze.py` |
| `e2e-driver@murmur/` | test-only extension: virtual F14/F15 (+Shift, Esc) key events, scenario plan, checks, timings, screenshots (`Shell.Screenshot`), CPU samples (`/proc/self/stat`, `/proc/self/schedstat`) |
| `supervisor.py` | harness `--client`: starts, restarts and signals `python -m murmur` with `MURMUR_AUDIO_SOURCE=file:<clip>` (each Arm plays the clip from its start); refuses to run outside a harness bus |
| `analyze.py` | similarity/WER against `tests/audio/corpus.json`, latency and CPU statistics, contact sheet |
| `patches/*.diff` | candidate fixes for the findings in `research/e2e-results.md`, verified only on staged copies |

Clients (unchanged, from `devtools/`): `testclient.py` (GTK4 entry, clicks) and
`tests/ext-core-client.py` (GTK4 TextView with/without text-input, VTE terminal with/without
text-input, the latter with the Ptyxis app id).

Options: `--plan` (comma list; default: startup, status_types, clicks, dictation, command, write,
consecutive, overlap, hands_free, esc_cancel, cpu, kill_recording, offline_clicks, restart,
term_recording, kill_processing, bad_host, recover, history), `--clips`, `--targets`
(`tvIm,tvNoIm,termIm,termNoIm`), `--extra clip:target,...`, `--shot-session clip:target|none`,
`--command-clips`, `--cpu-clip`, `--tail-ms` (hold this long after the clip's speech ends, default
300), `--look` (user's look, read-only, plus animations), `--animations`, `--size WxH[@R]`,
`--publish-shots` (copies `OUT/shots` and a 4x sheet to `research/ui-screenshots/`).

Timing: a hold lasts `arm-delay (300) + speech_end + tail` ms (at least 1300). The clip starts at
Arm, so the speech has played when the key is released. Release time is the driver's
`GLib.get_monotonic_time()` at `notify_key(RELEASED)`; the text time is the GTK client's
`time.monotonic()` at the buffer change (or the VTE `commit`). Both are CLOCK_MONOTONIC.

Outputs in `OUT/`: `e2e-results.json` (everything), `e2e-sessions.jsonl` (one line per dictation),
`e2e-tests.jsonl`, `e2e-summary.{json,md}`, `shots/`, `daemon.log`, `sup.jsonl`, `client-*.jsonl`,
`shell.log`, `harness.json` (foreign-shell check, leftovers), `daemon-xdg/` (history, config).
