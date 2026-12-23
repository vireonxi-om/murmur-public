#!/usr/bin/env bash
# End-to-end test: the REAL extension (extension/murmur@local, real indicator.js) against the REAL
# daemon (`python -m murmur`, live Azure) inside the ISOLATED headless GNOME Shell
# (devtools/headless-shell.sh). Never touches the live session: private session bus, private XDG
# dirs, the daemon's history/config in OUT/daemon-xdg, nothing installed or enabled anywhere.
#
#   devtools/e2e/run-e2e.sh [OUT_DIR] [--tag NAME] [--plan a,b] [--clips a,b] [--targets a,b]
#       [--extra clip:target,...] [--shot-session clip:target|none] [--command-clips a,b]
#       [--look] [--animations] [--size WxH[@R]] [--timeout S] [--tail-ms N] [--shot-prefix P]
#       [--cpu-clip CLIP]
#       [--publish-shots] [--keep-stage]
#
#   OUT_DIR       default devtools/e2e/runs/<tag> (tag default "main"; gitignored)
#   --look        the user's look, read-only (--mirror-look, --animations, just-perfection,
#                 blur-my-shell, logomenu, dash2dock-lite's panel CSS) as in ui-gallery
#   --publish-shots  copy OUT/shots/*.png + a 4x contact sheet to research/ui-screenshots/
#
# Components (all started by the harness, all tagged and swept by it):
#   devtools/e2e/e2e-driver@murmur   test driver extension (virtual F14/F15 keys, checks, timings)
#   staged copy of extension/murmur@local (the product, unmodified unless E2E_PATCH=file.diff)
#   devtools/testclient.py, devtools/tests/ext-core-client.py (TextView IM/noIM, VTE IM/noIM)
#   devtools/e2e/supervisor.py       runs/restarts/kills `python -m murmur` with
#                                    MURMUR_AUDIO_SOURCE=file:<clip> on the private bus
# Results: OUT/e2e-results.json, e2e-sessions.jsonl, e2e-summary.{json,md}, shots/, daemon.log,
#          sup.jsonl, shell.log, harness.json.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
PY=${PY:-$ROOT/.venv/bin/python}
OUT=""; TAG=main; TIMEOUT=1500; SIZE=1600x900; LOOK=0; ANIM=0; KEEP=0; PUBLISH=0
ENVS=()
while (($#)); do
    case "$1" in
        --tag) TAG="$2"; shift 2 ;;
        --plan) ENVS+=(--env "MURMUR_E2E_PLAN=$2"); shift 2 ;;
        --clips) ENVS+=(--env "MURMUR_E2E_CLIPS=$2"); shift 2 ;;
        --targets) ENVS+=(--env "MURMUR_E2E_TARGETS=$2"); shift 2 ;;
        --extra) ENVS+=(--env "MURMUR_E2E_EXTRA=$2"); shift 2 ;;
        --shot-session) ENVS+=(--env "MURMUR_E2E_SHOT_SESSION=$2"); shift 2 ;;
        --command-clips) ENVS+=(--env "MURMUR_E2E_COMMAND_CLIPS=$2"); shift 2 ;;
        --tail-ms) ENVS+=(--env "MURMUR_E2E_TAIL_MS=$2"); shift 2 ;;
        --shot-prefix) ENVS+=(--env "MURMUR_E2E_SHOT_PREFIX=$2"); shift 2 ;;
        --size) SIZE="$2"; shift 2 ;;
        --timeout) TIMEOUT="$2"; shift 2 ;;
        --look) LOOK=1; shift ;;
        --animations) ANIM=1; shift ;;
        --cpu-clip) ENVS+=(--env "MURMUR_E2E_CPU_CLIP=$2"); shift 2 ;;
        --keep-stage) KEEP=1; shift ;;
        --publish-shots) PUBLISH=1; shift ;;
        -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
        -*) echo "unknown option $1" >&2; exit 64 ;;
        *) OUT="$1"; shift ;;
    esac
done
OUT=${OUT:-$HERE/runs/$TAG}
mkdir -p "$OUT"
OUT=$(readlink -f "$OUT")
rm -rf "$OUT/shots" "$OUT/daemon-xdg"
rm -f "$OUT"/client*.jsonl "$OUT"/term-*.bin "$OUT"/e2e-* "$OUT"/sup*.jsonl "$OUT"/daemon.log "$OUT"/DONE
mkdir -p "$OUT/shots" "$OUT/daemon-xdg"

STAGE=$(mktemp -d /tmp/murmur-e2e-stage.XXXXXX)
cleanup() { [[ $KEEP == 1 ]] || rm -rf "$STAGE"; }
trap cleanup EXIT
cp -a "$ROOT/extension/murmur@local" "$STAGE/"
rm -f "$STAGE/murmur@local/schemas/gschemas.compiled"
if [[ -n ${E2E_PATCH:-} ]]; then
    # Only for a product bug that blocks the run: patch the STAGED copy, never the source tree.
    patch -d "$STAGE/murmur@local" -p1 < "$E2E_PATCH" || { echo "E2E_PATCH failed" >&2; exit 65; }
    echo "staged extension patched with $E2E_PATCH" | tee "$OUT/staged-patch.txt"
fi

LOOK_ARGS=()
[[ $ANIM == 1 && $LOOK == 0 ]] && LOOK_ARGS=(--animations)
if [[ $LOOK == 1 ]]; then
    LOOK_ARGS=(--mirror-look --animations --mirror-ext just-perfection-desktop@just-perfection
               --mirror-ext blur-my-shell@aunetx --mirror-ext logomenu@aryan_k)
    D2DL_SRC="/tmp/$(id -un)-custom-d2dl.css"   # dash2dock-lite's generated panel CSS (read-only copy)
    if [[ -r $D2DL_SRC ]]; then cp "$D2DL_SRC" "$OUT/d2dl.css"; else
        printf '%s\n' '#panelBox #panel {background: rgba(0,0,0,0.3);}' \
            '.panel-status-indicator-icon, #panelBox #panel * { color: rgba(255,255,255,1.0) }' > "$OUT/d2dl.css"; fi
    ENVS+=(--env "MURMUR_E2E_D2DL=$OUT/d2dl.css")
fi

CL="$PY $ROOT/devtools/tests/ext-core-client.py"
NOIM="GTK_IM_MODULE=gtk-im-context-simple"
XDG_D="$OUT/daemon-xdg"
echo "e2e: out=$OUT size=$SIZE look=$LOOK timeout=${TIMEOUT}s"
"$ROOT/devtools/headless-shell.sh" \
    --ext "$HERE/e2e-driver@murmur" --ext "$STAGE/murmur@local" \
    --out "$OUT" --timeout "$TIMEOUT" --size "$SIZE" --wait-file driver-ready "${LOOK_ARGS[@]}" \
    --env "MURMUR_E2E_ROOT=$ROOT" --env "MURMUR_E2E_XDG=$XDG_D" --env "MURMUR_E2E_SHOTS=$OUT/shots" "${ENVS[@]}" \
    --client "$PY $ROOT/devtools/testclient.py" \
    --client "$CL --kind textview --name tv-im --title 'Murmur TextView IM'" \
    --client "$NOIM $CL --kind textview --name tv-noim --title 'Murmur TextView noIM'" \
    --client "$CL --kind terminal --name term-im --title 'Murmur Terminal IM'" \
    --client "$NOIM $CL --kind terminal --name term-noim --title 'Murmur Terminal noIM' --app-id org.gnome.Ptyxis" \
    --client "$PY $HERE/supervisor.py --out '$OUT' --py '$PY' --daemon-dir '$ROOT/daemon' --xdg '$XDG_D'"
RC=$?
echo "harness exit $RC; results in $OUT"
grep -n -E 'JS ERROR|TypeError|ReferenceError|SyntaxError|murmur:|e2e-driver' "$OUT/shell.log" \
    | grep -v -E 'murmur-hx|Will monitor session' | head -40 || true
if [[ -f "$OUT/e2e-results.json" ]]; then
    PUB=()
    [[ $PUBLISH == 1 ]] && PUB=(--publish-shots "$ROOT/research/ui-screenshots")
    "$PY" -I "$HERE/analyze.py" "$OUT" --corpus "$ROOT/tests/audio/corpus.json" "${PUB[@]}"
fi
exit $RC
