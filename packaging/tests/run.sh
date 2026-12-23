#!/usr/bin/env bash
# Installer tests: install.sh and uninstall.sh end to end, in throwaway HOMEs.
#
#   packaging/tests/run.sh          (a minute or two; the first run downloads ~20 MB of wheels)
#
# Every scenario gets a fresh tree under $TMPDIR: copies of install.sh, uninstall.sh, packaging/,
# daemon/ and extension/, an empty HOME, and fake GNOME settings, systemd unit state and input
# devices. Everything that would touch your session is a logging stand-in from ./shims (gsettings,
# systemctl, gdbus, dconf, udevadm, gnome-shell, gnome-extensions, az), run inside a private session
# bus (dbus-run-session). uv is real; its cache is $MURMUR_TEST_UV_CACHE. Your HOME, GNOME settings
# and systemd user manager are never used. Also runs check_docs.py (README and TROUBLESHOOTING).
set -uo pipefail
((EUID != 0)) || { echo "run.sh: not as root" >&2; exit 2; }

REPO=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
SHIMS=$REPO/packaging/tests/shims
UUID=murmur@local
UV=$(command -v uv) || { echo "run.sh: uv not found" >&2; exit 2; }
UV_CACHE=${MURMUR_TEST_UV_CACHE:-${TMPDIR:-/tmp}/murmur-installer-tests-uv-cache}
for f in "$SHIMS"/{az,dconf,gdbus,gnome-extensions,gnome-shell,gsettings,systemctl,udevadm}; do
    [[ -x $f ]] || { echo "run.sh: missing stand-in $f" >&2; exit 2; }
done

PASS=0 FAIL=0
check() { # check NAME CMD...: one test; the command's output is shown only when it fails
    local name=$1 out
    shift
    if out=$("$@" 2>&1); then
        PASS=$((PASS + 1)); printf 'PASS  %s\n' "$name"
    else
        FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$name"
        [[ -z $out ]] || printf '%s\n' "$out" | tail -n 15 | sed 's/^/      /'
    fi
}
mut_calls() { grep -E '^(gsettings set|systemctl --user (daemon-reload|enable|disable|restart|start|stop|reset-failed)|gdbus|dconf)' "$1/calls.log"; }
no_mut_calls() { ! mut_calls "$1"; }
home_files() { (cd "$1/home" && find . -mindepth 1 -not -path './.cache*' -not -path './.azure*'); }
# strv FILE: a GVariant string list, one item per line
strv() { /usr/bin/python3 -I -c 'import sys; from gi.repository import GLib; print("\n".join(GLib.Variant.parse(GLib.VariantType.new("as"), open(sys.argv[1]).read().strip(), None, None).unpack()))' "$1"; }
export -f strv

# A realistic extension list: murmur@local must be appended and everything else kept, in order.
ORIG_ENABLED="['ubuntu-appindicators@ubuntu.com', 'user-theme@gnome-shell-extensions.gcampax.github.com', 'just-perfection-desktop@just-perfection', 'clipboard-indicator@tudmotu.com', 'snapd-search-provider@canonical.com', 'web-search-provider@ubuntu.com', 'my-bluetooth@local', 'tiling-assistant@ubuntu.com', 'system-monitor@local', 'media-controls@local', 'glass-widgets@local', 'dash-to-dock@micxgx.gmail.com', 'blur-my-shell@aunetx', 'rounded-window-corners@fxgn', 'caffeine@patapon.info', 'logomenu@aryan_k']"

# mkenv: a fresh test tree; prints its path. T/cwd is the (empty) directory the scripts run in.
mkenv() {
    local T R e
    T=$(mktemp -d "${TMPDIR:-/tmp}/murmur-inst-T.XXXXXX")
    R=$T/repo
    mkdir -p "$T/home" "$T/run" "$T/cwd" "$T/state/gsettings" "$T/hwdb" "$R/daemon" "$R/extension" "$R/extension-assets"
    chmod 700 "$T/run"
    cp "$REPO/install.sh" "$REPO/uninstall.sh" "$R/"
    cp -a "$REPO/packaging" "$R/"
    cp -a "$REPO/extension-assets/sounds" "$R/extension-assets/"
    cp -a "$REPO/daemon/pyproject.toml" "$REPO/daemon/README.md" "$REPO/daemon/murmur" "$R/daemon/"
    find "$R/daemon" -name __pycache__ -prune -exec rm -rf {} +
    cp -a "$REPO/extension/$UUID" "$R/extension/"
    rm -f "$R/extension/$UUID/schemas/gschemas.compiled"
    printf '%s\n' "$ORIG_ENABLED" >"$T/state/gsettings/org.gnome.shell.enabled-extensions"
    printf '%s\n' "$ORIG_ENABLED" >"$T/orig-enabled.txt"
    echo "['ubuntu-dock@ubuntu.com', 'ding@rastersoft.com', 'murmur@local', 'compiz-alike-magic-lamp-effect@hermes83.github.com']" \
        >"$T/state/gsettings/org.gnome.shell.disabled-extensions"
    echo false >"$T/state/gsettings/org.gnome.shell.disable-user-extensions"
    echo true >"$T/state/gsettings/org.gnome.shell.allow-extension-installation"
    for e in "event0:Power Button" "event3:Logitech G203 LIGHTSYNC Gaming Mouse" "event4:Logitech G203 LIGHTSYNC Gaming Mouse Keyboard"; do
        mkdir -p "$T/sysfs/${e%%:*}/device"
        printf '%s\n' "${e#*:}" >"$T/sysfs/${e%%:*}/device/name"
    done
    printf 'DEVNAME=/dev/input/event4\nSUBSYSTEM=input\nID_INPUT=1\nID_INPUT_KEY=1\nID_INPUT_KEYBOARD=1\nID_VENDOR_ID=046d\nID_MODEL_ID=c092\n' \
        >"$T/state/udev.props"
    : >"$T/calls.log"
    printf '%s\n' "$T"
}

# inenv T CMD...: run CMD from T/cwd with T's throwaway HOME, the stand-ins first on PATH and a
# private session bus. EXTRA_ENV="VAR=value ..." adds variables; XDG_DATA_OVERRIDE moves XDG_DATA_HOME.
inenv() {
    local T=$1
    shift
    # shellcheck disable=SC2086 # EXTRA_ENV is a list of VAR=value words
    (cd "$T/cwd" && exec env -i HOME="$T/home" XDG_CONFIG_HOME="$T/home/.config" \
        XDG_DATA_HOME="${XDG_DATA_OVERRIDE:-$T/home/.local/share}" XDG_RUNTIME_DIR="$T/run" \
        GSETTINGS_BACKEND=memory LANG=C.UTF-8 TERM=dumb NO_COLOR=1 \
        PATH="$SHIMS:${UV%/*}:/usr/local/bin:/usr/bin:/bin" UV_CACHE_DIR="$UV_CACHE" \
        MURMUR_ALLOW_FOREIGN_HOME=1 STUB_LOG="$T/calls.log" STUB_STATE="$T/state" \
        MURMUR_SYSFS_INPUT="$T/sysfs" MURMUR_HWDB_DIR="$T/hwdb" ${EXTRA_ENV:-} \
        dbus-run-session -- "$@")
}

# analyze_verify T UNIT: offline `systemd-analyze --user verify` in T's HOME; fails on any
# complaint about the unit or its drop-ins, not just on fatal errors.
analyze_verify() {
    local out rc
    out=$(env -i HOME="$1/home" XDG_CONFIG_HOME="$1/home/.config" XDG_RUNTIME_DIR="$1/run" PATH=/usr/bin:/bin \
        systemd-analyze --user verify "$2" 2>&1)
    rc=$?
    printf '%s\n' "$out"
    ((rc == 0)) && ! grep -q 'murmurd\.service' <<<"$out"
}
export -f analyze_verify

# plant DIR NAME...: modules that, if ever imported from DIR, record it in DIR/../shadowed and exit 99
plant() {
    local dir=$1 m
    shift
    for m in "$@"; do
        printf 'import sys\nwith open("%s", "a") as f:\n    f.write("%s\\n")\nsys.exit(99)\n' \
            "$dir/../shadowed" "$m imported from $dir" >"$dir/$m.py"
    done
}

# doc_dropins_parse T UNIT: the drop-ins docs/TROUBLESHOOTING.md tells you to create (debug log,
# sandbox off) are created by its own printf commands in T's HOME and pass systemd-analyze verify.
doc_dropins_parse() {
    local T=$1 U=$2 cmds
    cmds=$(/usr/bin/python3 -I -c '
import re, sys
text = open(sys.argv[1]).read()
found = re.findall(r"printf \x27\[Service\][^\x27]*\x27 > ~/\.config/systemd/user/murmurd\.service\.d/(?:debug|sandbox)\.conf", text)
if len(found) != 2:
    sys.exit(f"expected the debug and sandbox printf commands, found {len(found)}")
print("\n".join(found))' "$REPO/docs/TROUBLESHOOTING.md") || { echo "$cmds"; return 1; }
    mkdir -p "$U.d"
    (cd / && HOME="$T/home" bash -ec "$cmds") || return 1
    grep -qx 'StandardOutput=truncate:%t/murmurd-debug.log' "$U.d/debug.conf" || { cat "$U.d/debug.conf"; return 1; }
    grep -qx 'RestrictAddressFamilies=' "$U.d/sandbox.conf" || { cat "$U.d/sandbox.conf"; return 1; }
    analyze_verify "$T" "$U" || return 1
    rm -rf "$U.d"
}

# lock_vs_venv LOCK PYTHON: the venv's packages (murmur aside) are exactly the lock's pins, and
# every unconditional pin is installed.
lock_vs_venv() {
    local freeze
    freeze=$(UV_CACHE_DIR="$UV_CACHE" "$UV" pip freeze --python "$2" 2>/dev/null) || return 1
    /usr/bin/python3 -I - "$1" "$freeze" <<'PY'
import re, sys
norm = lambda n: re.sub(r"[-_.]+", "-", n).lower()
pins, conditional = {}, set()
for line in open(sys.argv[1]):
    m = re.match(r"([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)\s*(;)?", line)
    if m:
        pins[norm(m[1])] = m[2]
        if m[3]:
            conditional.add(norm(m[1]))
have = {}
for line in sys.argv[2].splitlines():
    if "==" in line:
        n, v = line.split("==", 1)
        have[norm(n)] = v.strip()
bad = [f"{n}=={v} is not the locked {pins.get(n, '(not in the lock)')}" for n, v in have.items()
       if n != "murmur" and pins.get(n) != v]
bad += [f"{n}=={v} locked but not installed" for n, v in pins.items() if n not in have and n not in conditional]
print("\n".join(bad) or f"{len(have)} packages, all as locked")
sys.exit(1 if bad else 0)
PY
}

cd /
check "bash -n install.sh" bash -n "$REPO/install.sh"
check "bash -n uninstall.sh" bash -n "$REPO/uninstall.sh"
check "docs: links resolve, quoted UI texts exist in the code" /usr/bin/python3 -I "$REPO/packaging/tests/check_docs.py" "$REPO"
check "lock: every requirement pinned with == and sha256 hashes" /usr/bin/python3 -I - "$REPO/packaging/requirements.txt" <<'PY'
import re, sys
reqs, cur = {}, None
for line in open(sys.argv[1]):
    if re.match(r"[A-Za-z0-9]", line):
        cur = line.split("\\")[0].strip()
        reqs[cur] = 0
        if not re.match(r"[A-Za-z0-9][A-Za-z0-9._-]*==[^\s;]+(\s*;.*)?$", cur):
            sys.exit(f"not pinned with ==: {cur}")
    elif cur and re.search(r"--hash=sha256:[0-9a-f]{64}\b", line):
        reqs[cur] += 1
missing = [r for r, n in reqs.items() if n == 0]
if not reqs or missing:
    sys.exit(f"no hashes for: {missing or 'anything'}")
print(f"{len(reqs)} pinned requirements, all hashed")
PY

# ------------------------------------------------------------------------------------- dry run
T=$(mkenv)
Hm=$T/home
inenv "$T" bash "$T/repo/install.sh" --dry-run >"$T/dry.txt" 2>&1
rc=$?
check "dry run exits 0" test $rc -eq 0
check "dry run: no mutating calls" no_mut_calls "$T"
check "dry run: nothing written to HOME (caches aside)" test -z "$(home_files "$T")"
check "dry run prints the venv, extension, unit and enable actions" bash -c "grep -q '\[dry-run\] uv venv' '$T/dry.txt' && grep -q '\[dry-run\] rsync' '$T/dry.txt' && grep -q '\[dry-run\] write .*murmurd.service' '$T/dry.txt' && grep -q '\[dry-run\] systemctl --user enable --now murmurd.service' '$T/dry.txt' && grep -q '\[dry-run\] gsettings set org.gnome.shell enabled-extensions' '$T/dry.txt'"
check "dry run: dependencies come only from the hashed lock, the daemon without deps" bash -c "grep -q '\[dry-run\] uv pip install --python .* --require-hashes --only-binary :all: -r $T/repo/packaging/requirements.txt' '$T/dry.txt' && grep -q '\[dry-run\] uv pip install --python .* --no-deps --no-build-isolation --reinstall-package murmur $T/repo/daemon' '$T/dry.txt' && grep -q '\[dry-run\] uv pip check' '$T/dry.txt'"

# ------------------------------------------------------------------------------------- install
: >"$T/calls.log"
inenv "$T" bash "$T/repo/install.sh" >"$T/i1.txt" 2>&1
rc=$?
check "install exits 0" test $rc -eq 0
V=$Hm/.local/share/murmur/venv
check "venv: system site packages on" grep -qi '^include-system-site-packages *= *true' "$V/pyvenv.cfg"
check "venv: imports gi and murmur" "$V/bin/python" -I -c 'import gi, murmur'
check "venv: dependencies are exactly the locked versions" lock_vs_venv "$REPO/packaging/requirements.txt" "$V/bin/python"
check "venv: uv pip check passes" env UV_CACHE_DIR="$UV_CACHE" "$UV" pip check --python "$V/bin/python"
check "data dir is 0700" test "$(stat -c %a "$Hm/.local/share/murmur")" = 700
check "config dir is 0700" test "$(stat -c %a "$Hm/.config/murmur")" = 700
check "config.toml installed 0600, identical" bash -c "test \$(stat -c %a '$Hm/.config/murmur/config.toml') = 600 && cmp -s '$Hm/.config/murmur/config.toml' '$REPO/packaging/config.toml'"
check "dictionary.txt installed 0600, identical" bash -c "test \$(stat -c %a '$Hm/.config/murmur/dictionary.txt') = 600 && cmp -s '$Hm/.config/murmur/dictionary.txt' '$REPO/packaging/dictionary.txt'"
X=$Hm/.local/share/gnome-shell/extensions/$UUID
check "extension copied (metadata.json)" test -f "$X/metadata.json"
check "extension: sounds are real files" bash -c "test -d '$X/sounds' && ! test -L '$X/sounds' && cmp -s '$X/sounds/start.wav' '$REPO/extension/$UUID/sounds/start.wav'"
check "extension: schemas compiled" test -f "$X/schemas/gschemas.compiled"
check "extension: compiled schema readable by gsettings" bash -c "GSETTINGS_BACKEND=memory /usr/bin/gsettings --schemadir '$X/schemas' get org.gnome.shell.extensions.murmur hold-threshold-ms | grep -qx 1000"
check "enabled-extensions = original 16 in order + murmur@local" bash -c "diff <(strv '$T/orig-enabled.txt'; echo murmur@local) <(strv '$T/state/gsettings/org.gnome.shell.enabled-extensions')"
check "enabled-extensions written in gsettings format ['a', 'b']" grep -qE "^\['ubuntu-appindicators@ubuntu.com', .*'logomenu@aryan_k', 'murmur@local'\]$" "$T/state/gsettings/org.gnome.shell.enabled-extensions"
check "disabled-extensions: murmur@local removed, others kept" grep -qx "\['ubuntu-dock@ubuntu.com', 'ding@rastersoft.com', 'compiz-alike-magic-lamp-effect@hermes83.github.com'\]" "$T/state/gsettings/org.gnome.shell.disabled-extensions"

U=$Hm/.config/systemd/user/murmurd.service
APP=$Hm/.local/share/murmur
check "unit: ExecStart=<venv>/bin/python -P -m murmur" grep -qx "ExecStart=$V/bin/python -P -m murmur" "$U"
check "unit: WorkingDirectory=<data dir>, not the home folder" grep -qx "WorkingDirectory=$APP" "$U"
check "unit: Type=dbus, BusName, Restart, RestartSec, Environment, UMask" bash -c "grep -qx Type=dbus '$U' && grep -qx BusName=io.murmur.Daemon '$U' && grep -qx Restart=on-failure '$U' && grep -qx RestartSec=2 '$U' && grep -qx Environment=PYTHONUNBUFFERED=1 '$U' && grep -qx UMask=0077 '$U'"
check "unit: sandbox (NoNewPrivileges, LockPersonality, RestrictSUIDSGID, address families, native syscalls)" bash -c "grep -qx NoNewPrivileges=yes '$U' && grep -qx LockPersonality=yes '$U' && grep -qx RestrictSUIDSGID=yes '$U' && grep -qx 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK' '$U' && grep -qx SystemCallArchitectures=native '$U'"
check "unit: PartOf/After/WantedBy graphical-session.target" bash -c "grep -qx PartOf=graphical-session.target '$U' && grep -qx After=graphical-session.target '$U' && grep -qx WantedBy=graphical-session.target '$U'"
check "unit: no placeholder left" bash -c "! grep -q '@[A-Z_]*@' '$U'"
check "unit: systemd-analyze verify, no warnings" analyze_verify "$T" "$U"

# SEC-8: the service must not import modules from its working directory (nor from HOME, the
# default working directory of user services). The control run proves the planted files work.
plant "$APP" json random argparse asyncio logging tempfile
plant "$Hm" json random argparse asyncio logging tempfile
read -r -a EXEC <<<"$(sed -n 's/^ExecStart=//p' "$U")"
check "service command from its WorkingDirectory ignores planted modules" bash -c "out=\$(cd '$APP' && env -i HOME='$Hm' PATH=/usr/bin:/bin ${EXEC[*]} --version) && test \"\$out\" = 'murmurd 0.1.0' && ! test -e '$APP/../shadowed'"
check "service command from HOME ignores planted modules" bash -c "out=\$(cd '$Hm' && env -i HOME='$Hm' PATH=/usr/bin:/bin ${EXEC[*]} --version) && test \"\$out\" = 'murmurd 0.1.0' && ! test -e '$Hm/../shadowed'"
check "control: without -P the planted modules are imported" bash -c "! (cd '$APP' && env -i HOME='$Hm' PATH=/usr/bin:/bin '$V/bin/python' -m murmur --version) && test -s '$APP/../shadowed'"
rm -f "$APP"/{json,random,argparse,asyncio,logging,tempfile}.py "$Hm"/{json,random,argparse,asyncio,logging,tempfile}.py "$APP/../shadowed" "$Hm/../shadowed"

check "TROUBLESHOOTING's debug-log and sandbox drop-ins parse (systemd-analyze verify)" doc_dropins_parse "$T" "$U"

check "D-Bus activation file installed" cmp -s "$Hm/.local/share/dbus-1/services/io.murmur.Daemon.service" "$REPO/packaging/io.murmur.Daemon.service"
check "D-Bus: a standard session bus lists io.murmur.Daemon as activatable" bash -c "env -i HOME='$Hm' XDG_DATA_HOME='$Hm/.local/share' XDG_RUNTIME_DIR='$T/run' PATH=/usr/bin:/bin dbus-run-session -- /usr/bin/gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.ListActivatableNames | grep -q \"'io.murmur.Daemon'\""
check "calls: daemon-reload, enable --now, bus ReloadConfig" bash -c "grep -qx 'systemctl --user daemon-reload' '$T/calls.log' && grep -qx 'systemctl --user enable --now murmurd.service' '$T/calls.log' && grep -q 'ReloadConfig' '$T/calls.log'"
check "calls: udevadm info -q property -n /dev/input/event4" grep -qx 'udevadm info -q property -n /dev/input/event4' "$T/calls.log"
check "calls: gnome-extensions never used" bash -c "! grep -q '^gnome-extensions' '$T/calls.log'"
check "remap missing: prints both sudo commands" bash -c "grep -qx '       sudo install -m 644 $T/repo/packaging/70-murmur-g203.hwdb /etc/udev/hwdb.d/' '$T/i1.txt' && grep -qx '       sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input' '$T/i1.txt'"
check "next steps: re-login and doctor" bash -c "grep -q 'Log out and back in once' '$T/i1.txt' && grep -q 'python -m murmur doctor' '$T/i1.txt'"
check "no sudo executed by the installer" bash -c "! grep -q '^sudo' '$T/calls.log'"

# ------------------------------------------------------------------------- re-install (idempotent)
echo "my word" >>"$Hm/.config/murmur/dictionary.txt"
: >"$T/calls.log"
inenv "$T" bash "$T/repo/install.sh" >"$T/i2.txt" 2>&1
rc=$?
check "re-install exits 0" test $rc -eq 0
check "re-install: no gsettings writes, no bus reload" bash -c "! grep -qE '^gsettings set|ReloadConfig' '$T/calls.log'"
check "re-install: unit and D-Bus file unchanged" bash -c "grep -q 'murmurd.service (unchanged)' '$T/i2.txt' && grep -q 'io.murmur.Daemon.service (unchanged)' '$T/i2.txt'"
check "re-install: venv reused, running daemon restarted" bash -c "grep -q 'virtualenv exists, reused' '$T/i2.txt' && grep -qx 'systemctl --user restart murmurd.service' '$T/calls.log'"
check "re-install: user's config edits kept" grep -qx "my word" "$Hm/.config/murmur/dictionary.txt"

# SEC-8: the installer's own Python helpers must not import from the directory it is run in.
plant "$T/cwd" json gi setuptools murmur random
: >"$T/calls.log"
inenv "$T" bash "$T/repo/install.sh" >"$T/i-hostile.txt" 2>&1
rc=$?
check "install from a folder with json.py, gi.py, murmur.py...: exit 0, nothing imported from it" bash -c "test $rc -eq 0 && ! test -e '$T/shadowed'"
inenv "$T" bash "$T/repo/uninstall.sh" --dry-run >"$T/u-hostile.txt" 2>&1
rc=$?
check "uninstall --dry-run from that folder: exit 0, nothing imported from it" bash -c "test $rc -eq 0 && ! test -e '$T/shadowed' && grep -q 'gsettings set org.gnome.shell enabled-extensions' '$T/u-hostile.txt'"
rm -f "$T"/cwd/*.py

# ------------------------------------------------------------------------------- remap present
printf 'KEYBOARD_KEY_700e0=reserved\nKEYBOARD_KEY_70019=f14\nKEYBOARD_KEY_70006=f15\n' >>"$T/state/udev.props"
inenv "$T" bash "$T/repo/install.sh" >"$T/i3.txt" 2>&1
check "remap present: reported active, no sudo commands" bash -c "grep -q 'side-button remap active on /dev/input/event4' '$T/i3.txt' && ! grep -q 'sudo install' '$T/i3.txt'"

# ------------------------------------------------------------------------------ --dev and back
(cd "$T/repo" && find . -not -name '*.pyc' -not -name __pycache__ | sort) >"$T/src0.txt"
inenv "$T" bash "$T/repo/install.sh" --dev >"$T/d1.txt" 2>&1
rc=$?
check "--dev exits 0" test $rc -eq 0
check "--dev: extension is a symlink to the checkout" bash -c "test -L '$X' && test \"\$(readlink '$X')\" = '$T/repo/extension/$UUID'"
check "--dev: daemon installed editable" bash -c "grep -q '\"editable\":true' '$V'/lib/python3*/site-packages/murmur-*.dist-info/direct_url.json"
check "--dev: the editable daemon imports from the checkout under -I" bash -c "test \"\$('$V/bin/python' -I -c 'import murmur; print(murmur.__file__)')\" = '$T/repo/daemon/murmur/__init__.py'"
check "--dev: dependencies still exactly the locked versions" lock_vs_venv "$REPO/packaging/requirements.txt" "$V/bin/python"
check "--dev: schemas compiled in the checkout" test -f "$T/repo/extension/$UUID/schemas/gschemas.compiled"
inenv "$T" bash "$T/repo/install.sh" --dev >"$T/d2.txt" 2>&1
check "--dev again: symlink unchanged" grep -q 'symlink to .* (unchanged)' "$T/d2.txt"
(cd "$T/repo" && find . -not -name '*.pyc' -not -name __pycache__ | sort) >"$T/src1.txt"
inenv "$T" bash "$T/repo/install.sh" >"$T/d3.txt" 2>&1
rc=$?
check "back to a normal install exits 0" test $rc -eq 0
check "normal install replaces the symlink with a copy" bash -c "test -d '$X' && ! test -L '$X'"
check "checkout untouched by the switch (gschemas.compiled and build leftovers aside)" bash -c "diff '$T/src0.txt' '$T/src1.txt' | grep '^[<>]' | grep -vE '^> \./(extension/murmur@local/schemas/gschemas\.compiled|daemon/(build|murmur\.egg-info)(/.*)?)$' | wc -l | grep -qx 0"
check "normal install: daemon no longer editable" bash -c "! grep -q '\"editable\":true' '$V'/lib/python3*/site-packages/murmur-*.dist-info/direct_url.json"

# ----------------------------------------------------------------------------------- uninstall
echo '{"ts": 1}' >"$Hm/.local/share/murmur/history.jsonl"
cp "$T/repo/packaging/70-murmur-g203.hwdb" "$T/hwdb/"
mkdir -p "$Hm/.config/wireplumber/wireplumber.conf.d" "$U.d"
echo rule >"$Hm/.config/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf"
printf '[Service]\nEnvironment=MURMUR_DEBUG=1\n' >"$U.d/debug.conf"
home_files "$T" | sort >"$T/h0.txt"
: >"$T/calls.log"
inenv "$T" bash "$T/repo/uninstall.sh" --dry-run >"$T/u0.txt" 2>&1
rc=$?
check "uninstall --dry-run exits 0, changes nothing" bash -c "test $rc -eq 0 && diff -q '$T/h0.txt' <(cd '$Hm' && find . -mindepth 1 -not -path './.cache*' -not -path './.azure*' | sort) && ! grep -qE '^(gsettings set|systemctl --user (disable|stop|daemon-reload)|dconf)' '$T/calls.log'"
inenv "$T" bash "$T/repo/uninstall.sh" >"$T/u1.txt" 2>&1
rc=$?
check "uninstall exits 0" test $rc -eq 0
check "uninstall: enabled-extensions back to the original 16, in order" bash -c "diff <(strv '$T/orig-enabled.txt') <(strv '$T/state/gsettings/org.gnome.shell.enabled-extensions')"
check "uninstall: service disabled and stopped" grep -qx 'systemctl --user disable --now murmurd.service' "$T/calls.log"
check "uninstall: extension, unit, drop-ins, D-Bus file, venv removed" bash -c "! test -e '$X' && ! test -e '$U' && ! test -e '$U.d' && ! test -e '$Hm/.local/share/dbus-1/services/io.murmur.Daemon.service' && ! test -e '$V'"
check "uninstall: config and history kept" bash -c "test -f '$Hm/.config/murmur/config.toml' && test -f '$Hm/.local/share/murmur/history.jsonl'"
check "uninstall: mic rule kept and mentioned" bash -c "test -f '$Hm/.config/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf' && grep -q 'systemctl --user restart wireplumber' '$T/u1.txt'"
check "uninstall: prints the two sudo commands to remove the remap" bash -c "grep -qx '       sudo rm $T/hwdb/70-murmur-g203.hwdb' '$T/u1.txt' && grep -qx '       sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input' '$T/u1.txt'"
inenv "$T" bash "$T/repo/uninstall.sh" >"$T/u2.txt" 2>&1
rc=$?
check "uninstall again: exits 0 (idempotent)" test $rc -eq 0
inenv "$T" bash "$T/repo/install.sh" >/dev/null 2>&1
: >"$T/calls.log"
inenv "$T" bash "$T/repo/uninstall.sh" --purge >"$T/u3.txt" 2>&1
rc=$?
check "uninstall --purge exits 0" test $rc -eq 0
check "--purge: config, history and mic rule deleted" bash -c "! test -e '$Hm/.config/murmur' && ! test -e '$Hm/.local/share/murmur' && ! test -e '$Hm/.config/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf'"
check "--purge: dconf reset + wireplumber restart" bash -c "grep -qx 'dconf reset -f /org/gnome/shell/extensions/murmur/' '$T/calls.log' && grep -qx 'systemctl --user restart wireplumber' '$T/calls.log'"
inenv "$T" bash "$T/repo/install.sh" >/dev/null 2>&1
W=$Hm/.config/systemd/user/graphical-session.target.wants
mkdir -p "$W"
ln -sf "$U" "$W/murmurd.service"
rm -f "$U"
inenv "$T" bash "$T/repo/uninstall.sh" >"$T/u4.txt" 2>&1
rc=$?
check "uninstall cleans a stale graphical-session.target.wants link" bash -c "test $rc -eq 0 && ! test -L '$W/murmurd.service'"
rm -rf "$T"

# ------------------------------------------------- SEC-12: the lock is enforced, not just shipped
T=$(mkenv)
/usr/bin/python3 -I - "$T/repo/packaging/requirements.txt" <<'PY'
import re, sys
p = sys.argv[1]
out, inside = [], False
for line in open(p):
    if re.match(r"[A-Za-z0-9]", line):
        inside = line.startswith("idna==")
    if inside:
        line = re.sub(r"sha256:[0-9a-f]{64}", "sha256:" + "0" * 64, line)
    out.append(line)
open(p, "w").writelines(out)
PY
inenv "$T" bash "$T/repo/install.sh" >"$T/t1.txt" 2>&1
rc=$?
check "lock with a wrong hash for idna: install stops, nothing unverified installed, no service" bash -c "test $rc -eq 1 && grep -qi 'hash mismatch' '$T/t1.txt' && ! env UV_CACHE_DIR='$UV_CACHE' '$UV' pip freeze --python '$T/home/.local/share/murmur/venv/bin/python' 2>/dev/null | grep -qi '^idna==' && ! test -e '$T/home/.config/systemd/user/murmurd.service' && ! grep -q '^gsettings set' '$T/calls.log'"
rm -rf "$T"

T=$(mkenv)
sed -i 's/^    "numpy>=2",$/    "numpy>=2",\n    "rich>=13",/' "$T/repo/daemon/pyproject.toml"
inenv "$T" bash "$T/repo/install.sh" >"$T/t2.txt" 2>&1
rc=$?
check "dependency missing from the lock: install stops, nothing resolved from PyPI" bash -c "grep -q '\"rich>=13\"' '$T/repo/daemon/pyproject.toml' && test $rc -eq 1 && grep -q \"requirements.txt doesn't match daemon/pyproject.toml\" '$T/t2.txt' && grep -q 'rich' '$T/t2.txt' && ! env UV_CACHE_DIR='$UV_CACHE' '$UV' pip freeze --python '$T/home/.local/share/murmur/venv/bin/python' 2>/dev/null | grep -qi '^rich=='"
rm -rf "$T"

# ----------------------------------- a data folder whose path needs systemd escaping ("%", " ")
T=$(mkenv)
D="$T/home/my data%1"
XDG_DATA_OVERRIDE=$D inenv "$T" bash "$T/repo/install.sh" >"$T/p1.txt" 2>&1
rc=$?
U=$T/home/.config/systemd/user/murmurd.service
check "data folder with '%' and a space: unit escaped, verify passes" bash -c "test $rc -eq 0 && grep -qxF 'WorkingDirectory=$T/home/my data%%1/murmur' '$U' && grep -qxF 'ExecStart=\"$T/home/my data%%1/murmur/venv/bin/python\" -P -m murmur' '$U' && analyze_verify '$T' '$U'"
rm -rf "$T"

# ------------------------------------------------------------------------- failures and guards
T=$(mkenv)
EXTRA_ENV="STUB_AZ_FAIL=1 STUB_SHELL_VERSION=51.0" inenv "$T" bash "$T/repo/install.sh" >"$T/f1.txt" 2>&1
rc=$?
check "az not signed in + GNOME 51: exit 1 before any action" bash -c "test $rc -eq 1 && test -z \"\$(cd '$T/home' && find . -mindepth 1 -not -path './.cache*')\" && grep -q \"run 'az login'\" '$T/f1.txt' && grep -q 'GNOME Shell 51.0' '$T/f1.txt'"
check "failed checks: no mutating calls" no_mut_calls "$T"
: >"$T/calls.log"
EXTRA_ENV="MURMUR_ALLOW_FOREIGN_HOME=0" inenv "$T" bash "$T/repo/install.sh" >"$T/f2.txt" 2>&1
rc=$?
check "foreign HOME (real run): refused, no mutating calls" bash -c "test $rc -eq 1 && grep -q 'not your login home' '$T/f2.txt' && ! grep -qE '^(gsettings set|systemctl --user (daemon-reload|enable))' '$T/calls.log'"
: >"$T/calls.log"
EXTRA_ENV="MURMUR_ALLOW_FOREIGN_HOME=0" inenv "$T" bash "$T/repo/uninstall.sh" >"$T/f3.txt" 2>&1
rc=$?
check "foreign HOME (uninstall): refused, zero calls" bash -c "test $rc -eq 1 && test ! -s '$T/calls.log'"
EXTRA_ENV="GSETTINGS_BACKEND=dconf" inenv "$T" bash "$T/repo/install.sh" >"$T/f4.txt" 2>&1
rc=$?
check "no dconf database where gsettings reads: refused" bash -c "test $rc -eq 1 && grep -q 'no GNOME settings database' '$T/f4.txt'"
: >"$T/calls.log"
EXTRA_ENV="GSETTINGS_BACKEND=dconf" inenv "$T" bash "$T/repo/uninstall.sh" >"$T/f7.txt" 2>&1
rc=$?
check "uninstall without a readable dconf database: refused, no mutating calls" bash -c "test $rc -eq 1 && grep -q 'no GNOME settings database' '$T/f7.txt' && ! grep -qE '^(gsettings set|systemctl --user (disable|stop|daemon-reload)|dconf)' '$T/calls.log'"
EXTRA_ENV="GSETTINGS_BACKEND=dconf" inenv "$T" bash "$T/repo/install.sh" --dry-run >"$T/f8.txt" 2>&1
EXTRA_ENV="GSETTINGS_BACKEND=dconf" inenv "$T" bash "$T/repo/uninstall.sh" --dry-run >"$T/f9.txt" 2>&1
check "dry runs with an unreadable list describe the edit instead of a bogus value" bash -c "grep -q 'add murmur@local to org.gnome.shell enabled-extensions (current list not readable here)' '$T/f8.txt' && grep -q 'remove murmur@local from org.gnome.shell enabled-extensions (current list not readable here)' '$T/f9.txt' && ! grep -q 'gsettings set' '$T/f8.txt' '$T/f9.txt'"
: >"$T/calls.log"
XDG_DATA_OVERRIDE=relative/data inenv "$T" bash "$T/repo/install.sh" >"$T/f10.txt" 2>&1
rc=$?
check "relative XDG_DATA_HOME: refused before any action" bash -c "test $rc -eq 1 && grep -q \"data folder 'relative/data/murmur' is not an absolute path\" '$T/f10.txt' && ! test -e '$T/cwd/relative' && test -z \"\$(cd '$T/home' && find . -mindepth 1 -not -path './.cache*')\""
check "relative XDG_DATA_HOME: no mutating calls" no_mut_calls "$T"
EXTRA_ENV="STUB_FAIL_START=1" inenv "$T" bash "$T/repo/install.sh" >"$T/f5.txt" 2>&1
rc=$?
check "service fails to start: exit 1, journal hint, next steps still printed" bash -c "test $rc -eq 1 && grep -q 'journalctl --user -u murmurd' '$T/f5.txt' && grep -q 'Next steps' '$T/f5.txt'"
rm "$T/repo/packaging/requirements.txt" "$T/repo/extension/$UUID/metadata.json"
inenv "$T" bash "$T/repo/install.sh" >"$T/f6.txt" 2>&1
rc=$?
check "incomplete source tree (no lock, no metadata.json): exit 1" bash -c "test $rc -eq 1 && grep -q 'missing: packaging/requirements.txt extension/murmur@local/metadata.json' '$T/f6.txt'"
check "started as 'sh install.sh' re-executes under bash" bash -c "sh '$REPO/install.sh' --help | grep -q '^Usage: ./install.sh' && sh '$REPO/uninstall.sh' --help | grep -q '^Usage: ./uninstall.sh'"
check "unknown option: exit 64" bash -c "bash '$REPO/install.sh' --bogus; test \$? -eq 64"
rm -rf "$T"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
