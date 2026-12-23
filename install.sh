#!/usr/bin/env bash
# Murmur installer: push-to-talk AI dictation for GNOME Shell 50 (Wayland).
#
#   ./install.sh             install, or upgrade in place
#   ./install.sh --dev       development install: symlink the extension, install the daemon editable
#   ./install.sh --dry-run   print every action without changing anything
#
# Per user, no root. It installs the daemon (virtualenv + systemd user service + D-Bus activation),
# the GNOME Shell extension murmur@local and default config files (never overwritten). It never runs
# sudo: the one root step, the Logitech G203 side-button remap, is printed for you to run yourself.
# Safe to run again. Undo with ./uninstall.sh.
if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi # started as `sh install.sh`
set -Eeuo pipefail

readonly UUID=murmur@local
readonly UNIT=murmurd.service
readonly BUS_NAME=io.murmur.Daemon
readonly G203_KBD="Logitech G203 LIGHTSYNC Gaming Mouse Keyboard"
readonly AZ_SCOPE=https://cognitiveservices.azure.com/.default
readonly SYS_PY=/usr/bin/python3     # the distro Python: PyGObject and the GStreamer bindings live here
readonly HWDB_NAME=70-murmur-g203.hwdb
readonly LOCK=packaging/requirements.txt # the daemon's dependencies: exact versions + sha256 hashes
# Overridable for tests only: where input devices and installed hwdb files are looked up.
readonly SYSFS_INPUT=${MURMUR_SYSFS_INPUT:-/sys/class/input}
readonly HWDB_DIR=${MURMUR_HWDB_DIR:-/etc/udev/hwdb.d}

usage() {
    cat <<'EOF'
Usage: ./install.sh [--dev] [--dry-run]

Installs Murmur for the current user:
  - daemon      ~/.local/share/murmur/venv (uv, system site packages, dependencies pinned and
                hash-checked from packaging/requirements.txt) + systemd user service murmurd
  - extension   ~/.local/share/gnome-shell/extensions/murmur@local, added to enabled-extensions
  - config      ~/.config/murmur/config.toml and dictionary.txt (only if they don't exist yet)

Options:
  --dev        symlink the extension to this checkout and install the daemon editable
  --dry-run    print every action without changing anything (checks still run)
  -h, --help   show this help

Never runs sudo. Run it again any time to upgrade; ./uninstall.sh removes it.
EOF
}

DRY_RUN=0
DEV=0
for arg in "$@"; do
    case $arg in
        --dry-run | -n) DRY_RUN=1 ;;
        --dev) DEV=1 ;;
        -h | --help) usage; exit 0 ;;
        *) printf 'install.sh: unknown option: %s\n\n' "$arg" >&2; usage >&2; exit 64 ;;
    esac
done

[[ -n ${HOME:-} && -d $HOME ]] || { echo "install.sh: HOME is not set" >&2; exit 1; }
SRC=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}
APP_DATA=$DATA_HOME/murmur
VENV=$APP_DATA/venv
APP_CONFIG=$CONFIG_HOME/murmur
EXT_SRC=$SRC/extension/$UUID
EXT_DST=$DATA_HOME/gnome-shell/extensions/$UUID
UNIT_DST=$CONFIG_HOME/systemd/user/$UNIT
DBUS_DST=$DATA_HOME/dbus-1/services/$BUS_NAME.service
HWDB_SRC=$SRC/packaging/$HWDB_NAME
MIC_RULE=$CONFIG_HOME/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf

# ---------------------------------------------------------------------------------------------
# Output helpers
if [[ -t 1 && -z ${NO_COLOR:-} ]]; then
    C_B=$'\e[1m' C_DIM=$'\e[2m' C_OK=$'\e[32m' C_WARN=$'\e[33m' C_ERR=$'\e[31m' C_0=$'\e[0m'
else
    C_B='' C_DIM='' C_OK='' C_WARN='' C_ERR='' C_0=''
fi
FAILED=0
CHANGED=0
SETTINGS_READABLE=1 # 0 = gsettings would read a different database than it writes (see check_session_env)

section() { printf '\n%s%s%s\n' "$C_B" "$*" "$C_0"; }
ok() { printf '  %s✓%s %s\n' "$C_OK" "$C_0" "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '  %s!%s %s\n' "$C_WARN" "$C_0" "$*"; }
bad() { printf '  %s✗%s %s\n' "$C_ERR" "$C_0" "$*"; FAILED=$((FAILED + 1)); }
die() { printf '%sinstall.sh:%s %s\n' "$C_ERR" "$C_0" "$*" >&2; exit 1; }
tildify() { if [[ $1 == "$HOME"/* ]]; then printf '~%s' "${1#"$HOME"}"; else printf '%s' "$1"; fi; }

on_error() {
    ((BASH_SUBSHELL == 0)) || return 0
    printf '\n%sinstall.sh: failed at line %s.%s Fix the problem above, then run ./install.sh again (that is always safe).\n' \
        "$C_ERR" "$1" "$C_0" >&2
}
trap 'on_error $LINENO' ERR
TMP=$(mktemp -d "${TMPDIR:-/tmp}/murmur-install.XXXXXX")
trap 'rm -rf -- "$TMP"' EXIT

# Shell-quote one word for display, so printed commands can be pasted as they are.
q() {
    if [[ $1 =~ ^[A-Za-z0-9_./:=@%+,^-]+$ ]]; then
        printf '%s' "$1"
    elif [[ $1 != *[\"\$\`\\!]* ]]; then
        printf '"%s"' "$1"
    else
        printf "'%s'" "${1//\'/\'\\\'\'}"
    fi
}
cmdline() {
    local out='' a
    for a in "$@"; do out+="${out:+ }$(q "$a")"; done
    printf '%s' "$out"
}

# run [--quiet] CMD...: print the command, then run it (only print it with --dry-run).
# --quiet discards the command's standard output.
run() {
    local quiet=0
    if [[ $1 == --quiet ]]; then quiet=1; shift; fi
    if ((DRY_RUN)); then
        printf '  %s[dry-run]%s %s\n' "$C_WARN" "$C_0" "$(cmdline "$@")"
        return 0
    fi
    printf '  %s$ %s%s\n' "$C_DIM" "$(cmdline "$@")" "$C_0"
    if ((quiet)); then "$@" >/dev/null; else "$@"; fi
}

# put_file SRC DEST MODE [WHAT]: install SRC as DEST unless DEST already has the same content.
# WHAT describes a generated SRC (shown instead of its temporary path). Sets CHANGED=1 when it
# (would) write.
put_file() {
    CHANGED=0
    if [[ -f $2 ]] && cmp -s -- "$1" "$2"; then
        ok "$(tildify "$2") (unchanged)"
        return 0
    fi
    CHANGED=1
    if [[ -z ${4:-} ]]; then
        run install -D -m "$3" "$1" "$2"
    elif ((DRY_RUN)); then
        printf '  %s[dry-run]%s write %s  (%s)\n' "$C_WARN" "$C_0" "$(q "$2")" "$4"
    else
        printf '  %s$ write %s  (%s)%s\n' "$C_DIM" "$(q "$2")" "$4" "$C_0"
        install -D -m "$3" "$1" "$2"
    fi
}

# Every inline Python below runs with -I (isolated): no module is imported from the current
# directory (a stray json.py or gi.py there would otherwise run), and PYTHON* variables are ignored.

# strv_edit add|remove ITEM GVARIANT_TEXT: print the edited string list in the exact format
# `gsettings get` uses (['a', 'b'] or @as []), or nothing when no change is needed.
# Only ITEM is ever added or removed; every other entry keeps its place.
strv_edit() {
    "$SYS_PY" -I - "$@" <<'PY'
import sys
from gi.repository import GLib

op, item, text = sys.argv[1:4]
items = GLib.Variant.parse(GLib.VariantType.new("as"), text, None, None).unpack()
if op == "add":
    edited = [x for i, x in enumerate(items) if x != item or items.index(item) == i]  # one copy of ITEM
    if item not in edited:
        edited.append(item)
else:
    edited = [x for x in items if x != item]
if edited != items:
    print(GLib.Variant("as", edited).print_(True))
PY
}

# ---------------------------------------------------------------------------------------------
# 1. Checks

# gsettings reads the dconf database file under $XDG_CONFIG_HOME but writes through the session's
# dconf service. With a different HOME or XDG_CONFIG_HOME than the session's, the list read here
# would not be the real one, and writing it back would replace the user's real extension list.
# MURMUR_ALLOW_FOREIGN_HOME=1 is for tests that stub gsettings/systemctl/gdbus.
check_session_env() {
    local login_home
    login_home=$(getent passwd "$(id -u)" | cut -d: -f6) || login_home=''
    if [[ -n $login_home && $(realpath -m -- "$HOME") != "$(realpath -m -- "$login_home")" ]]; then
        if ((DRY_RUN)) || [[ ${MURMUR_ALLOW_FOREIGN_HOME:-} == 1 ]]; then
            warn "HOME is $HOME, not your login home $login_home (fine for a dry run or a stubbed test)"
        else
            bad "HOME is $HOME, not your login home $login_home. install.sh changes your desktop session (GNOME settings, systemd user services), so run it with your real HOME, or use --dry-run."
        fi
    fi
    if [[ ${GSETTINGS_BACKEND:-dconf} == dconf && ! -f $CONFIG_HOME/dconf/user ]]; then
        bad "no GNOME settings database at $(tildify "$CONFIG_HOME")/dconf/user: run install.sh in your desktop session, with your usual XDG_CONFIG_HOME"
        SETTINGS_READABLE=0
    fi
}

readonly PY_CHECK='
import sys
if sys.version_info < (3, 12):
    sys.exit(f"Python {sys.version.split()[0]} ({sys.executable}) is too old: Murmur needs 3.12 or newer")
try:
    import gi
    gi.require_version("Gst", "1.0")
    from gi.repository import Gst
except Exception as e:
    sys.exit(f"PyGObject/GStreamer bindings missing ({e}). Install: sudo apt install python3-gi gir1.2-gstreamer-1.0")
Gst.init(None)
need = ("pipewiresrc", "audioconvert", "audioresample", "level", "appsink")
missing = [e for e in need if Gst.ElementFactory.find(e) is None]
if missing:
    sys.exit("GStreamer elements missing: " + ", ".join(missing)
             + ". Install: sudo apt install gstreamer1.0-pipewire gstreamer1.0-plugins-base gstreamer1.0-plugins-good")
gst = ".".join(str(n) for n in Gst.version()[:3])
try:  # the daemon is built with this setuptools, so the build downloads nothing
    import setuptools
except ImportError:
    sys.exit("setuptools missing (it builds the daemon). Install: sudo apt install python3-setuptools")
if int(setuptools.__version__.split(".")[0]) < 69:
    sys.exit(f"setuptools {setuptools.__version__} is too old: the daemon needs 69 or newer")
print(f"Python {sys.version.split()[0]}, PyGObject {gi.__version__}, GStreamer {gst} with pipewiresrc,"
      f" setuptools {setuptools.__version__}")
'

check_requirements() {
    section "Checking requirements"
    ((EUID != 0)) || die "run install.sh as your normal user, not with sudo: it installs into your home folder."
    check_session_env

    local f missing=()
    for f in daemon/pyproject.toml "$LOCK" "extension/$UUID/metadata.json" "packaging/$UNIT" \
        "packaging/$BUS_NAME.service" packaging/config.toml packaging/dictionary.txt "packaging/$HWDB_NAME"; do
        [[ -f $SRC/$f ]] || missing+=("$f")
    done
    if ((${#missing[@]})); then
        bad "source tree $(tildify "$SRC") is incomplete, missing: ${missing[*]}"
    else
        ok "source tree $(tildify "$SRC")"
    fi
    # The service runs in this folder (WorkingDirectory=), which systemd needs absolute and on one line.
    [[ $APP_DATA == /* && $APP_DATA != *[[:cntrl:]]* ]] ||
        bad "data folder '$APP_DATA' is not an absolute path on one line: check XDG_DATA_HOME"
    if [[ -f $EXT_SRC/metadata.json ]]; then
        local uuid
        uuid=$("$SYS_PY" -I -c 'import json, sys; print(json.load(open(sys.argv[1])).get("uuid", ""))' \
            "$EXT_SRC/metadata.json" 2>/dev/null || true)
        [[ $uuid == "$UUID" ]] || bad "extension/$UUID/metadata.json has uuid '$uuid', expected '$UUID'"
    fi

    local ver
    if ! command -v gnome-shell >/dev/null; then
        bad "GNOME Shell not found: Murmur needs GNOME Shell 50"
    else
        ver=$(gnome-shell --version 2>/dev/null | awk '{print $NF}')
        if [[ ${ver%%.*} == 50 ]]; then
            ok "GNOME Shell $ver"
        else
            bad "GNOME Shell ${ver:-(unknown version)}: the extension is built for GNOME Shell 50"
        fi
    fi

    if command -v uv >/dev/null; then
        ok "uv $(uv --version 2>/dev/null | awk '{print $2}')"
    else
        bad "uv not found: install it (https://docs.astral.sh/uv/), then run ./install.sh again"
    fi

    local out
    if [[ ! -x $SYS_PY ]]; then
        bad "$SYS_PY not found"
    elif out=$(GIO_USE_VFS=local "$SYS_PY" -I -c "$PY_CHECK" 2>&1); then
        ok "${out##*$'\n'}"
    else
        bad "${out##*$'\n'}"
    fi

    if [[ -f $APP_CONFIG/config.toml ]] && "$SYS_PY" -I -c 'import sys, tomllib
with open(sys.argv[1], "rb") as f:
    sys.exit(tomllib.load(f).get("azure", {}).get("auth") != "harbor")' "$APP_CONFIG/config.toml"; then
        if [[ -s $CONFIG_HOME/harbor/chatgpt.token ]]; then
            ok "Harbor route token present"
        else
            bad "Missing Harbor token at $CONFIG_HOME/harbor/chatgpt.token"
        fi
    elif ! command -v az >/dev/null; then
        bad "Azure CLI (az) not found: install it, then run 'az login'"
    elif az account get-access-token --scope "$AZ_SCOPE" --query expiresOn --output tsv >/dev/null 2>&1; then
        ok "Azure CLI signed in (Murmur borrows its Entra ID token; no key is stored)"
    else
        bad "Azure CLI can't get a token: run 'az login', then run ./install.sh again"
    fi

    if ! command -v gsettings >/dev/null; then
        bad "gsettings not found"
    elif [[ $(gsettings writable org.gnome.shell enabled-extensions 2>/dev/null) != true ]]; then
        bad "org.gnome.shell enabled-extensions can't be changed (missing or locked by an administrator)"
    else
        ok "GNOME extension list is writable"
        if [[ $(gsettings get org.gnome.shell disable-user-extensions 2>/dev/null) == true ]]; then
            warn "user extensions are switched off in the Extensions app: turn them on, or Murmur won't load"
        fi
        if [[ $(gsettings get org.gnome.shell allow-extension-installation 2>/dev/null) == false ]]; then
            warn "org.gnome.shell allow-extension-installation is false: GNOME won't load extensions from your home folder"
        fi
    fi

    if ! command -v glib-compile-schemas >/dev/null; then
        bad "glib-compile-schemas not found (package libglib2.0-bin)"
    fi
    if ! command -v systemctl >/dev/null; then
        bad "systemctl not found: Murmur runs as a systemd user service"
    elif ! systemctl --user show-environment >/dev/null 2>&1; then
        bad "can't reach your systemd user manager: run install.sh from a terminal inside your desktop session"
    else
        ok "systemd user manager"
        # The daemon runs `az` with the user manager's PATH, which can differ from this shell's.
        local svc_path
        svc_path=$(systemctl --user show-environment 2>/dev/null | sed -n 's/^PATH=//p')
        if [[ -n $svc_path ]] && command -v az >/dev/null && ! (PATH=$svc_path; command -v az >/dev/null); then
            warn "$(command -v az) isn't on the PATH of systemd user services, so the daemon won't find az: add its folder to PATH in ~/.config/environment.d/ and log in again"
        fi
    fi

    if ((FAILED)); then
        if ((DRY_RUN)); then
            warn "dry run: continuing although $FAILED check(s) failed (a real install stops here)"
        else
            die "$FAILED requirement(s) missing. Fix them, then run ./install.sh again."
        fi
    fi
}

# ---------------------------------------------------------------------------------------------
# 2. Daemon: virtualenv with system site packages (PyGObject, GStreamer) + the murmur package
venv_ok() {
    [[ -x $VENV/bin/python && -f $VENV/pyvenv.cfg ]] || return 1
    grep -qiE '^include-system-site-packages *= *true' "$VENV/pyvenv.cfg" || return 1
    # bin/python links to /usr/bin/python3, so after a distro upgrade it silently becomes a newer
    # Python than the one the venv's lib/pythonX.Y was built for: rebuild when they differ.
    local built now
    built=$(sed -nE 's/^version_info *= *([0-9]+\.[0-9]+).*/\1/p' "$VENV/pyvenv.cfg")
    now=$("$SYS_PY" -I -c 'import sys; print("%d.%d" % sys.version_info[:2])')
    [[ -n $built && $built == "$now" ]] || return 1
    "$VENV/bin/python" -I -c 'import gi' >/dev/null 2>&1
}

install_daemon() {
    section "Daemon ($(tildify "$VENV"))"
    if [[ ! -d $APP_DATA ]]; then
        run install -d -m 700 "$APP_DATA" # will also hold history.jsonl (your dictations): private
    fi
    if venv_ok; then
        ok "virtualenv exists, reused"
    else
        run uv venv --quiet --clear --system-site-packages --python "$SYS_PY" "$VENV"
    fi
    # Dependencies: exactly the versions in packaging/requirements.txt (the ones the tests ran with),
    # each download checked against its sha256 there, wheels only. Nothing else is resolved from PyPI.
    run uv pip install --python "$VENV/bin/python" --require-hashes --only-binary :all: -r "$SRC/$LOCK" ||
        die "couldn't install the pinned dependencies from $LOCK (uv's message is above). A hash mismatch means a download differs from the tested file: don't work around it. After a Python upgrade, refresh the lock as described under Development in README.md."
    # The daemon itself, without dependencies, built by the system's setuptools (no download).
    local pip=(uv pip install --python "$VENV/bin/python" --no-deps --no-build-isolation --reinstall-package murmur)
    if ((DEV)); then
        run "${pip[@]}" --editable "$SRC/daemon"
    else
        run "${pip[@]}" "$SRC/daemon"
    fi
    run uv pip check --python "$VENV/bin/python" ||
        die "$LOCK doesn't match daemon/pyproject.toml's dependencies: refresh it as described under Development in README.md"
    if ((!DRY_RUN)); then
        local v
        v=$("$VENV/bin/python" -I -c 'import murmur; print(getattr(murmur, "__version__", "?"))') ||
            die "the murmur package doesn't import in $VENV"
        if ((DEV)); then ok "murmur $v installed (editable: $(tildify "$SRC/daemon"))"; else ok "murmur $v installed"; fi
    fi
}

# ---------------------------------------------------------------------------------------------
# 3. Config files: written only when absent, never overwritten
install_config() {
    section "Config ($(tildify "$APP_CONFIG"))"
    if [[ ! -d $APP_CONFIG ]]; then
        run install -d -m 700 "$APP_CONFIG"
    fi
    local f
    for f in config.toml dictionary.txt; do
        if [[ -e $APP_CONFIG/$f || -L $APP_CONFIG/$f ]]; then
            ok "$f exists, kept as it is"
        else
            run install -m 600 "$SRC/packaging/$f" "$APP_CONFIG/$f"
        fi
    done
}

# ---------------------------------------------------------------------------------------------
# 4. GNOME Shell extension
gsettings_strv() { # gsettings_strv add|remove KEY: add/remove murmur@local in an org.gnome.shell list
    local cur new
    if ((!SETTINGS_READABLE)) || ! cur=$(gsettings get org.gnome.shell "$2" 2>/dev/null); then
        ((DRY_RUN)) || die "can't read org.gnome.shell $2"
        local prep=to
        if [[ $1 == remove ]]; then prep=from; fi
        printf '  %s[dry-run]%s %s %s %s org.gnome.shell %s (current list not readable here)\n' \
            "$C_WARN" "$C_0" "$1" "$UUID" "$prep" "$2"
        return 0
    fi
    new=$(strv_edit "$1" "$UUID" "$cur") || die "can't parse org.gnome.shell $2: $cur"
    if [[ -n $new ]]; then
        run gsettings set org.gnome.shell "$2" "$new"
    elif [[ $1 == add ]]; then
        ok "$UUID is already in org.gnome.shell $2"
    fi
}

install_extension() {
    section "GNOME Shell extension ($(tildify "$EXT_DST"))"
    local parent=${EXT_DST%/*} schemas
    [[ -d $parent ]] || run mkdir -p "$parent"
    if ((DEV)); then
        if [[ -L $EXT_DST && $(readlink -- "$EXT_DST") == "$EXT_SRC" ]]; then
            ok "symlink to $(tildify "$EXT_SRC") (unchanged)"
        else
            if [[ -e $EXT_DST || -L $EXT_DST ]]; then run rm -rf "$EXT_DST"; fi
            run ln -s "$EXT_SRC" "$EXT_DST"
        fi
        schemas=$EXT_SRC/schemas
    else
        # Replace a --dev symlink instead of copying through it into the checkout.
        if [[ -L $EXT_DST ]]; then run rm "$EXT_DST"; fi
        # Dereference symlinks inside the source so the installed copy is self-contained.
        if command -v rsync >/dev/null; then
            run rsync -rLpt --delete --exclude=/schemas/gschemas.compiled "$EXT_SRC/" "$EXT_DST/"
        else
            if [[ -e $EXT_DST ]]; then run rm -rf "$EXT_DST"; fi
            run cp -RL --preserve=mode,timestamps "$EXT_SRC" "$EXT_DST"
        fi
        schemas=$EXT_DST/schemas
    fi
    if [[ -d $EXT_SRC/schemas ]]; then
        run glib-compile-schemas --strict "$schemas"
    else
        warn "the extension has no schemas/ folder: nothing to compile"
    fi
    gsettings_strv add enabled-extensions
    gsettings_strv remove disabled-extensions # it takes precedence over enabled-extensions
}

# ---------------------------------------------------------------------------------------------
# 5. systemd user service + D-Bus activation
systemd_quote() { # quote a path for an ExecStart= line
    local s=$1
    s=${s//\\/\\\\} s=${s//%/%%} s=${s//\$/\$\$} s=${s//\"/\\\"}
    printf '"%s"' "$s"
}

install_service() {
    section "Background service ($UNIT)"
    local py=$VENV/bin/python wd tpl
    [[ $py =~ ^[A-Za-z0-9_./@+,:=-]+$ ]] || py=$(systemd_quote "$py")
    # WorkingDirectory= takes the rest of its line as the path: only % (systemd specifiers) needs
    # escaping (check_requirements made sure it is absolute and on one line).
    [[ $APP_DATA == /* && $APP_DATA != *[[:cntrl:]]* ]] || die "unusable data folder path: $APP_DATA"
    wd=${APP_DATA//%/%%}
    tpl=$(<"$SRC/packaging/$UNIT")
    [[ $tpl == *"@VENV@/bin/python"* ]] || die "packaging/$UNIT has no @VENV@/bin/python placeholder"
    [[ $tpl == *"WorkingDirectory=@APP_DATA@"* ]] || die "packaging/$UNIT has no WorkingDirectory=@APP_DATA@ placeholder"
    tpl=${tpl//"@VENV@/bin/python"/"$py"}
    printf '%s\n' "${tpl//"@APP_DATA@"/"$wd"}" >"$TMP/$UNIT"
    put_file "$TMP/$UNIT" "$UNIT_DST" 644 "packaging/$UNIT with ExecStart=$VENV/bin/python -P -m murmur, WorkingDirectory=$APP_DATA"
    put_file "$SRC/packaging/$BUS_NAME.service" "$DBUS_DST" 644
    if ((CHANGED)); then
        # The session bus may not watch a services folder that didn't exist when it started.
        run --quiet gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
            --method org.freedesktop.DBus.ReloadConfig ||
            warn "couldn't reload the session bus config; D-Bus activation starts working after the next login"
    fi

    run systemctl --user daemon-reload
    local was_active=0 started=1
    if systemctl --user --quiet is-active "$UNIT" 2>/dev/null; then was_active=1; fi
    if ! run systemctl --user enable --now "$UNIT"; then
        started=0
    elif ((was_active)) && ! run systemctl --user restart "$UNIT"; then # load the new code
        started=0
    fi
    if ((DRY_RUN)); then
        return 0
    elif ((started)) && systemctl --user --quiet is-active "$UNIT"; then
        ok "murmurd is running (systemctl --user status murmurd)"
    else
        bad "murmurd didn't start. Its log: journalctl --user -u murmurd -n 50 --no-pager"
    fi
}

# ---------------------------------------------------------------------------------------------
# 6. Hardware: G203 side-button remap (root, so only printed) and the mic wake rule
REMAP_NEEDED=0

g203_event_nodes() {
    local d name
    for d in "$SYSFS_INPUT"/event*; do
        [[ -r $d/device/name ]] || continue
        name=$(<"$d/device/name")
        if [[ $name == "$G203_KBD" ]]; then printf '%s\n' "${d##*/}"; fi
    done
}

check_hardware() {
    section "Side buttons and microphone"
    local nodes=() node props
    mapfile -t nodes < <(g203_event_nodes)
    if ((${#nodes[@]} == 0)); then
        if [[ -f $HWDB_DIR/$HWDB_NAME ]] && cmp -s "$HWDB_SRC" "$HWDB_DIR/$HWDB_NAME"; then
            ok "side-button remap is installed (mouse not connected, so not verified)"
        else
            warn "Logitech G203 LIGHTSYNC not connected: can't check the side-button remap"
            REMAP_NEEDED=1
        fi
    else
        for node in "${nodes[@]}"; do
            props=$(udevadm info -q property -n "/dev/input/$node" 2>/dev/null || true)
            if grep -qx 'KEYBOARD_KEY_70019=f14' <<<"$props" && grep -qx 'KEYBOARD_KEY_70006=f15' <<<"$props" &&
                grep -qx 'KEYBOARD_KEY_700e0=reserved' <<<"$props"; then
                ok "side-button remap active on /dev/input/$node (rear -> F14, front -> F15)"
            elif grep -q '^KEYBOARD_KEY_700' <<<"$props"; then
                warn "a different or outdated key remap is active on /dev/input/$node: install Murmur's (below)"
                REMAP_NEEDED=1
            else
                warn "side-button remap not installed: the G203 side buttons still type Ctrl+V / Ctrl+C directly"
                REMAP_NEEDED=1
            fi
        done
    fi
    if [[ -f $MIC_RULE ]]; then
        ok "mic wake rule $(tildify "$MIC_RULE") (first audio in ~15 ms)"
    else
        note "Optional: the C270 mic wake rule is not installed, so the first word after a pause can be clipped."
        note "See \"Microphone\" in README.md."
    fi
}

# ---------------------------------------------------------------------------------------------
# 7. Next steps
next_steps() {
    local n=1
    section "Next steps"
    if ((REMAP_NEEDED)); then
        printf '  %d. Give the side buttons their own keys (one time; asks for your password):\n' $((n++))
        printf '       sudo install -m 644 %s /etc/udev/hwdb.d/\n' "$(q "$HWDB_SRC")"
        printf '       sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input\n'
        printf '     Until step %d is done the side buttons do nothing (no copy/paste).\n' "$n"
    fi
    printf '  %d. Log out and back in once: GNOME on Wayland loads new or updated extensions only at login.\n' $((n++))
    printf '  %d. Check everything:  %s -m murmur doctor\n' $((n++)) "$(tildify "$VENV/bin/python")"
    printf '\n  Then hold the rear side button for a second, speak, and let go. Quick clicks still paste and copy.\n'
    if ((DRY_RUN)); then
        printf '\n%sDry run: nothing was changed.%s\n' "$C_B" "$C_0"
    fi
}

main() {
    local mode=''
    if ((DEV)); then mode+=' --dev'; fi
    if ((DRY_RUN)); then mode+=' --dry-run'; fi
    printf '%sMurmur installer%s%s\n' "$C_B" "$C_0" "$mode"
    check_requirements
    install_daemon
    install_config
    install_extension
    install_service
    check_hardware
    next_steps
    if ((FAILED)); then
        printf '\n%sFinished with %d problem(s), marked ✗ above.%s\n' "$C_ERR" "$FAILED" "$C_0"
        exit 1
    fi
}

main
