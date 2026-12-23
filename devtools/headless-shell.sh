#!/usr/bin/env bash
# headless-shell.sh - run an ISOLATED headless GNOME Shell (Wayland, virtual monitor)
# with only the extension(s) under test enabled. Never touches the live session:
#   * private session bus (dbus-run-session), private XDG_RUNTIME_DIR / CONFIG / DATA / CACHE / STATE
#   * GSETTINGS_BACKEND=keyfile with a pre-written keyfile (only our extensions enabled)
#   * XDG_SESSION_ID set to a bogus id so the test shell cannot bind the real logind session
#     (otherwise ScreenShield would call SetLockedHint() on the real session)
#   * gvfs/FUSE, volume monitors, AT-SPI and portals disabled for shell + clients; the private
#     bus only auto-activates services from an explicit allowlist (default none)
#   * every process we start carries MURMUR_HX_TAG=<unique>; cleanup kills ONLY processes with
#     that tag (plus PIDs we recorded). Never pkill/killall by name.
#
# Usage:
#   headless-shell.sh --ext PATH [--ext PATH ...] --out DIR --timeout SECONDS
#       [--client "CMD"]...          launch Wayland client(s) into the nested compositor
#       [--env K=V]...               extra env for shell AND clients
#       [--setting "SCHEMA.PATH key=GVARIANT"]...   extra keyfile settings
#                                    e.g. --setting "org.gnome.desktop.interface color-scheme='prefer-dark'"
#       [--mode user] [--size 1600x900[@60]] [--wait-file NAME] [--done-file DONE]
#       [--mirror-look] [--animations] [--x11] [--link] [--keep-tmp] [--shell-arg ARG]...
#       [--allow-service DBUS_NAME]...  D-Bus services the private bus may auto-activate
#                                    (default: NONE - no portals, keyring, gvfs, evolution...)
#
#   --out DIR         results dir; exported to extensions/clients as MURMUR_TEST_OUT.
#                     Harness writes DIR/shell.log, DIR/client-N.log, DIR/harness.json.
#   --timeout S       hard wall-clock limit for the whole run (startup + test).
#   --done-file NAME  the run ends early as soon as DIR/NAME exists (default: DONE).
#   --wait-file NAME  wait for DIR/NAME (written by your extension) before starting clients.
#   --mirror-look     copy (read-only) the real session's look into the isolated keyfile:
#                     interface fonts/colour scheme/clock/icons/wallpaper + the User Themes theme.
#   --mirror-ext UUID also load one of the user's installed extensions (copied) together with
#                     its current dconf settings (read with `dconf dump`, never written back).
#                     Opt-in: third-party code then runs inside the isolated test shell.
#   --link            symlink extension dirs instead of copying (live edits; schemas must be
#                     compiled already).
#   --keep-tmp        keep the temp dir (keyfile, runtime dir) for inspection.
#   Private bus: generated config with an EMPTY activation allowlist, so nothing (portals,
#   document-portal FUSE mount, gnome-keyring, evolution, ...) is auto-started unless allowed.
#   dbus-daemon + inner-script messages go to DIR/session.log.
#
# Exit code: 0 if the run ended via the done-file, 2 on timeout, 3 if the shell died/failed.
set -uo pipefail

SELF=$(readlink -f "${BASH_SOURCE[0]}")
log() { printf '[headless-shell %s] %s\n' "$(date +%H:%M:%S.%3N)" "$*" >&2; }
die() { log "ERROR: $*"; exit 64; }
now_ns() { date +%s%N; }

# --------------------------------------------------------------------------------------
# inner mode: runs INSIDE dbus-run-session (private session bus). Config comes via HX_* env.
# --------------------------------------------------------------------------------------
inner_main() {
    local slog="$HX_OUT/shell.log" reason="" rc=0
    local -a args=(--headless --virtual-monitor "$HX_SIZE" --wayland-display "$HX_WL" "--mode=$HX_MODE")
    [[ ${HX_X11:-0} == 1 ]] || args+=(--no-x11)
    if [[ -s "$HX_TMP/shell-args" ]]; then
        local -a extra; mapfile -t extra < "$HX_TMP/shell-args"; args+=("${extra[@]}")
    fi
    printf 'private_bus=%s\n' "$DBUS_SESSION_BUS_ADDRESS" > "$HX_TMP/inner.info"
    printf '%s\n' "gnome-shell ${args[*]}" >> "$HX_TMP/inner.info"
    gnome-shell "${args[@]}" >>"$slog" 2>&1 &
    local shell_pid=$!
    echo "$shell_pid" > "$HX_TMP/shell.pid"
    echo "$(now_ns)" > "$HX_TMP/t-shell-start"

    # --- readiness: wayland socket + org.gnome.Shell on the private bus, then startup-complete
    local compositor_ready=0 startup_complete=0
    while :; do
        if ! kill -0 "$shell_pid" 2>/dev/null; then
            wait "$shell_pid"; rc=$?
            echo "shell-died-during-startup exit=$rc" > "$HX_TMP/end-reason"; return 3
        fi
        if [[ $compositor_ready == 0 && -S "$XDG_RUNTIME_DIR/$HX_WL" ]] &&
           gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
                --method org.freedesktop.DBus.NameHasOwner org.gnome.Shell 2>/dev/null | grep -q true; then
            compositor_ready=1; echo "$(now_ns)" > "$HX_TMP/t-compositor-ready"
        fi
        if [[ $compositor_ready == 1 ]] && grep -q "GNOME Shell started at" "$slog" 2>/dev/null; then
            startup_complete=1; echo "$(now_ns)" > "$HX_TMP/t-startup-complete"; break
        fi
        if (( $(now_ns) > HX_DEADLINE_NS )); then
            echo "timeout-during-startup compositor_ready=$compositor_ready" > "$HX_TMP/end-reason"
            break
        fi
        sleep 0.05
    done

    if [[ $startup_complete == 1 ]]; then
        if [[ -n ${HX_WAIT_FILE:-} ]]; then
            while [[ ! -e "$HX_OUT/$HX_WAIT_FILE" ]] && kill -0 "$shell_pid" 2>/dev/null &&
                  (( $(now_ns) < HX_DEADLINE_NS )); do sleep 0.05; done
            [[ -e "$HX_OUT/$HX_WAIT_FILE" ]] && echo "$(now_ns)" > "$HX_TMP/t-wait-file"
        fi
        # --- clients
        local i=0 cmd
        if [[ -s "$HX_TMP/clients" ]]; then
            while IFS= read -r -d '' cmd; do
                i=$((i + 1))
                (
                    export WAYLAND_DISPLAY="$HX_WL" GDK_BACKEND=wayland QT_QPA_PLATFORM=wayland \
                           SDL_VIDEODRIVER=wayland CLUTTER_BACKEND=wayland MURMUR_CLIENT_INDEX="$i"
                    export GDK_DEBUG="${GDK_DEBUG:-no-portals}" ADW_DISABLE_PORTAL=1
                    exec bash -c "$cmd"
                ) >"$HX_OUT/client-$i.log" 2>&1 &
                echo "$!" >> "$HX_TMP/client.pids"
                log "client $i started (pid $!): $cmd"
            done < "$HX_TMP/clients"
        fi
        # --- run until done-file / shell exit / deadline
        while :; do
            if [[ -e "$HX_OUT/$HX_DONE_FILE" ]]; then reason="done"; break; fi
            if ! kill -0 "$shell_pid" 2>/dev/null; then reason="shell-exited"; break; fi
            if (( $(now_ns) > HX_DEADLINE_NS )); then reason="timeout"; break; fi
            sleep 0.1
        done
        echo "$reason" > "$HX_TMP/end-reason"
    fi

    # --- teardown: clients first, then the shell (SIGTERM = clean mutter shutdown)
    local p
    if [[ -s "$HX_TMP/client.pids" ]]; then
        while read -r p; do kill -TERM "$p" 2>/dev/null; done < "$HX_TMP/client.pids"
    fi
    if kill -0 "$shell_pid" 2>/dev/null; then
        kill -TERM "$shell_pid" 2>/dev/null
        for _ in $(seq 50); do kill -0 "$shell_pid" 2>/dev/null || break; sleep 0.1; done
        if kill -0 "$shell_pid" 2>/dev/null; then
            log "shell did not exit on SIGTERM, sending SIGKILL"; kill -KILL "$shell_pid" 2>/dev/null
        fi
    fi
    wait "$shell_pid" 2>/dev/null; rc=$?
    echo "shell_exit=$rc" >> "$HX_TMP/inner.info"
    case "$reason" in
        done) return 0 ;;
        timeout|"") return 2 ;;
        *) return 3 ;;
    esac
}

if [[ ${1:-} == "--__inner" ]]; then
    inner_main
    exit $?
fi

# --------------------------------------------------------------------------------------
# outer mode
# --------------------------------------------------------------------------------------
EXTS=(); OUT=""; TIMEOUT=""; CLIENTS=(); ENVS=(); SETTINGS=(); SHELL_ARGS=(); SERVICES=(); MIRROR_EXTS=()
MODE=user; SIZE=1600x900; WAIT_FILE=""; DONE_FILE=DONE; MIRROR=0; ANIM=0; X11=0; LINK=0; KEEP=0
while (($#)); do
    case "$1" in
        --ext) EXTS+=("$2"); shift 2 ;;
        --out) OUT="$2"; shift 2 ;;
        --timeout) TIMEOUT="$2"; shift 2 ;;
        --client) CLIENTS+=("$2"); shift 2 ;;
        --env) ENVS+=("$2"); shift 2 ;;
        --setting) SETTINGS+=("$2"); shift 2 ;;
        --mode) MODE="$2"; shift 2 ;;
        --size) SIZE="$2"; shift 2 ;;
        --wait-file) WAIT_FILE="$2"; shift 2 ;;
        --done-file) DONE_FILE="$2"; shift 2 ;;
        --shell-arg) SHELL_ARGS+=("$2"); shift 2 ;;
        --allow-service) SERVICES+=("$2"); shift 2 ;;
        --mirror-look) MIRROR=1; shift ;;
        --mirror-ext) MIRROR_EXTS+=("$2"); shift 2 ;;
        --animations) ANIM=1; shift ;;
        --x11) X11=1; shift ;;
        --link) LINK=1; shift ;;
        --keep-tmp) KEEP=1; shift ;;
        -h|--help) sed -n '2,46p' "$SELF"; exit 0 ;;
        *) die "unknown argument: $1 (see --help)" ;;
    esac
done
[[ -n $OUT ]] || die "--out DIR is required"
[[ $TIMEOUT =~ ^[0-9]+$ ]] || die "--timeout SECONDS is required (integer)"
command -v gnome-shell >/dev/null || die "gnome-shell not found"
command -v dbus-run-session >/dev/null || die "dbus-run-session not found"
command -v jq >/dev/null || die "jq not found"

mkdir -p "$OUT" || die "cannot create $OUT"
OUT=$(readlink -f "$OUT")
rm -f "$OUT/$DONE_FILE" "$OUT/harness.json"
[[ -n $WAIT_FILE ]] && rm -f "$OUT/$WAIT_FILE"
: > "$OUT/shell.log"; : > "$OUT/session.log"

MYUID=$(id -u)
TMP=$(mktemp -d /tmp/murmur-hx.XXXXXX) || die "mktemp failed"
SUFFIX=${TMP##*.}
TAG="murmur-hx-${SUFFIX}-$$-$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
WL="murmur-hx-${SUFFIX}"
mkdir -p "$TMP"/{config/glib-2.0/settings,data/gnome-shell/extensions,cache,state,run,dbus-services}
chmod 700 "$TMP/run"
START_NS=$(now_ns)

# ---- snapshot foreign gnome-shell processes (the real session + other agents' shells)
proc_start() { local s; s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1; s=${s##*) }; set -- $s; echo "${20}"; }
FOREIGN=()
for pid in $(pgrep -u "$MYUID" -x gnome-shell 2>/dev/null); do
    FOREIGN+=("$pid:$(proc_start "$pid"):$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | cut -c1-160)")
done
REAL_SHELL=""
for f in "${FOREIGN[@]}"; do [[ $f == *--headless* ]] || { REAL_SHELL=${f%%:*}; break; }; done
is_foreign() { local f; for f in "${FOREIGN[@]}"; do [[ ${f%%:*} == "$1" ]] && return 0; done; return 1; }
log "tmp=$TMP wayland=$WL tag=$TAG real_shell_pid=${REAL_SHELL:-none} foreign_shells=${#FOREIGN[@]}"

# ---- keyfile (GSETTINGS_BACKEND=keyfile): "group<TAB>key<TAB>value", later entries win
KF_ENTRIES="$TMP/keyfile.entries"; : > "$KF_ENTRIES"
kf_set() { printf '%s\t%s\t%s\n' "${1//./\/}" "$2" "$3" >> "$KF_ENTRIES"; }

# ---- mirror the real session look (READ-ONLY gsettings reads, before env is isolated)
MIRROR_INFO=()
if [[ $MIRROR == 1 ]]; then
    for key in color-scheme accent-color font-name document-font-name monospace-font-name \
               text-scaling-factor clock-format clock-show-weekday clock-show-date clock-show-seconds \
               icon-theme cursor-theme cursor-size show-battery-percentage gtk-theme; do
        v=$(gsettings get org.gnome.desktop.interface "$key" 2>/dev/null) || continue
        v=${v#uint32 }; v=${v#int32 }
        kf_set org.gnome.desktop.interface "$key" "$v"; MIRROR_INFO+=("org.gnome.desktop.interface.$key=$v")
    done
    if v=$(gsettings get org.gnome.desktop.wm.preferences button-layout 2>/dev/null); then
        kf_set org.gnome.desktop.wm.preferences button-layout "$v"
    fi
    for key in picture-uri picture-uri-dark picture-options primary-color secondary-color color-shading-type; do
        v=$(gsettings get org.gnome.desktop.background "$key" 2>/dev/null) || continue
        kf_set org.gnome.desktop.background "$key" "$v"; MIRROR_INFO+=("org.gnome.desktop.background.$key=$v")
    done
    UT_UUID=user-theme@gnome-shell-extensions.gcampax.github.com
    if gsettings get org.gnome.shell enabled-extensions 2>/dev/null | grep -q "$UT_UUID"; then
        for d in "$HOME/.local/share/gnome-shell/extensions/$UT_UUID" "/usr/share/gnome-shell/extensions/$UT_UUID"; do
            if [[ -d $d ]]; then
                EXTS+=("$d")
                theme=$(dconf read /org/gnome/shell/extensions/user-theme/name 2>/dev/null)
                [[ -n $theme ]] && kf_set org.gnome.shell.extensions.user-theme name "$theme"
                MIRROR_INFO+=("user-theme=$theme ($d)")
                break
            fi
        done
    fi
    # user-installed icons/fonts/themes live under the (now isolated) XDG_DATA_HOME: link read-only
    for sub in icons fonts themes; do
        [[ -d "$HOME/.local/share/$sub" ]] && ln -s "$HOME/.local/share/$sub" "$TMP/data/$sub" &&
            MIRROR_INFO+=("linked ~/.local/share/$sub")
    done
fi

# ---- --mirror-ext: user's extension + its dconf settings (READ-ONLY dconf dump)
for uuid in "${MIRROR_EXTS[@]}"; do
    d="$HOME/.local/share/gnome-shell/extensions/$uuid"
    [[ -d $d ]] || d="/usr/share/gnome-shell/extensions/$uuid"
    [[ -f $d/metadata.json ]] || die "--mirror-ext: $uuid not installed"
    EXTS+=("$d")
    schema=$(jq -r '."settings-schema" // empty' "$d/metadata.json")
    if [[ -n $schema ]]; then
        spath=$(python3 -I - "$d/schemas" "$schema" <<'PYX'
import glob, sys, xml.etree.ElementTree as ET
for f in glob.glob(sys.argv[1] + '/*.gschema.xml'):
    for s in ET.parse(f).getroot().iter('schema'):
        if s.get('id') == sys.argv[2] and s.get('path'):
            print(s.get('path')); sys.exit(0)
print('/' + sys.argv[2].replace('.', '/') + '/')
PYX
)
        base=${spath#/}; base=${base%/}
        n=0
        while IFS= read -r line; do
            if [[ $line =~ ^\[(.*)\]$ ]]; then
                sub=${BASH_REMATCH[1]}; [[ $sub == / ]] && grp=$base || grp="$base/${sub%/}"
            elif [[ $line == *=* ]]; then
                printf '%s\t%s\t%s\n' "$grp" "${line%%=*}" "${line#*=}" >> "$KF_ENTRIES"; n=$((n + 1))
            fi
        done < <(dconf dump "$spath" 2>/dev/null)
        MIRROR_INFO+=("mirror-ext $uuid: $n keys from dconf $spath")
    fi
done

# ---- install extensions under test
UUIDS=()
for src in "${EXTS[@]}"; do
    src=$(readlink -f "$src")
    [[ -f "$src/metadata.json" ]] || die "no metadata.json in $src"
    uuid=$(jq -r .uuid "$src/metadata.json")
    [[ -n $uuid && $uuid != null ]] || die "no uuid in $src/metadata.json"
    dst="$TMP/data/gnome-shell/extensions/$uuid"
    if [[ $LINK == 1 ]]; then
        ln -s "$src" "$dst"
    else
        cp -a "$src" "$dst"
        if compgen -G "$dst/schemas/*.gschema.xml" >/dev/null; then
            glib-compile-schemas "$dst/schemas" || die "glib-compile-schemas failed for $uuid"
        fi
    fi
    UUIDS+=("$uuid")
    log "extension $uuid <- $src ($([[ $LINK == 1 ]] && echo symlink || echo copy))"
done
enabled=$(printf "'%s', " "${UUIDS[@]}"); enabled="[${enabled%, }]"
[[ ${#UUIDS[@]} -eq 0 ]] && enabled="@as []"

kf_set org.gnome.shell enabled-extensions "$enabled"
kf_set org.gnome.shell disable-user-extensions false
kf_set org.gnome.shell disable-extension-version-validation false
kf_set org.gnome.shell welcome-dialog-last-shown-version "'999.0'"
kf_set org.gnome.shell start-in-overview false
kf_set org.gnome.shell development-tools true
kf_set org.gnome.desktop.session idle-delay 0
kf_set org.gnome.desktop.screensaver lock-enabled false
kf_set org.gnome.desktop.screensaver idle-activation-enabled false
kf_set org.gnome.desktop.screensaver ubuntu-lock-on-suspend false
kf_set org.gnome.desktop.input-sources sources "[('xkb', 'us')]"
kf_set org.gnome.desktop.notifications show-banners true
[[ $ANIM == 1 ]] || kf_set org.gnome.desktop.interface enable-animations false
for s in "${SETTINGS[@]}"; do
    grp=${s%% *}; rest=${s#* }; key=${rest%%=*}; val=${rest#*=}
    [[ $grp != "$s" && $key != "$rest" ]] || die "bad --setting '$s' (want 'schema.path key=value')"
    kf_set "$grp" "$key" "$val"
done
awk -F'\t' '
    { k = $1 SUBSEP $2; if (!(k in val)) { ord[++n] = k; grp[k] = $1; key[k] = $2 }
      val[k] = $3; if (!($1 in seen)) { seen[$1] = 1; gord[++gn] = $1 } }
    END { for (g = 1; g <= gn; g++) { printf "[%s]\n", gord[g];
            for (i = 1; i <= n; i++) if (grp[ord[i]] == gord[g]) printf "%s=%s\n", key[ord[i]], val[ord[i]];
            printf "\n" } }' "$KF_ENTRIES" > "$TMP/config/glib-2.0/settings/keyfile"
cp "$TMP/config/glib-2.0/settings/keyfile" "$OUT/keyfile.used"

# ---- private session bus config: socket in the private runtime dir, activation allowlist only
for svc in "${SERVICES[@]}"; do
    found=""
    IFS=: read -ra _dd <<< "${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
    for d in "${_dd[@]}" /usr/share; do
        if [[ -f "$d/dbus-1/services/$svc.service" ]]; then
            cp "$d/dbus-1/services/$svc.service" "$TMP/dbus-services/"; found=1; break
        fi
    done
    [[ -n $found ]] || die "--allow-service: no $svc.service found in XDG_DATA_DIRS"
done
cat > "$TMP/dbus.conf" <<EOF
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <keep_umask/>
  <listen>unix:path=$TMP/run/bus</listen>
  <auth>EXTERNAL</auth>
  <servicedir>$TMP/dbus-services</servicedir>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
  <limit name="service_start_timeout">30000</limit>
</busconfig>
EOF

# ---- files for the inner script
printf '%s\n' "${SHELL_ARGS[@]}" > "$TMP/shell-args"; [[ ${#SHELL_ARGS[@]} -eq 0 ]] && : > "$TMP/shell-args"
: > "$TMP/clients"; for c in "${CLIENTS[@]}"; do printf '%s\0' "$c" >> "$TMP/clients"; done

# ---- isolated environment (exported; inherited by dbus-run-session, the shell and clients)
unset WAYLAND_DISPLAY WAYLAND_SOCKET DISPLAY XAUTHORITY GNOME_SETUP_DISPLAY DBUS_SESSION_BUS_ADDRESS \
      XDG_SEAT XDG_VTNR XDG_SESSION_CLASS GTK_MODULES SESSION_MANAGER GIO_LAUNCHED_DESKTOP_FILE \
      GIO_LAUNCHED_DESKTOP_FILE_PID XDG_ACTIVATION_TOKEN DESKTOP_STARTUP_ID INVOCATION_ID \
      JOURNAL_STREAM MANAGERPID SYSTEMD_EXEC_PID GNOME_DESKTOP_SESSION_ID IBUS_ADDRESS \
      GNOME_KEYRING_CONTROL SSH_AUTH_SOCK
export MURMUR_HX_TAG="$TAG" MURMUR_TEST_OUT="$OUT" MURMUR_HX_WAYLAND_DISPLAY="$WL"
export XDG_CONFIG_HOME="$TMP/config" XDG_DATA_HOME="$TMP/data" XDG_CACHE_HOME="$TMP/cache" \
       XDG_STATE_HOME="$TMP/state" XDG_RUNTIME_DIR="$TMP/run"
export GSETTINGS_BACKEND=keyfile
export XDG_SESSION_ID="murmur-hx-isolated-nosession" XDG_SESSION_TYPE=wayland
if [[ $MODE == ubuntu ]]; then
    export XDG_CURRENT_DESKTOP=ubuntu:GNOME XDG_SESSION_DESKTOP=ubuntu DESKTOP_SESSION=ubuntu
else
    export XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_DESKTOP=gnome DESKTOP_SESSION=gnome
fi
export GIO_USE_VFS=local GVFS_DISABLE_FUSE=1 GIO_USE_VOLUME_MONITOR=unix
export NO_AT_BRIDGE=1 GTK_A11Y=none GNOME_ACCESSIBILITY=0
for e in "${ENVS[@]}"; do [[ $e == *=* ]] || die "bad --env '$e'"; export "${e?}"; done
export HX_OUT="$OUT" HX_TMP="$TMP" HX_WL="$WL" HX_MODE="$MODE" HX_SIZE="$SIZE" HX_X11="$X11" \
       HX_WAIT_FILE="$WAIT_FILE" HX_DONE_FILE="$DONE_FILE" HX_DEADLINE_NS=$((START_NS + TIMEOUT * 1000000000))

# ---- cleanup: only processes carrying our tag or recorded by us; never foreign shells
SESSION_PID=""; CLEANED=0
sweep_tagged() {
    local sig=$1 d pid cmd n=0
    for d in /proc/[0-9]*; do
        pid=${d#/proc/}
        [[ $pid == "$$" || $pid == "$BASHPID" ]] && continue
        [[ -O $d ]] || continue
        grep -qzx "MURMUR_HX_TAG=$TAG" "$d/environ" 2>/dev/null || continue
        if is_foreign "$pid"; then log "REFUSING to signal foreign shell pid $pid"; continue; fi
        cmd=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null | cut -c1-140)
        if kill "-$sig" "$pid" 2>/dev/null; then
            n=$((n + 1))
            printf '%s %s %s\n' "$sig" "$pid" "$cmd" >> "$TMP/swept"
        fi
    done
    echo "$n"
}
unmount_under_tmp() {   # e.g. a document-portal FUSE mount if xdg-desktop-portal was allowed
    local mp
    while read -r mp; do
        [[ -n $mp ]] || continue
        log "unmounting leftover mount $mp"
        fusermount3 -u -z "$mp" 2>/dev/null || fusermount -u -z "$mp" 2>/dev/null || log "WARNING: could not unmount $mp"
    done < <(awk -v t="$TMP" '{ m = $5; gsub(/\\040/, " ", m); if (m == t || index(m, t "/") == 1) print m }' /proc/self/mountinfo | sort -r)
}
cleanup() {
    [[ $CLEANED == 1 ]] && return; CLEANED=1
    local end_ns n1 n2 f pid st now_st verdict foreign_json="[]" swept_json="[]"
    if [[ -n $SESSION_PID ]] && kill -0 "$SESSION_PID" 2>/dev/null; then
        kill -TERM "$SESSION_PID" 2>/dev/null
        for _ in $(seq 30); do kill -0 "$SESSION_PID" 2>/dev/null || break; sleep 0.1; done
    fi
    n1=$(sweep_tagged TERM)
    [[ $n1 -gt 0 ]] && sleep 1.5
    n2=$(sweep_tagged KILL)
    end_ns=$(now_ns)
    # verify foreign shells untouched
    for f in "${FOREIGN[@]}"; do
        pid=${f%%:*}; st=${f#*:}; st=${st%%:*}; now_st=$(proc_start "$pid" || echo gone)
        [[ $now_st == "$st" ]] && verdict=untouched || verdict="CHANGED(now=$now_st)"
        foreign_json=$(jq -c --arg pid "$pid" --arg st "$st" --arg cmd "${f#*:*:}" --arg v "$verdict" \
            '. + [{pid: ($pid|tonumber), starttime: $st, cmd: $cmd, verdict: $v}]' <<< "$foreign_json")
    done
    [[ -s "$TMP/swept" ]] && swept_json=$(jq -R -s -c 'split("\n") | map(select(length > 0))' < "$TMP/swept")
    t() { [[ -s "$TMP/$1" ]] && echo $(( ($(cat "$TMP/$1") - START_NS) / 1000000 )) || echo null; }
    jq -n --arg tag "$TAG" --arg tmp "$TMP" --arg wl "$WL" --arg mode "$MODE" --arg size "$SIZE" \
        --arg shell_pid "$(cat "$TMP/shell.pid" 2>/dev/null)" \
        --arg reason "$(cat "$TMP/end-reason" 2>/dev/null)" --arg info "$(cat "$TMP/inner.info" 2>/dev/null)" \
        --argjson exts "$(printf '%s\n' "${UUIDS[@]}" | jq -R -s -c 'split("\n")|map(select(length>0))')" \
        --argjson mirror "$(printf '%s\n' "${MIRROR_INFO[@]}" | jq -R -s -c 'split("\n")|map(select(length>0))')" \
        --argjson foreign "$foreign_json" --argjson swept "$swept_json" \
        --argjson t_comp "$(t t-compositor-ready)" --argjson t_start "$(t t-startup-complete)" \
        --argjson t_wait "$(t t-wait-file)" --argjson total_ms $(( (end_ns - START_NS) / 1000000 )) \
        --arg real "${REAL_SHELL:-}" --argjson rc "${RC:-null}" \
        --argjson services "$(printf '%s\n' "${SERVICES[@]}" | jq -R -s -c 'split("\n")|map(select(length>0))')" \
        '{tag:$tag, tmp:$tmp, wayland_display:$wl, mode:$mode, size:$size, extensions:$exts,
          shell_pid:$shell_pid, end_reason:$reason, inner:$info, exit_code:$rc,
          ms_to_compositor_ready:$t_comp, ms_to_startup_complete:$t_start, ms_to_wait_file:$t_wait,
          total_ms:$total_ms, mirror_look:$mirror, real_shell_pid:$real, allowed_services:$services,
          foreign_shells:$foreign, leftovers_swept:$swept}' > "$OUT/harness.json"
    unmount_under_tmp
    if [[ $KEEP == 1 ]]; then log "kept tmp dir $TMP"; else rm -rf --one-file-system "$TMP"; fi
    log "done: reason=$(jq -r .end_reason "$OUT/harness.json") leftovers_swept=$((n1 + n2)) foreign=$(jq -r '[.foreign_shells[]|"\(.pid)=\(.verdict)"]|join(",")' "$OUT/harness.json")"
}
trap cleanup EXIT
trap 'log "interrupted"; exit 130' INT TERM HUP

log "starting nested shell (timeout ${TIMEOUT}s) -> $OUT/shell.log"
# outer watchdog = timeout + 30s in case the inner script itself hangs
timeout -k 5 $((TIMEOUT + 30)) dbus-run-session --config-file="$TMP/dbus.conf" -- "$SELF" --__inner \
    2>>"$OUT/session.log" &
SESSION_PID=$!
wait "$SESSION_PID"; RC=$?
SESSION_PID=""
exit "$RC"
