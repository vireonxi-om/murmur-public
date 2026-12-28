// inject.js - key injection, text insertion and selection capture (GNOME 50 / Mutter 18).
//
// Contract: docs/INTERFACES.md section 3. VERIFIED facts this relies on
// (research/gnome50-cookbook.md sections 4-6 and 11.2):
//  * Keys are injected with a Clutter virtual keyboard and notify_keyval (layout-independent).
//  * Main.inputMethod.commit() inserts through text-input-v3 without touching the clipboard,
//    replaces the selection, and a committed "\n" is an Enter key in a terminal.
//  * Mutter sends a commit as ONE zwp_text_input_v3.commit_string message. libwayland clients
//    (GTK3/4, Chrome) keep the default 4096-byte buffer and drop the connection - the app dies -
//    on a longer message (4084+ bytes of text, VERIFIED). Longer text goes through the clipboard.
//  * The paste target reads the clipboard owner at READ time: restore the previous clipboard
//    late (800 ms) and only if nobody changed it meanwhile.
//  * St.Clipboard.get_content() frees its GBytes when the callback returns: copy inside it.
//  * PRIMARY is unusable here (gtk-enable-primary-paste=false) and the IM surrounding text can
//    be stale, so the selection is read with a synthetic Ctrl+C + CLIPBOARD owner-changed.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const CLIPBOARD = St.ClipboardType.CLIPBOARD;
const TEXT_MIMES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING'];
// A password manager marks secrets with this (KDE convention, also used by KeePassXC).
const SECRET_HINT_MIME = 'x-kde-passwordManagerHint';

export const RESTORE_DELAY_MS = 800;
export const SELECTION_TIMEOUT_MS = 250;
// Largest IM commit: the commit_string message must stay far below libwayland's 4096 bytes.
export const IM_COMMIT_MAX_BYTES = 2048;
// Never restore the clipboard sooner than this after our Ctrl+V: the app may not have read it.
export const PASTE_READ_MIN_MS = 150;
const ENTER_SETTLE_MS = 20;
const SAVE_TIMEOUT_MS = 200;
// A slow clipboard owner's late answer is still used to restore within this window.
const LATE_SAVE_MS = 3000;
const SAVE_MAX_BYTES = 32 * 1024 * 1024;
const SELECTION_READ_TIMEOUT_MS = 500;
const MODIFIER_WAIT_MS = 1500;
const PROBE_MODIFIER_WAIT_MS = 300;
const MODIFIER_POLL_MS = 15;
const COLLAPSE_WAIT_MS = 250;
// After our insertion, watch for user input from this long on: our own commit (an IM event,
// processed within ~0.2 ms) or paste (virtual keys, ~1 ms) fires the idle monitor too (VERIFIED).
/** Non-IM targets: a dictation within this time of Murmur's last insertion into the same window
 * continues it (gets a separating space). */
export const CONTINUATION_MS = 120000;
/** Input this soon after an insertion is Murmur's own (the clipboard path's injected Ctrl+V). */
const ACTIVITY_ARM_MS = 8;
/** Murmur's memory of an insertion is used (and input watched) for at most this long. */
const MEMORY_MS = 10 * 60 * 1000;
const TITLE_MAX_CHARS = 120;

const KNOWN_TERMINALS = new Set([
    'org.gnome.Ptyxis', 'org.gnome.Ptyxis.Devel', 'org.gnome.Terminal', 'gnome-terminal-server',
    'org.gnome.Console', 'kgx', 'kitty', 'Alacritty', 'alacritty', 'org.wezfurlong.wezterm',
    'foot', 'footclient', 'com.mitchellh.ghostty', 'xterm', 'XTerm', 'org.kde.konsole', 'konsole',
    'com.gexperts.Tilix', 'terminator', 'com.raggesilver.BlackBox', 'io.elementary.terminal',
    'org.codeberg.dnkl.foot', 'Rio', 'rio', 'st-256color', 'urxvt', 'URxvt',
]);

// Remote desktops and VM viewers (lower case): the guest reads the clipboard over the network,
// so a paste + timed restore could paste the wrong thing there. Results are copied instead.
const REMOTE_DESKTOPS = new Set([
    'org.remmina.remmina', 'remmina', 'org.gnome.connections', 'gnome-connections', 'xfreerdp',
    'wlfreerdp', 'sdl-freerdp', 'sdl2-freerdp', 'sdl3-freerdp', 'vncviewer', 'org.tigervnc.vncviewer',
    'com.realvnc.vncviewer', 'remote-viewer', 'virt-viewer', 'org.virt-manager.virt-manager',
    'virt-manager', 'qemu', 'qemu-system-x86_64', 'virtualbox machine', 'virtualboxvm',
    'vmware', 'vmplayer', 'org.gnome.boxes', 'gnome-boxes', 'org.kde.krdc', 'krdc',
]);

const M = Clutter.ModifierType;
// Shell gets modifier and button state, but no tab identity for the focused app.
// A click or a navigation shortcut may move to a field with the very same title.
const NAVIGATION_MASK = M.BUTTON1_MASK | M.BUTTON2_MASK | M.BUTTON3_MASK |
    M.CONTROL_MASK | M.MOD1_MASK | M.MOD4_MASK | M.SUPER_MASK;
const IM_ECHO_MS = 180;
// Modifiers a held key adds to an injected chord (Control is part of every chord we send).
const EXTRA_MODIFIERS = M.SHIFT_MASK | M.MOD1_MASK | M.MOD4_MASK | M.MOD5_MASK |
    M.SUPER_MASK | M.HYPER_MASK | M.META_MASK;

const utf8 = new TextEncoder();

/** @returns {number} keyboard modifiers held on the seat right now (Clutter.ModifierType) */
export function heldModifiers() {
    try {
        const [, , mods] = global.get_pointer();
        return mods & (EXTRA_MODIFIERS | M.CONTROL_MASK);
    } catch {
        return 0;
    }
}

/** @returns {boolean} a held modifier would turn the chord into another shortcut */
function chordBroken(keyvals) {
    let own = M.CONTROL_MASK;
    if (keyvals.includes(Clutter.KEY_Shift_L))
        own |= M.SHIFT_MASK;
    return (heldModifiers() & EXTRA_MODIFIERS & ~own) !== 0;
}

/**
 * Ctrl(+Shift)+letter as keyvals for notify_keyval().
 *
 * @param {number} letter Clutter.KEY_v or Clutter.KEY_c
 * @param {boolean} shift add Shift (terminal paste/copy, G-Shift macros)
 * @returns {number[]}
 */
export function ctrlChord(letter, shift = false) {
    return shift
        ? [Clutter.KEY_Control_L, Clutter.KEY_Shift_L, letter]
        : [Clutter.KEY_Control_L, letter];
}

/** One Clutter virtual keyboard for the whole extension (created in enable, disposed in disable). */
export class KeyInjector {
    constructor() {
        /** GLib.get_monotonic_time() of the last injected key (the trigger ignores its own modifiers). */
        this.lastUs = 0;
    }

    enable() {
        if (this._device)
            return;
        const seat = global.stage.context.get_backend().get_default_seat();
        this._device = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }

    disable() {
        // run_dispose() releases every key this device still holds (e.g. a passthrough Ctrl+V
        // held down) right now instead of at garbage-collection time; ui/keyboard.js
        // (KeyboardController.destroy) disposes its virtual keyboard for the same reason.
        this._device?.run_dispose();
        this._device = null;
    }

    /** @param {number[]} keyvals pressed in order */
    press(keyvals) {
        this.lastUs = GLib.get_monotonic_time();
        for (const keyval of keyvals)
            this._device?.notify_keyval(Clutter.CURRENT_TIME, keyval, Clutter.KeyState.PRESSED);
    }

    /** @param {number[]} keyvals released in reverse order */
    release(keyvals) {
        this.lastUs = GLib.get_monotonic_time();
        for (const keyval of [...keyvals].reverse())
            this._device?.notify_keyval(Clutter.CURRENT_TIME, keyval, Clutter.KeyState.RELEASED);
    }

    /** @param {number[]} keyvals press all, then release all (reverse order) */
    chord(keyvals) {
        this.press(keyvals);
        this.release(keyvals);
    }
}

/**
 * The single clipboard flavour worth keeping (St can restore exactly one mimetype per owner):
 * an image, a file list (as text/uri-list, which file managers and file choosers read), else
 * the text.
 *
 * @param {string[]} mimes what the owner offers
 * @returns {string|null}
 */
export function pickFlavour(mimes) {
    const has = m => mimes.includes(m);
    const image = mimes.find(m => m === 'image/png') ?? mimes.find(m => m.startsWith('image/'));
    if (image)
        return image;
    if (has('text/uri-list') && (has('x-special/gnome-copied-files') || !TEXT_MIMES.some(has)))
        return 'text/uri-list';
    return TEXT_MIMES.find(has) ?? mimes[0] ?? null;
}

/**
 * Is this app a remote desktop / VM viewer (the side buttons' paste goes to a guest)?
 *
 * @param {string[]} ids app ids, WM classes
 * @returns {boolean}
 */
export function isRemoteDesktop(ids) {
    return ids.some(id => REMOTE_DESKTOPS.has(String(id).toLowerCase()));
}

/**
 * What has keyboard focus right now.
 *
 * @returns {{win: Meta.Window|null, appId: string, wmClass: string, title: string,
 *   terminal: boolean, password: boolean, imFocus: boolean, fullscreen: boolean,
 *   remote: boolean}}
 */
export function focusInfo() {
    const win = global.display.focus_window ?? null;
    const im = Main.inputMethod;
    const imFocus = !!im?.currentFocus;
    // content_purpose/hints are only meaningful while a text-input client has IM focus.
    const purpose = imFocus ? im.content_purpose : Clutter.InputContentPurpose.NORMAL;
    const hints = imFocus ? im.content_hints : 0;
    let app = null;
    let categories = [];
    let ids = [];
    if (win) {
        app = Shell.WindowTracker.get_default().get_window_app(win);
        categories = (app?.get_app_info()?.get_categories() ?? '').split(';');
        ids = [
            win.get_gtk_application_id(), win.get_sandboxed_app_id(),
            win.get_wm_class(), win.get_wm_class_instance(),
            app?.get_id()?.replace(/\.desktop$/, ''),
        ].filter(Boolean);
    }
    const terminal = (imFocus && purpose === Clutter.InputContentPurpose.TERMINAL) ||
        categories.includes('TerminalEmulator') || ids.some(id => KNOWN_TERMINALS.has(id));
    const password = imFocus && (purpose === Clutter.InputContentPurpose.PASSWORD ||
        (hints & Clutter.InputContentHintFlags.HIDDEN_TEXT) !== 0);
    // A window without a .desktop match gets Shell's synthetic id "window:N" (meaningless and
    // different every session): send none, the daemon falls back to the WM class.
    const appId = app && !app.is_window_backed() ? app.get_id() ?? '' : '';
    return {
        win,
        appId,
        wmClass: win?.get_wm_class() ?? '',
        title: [...(win?.get_title() ?? '')].slice(0, TITLE_MAX_CHARS).join(''),
        terminal,
        password,
        imFocus,
        fullscreen: !!win?.is_fullscreen(),
        remote: isRemoteDesktop(ids),
    };
}

// Line/paragraph separators and NEL become spaces; C1 controls, bidi overrides/isolates and
// zero-width characters are dropped (they can disguise a command before the user runs it).
// eslint-disable-next-line no-control-regex
const TERMINAL_SPACES = /[\u0085\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex
const TERMINAL_DROP = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/**
 * Text that is safe to type into a terminal: a committed or pasted newline would act as
 * Enter and run the command, so line breaks become single spaces (leading/trailing ones are
 * dropped), tabs become spaces (no shell completion) and other control characters (ESC,
 * Ctrl-C, C1, bidi and zero-width formatting) are removed.
 *
 * @param {string} text input
 * @returns {string}
 */
export function terminalSafe(text) {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(TERMINAL_SPACES, '\n')
        .replace(/^\n+|\n+$/g, '')
        .replace(/[ \t]*\n+[ \t]*/g, ' ')
        .replace(/\t/g, ' ')
        .replace(TERMINAL_DROP, '');
}

/** @returns {number[]} the pointer position [x, y] */
function pointerXY() {
    const [x, y] = global.get_pointer();
    return [x, y];
}

const NO_SPACE_AFTER = /[\s([{<"'\u201c\u2018\u00ab]/;
const NO_SPACE_BEFORE = /^[\s.,;:!?\u2026)\]}>"'\u201d\u2019\u00bb%]/;

/**
 * research/product-spec.md "Spacing": prepend a space when the character before the caret is not
 * whitespace, an opening bracket or a quote, and the text does not start with punctuation.
 * The text-input surrounding text can be stale: GTK4 does not report programmatic changes (an
 * app clearing its field after Enter). TextInjector therefore uses it only when the text before
 * the caret ends with Murmur's previous insertion into the same window AND no key, click or
 * scroll reached that window since (pointer motion and Murmur's own side-button presses are
 * ignored: they cannot edit text, and the hand is on the mouse between dictations).
 *
 * @param {string} text text to insert
 * @param {Array|null} surrounding Main.inputMethod.getSurroundingText(): [text, cursor, anchor]
 *   (offsets in characters)
 * @returns {string|null} the text with or without a leading space, or null when the surrounding
 *   text is unusable (missing, or a selection is active)
 */
export function spaceFromSurrounding(text, surrounding) {
    const [sur, cursor, anchor] = surrounding ?? [];
    if (typeof sur !== 'string' || !Number.isInteger(cursor) || !Number.isInteger(anchor) || anchor !== cursor)
        return null;
    if (cursor <= 0)
        return text;
    const ch = [...sur].slice(0, cursor).at(-1);
    if (ch === undefined || NO_SPACE_AFTER.test(ch) || NO_SPACE_BEFORE.test(text))
        return text;
    return ` ${text}`;
}

/**
 * Targets without usable surrounding text (Chromium/Electron, XWayland): a dictation within
 * CONTINUATION_MS of Murmur's last insertion into the same window continues it. Never used for
 * terminals (bash with HISTCONTROL=ignorespace would hide a command that starts with a space).
 *
 * @param {string} text text to insert
 * @param {{text: string, us: number}|null} last Murmur's last insertion into this window
 * @param {number} nowUs GLib.get_monotonic_time()
 * @param {number} windowMs continuation window
 * @returns {string}
 */
export function spaceFromHistory(text, last, nowUs, windowMs = CONTINUATION_MS) {
    if (!last || !last.text || windowMs <= 0 || nowUs - last.us > windowMs * 1000)
        return text;
    const ch = [...last.text].at(-1);
    if (ch === undefined || NO_SPACE_AFTER.test(ch) || NO_SPACE_BEFORE.test(text))
        return text;
    return ` ${text}`;
}

/** Back-compat wrapper (tests): the surrounding-text rule only. */
export function withLeadingSpace(text, surrounding) {
    return spaceFromSurrounding(text, surrounding) ?? text;
}

export class TextInjector {
    /**
     * @param {object} params
     * @param {KeyInjector} params.keys the shared virtual keyboard
     * @param {import('gi://Gio').Settings} params.settings extension settings
     */
    constructor({keys, settings}) {
        this._keys = keys;
        this._settings = settings;
        this._timers = new Set();
        this._waiters = new Set();
        this._pendingRestore = null;
        this._probe = null;
        this._generation = 0;
        this._selection = null;
        this._liveStreams = new Set();
        this._imWindows = new WeakSet();
        this._lastByWin = new Map(); // window id -> {text, us, touched}: Murmur's last insertion there
        /** Non-IM continuation window in ms (tests set 0 to make unrelated cases independent). */
        this.continuationMs = CONTINUATION_MS;
        /** (us) => boolean: was a side-button event handled at that time? (set by extension.js) */
        this.isSideButtonInput = null;
        /** () => boolean: is a side button down right now? (set by extension.js) */
        this.isSideButtonHeld = null;
        this._idleMonitor = null;
        this._watchId = 0;
        this._watchFromUs = 0;
        this._ptr = null;
        // Murmur's last insertion: {winId, firedUs (first user input after it), watchId, timer}
    }

    enable() {
        this._clipboard = St.Clipboard.get_default();
        this._selection = global.display.get_selection();
        // A read-only browser tab can ignore Ctrl+V without telling us. Track
        // which windows report text focus so we can spot a missing editor.
        // The signal has no text argument. Never read or retain field contents here.
        this._imWindowId = Main.inputMethod.connect('surrounding-text-set', () => {
            const win = global.display.focus_window;
            if (win && Main.inputMethod.currentFocus && !global.stage.get_key_focus())
                this._imWindows.add(win);
        });
        // owner-changed is emitted synchronously inside set_owner() (VERIFIED), so the
        // generation counter tells our own clipboard changes from everybody else's.
        this._ownerId = this._selection.connect('owner-changed', (_sel, type, source) => {
            if (type !== Meta.SelectionType.SELECTION_CLIPBOARD)
                return;
            this._generation++;
            for (const waiter of [...this._waiters])
                waiter(source);
        });
        try {
            this._idleMonitor = global.backend.get_core_idle_monitor();
        } catch (e) {
            this._idleMonitor = null;
            console.debug(`murmur: no idle monitor: ${e.message}`);
        }
    }

    disable() {
        this._probe?.abandon();
        this._probe = null;
        // Put the user's clipboard back now rather than leave our text on it - unless our
        // Ctrl+V is so recent that the app may not have read our text yet.
        this._flushRestore({dropIfFresh: true});
        for (const id of this._timers)
            GLib.source_remove(id);
        this._timers.clear();
        for (const waiter of [...this._waiters])
            waiter(null, true);
        this._waiters.clear();
        if (this._imWindowId)
            Main.inputMethod.disconnect(this._imWindowId);
        this._imWindowId = 0;
        if (this._ownerId)
            this._selection?.disconnect(this._ownerId);
        this._ownerId = 0;
        this._unwatch();
        this._idleMonitor = null;
        this._selection = null;
        this._clipboard = null;
        this._liveStreams.clear();
        this._lastByWin.clear();
    }

    get enabled() {
        return this._selection !== null;
    }

    _timeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), () => {
            this._timers.delete(id);
            try {
                fn();
            } catch (e) {
                logError(e, 'murmur: inject timer');
            }
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(id);
        return id;
    }

    _clearTimeout(id) {
        if (id && this._timers.delete(id))
            GLib.source_remove(id);
    }

    _sleep(ms) {
        return new Promise(resolve => this._timeout(ms, resolve));
    }

    /**
     * Wait until no held modifier would change the chord (Shift turns Ctrl+V into
     * Ctrl+Shift+V, Alt into nothing at all). Polls; never blocks the main loop.
     *
     * @param {number[]} keyvals the chord about to be injected
     * @param {number} maxMs give up after this long
     * @returns {Promise<boolean>} true when the chord can be injected as is
     */
    async _waitForModifiers(keyvals, maxMs) {
        const deadline = GLib.get_monotonic_time() + maxMs * 1000;
        while (chordBroken(keyvals)) {
            if (!this.enabled || GLib.get_monotonic_time() >= deadline)
                return false;
            // eslint-disable-next-line no-await-in-loop
            await this._sleep(MODIFIER_POLL_MS);
        }
        return this.enabled;
    }

    /**
     * Snapshot CLIPBOARD: the most valuable single flavour (pickFlavour). Never delays a paste
     * longer than SAVE_TIMEOUT_MS: a slow owner's answer keeps arriving in `late`.
     *
     * @returns {Promise<{status: 'empty'|'saved'|'pending'|'failed', saved: object|null,
     *   late: Promise<object|null>|null}>} status 'pending': the owner did not answer in time,
     *   `late` resolves with its content (or null) when it does
     */
    _saveClipboard() {
        const clipboard = this._clipboard;
        if (!clipboard)
            return Promise.resolve({status: 'failed', saved: null, late: null});
        const mimes = clipboard.get_mimetypes(CLIPBOARD);
        const mime = pickFlavour(mimes);
        if (!mime)
            return Promise.resolve({status: 'empty', saved: null, late: null});
        return new Promise(resolve => {
            let resolveLate;
            const late = new Promise(r => {
                resolveLate = r;
            });
            let timedOut = false;
            const timer = this._timeout(SAVE_TIMEOUT_MS, () => {
                timedOut = true;
                resolve({status: 'pending', saved: null, late});
            });
            clipboard.get_content(CLIPBOARD, mime, (_clip, bytes) => {
                // St frees the GBytes as soon as this callback returns (using it later crashed
                // the Shell, VERIFIED): copy the data here.
                let saved = null;
                try {
                    const data = bytes ? bytes.toArray() : null;
                    if (data && data.length <= SAVE_MAX_BYTES)
                        saved = {mime, data: new Uint8Array(data)};
                } catch (e) {
                    console.debug(`murmur: clipboard save: ${e.message}`);
                }
                resolveLate(saved);
                if (timedOut)
                    return;
                this._clearTimeout(timer);
                resolve(saved ? {status: 'saved', saved, late: null} : {status: 'failed', saved: null, late: null});
            });
        });
    }

    _restore(saved) {
        if (!saved || !this._clipboard)
            return;
        if (TEXT_MIMES.includes(saved.mime))
            this._clipboard.set_text(CLIPBOARD, new TextDecoder().decode(saved.data));
        else
            this._clipboard.set_content(CLIPBOARD, saved.mime, new GLib.Bytes(saved.data));
    }

    /** Put the user's clipboard back if it still holds our text (or as soon as a slow owner answers). */
    _runRestore(pending) {
        if (this._pendingRestore === pending)
            this._pendingRestore = null;
        this._clearTimeout(pending.timer);
        pending.timer = 0;
        if (this._generation !== pending.generation)
            return; // somebody copied something meanwhile: keep theirs
        if (pending.saved) {
            this._restore(pending.saved);
            return;
        }
        pending.late?.then(saved => {
            const fresh = GLib.get_monotonic_time() - pending.pastedUs < LATE_SAVE_MS * 1000;
            if (saved && fresh && this._clipboard && this._generation === pending.generation)
                this._restore(saved);
        });
    }

    /**
     * Run a pending clipboard restore now, but never sooner than PASTE_READ_MIN_MS after our
     * Ctrl+V: the app reads the clipboard when it handles the key, and a restore before that
     * would make it paste the OLD clipboard (VERIFIED, cookbook 5.2).
     *
     * @param {object} [opts]
     * @param {boolean} [opts.dropIfFresh] disable(): skip a restore that cannot run yet
     * @returns {number} ms until the restore happens (0 = done now or nothing pending)
     */
    _flushRestore({dropIfFresh = false} = {}) {
        const pending = this._pendingRestore;
        if (!pending)
            return 0;
        const ageMs = (GLib.get_monotonic_time() - pending.pastedUs) / 1000;
        if (ageMs < PASTE_READ_MIN_MS) {
            if (dropIfFresh) {
                this._pendingRestore = null;
                this._clearTimeout(pending.timer);
                return 0;
            }
            const wait = Math.ceil(PASTE_READ_MIN_MS - ageMs);
            this._clearTimeout(pending.timer);
            pending.timer = this._timeout(wait, () => this._runRestore(pending));
            return wait;
        }
        this._runRestore(pending);
        return 0;
    }

    /**
     * About to inject the user's own Ctrl+V (a side-button click): our last insertion may still
     * sit on the clipboard waiting for its restore. Restore first so the user pastes their own
     * clipboard, not the dictation again.
     *
     * @returns {number} ms the caller must wait before injecting Ctrl+V (0 = go ahead)
     */
    prepareUserPaste() {
        const wait = this._flushRestore();
        return wait ? wait + 10 : 0;
    }

    /**
     * Put text on the clipboard and leave it there ("copied" outcome, answers, history rows).
     *
     * @param {string} text the text
     */
    copy(text) {
        if (!this._clipboard)
            return;
        // Our text replaces whatever a pending restore would have put back.
        if (this._pendingRestore) {
            this._clearTimeout(this._pendingRestore.timer);
            this._pendingRestore = null;
        }
        this._clipboard.set_text(CLIPBOARD, text);
    }

    _remember(win, text) {
        const id = win.get_id();
        const now = GLib.get_monotonic_time();
        this._lastByWin.delete(id);
        this._lastByWin.set(id, {text, us: now, touched: false, inputUs: []});
        if (this._lastByWin.size > 32)
            this._lastByWin.delete(this._lastByWin.keys().next().value);
        this._watchFromUs = now + ACTIVITY_ARM_MS * 1000; // skip our own injected Ctrl+V
        this._ptr = pointerXY();
        this._watch();
    }

    /**
     * Watch user input while any remembered insertion is still "untouched": the first key,
     * click or scroll marks the focused window's memory as touched (its field may have
     * changed). Pointer motion and Murmur's own side-button events are ignored.
     */
    _watch() {
        if (this._watchId || !this._idleMonitor)
            return;
        this._watchId = this._idleMonitor.add_user_active_watch(() => {
            this._watchId = 0;
            try {
                this._onUserActive();
            } catch (e) {
                console.debug(`murmur: input watch: ${e.message}`);
                // A broken event must not leave a held side button unobserved.
                if (this._liveStreams.size)
                    this._watch();
            }
        });
    }

    _unwatch() {
        if (this._watchId) {
            try {
                this._idleMonitor?.remove_watch(this._watchId);
            } catch (e) {
                console.debug(`murmur: input watch: ${e.message}`);
            }
        }
        this._watchId = 0;
    }

    get observingLiveInput() {
        return !!this._watchId && this._liveStreams.size > 0;
    }

    watchLive(stream) {
        this._liveStreams.add(stream);
        this._watch();
    }

    unwatchLive(stream) {
        this._liveStreams.delete(stream);
        if (!this._liveStreams.size && !this._lastByWin.size)
            this._unwatch();
    }

    _onUserActive() {
        const now = GLib.get_monotonic_time();
        if (this._liveStreams.size) {
            const event = Clutter.get_current_event?.();
            if (event?.type() === Clutter.EventType.KEY_RELEASE)
                this.onKeyRelease?.(event);
            const clicked = event?.type() === Clutter.EventType.BUTTON_PRESS &&
                event.get_button() <= Clutter.BUTTON_SECONDARY;
            const tab = event?.type() === Clutter.EventType.KEY_PRESS &&
                (event.get_key_symbol() === Clutter.KEY_Tab || event.get_key_symbol() === Clutter.KEY_ISO_Left_Tab);
            const mods = global.get_pointer()[2] & NAVIGATION_MASK;
            // A Ctrl+V sent by this extension also wakes the seat. Ignore that
            // short pulse, but never ignore an actual Tab or pointer button.
            if (tab || clicked || (mods && (mods !== M.CONTROL_MASK || now - this._keys.lastUs > 60000))) {
                for (const stream of this._liveStreams)
                    stream.stopped ??= 'input';
            }
        }
        const live = this._liveStreams.size ||
            [...this._lastByWin.values()].some(e => !e.touched && now - e.us <= MEMORY_MS * 1000);
        if (!live || !this._selection)
            return; // nothing left to protect: stop watching
        const ptr = pointerXY();
        const moved = !this._ptr || ptr[0] !== this._ptr[0] || ptr[1] !== this._ptr[1];
        this._ptr = ptr;
        // While a side button is down, input is its key autorepeat (and its release): not an edit.
        if (!moved && now >= this._watchFromUs && !this.isSideButtonHeld?.()) {
            // A key, click or scroll into the focused window. Whether it was Murmur's own side
            // button is decided later (_untouchedMemory): the idle watch runs just BEFORE the
            // key binding handler records the side-button event.
            const fw = global.display.focus_window;
            const e = fw ? this._lastByWin.get(fw.get_id()) : null;
            if (e && !e.touched) {
                e.inputUs.push(now);
                if (e.inputUs.length > 64)
                    e.touched = true; // that much typing surely changed the field
            }
        }
        this._watch();
    }

    /**
     * Murmur's untouched memory of its last insertion into this window, or null.
     *
     * @param {Meta.Window} win the target
     * @param {number} nowUs GLib.get_monotonic_time()
     * @returns {{text: string, us: number, touched: boolean}|null}
     */
    _untouchedMemory(win, nowUs) {
        const e = this._lastByWin.get(win.get_id()) ?? null;
        // diagnostics/test seam: why the memory is (not) usable
        this.lastMemory = e ? {ageMs: Math.round((nowUs - e.us) / 1000), touched: e.touched, inputs: e.inputUs.length} : null;
        if (!e || e.touched || nowUs - e.us > MEMORY_MS * 1000 || !this._idleMonitor)
            return null;
        const foreign = e.inputUs.filter(us => !this.isSideButtonInput?.(us));
        if (foreign.length) {
            this.lastMemory.foreignAgoMs = foreign.map(us => Math.round((nowUs - us) / 1000));
            e.touched = true;
            return null;
        }
        return e;
    }

    /** @returns {string|null} why the target cannot take text right now (null = it can) */
    _targetGone(target) {
        const win = global.display.focus_window ?? null;
        if (!win || win !== target.win || Main.modalCount !== target.modalCount)
            return 'focus';
        return null;
    }

    _spaced(out, win, imOk, terminal) {
        const im = Main.inputMethod;
        // Separate consecutive dictations (product-spec "Spacing"); lastSpacing = diagnostics/test seam.
        const nowUs = GLib.get_monotonic_time();
        const memory = this._untouchedMemory(win, nowUs);
        this.lastSpacing = {rule: 'none', spaced: false, untouched: !!memory, memory: this.lastMemory ?? null};
        if (memory) {
            let spaced = null;
            if (imOk) {
                let surrounding = null;
                try {
                    surrounding = im.getSurroundingText();
                } catch (e) {
                    console.debug(`murmur: surrounding text: ${e.message}`);
                }
                const [sur, cursor] = surrounding ?? [];
                const before = typeof sur === 'string' && Number.isInteger(cursor) ? [...sur].slice(0, cursor).join('') : null;
                if (before !== null && before.endsWith(memory.text)) {
                    spaced = spaceFromSurrounding(out, surrounding);
                    this.lastSpacing.rule = 'surrounding';
                } else if (before !== null) {
                    spaced = out; // the field no longer ends with our text: leave it alone
                    this.lastSpacing.rule = 'surrounding-mismatch';
                }
            }
            if (spaced === null && !terminal) {
                spaced = spaceFromHistory(out, memory, nowUs, this.continuationMs);
                this.lastSpacing.rule = 'history';
            }
            if (spaced !== null) {
                this.lastSpacing.spaced = spaced !== out;
                out = spaced;
            }
        }
        return out;
    }

    rememberLive(session, text) {
        // Only the tail is needed to recognize a continuation in this field.
        if (session.stream.clean)
            this._remember(session.win, text.slice(-64));
    }

    // A change in input focus can happen without a window change, including
    // when an editor replaces its active field while the button is held.
    liveBlock(session, info = focusInfo()) {
        if (info.password)
            return 'password';
        if (this._targetGone(session))
            return 'focus';
        if (info.remote)
            return 'remote';
        const im = Main.inputMethod;
        if ((im?.currentFocus ?? null) !== session.focus)
            return 'focus';
        if (info.imFocus)
            this._imWindows.add(session.win);
        else if (!info.terminal && this._imWindows.has(session.win))
            return 'no-editor';
        if (session.stream.echo && !this._echoed(im, session.stream.echo, session.stream))
            return 'focus';
        return null;
    }

    /**
     * What surrounds the caret: text before, selected and after; null when unreadable.
     */
    _caret(im) {
        try {
            const [sur, cursor, anchor] = im.getSurroundingText();
            if (typeof sur !== 'string' || !Number.isInteger(cursor) || !Number.isInteger(anchor))
                return null;
            const chars = [...sur];
            const from = Math.min(cursor, anchor), to = Math.max(cursor, anchor);
            return {
                before: chars.slice(0, from).join(''),
                selected: chars.slice(from, to).join(''),
                after: chars.slice(to).join(''),
            };
        } catch {
            // The input context can disappear between a commit and its echo.
            return null;
        }
    }

    /**
     * Is our text right before the caret? An inline suggestion may follow it: Chrome's address
     * bar turns "What" into "What[ever.test]" with the added part selected (VERIFIED, Chrome
     * 159), and the next commit replaces that selection just as typing does. It only counts as a
     * suggestion when nothing followed the caret at the start (atEnd): a selection of the user's
     * own text must never be typed over. The first report can be stale, so every later one that
     * shows text behind a plain caret withdraws atEnd.
     */
    _echoed(im, tail, stream) {
        const caret = this._caret(im);
        if (!caret?.before.endsWith(tail))
            return false;
        if (caret.selected)
            return stream.atEnd && !caret.after.trim();
        if (caret.after.trim())
            stream.atEnd = false;
        return true;
    }

    /**
     * The dictation is complete but a suggestion is still selected behind it: remove it, or Enter
     * would open the suggestion instead of what the user said.
     */
    async dropSuggestion(session) {
        const {echo, atEnd} = session.stream ?? {};
        if (!echo || !atEnd || !this.enabled || this.liveBlock(session))
            return;
        // Shift+Delete would erase the entry from the browser history.
        if (!this._caret(Main.inputMethod)?.selected || heldModifiers())
            return;
        const collapsed = this._waitSelectionCollapsed();
        this._keys.chord([Clutter.KEY_Delete]);
        await collapsed;
    }

    // commit() itself has no success flag. Editors that provide surrounding
    // text normally acknowledge it within one frame. Don't keep typing after
    // an ignored commit or a caret move. This check never stores field text.
    _commitLive(im, out, stream, terminal) {
        const tail = out.split('\n').at(-1).slice(-64);
        if (!tail || terminal || typeof im.getSurroundingText()[0] !== 'string') {
            stream.echo = null;
            im.commit(out);
            return null;
        }
        return new Promise((resolve, reject) => {
            let id, timer;
            const end = reason => {
                im.disconnect(id);
                this._clearTimeout(timer);
                this._waiters.delete(cancel);
                if (!reason)
                    stream.echo = tail;
                resolve(reason);
            };
            const cancel = (_source, disabled) => {
                if (disabled)
                    end('disabled');
            };
            id = im.connect('surrounding-text-set', () => {
                if (this._echoed(im, tail, stream))
                    end(null);
            });
            this._waiters.add(cancel);
            timer = this._timeout(IM_ECHO_MS, () => end('unconfirmed'));
            try {
                im.commit(out);
            } catch (e) {
                reject(e);
                end('error');
            }
        });
    }

    async _waitForLivePaste() {
        // An editor may still be reading the preceding suffix. Replacing it
        // immediately with the whole result could duplicate it in that editor.
        const wait = PASTE_READ_MIN_MS - (GLib.get_monotonic_time() - (this._lastLivePaste ?? 0)) / 1000;
        if (wait > 0)
            await this._sleep(Math.ceil(wait));
    }

    /** Let the app take our last words before the user's Enter follows them. */
    async settleBeforeEnter() {
        const pasted = Math.max(this._lastLivePaste ?? 0, this._pendingRestore?.pastedUs ?? 0);
        const wait = PASTE_READ_MIN_MS - (GLib.get_monotonic_time() - pasted) / 1000;
        await this._sleep(Math.ceil(Math.max(ENTER_SETTLE_MS, wait)));
    }

    /** The field changed under the user's own key: no continuation spacing there. */
    forgetInsertion(win) {
        if (win)
            this._lastByWin.delete(win.get_id());
    }

    async copyLive(text) {
        await this._waitForLivePaste();
        if (!this.enabled || focusInfo().password)
            return false;
        this.copy(text);
        return true;
    }

    // Append one stable suffix. Recheck the target after every async wait.
    async insertLive(text, session, active) {
        const info = focusInfo();
        const reason = this.liveBlock(session, info);
        if (reason || !active())
            return reason || 'focus';
        const terminal = session.info.terminal || info.terminal;
        let out = terminal ? terminalSafe(text) : text;
        if (!out)
            return null;
        const im = Main.inputMethod;
        const imOk = info.imFocus && !im.hasPreedit();
        if (!session.stream.written)
            session.stream.atEnd = !this._caret(im)?.after.trim();
        if (session.stream.clean && !session.stream.written)
            out = this._spaced(out, session.win, imOk, terminal);
        if (imOk && utf8.encode(out).length <= IM_COMMIT_MAX_BYTES)
            return this._commitLive(im, out, session.stream, terminal);

        await this._waitForLivePaste();
        const check = () => active() ? this.liveBlock(session) : 'focus';
        const blocked = check();
        if (blocked)
            return blocked;
        const how = await this._pasteViaClipboard(out, terminal, check);
        if (how !== 'pasted')
            return how;
        session.stream.echo = null;
        this._lastLivePaste = GLib.get_monotonic_time();
        return null;
    }

    /**
     * Insert text into the window the session targets (docs/INTERFACES.md section 3).
     *
     * @param {string} text final text from the daemon
     * @param {{win: Meta.Window|null, modalCount: number, mode?: string}} target window focused
     *   at press time (hands-free: at stop time), Main.modalCount then, the session mode (only
     *   dictation gets the leading space)
     * @returns {Promise<{method: 'im'|'clipboard'|'copied'|'refused'|'empty', ms: number,
     *   reason?: string}>} reason for 'copied': focus | remote | modifiers
     */
    async insert(text, target) {
        const t0 = GLib.get_monotonic_time();
        const done = (method, reason = undefined) => ({method, reason, ms: (GLib.get_monotonic_time() - t0) / 1000});
        if (this._targetGone(target)) {
            // Focus moved (another window, a dialog, the overview): never type into it.
            this.copy(text);
            return done('copied', 'focus');
        }
        const info = focusInfo();
        if (info.password)
            return done('refused');
        if (info.remote) {
            this.copy(text);
            return done('copied', 'remote');
        }
        let out = info.terminal ? terminalSafe(text) : text;
        if (!out)
            return done('empty');
        const win = target.win;
        const im = Main.inputMethod;
        const imOk = info.imFocus && !im.hasPreedit();
        if (target.mode === 'dictate')
            out = this._spaced(out, win, imOk, info.terminal);
        if (imOk && utf8.encode(out).length <= IM_COMMIT_MAX_BYTES) {
            im.commit(out);
            this._remember(win, out);
            return done('im');
        }
        // No text-input focus, a preedit, or too long for one text-input message.
        const how = await this._pasteViaClipboard(out, info.terminal);
        if (how === 'copied')
            return done('copied', 'modifiers');
        if (how !== 'pasted')
            return done('copied', 'focus');
        this._remember(win, out);
        return done('clipboard');
    }

    /**
     * "Insert below" for a command answer: collapse the selection to its end (Right) and insert
     * the answer on a new line after it, never replacing the selection.
     *
     * @param {string} text the answer
     * @param {{win: Meta.Window|null, modalCount: number}} target the command's window
     * @returns {Promise<{method: string, ms: number, reason?: string}>} like insert()
     */
    async insertAfterSelection(text, target) {
        const t0 = GLib.get_monotonic_time();
        const done = (method, reason = undefined) => ({method, reason, ms: (GLib.get_monotonic_time() - t0) / 1000});
        if (this._targetGone(target)) {
            this.copy(text);
            return done('copied', 'focus');
        }
        const info = focusInfo();
        if (info.password)
            return done('refused');
        if (info.terminal || info.remote) {
            // A terminal cannot keep the selection and type below it: copy only.
            this.copy(text);
            return done('copied', info.remote ? 'remote' : 'focus');
        }
        const block = `\n${text}`;
        const im = Main.inputMethod;
        const collapsed = info.imFocus ? this._waitSelectionCollapsed() : null;
        this._keys.chord([Clutter.KEY_Right]);
        // An IM commit overtakes queued key events (they go through the input thread), so it is
        // used only once the app reported the collapsed selection; otherwise paste: Ctrl+V is
        // queued behind the Right key on the same keyboard.
        if (collapsed && await collapsed && !im.hasPreedit() && utf8.encode(block).length <= IM_COMMIT_MAX_BYTES) {
            if (this._targetGone(target)) {
                this.copy(text);
                return done('copied', 'focus');
            }
            im.commit(block);
            this._remember(target.win, block);
            return done('im');
        }
        if (this._targetGone(target)) {
            this.copy(text);
            return done('copied', 'focus');
        }
        const how = await this._pasteViaClipboard(block, false);
        if (how === 'copied')
            return done('copied', 'modifiers');
        if (how !== 'pasted')
            return done('copied', 'focus');
        this._remember(target.win, block);
        return done('clipboard');
    }

    /** Resolves true when the app reports a selection-less caret (fresh surrounding text). */
    _waitSelectionCollapsed() {
        return new Promise(resolve => {
            const im = Main.inputMethod;
            let id = 0;
            let timer = 0;
            const end = ok => {
                if (id)
                    im.disconnect(id);
                id = 0;
                this._clearTimeout(timer);
                this._waiters.delete(cancel);
                resolve(ok);
            };
            const cancel = (_source, disabled) => {
                if (disabled)
                    end(false);
            };
            this._waiters.add(cancel);
            id = im.connect('surrounding-text-set', () => {
                const [sur, cursor, anchor] = im.getSurroundingText();
                if (typeof sur === 'string' && cursor === anchor)
                    end(true);
            });
            timer = this._timeout(COLLAPSE_WAIT_MS, () => end(false));
        });
    }

    /**
     * Clipboard + Ctrl+V. Returns 'pasted', 'copied' (a held modifier would have broken the
     * Ctrl+V: our text stays on the clipboard for the user to paste) or 'disabled'.
     */
    async _pasteViaClipboard(text, terminal, check = null) {
        let status, saved, late;
        const pendingBefore = this._pendingRestore;
        if (this._pendingRestore && this._pendingRestore.generation === this._generation) {
            // Our previous text is still on the clipboard: keep restoring the user's original.
            ({saved, late} = this._pendingRestore);
            status = saved ? 'saved' : 'pending';
            this._clearTimeout(this._pendingRestore.timer);
            this._pendingRestore = null;
        } else {
            ({status, saved, late} = await this._saveClipboard());
        }
        if (!this._clipboard)
            return 'disabled'; // disabled while saving
        const chord = ctrlChord(Clutter.KEY_v, terminal);
        const clear = await this._waitForModifiers(chord, MODIFIER_WAIT_MS);
        if (!this._clipboard)
            return 'disabled';
        if (check) {
            const blocked = check() || (!clear ? 'modifiers' : null);
            if (blocked) {
                if (pendingBefore)
                    this._runRestore(pendingBefore);
                return blocked;
            }
        }
        this._clipboard.set_text(CLIPBOARD, text);
        if (!clear) {
            // Shift/Alt/Super still held: Ctrl+V would become another shortcut and paste
            // nothing. Leave our text on the clipboard instead of restoring over it.
            return 'copied';
        }
        const generation = this._generation; // owner-changed already fired inside set_text()
        this._keys.chord(chord);
        const pastedUs = GLib.get_monotonic_time();
        if (status === 'empty' || status === 'failed' || !this._settings.get_boolean('restore-clipboard'))
            return 'pasted';
        const pending = {saved, late, generation, pastedUs, timer: 0};
        pending.timer = this._timeout(RESTORE_DELAY_MS, () => this._runRestore(pending));
        this._pendingRestore = pending;
        return 'pasted';
    }

    /**
     * Read the focused app's selection: inject Ctrl+C (Ctrl+Shift+C in terminals), wait up to
     * SELECTION_TIMEOUT_MS for an app to take CLIPBOARD, read the text inside the callback and
     * restore the previous clipboard. Called at ARM time so it overlaps with the hold.
     *
     * @param {{terminal: boolean}} params focus info at press time
     * @returns {{promise: Promise<{text: string, via: string, ms: number}>, done: boolean,
     *   result: object|null, abandon: () => void}} via 'secret': the app marked its copy as a
     *   password (never read, never sent)
     */
    captureSelection({terminal}) {
        this._probe?.abandon();
        const t0 = GLib.get_monotonic_time();
        const probe = {done: false, result: null, injected: false, abandoned: false, timer: 0, waiter: null};
        let resolvePromise;
        probe.promise = new Promise(resolve => {
            resolvePromise = resolve;
        });
        const finish = (text, via) => {
            if (probe.done)
                return;
            probe.done = true;
            if (probe.waiter)
                this._waiters.delete(probe.waiter);
            probe.waiter = null;
            this._clearTimeout(probe.timer);
            probe.timer = 0;
            if (this._probe === probe)
                this._probe = null;
            probe.result = {text, via, ms: (GLib.get_monotonic_time() - t0) / 1000};
            resolvePromise(probe.result);
        };
        // A click on the same button (Ctrl+C), a cancelled session or disable(): stop now and
        // never restore afterwards (a restore could overwrite the click's own copy).
        probe.abandon = () => {
            probe.abandoned = true;
            finish('', 'abandoned');
        };
        this._probe = probe;

        (async () => {
            // A pending restore would fire during the wait and look like a copy: run it first
            // (after our last paste has been read).
            const wait = this._flushRestore();
            if (wait)
                await this._sleep(wait + 5);
            if (probe.done || !this._clipboard)
                return finish('', 'abandoned');
            const {status, saved, late} = await this._saveClipboard();
            if (probe.done || !this._clipboard)
                return finish('', 'abandoned');
            const chord = ctrlChord(Clutter.KEY_c, terminal);
            // Shift held would make it Ctrl+Shift+C (Chrome: the inspector). Wait a little.
            await this._waitForModifiers(chord, PROBE_MODIFIER_WAIT_MS);
            if (probe.done || !this._clipboard)
                return finish('', 'abandoned');
            const putBack = source => {
                if (saved) {
                    this._restore(saved);
                } else if (status === 'empty') {
                    this._selection?.unset_owner(Meta.SelectionType.SELECTION_CLIPBOARD, source);
                } else if (late) {
                    // The user's clipboard owner is slow: restore when its answer arrives,
                    // unless something else took the clipboard meanwhile.
                    const generation = this._generation;
                    late.then(content => {
                        if (content && this._clipboard && this._generation === generation)
                            this._restore(content);
                    });
                }
                // 'failed': we could not read the user's clipboard; leave the app's copy.
            };
            probe.waiter = source => {
                // Ignore our own St.Clipboard writes (memory sources) and unset owners.
                if (!source || source instanceof Meta.SelectionSourceMemory)
                    return;
                this._waiters.delete(probe.waiter);
                probe.waiter = null;
                this._clearTimeout(probe.timer);
                const mimes = this._clipboard?.get_mimetypes(CLIPBOARD) ?? [];
                if (mimes.includes(SECRET_HINT_MIME)) {
                    // A password manager's copy: never read it, never send it.
                    putBack(source);
                    finish('', 'secret');
                    return;
                }
                // An app that took the clipboard but never serves it must not block Finish.
                probe.timer = this._timeout(SELECTION_READ_TIMEOUT_MS, () => {
                    probe.timer = 0;
                    putBack(source);
                    finish('', 'read-timeout');
                });
                this._clipboard.get_text(CLIPBOARD, (_clip, text) => {
                    // The text is read inside the callback (contract).
                    if (probe.done)
                        return;
                    putBack(source);
                    finish(text ?? '', 'copy');
                });
            };
            this._waiters.add(probe.waiter);
            probe.timer = this._timeout(SELECTION_TIMEOUT_MS, () => {
                probe.timer = 0;
                finish('', 'timeout'); // nothing selected -> write mode
            });
            probe.injected = true;
            this._keys.chord(chord);
        })().catch(e => {
            logError(e, 'murmur: selection capture');
            finish('', 'error');
        });
        return probe;
    }
}
