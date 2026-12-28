#!/usr/bin/env bash
# ext-core integration tests in the ISOLATED headless GNOME Shell (devtools/headless-shell.sh).
#   devtools/tests/ext-core-run.sh [OUT_DIR] [--plan a,b,c] [--keep-stage] [--timeout S] [--chrome]
#   --chrome: only chrome_address_bar, against the installed Google Chrome (fresh profile, offline)
# Stages a copy of extension/murmur@local (+ devtools/tests/ext-core-indicator-stub.js as
# indicator.js when the ext-ui indicator.js does not exist yet), loads it together with the
# test driver (devtools/tests/ext-core-driver), and starts the clients: testclient.py (GTK4
# entry), ext-core-client.py (TextView with/without text-input, VTE terminal with/without
# text-input, password entry) and devtools/fake-daemon.py on the private bus.
# Results: OUT_DIR/ext-core-results.json, ext-core-tests.jsonl, fake-daemon.jsonl, client-*.jsonl.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PY=${PY:-$ROOT/.venv/bin/python}
CHROME=0; OUT=""; PLAN=""; KEEP=0; TIMEOUT=360; INDICATOR=auto
while (($#)); do
    case "$1" in
        --plan) PLAN="$2"; shift 2 ;;
        --keep-stage) KEEP=1; shift ;;
        --timeout) TIMEOUT="$2"; shift 2 ;;
        --chrome) CHROME=1; shift ;;
        --stub-indicator) INDICATOR=stub; shift ;;
        *) OUT="$1"; shift ;;
    esac
done
OUT=${OUT:-$(mktemp -d /tmp/murmur-extcore-run.XXXXXX)}
mkdir -p "$OUT"
rm -f "$OUT"/client*.jsonl "$OUT"/fake-daemon.jsonl "$OUT"/ext-core-*.json* "$OUT"/indicator-stub.jsonl "$OUT"/term-*.bin

STAGE=$(mktemp -d /tmp/murmur-extcore-stage.XXXXXX)
cleanup() { [[ $KEEP == 1 ]] || rm -rf "$STAGE"; }
trap cleanup EXIT
cp -a "$ROOT/extension/murmur@local" "$STAGE/"
rm -f "$STAGE/murmur@local/schemas/gschemas.compiled"
if [[ $INDICATOR == stub || ! -f "$STAGE/murmur@local/indicator.js" ]]; then
    cp "$ROOT/devtools/tests/ext-core-indicator-stub.js" "$STAGE/murmur@local/indicator.js"
    echo "indicator: test stub" > "$OUT/indicator-used.txt"
else
    echo "indicator: extension/murmur@local/indicator.js (ext-ui)" > "$OUT/indicator-used.txt"
fi
CL="$PY $ROOT/devtools/tests/ext-core-client.py"
NOIM="GTK_IM_MODULE=gtk-im-context-simple"
ENVS=(); EXTRA=()
if [[ $CHROME == 1 ]]; then
    PLAN=chrome_address_bar; rm -f "$OUT/chrome-ready"
    EXTRA+=(--client "$PY $ROOT/devtools/tests/chrome-client.py")
fi
[[ -n $PLAN ]] && ENVS+=(--env "MURMUR_EXTCORE_PLAN=$PLAN")
"$ROOT/devtools/headless-shell.sh" \
    --ext "$ROOT/devtools/tests/ext-core-driver" --ext "$STAGE/murmur@local" \
    --out "$OUT" --timeout "$TIMEOUT" --wait-file driver-ready "${ENVS[@]}" \
    --client "$PY $ROOT/devtools/testclient.py" \
    --client "$CL --kind textview --name tv-im --title 'Murmur TextView IM'" \
    --client "$NOIM $CL --kind textview --name tv-noim --title 'Murmur TextView noIM'" \
    --client "$CL --kind terminal --name term-im --title 'Murmur Terminal IM'" \
    --client "$NOIM $CL --kind terminal --name term-noim --title 'Murmur Terminal noIM' --app-id org.gnome.Ptyxis" \
    --client "$CL --kind password --name pw --title 'Murmur Password'" \
    --client "$PY $ROOT/devtools/fake-daemon.py --log '$OUT/fake-daemon.jsonl'" "${EXTRA[@]}"
RC=$?
echo "harness exit $RC; results in $OUT"
if [[ -f "$OUT/ext-core-results.json" ]]; then
    jq -r '.summary | "tests \(.passed)/\(.tests) passed, checks \(.checks_passed)/\(.checks), failed: \(.failed|join(",")), \(.total_ms) ms"' "$OUT/ext-core-results.json"
    jq -r '.tests | to_entries[] | "\(.value.verdict)  \(.key)  (\([.value.checks[]|select(.ok)]|length)/\(.value.checks|length), \(.value.ms) ms)"' "$OUT/ext-core-results.json"
fi
exit $RC
