#!/usr/bin/env bash
# Murmur UI gallery runner: renders the REAL extension/murmur@local/indicator.js in an ISOLATED
# headless GNOME Shell with the user's look mirrored (read-only), then composes contact sheets.
#
#   devtools/ui-gallery@murmur/run.sh [--plan states,morph,menu,api] [--size 1600x900[@60]]
#                                     [--tag NAME] [--timeout 240] [--no-compose]
#
# Raw output: devtools/runs/ui-gallery[-TAG]/ (gitignored). Sheets + curated PNGs:
# research/ui-screenshots/. Never touches the live session (see devtools/README.md).
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
PLAN=states,morph,menu,api
SIZE=1600x900
TAG=""
TIMEOUT=240
COMPOSE=1
PERF_S=5
REAL_EXT=0
while (($#)); do
    case "$1" in
        --plan) PLAN="$2"; shift 2 ;;
        --size) SIZE="$2"; shift 2 ;;
        --tag) TAG="$2"; shift 2 ;;
        --timeout) TIMEOUT="$2"; shift 2 ;;
        --perf-seconds) PERF_S="$2"; shift 2 ;;
        --no-compose) COMPOSE=0; shift ;;
        --with-real-ext) REAL_EXT=1; shift ;;
        *) echo "unknown argument $1" >&2; exit 64 ;;
    esac
done
OUT="$ROOT/devtools/runs/ui-gallery${TAG:+-$TAG}"
rm -rf "$OUT"
mkdir -p "$OUT/shots"
WORK=$(mktemp -d /tmp/murmur-ui-gallery.XXXXXX)
trap 'rm -rf "$WORK"' EXIT
cp -a "$HERE" "$WORK/ui-gallery@murmur"
rm -f "$WORK/ui-gallery@murmur/run.sh" "$WORK/ui-gallery@murmur/compose.py"
# prefer ext-core's real schema when it exists (the gallery only needs the keys of INTERFACES §5)
REAL_SCHEMA=$(ls "$ROOT"/extension/murmur@local/schemas/*.gschema.xml 2>/dev/null | head -1 || true)
if [[ -n $REAL_SCHEMA ]]; then
    rm -f "$WORK/ui-gallery@murmur/schemas/"*.gschema.xml
    cp "$REAL_SCHEMA" "$WORK/ui-gallery@murmur/schemas/"
    echo "schema: $REAL_SCHEMA (ext-core)"
else
    echo "schema: fallback copy (ext-core schema not present yet)"
fi
D2DL_SRC="/tmp/$(id -un)-custom-d2dl.css"     # dash2dock-lite's generated panel CSS (read-only copy)
D2DL="$OUT/d2dl.css"
if [[ -r $D2DL_SRC ]]; then cp "$D2DL_SRC" "$D2DL"; else
    printf '%s\n' '#panelBox #panel {background: rgba(0,0,0,0.3);}' \
        '.panel-status-indicator-icon, #panelBox #panel * { color: rgba(255,255,255,1.0) }' > "$D2DL"; fi

EXTRA=()
[[ $REAL_EXT == 1 ]] && EXTRA+=(--ext "$ROOT/extension/murmur@local")   # integration smoke test
set +e
"$ROOT/devtools/headless-shell.sh" --ext "$WORK/ui-gallery@murmur" "${EXTRA[@]}" --out "$OUT" --timeout "$TIMEOUT" \
    --size "$SIZE" --animations --mirror-look \
    --mirror-ext just-perfection-desktop@just-perfection --mirror-ext blur-my-shell@aunetx \
    --mirror-ext logomenu@aryan_k \
    --env MURMUR_UI_EXT="$ROOT/extension/murmur@local" --env MURMUR_UI_SHOTS="$OUT/shots" \
    --env MURMUR_UI_PLAN="$PLAN" --env MURMUR_UI_D2DL="$D2DL" --env MURMUR_UI_PERF_SECONDS="$PERF_S" \
    ${TAG:+--env MURMUR_UI_TAG=$TAG}
RC=$?
set -e
echo "harness exit $RC; results in $OUT"
grep -n -E 'murmur|Murmur|JS ERROR|TypeError|ReferenceError|SyntaxError|Gjs-CRITICAL' "$OUT/shell.log" \
    | grep -v -E 'murmur-hx|Will monitor session' | head -40 || true
if [[ $COMPOSE == 1 && -d $OUT/shots ]] && compgen -G "$OUT/shots/*.png" >/dev/null; then
    python3 -I "$HERE/compose.py" "$OUT" "$ROOT/research/ui-screenshots" ${TAG:+--tag "$TAG"}
fi
exit $RC
