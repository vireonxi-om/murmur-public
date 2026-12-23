#!/usr/bin/env bash
# Unit test for extension/murmur@local/daemon.js: plain gjs + devtools/fake-daemon.py on a
# PRIVATE session bus (generated config, empty activation allowlist). Never touches the real bus.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PY=${PY:-$ROOT/.venv/bin/python}
OUT=${1:-$(mktemp -d /tmp/murmur-extcore-daemon.XXXXXX)}
mkdir -p "$OUT"
T=$(mktemp -d /tmp/murmur-extcore-bus.XXXXXX)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/services"
cat > "$T/bus.conf" <<CONF
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=$T/bus</listen>
  <auth>EXTERNAL</auth>
  <servicedir>$T/services</servicedir>
  <policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy>
</busconfig>
CONF
: > "$OUT/fake-daemon.jsonl"
export MURMUR_ROOT="$ROOT" FAKE_LOG="$OUT/fake-daemon.jsonl" RESULT_FILE="$OUT/daemon-test.json" PY
dbus-run-session --config-file="$T/bus.conf" -- bash -c '
  "$PY" "$MURMUR_ROOT/devtools/fake-daemon.py" --no-own --log "$FAKE_LOG" & FPID=$!
  gjs -m "$MURMUR_ROOT/devtools/tests/ext-core-daemon-test.js"; RC=$?
  kill $FPID 2>/dev/null; wait $FPID 2>/dev/null; exit $RC'
