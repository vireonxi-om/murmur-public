#!/usr/bin/env bash
# Murmur uninstaller: reverses install.sh.
#
#   ./uninstall.sh             remove the service, the extension and the virtualenv;
#                              keep your config (~/.config/murmur) and history (~/.local/share/murmur)
#   ./uninstall.sh --purge     also delete config, history, the extension's settings and the mic wake rule
#   ./uninstall.sh --dry-run   print every action without changing anything
#
# Never runs sudo: the commands that remove the Logitech G203 side-button remap are printed for you.
if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi # started as `sh uninstall.sh`
set -Eeuo pipefail

readonly UUID=murmur@local
readonly UNIT=murmurd.service
readonly BUS_NAME=io.murmur.Daemon
readonly SYS_PY=/usr/bin/python3
readonly HWDB_NAME=70-murmur-g203.hwdb
readonly HWDB_DIR=${MURMUR_HWDB_DIR:-/etc/udev/hwdb.d} # overridable for tests only
readonly SETTINGS_PATH=/org/gnome/shell/extensions/murmur/

usage() {
    cat <<'EOF'
Usage: ./uninstall.sh [--purge] [--dry-run]

Removes Murmur for the current user: the murmurd service and its D-Bus activation file,
the murmur@local extension (and its entry in enabled-extensions) and the daemon's virtualenv.

Options:
  --purge      also delete ~/.config/murmur, ~/.local/share/murmur (dictation history),
               the extension's settings, and the mic wake rule
               ~/.config/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf
  --dry-run    print every action without changing anything
  -h, --help   show this help

Never runs sudo; prints the commands that remove the side-button remap.
EOF
}

DRY_RUN=0
PURGE=0
for arg in "$@"; do
    case $arg in
        --dry-run | -n) DRY_RUN=1 ;;
        --purge) PURGE=1 ;;
        -h | --help) usage; exit 0 ;;
        *) printf 'uninstall.sh: unknown option: %s\n\n' "$arg" >&2; usage >&2; exit 64 ;;
    esac
done

[[ -n ${HOME:-} && -d $HOME ]] || { echo "uninstall.sh: HOME is not set" >&2; exit 1; }
SRC=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}
APP_DATA=$DATA_HOME/murmur
VENV=$APP_DATA/venv
APP_CONFIG=$CONFIG_HOME/murmur
EXT_DST=$DATA_HOME/gnome-shell/extensions/$UUID
UNIT_DST=$CONFIG_HOME/systemd/user/$UNIT
DBUS_DST=$DATA_HOME/dbus-1/services/$BUS_NAME.service
MIC_RULE=$CONFIG_HOME/wireplumber/wireplumber.conf.d/51-murmur-mic-no-suspend.conf

# ---------------------------------------------------------------------------------------------
# Output helpers (same conventions as install.sh)
if [[ -t 1 && -z ${NO_COLOR:-} ]]; then
    C_B=$'\e[1m' C_DIM=$'\e[2m' C_OK=$'\e[32m' C_WARN=$'\e[33m' C_ERR=$'\e[31m' C_0=$'\e[0m'
else
    C_B='' C_DIM='' C_OK='' C_WARN='' C_ERR='' C_0=''
fi
FAILED=0
SETTINGS_READABLE=1 # 0 = gsettings would read a different database than it writes (see check_session_env)

section() { printf '\n%s%s%s\n' "$C_B" "$*" "$C_0"; }
ok() { printf '  %s✓%s %s\n' "$C_OK" "$C_0" "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '  %s!%s %s\n' "$C_WARN" "$C_0" "$*"; }
bad() { printf '  %s✗%s %s\n' "$C_ERR" "$C_0" "$*"; FAILED=$((FAILED + 1)); }
die() { printf '%suninstall.sh:%s %s\n' "$C_ERR" "$C_0" "$*" >&2; exit 1; }
tildify() { if [[ $1 == "$HOME"/* ]]; then printf '~%s' "${1#"$HOME"}"; else printf '%s' "$1"; fi; }

on_error() {
    ((BASH_SUBSHELL == 0)) || return 0
    printf '\n%suninstall.sh: failed at line %s.%s Fix the problem above, then run ./uninstall.sh again (that is always safe).\n' \
        "$C_ERR" "$1" "$C_0" >&2
}
trap 'on_error $LINENO' ERR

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

# strv_remove ITEM GVARIANT_TEXT: print the list without ITEM, in `gsettings get` format,
# or nothing if ITEM isn't in it. Every other entry keeps its place.
# -I (isolated): never import a module from the current directory, ignore PYTHON* variables.
strv_remove() {
    "$SYS_PY" -I - "$@" <<'PY'
import sys
from gi.repository import GLib

item, text = sys.argv[1:3]
items = GLib.Variant.parse(GLib.VariantType.new("as"), text, None, None).unpack()
edited = [x for x in items if x != item]
if edited != items:
    print(GLib.Variant("as", edited).print_(True))
PY
}

# ---------------------------------------------------------------------------------------------
# gsettings reads the dconf database file under $XDG_CONFIG_HOME but writes through the session's
# dconf service: with a foreign HOME or XDG_CONFIG_HOME, a list read here and written back could
# replace the user's real extension list. MURMUR_ALLOW_FOREIGN_HOME=1 is for stubbed tests only.
check_session_env() {
    local login_home
    login_home=$(getent passwd "$(id -u)" | cut -d: -f6) || login_home=''
    if [[ -n $login_home && $(realpath -m -- "$HOME") != "$(realpath -m -- "$login_home")" ]]; then
        if ((DRY_RUN)) || [[ ${MURMUR_ALLOW_FOREIGN_HOME:-} == 1 ]]; then
            warn "HOME is $HOME, not your login home $login_home (fine for a dry run or a stubbed test)"
        else
            die "HOME is $HOME, not your login home $login_home. uninstall.sh changes your desktop session, so run it there with your real HOME (or use --dry-run)."
        fi
    fi
    if [[ ${GSETTINGS_BACKEND:-dconf} == dconf && ! -f $CONFIG_HOME/dconf/user ]]; then
        ((DRY_RUN)) || die "no GNOME settings database at $(tildify "$CONFIG_HOME")/dconf/user: run uninstall.sh in your desktop session, with your usual XDG_CONFIG_HOME (or use --dry-run)."
        warn "no GNOME settings database at $(tildify "$CONFIG_HOME")/dconf/user: can't read your extension list here"
        SETTINGS_READABLE=0
    fi
}

remove_extension() {
    section "GNOME Shell extension ($UUID)"
    local key cur new
    if ! command -v gsettings >/dev/null; then
        warn "gsettings not found: can't remove $UUID from org.gnome.shell enabled-extensions"
    else
        for key in enabled-extensions disabled-extensions; do
            if ((!SETTINGS_READABLE)); then
                printf '  %s[dry-run]%s remove %s from org.gnome.shell %s (current list not readable here)\n' \
                    "$C_WARN" "$C_0" "$UUID" "$key"
                continue
            fi
            if ! cur=$(gsettings get org.gnome.shell "$key" 2>/dev/null); then
                warn "can't read org.gnome.shell $key"
                continue
            fi
            new=$(strv_remove "$UUID" "$cur") || die "can't parse org.gnome.shell $key: $cur"
            if [[ -n $new ]]; then
                run gsettings set org.gnome.shell "$key" "$new" # GNOME disables it right away
            elif [[ $key == enabled-extensions ]]; then
                ok "$UUID is not in org.gnome.shell enabled-extensions"
            fi
        done
    fi
    if [[ -L $EXT_DST ]]; then
        run rm "$EXT_DST" # a --dev symlink: remove the link, never the checkout it points to
    elif [[ -e $EXT_DST ]]; then
        run rm -rf "$EXT_DST"
    else
        ok "$(tildify "$EXT_DST") is not installed"
    fi
}

remove_service() {
    section "Background service ($UNIT)"
    if ! command -v systemctl >/dev/null; then
        warn "systemctl not found: skipping the service"
    elif [[ -f $UNIT_DST ]]; then
        run systemctl --user disable --now "$UNIT" || bad "couldn't stop $UNIT (continuing)"
    elif systemctl --user --quiet is-active "$UNIT" 2>/dev/null; then
        run systemctl --user stop "$UNIT" || bad "couldn't stop $UNIT (continuing)"
    fi
    local f removed=0 dbus_removed=0
    for f in "$UNIT_DST" "$DBUS_DST"; do
        if [[ -e $f || -L $f ]]; then
            run rm -f "$f"
            removed=1
            if [[ $f == "$DBUS_DST" ]]; then dbus_removed=1; fi
        fi
    done
    if [[ -d $UNIT_DST.d && ! -L $UNIT_DST.d ]]; then
        run rm -rf "$UNIT_DST.d" # drop-ins you added, e.g. Environment=MURMUR_DEBUG=1
        removed=1
    fi
    local wants=${UNIT_DST%/*}/graphical-session.target.wants/$UNIT
    if [[ -L $wants ]]; then # left behind when the unit file was deleted by hand
        run rm -f "$wants"
        removed=1
    fi
    if ((removed)) && command -v systemctl >/dev/null; then
        run systemctl --user daemon-reload || bad "systemctl --user daemon-reload failed"
        run --quiet systemctl --user reset-failed "$UNIT" 2>/dev/null || true
    fi
    if ((dbus_removed)); then
        run --quiet gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
            --method org.freedesktop.DBus.ReloadConfig || true
    fi
    if ((!removed)); then ok "no unit or D-Bus activation file installed"; fi
}

remove_files() {
    section "Files"
    if [[ -e $VENV ]]; then
        run rm -rf "$VENV"
    else
        ok "virtualenv $(tildify "$VENV") is not there"
    fi
    if ((PURGE)); then
        if [[ -e $APP_DATA ]]; then run rm -rf "$APP_DATA"; fi
        if [[ -e $APP_CONFIG ]]; then run rm -rf "$APP_CONFIG"; fi
        if command -v dconf >/dev/null; then
            run dconf reset -f "$SETTINGS_PATH" || warn "couldn't reset the extension's settings ($SETTINGS_PATH)"
        fi
        ok "deleted config, history and the extension's settings"
    else
        # Leave the data folder only if something (history) is in it.
        if [[ -d $APP_DATA && ! -L $APP_DATA ]] && [[ -z $(find "$APP_DATA" -mindepth 1 -maxdepth 1 ! -path "$VENV" -print -quit) ]]; then
            run rmdir "$APP_DATA"
        fi
        if [[ -e $APP_CONFIG ]]; then ok "kept your config: $(tildify "$APP_CONFIG")"; fi
        if [[ -e $APP_DATA ]]; then ok "kept your dictation history: $(tildify "$APP_DATA")"; fi
        if [[ -e $APP_CONFIG || -e $APP_DATA ]]; then note "Delete them too with: ./uninstall.sh --purge"; fi
    fi
}

mic_rule() {
    section "Microphone wake rule"
    if [[ ! -f $MIC_RULE ]]; then
        ok "$(tildify "$MIC_RULE") is not installed"
    elif ((PURGE)); then
        run rm -f "$MIC_RULE"
        run systemctl --user restart wireplumber || warn "couldn't restart WirePlumber: log out and back in to apply"
        note "Audio may glitch for a moment while WirePlumber restarts."
    else
        ok "kept $(tildify "$MIC_RULE")"
        note "It keeps the C270 webcam mic awake so recordings start instantly. To remove it:"
        note "  rm $(q "$MIC_RULE") && systemctl --user restart wireplumber"
        note "(or run ./uninstall.sh --purge)"
    fi
}

remap_steps() {
    section "Side-button remap"
    if [[ -f $HWDB_DIR/$HWDB_NAME ]]; then
        printf '  The G203 remap is still installed, so the side buttons now send F14/F15, which nothing\n'
        printf "  uses any more. Remove it to get the mouse's own copy/paste back (asks for your password):\n"
        printf '       sudo rm %s\n' "$(q "$HWDB_DIR/$HWDB_NAME")"
        printf '       sudo systemd-hwdb update && sudo udevadm trigger --action=change --subsystem-match=input\n'
    else
        ok "no side-button remap installed ($HWDB_DIR/$HWDB_NAME)"
    fi
}

main() {
    local mode=''
    if ((PURGE)); then mode+=' --purge'; fi
    if ((DRY_RUN)); then mode+=' --dry-run'; fi
    printf '%sMurmur uninstaller%s%s\n' "$C_B" "$C_0" "$mode"
    ((EUID != 0)) || die "run uninstall.sh as your normal user, not with sudo."
    [[ -x $SYS_PY ]] || die "$SYS_PY not found"
    check_session_env
    # Disable the extension first (releases the side-button grabs), then stop the daemon.
    remove_extension
    remove_service
    remove_files
    mic_rule
    remap_steps
    if ((DRY_RUN)); then
        printf '\n%sDry run: nothing was changed.%s\n' "$C_B" "$C_0"
    elif ((FAILED)); then
        printf '\n%sFinished with %d problem(s), marked ✗ above.%s\n' "$C_ERR" "$FAILED" "$C_0"
        exit 1
    else
        printf '\n%sMurmur is uninstalled.%s Reinstall any time with %s/install.sh\n' "$C_B" "$C_0" "$(tildify "$SRC")"
    fi
}

main
