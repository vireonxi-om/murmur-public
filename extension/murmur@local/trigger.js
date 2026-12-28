// trigger.js - the mouse side buttons as grabbed keys: hold-vs-click state machine.
//
// Contract: docs/INTERFACES.md section 2. The udev hwdb remap turns the G203 rear/front side
// buttons (onboard Ctrl+V / Ctrl+C) into F14 = XF86Launch5 / F15 = XF86Launch6 (Shift kept for
// the G-Shift macros). Every variant is grabbed with
// global.display.grab_accelerator(TRIGGER_RELEASE | IGNORE_AUTOREPEAT):
// accelerator-activated = press, accelerator-deactivated = release; the app never sees the key.
//
//   IDLE --plain press--> PRESSED --ARM_MS--> (armed) --HOLD_MS--> HOLDING --release--> IDLE*
//     |  paused/fullscreen: PASSTHROUGH (Ctrl+V/C at the press, no dictation; see _downFromIdle)
//     |  Shift/Ctrl variant: inject Ctrl(+Shift)+V/C at once
//   PRESSED --release < HOLD_MS--> inject Ctrl+V / Ctrl+C (Cancel() if armed) --> IDLE
//   PRESSED --HOLD_MS, cannot record (offline, secure field)--> REFUSED --release--> IDLE (no click)
//   HOLDING --other side--> LOCKED (hands-free); LOCKED --press either side--> Finish --> IDLE*
//   HOLDING/LOCKED --Esc--> Cancel --> IDLE (LOCKED longer than escConfirmAfterMs: the first Esc
//     only asks "Esc again to discard"; a second Esc within ESC_CONFIRM_MS cancels)
//   HOLDING/LOCKED --Enter in the dictation's window--> Finish --> IDLE*. That Enter is kept back
//     until the last words are typed, then handed to the app once (extension.js _passEnter).
//   Live HOLDING observes the physical release even across a modifier or modal change.
//   Without that observer, end a press after 2 watchdog ticks of changed modifiers. Mutter
//     can match its release against a different variant and never report it.
//
// The session work (daemon calls, UI, sounds, selection, insertion) is done by the delegate
// (extension.js); this module owns the grabs, the timers and the click/shortcut injection.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ctrlChord} from './inject.js';

export const State = Object.freeze({
    IDLE: 'idle',
    PRESSED: 'pressed',
    HOLDING: 'holding',
    LOCKED: 'locked',
    REFUSED: 'refused',
});

export const Button = Object.freeze({
    REAR: Object.freeze({id: 'rear', mode: 'dictate', settingsKey: 'dictate-key', fallback: 'XF86Launch5', letter: Clutter.KEY_v}),
    FRONT: Object.freeze({id: 'front', mode: 'command', settingsKey: 'command-key', fallback: 'XF86Launch6', letter: Clutter.KEY_c}),
});

const ALLOWED_MODES = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;
const GRAB_FLAGS = Meta.KeyBindingFlags.TRIGGER_RELEASE | Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;
// Mutter matches modifiers exactly, so every variant the user can produce is grabbed.
const VARIANTS = Object.freeze([
    {prefix: '', shift: false, plain: true},
    {prefix: '<Shift>', shift: true, plain: false},
    {prefix: '<Control>', shift: false, plain: false},
    {prefix: '<Control><Shift>', shift: true, plain: false},
]);

export const PTT_CAP_MS = 5 * 60 * 1000;
export const HANDS_FREE_CAP_MS = 15 * 60 * 1000;
const WATCHDOG_MS = 100;
const PROGRESS_MS = 33;
const ESCAPE_RELEASE_GRACE_MS = 1500;
// Plain Enter only: Shift+Enter (new line) and Ctrl+Enter go straight to the app.
const ENTER_KEYS = Object.freeze([
    {accel: 'Return', keyval: Clutter.KEY_Return},
    {accel: 'KP_Enter', keyval: Clutter.KEY_KP_Enter},
]);
// Our injected Enter comes back through the input thread: stay ungrabbed until it has passed.
const ENTER_PASS_MS = 60;
// Hands-free recordings longer than this need a second Esc (product-spec 3.5) ...
export const ESC_CONFIRM_AFTER_MS = 10 * 1000;
// ... within this long after the first one.
export const ESC_CONFIRM_MS = 2000;
// Modifier change must be seen on this many consecutive watchdog ticks (a G-Shift macro on the
// other button holds Shift ~15 ms before its key: that is a lock, handled by _onDown).
const MOD_CHANGE_TICKS = 2;
const MOD_SELF_GRACE_US = 60 * 1000;
const CLICK_MODIFIER_WAIT_MS = 1500;
const MODIFIER_POLL_MS = 15;
const MOD = Clutter.ModifierType;
const MOD_MASK = MOD.SHIFT_MASK | MOD.CONTROL_MASK | MOD.MOD1_MASK | MOD.MOD4_MASK | MOD.MOD5_MASK |
    MOD.SUPER_MASK | MOD.HYPER_MASK | MOD.META_MASK;

/** @returns {number} keyboard modifiers held on the seat (Shift, Ctrl, Alt, Super, AltGr) */
function seatModifiers() {
    try {
        return global.get_pointer()[2] & MOD_MASK;
    } catch {
        return 0;
    }
}

/**
 * @typedef {object} Press
 * @property {object} button Button.REAR or Button.FRONT
 * @property {string} mode 'dictate' | 'command'
 * @property {number} t0 GLib.get_monotonic_time() at the press
 * @property {number} armMs arm delay used for this press
 * @property {number} holdMs hold threshold used for this press
 * @property {number} modalCount Main.modalCount at the press
 * @property {boolean} armed ARM_MS passed
 * @property {boolean} recording HOLD_MS passed and the delegate started recording
 * @property {boolean} locked hands-free
 * @property {boolean} fallback recovery press: its release only injects the click
 * @property {object|null} session owned by the delegate
 */

export class Trigger {
    /**
     * @param {object} params
     * @param {import('gi://Gio').Settings} params.settings extension settings
     * @param {import('./inject.js').KeyInjector} params.keys virtual keyboard
     * @param {object} params.delegate session callbacks (see extension.js)
     */
    constructor({settings, keys, delegate}) {
        this._settings = settings;
        this._keys = keys;
        this._delegate = delegate;
        this._actions = new Map();
        this._timers = new Set();
        this._state = State.IDLE;
        this._press = null;
        this._escape = null;
        this._escapeHeld = false;
        this._escapeTimer = 0;
        this._escapeHandler = null;
        this._enter = new Map(); // action -> {name, accel, keyval}, only while Enter is ours
        this._enterHeld = false;
        this._enterTimer = 0;
        this._enterOwed = null; // {press, keyval, send}: the user's Enter, not in the app yet
        this._enterPassing = 0; // timer: our injected Enter is on its way
        this._popupAllowed = false;
        this._pendingChords = new Map();
        // side-button events that cannot have changed the focused field (hold presses, lock and
        // stop taps, hold releases): [{us, press}]; clicks and shortcuts are left out (they paste)
        this._eventTimes = [];
        this._quietHolds = []; // {from, to}: side button held for Murmur (its autorepeat is quiet too)
        this._eventUs = 0;
        this.grabFailures = [];
        // Test seams (devtools/tests): the caps are contract values.
        this.pttCapMs = PTT_CAP_MS;
        this.handsFreeCapMs = HANDS_FREE_CAP_MS;
        this.escConfirmAfterMs = ESC_CONFIRM_AFTER_MS;
    }

    get state() {
        return this._state;
    }

    /** @returns {Press|null} the active press */
    get press() {
        return this._press;
    }

    /** Accelerators currently grabbed (for diagnostics/tests). */
    get grabbedAccelerators() {
        const accels = [...this._actions.values()].map(a => a.accel);
        if (this._escape)
            accels.push('Escape');
        accels.push(...[...this._enter.values()].map(e => e.accel));
        return accels;
    }

    /** @returns {string[]} accelerators that could not be grabbed */
    enable() {
        this._grabAll();
        this._displayIds = [
            global.display.connect('accelerator-activated',
                (_display, action) => this._dispatch(action, true)),
            global.display.connect('accelerator-deactivated',
                (_display, action) => this._dispatch(action, false)),
            // Enter belongs to Murmur only in the window being dictated into.
            global.display.connect('notify::focus-window', () => this._updateEnterGrab()),
        ];
        this._settingsIds = ['changed::dictate-key', 'changed::command-key'].map(
            signal => this._settings.connect(signal, () => this.regrab()));
        return this.grabFailures;
    }

    disable() {
        this._settingsIds?.forEach(id => this._settings.disconnect(id));
        this._settingsIds = null;
        this._displayIds?.forEach(id => global.display.disconnect(id));
        this._displayIds = null;
        this._endPress('disable');
        // A click waiting for our clipboard restore or for a modifier: never lose it.
        const chords = [...this._pendingChords.values()];
        this._pendingChords.clear();
        for (const keyvals of chords) {
            try {
                this._keys.chord(keyvals);
            } catch (e) {
                logError(e, 'murmur: pending click');
            }
        }
        for (const id of this._timers)
            GLib.source_remove(id);
        this._timers.clear();
        this._escapeTimer = 0;
        this._escapeHeld = false;
        this._escapeHandler = null;
        this._ungrabEscape();
        this._enterTimer = 0;
        this._enterHeld = false;
        this._enterOwed?.send?.();
        this._enterOwed = null;
        this._enterPassing = 0;
        this._ungrabEnter();
        this._ungrabAll();
        this._popupAllowed = false;
    }

    /**
     * Something outside a recording wants the next Escape (the answer bubble). The trigger owns
     * the only Escape grab (Mutter refuses a second one); a recording takes precedence.
     *
     * @param {Function|null} handler called once on Escape while no recording is active
     */
    setEscapeHandler(handler) {
        this._escapeHandler = handler ?? null;
        this._updateEscapeGrab();
    }

    /** Settings changed the keys: re-grab (an active press is ended first). */
    regrab() {
        this._endPress('regrab');
        this._ungrabAll();
        this._grabAll();
        this._safeDelegate('grabsChanged', this.grabFailures);
    }

    /**
     * The daemon failed (Error signal, vanished) while recording: stop without a delegate
     * callback. A held button's release then injects nothing (it was a hold, not a click).
     */
    abortRecording() {
        const press = this._press;
        if (!press || (this._state !== State.HOLDING && this._state !== State.LOCKED))
            return;
        this._clearPressTimers(press);
        press.recording = false;
        if (this._state === State.HOLDING) {
            this._state = State.REFUSED;
        } else {
            this._press = null;
            this._state = State.IDLE;
        }
        this._updateEscapeGrab();
    }

    /**
     * While hands-free, the side buttons also work with a popup menu open (the user opened
     * the Murmur menu to read the live transcript): a click there must still stop recording.
     */
    _syncActionModes() {
        const popup = this._state === State.LOCKED;
        if (popup === this._popupAllowed)
            return;
        this._popupAllowed = popup;
        const modes = popup ? ALLOWED_MODES | Shell.ActionMode.POPUP : ALLOWED_MODES;
        for (const {name} of this._actions.values())
            Main.wm.allowKeybinding(name, modes);
    }

    // ------------------------------------------------------------------ grabs

    _grabAll() {
        this.grabFailures = [];
        for (const button of [Button.REAR, Button.FRONT]) {
            const key = (this._settings.get_string(button.settingsKey) || button.fallback).trim();
            for (const variant of VARIANTS) {
                const accel = `${variant.prefix}${key}`;
                const action = global.display.grab_accelerator(accel, GRAB_FLAGS);
                if (action === Meta.KeyBindingAction.NONE) {
                    this.grabFailures.push(accel);
                    continue;
                }
                const name = Meta.external_binding_name_for_action(action);
                // Without this, WindowManager._filterKeybinding() drops the binding (VERIFIED).
                Main.wm.allowKeybinding(name, ALLOWED_MODES);
                this._actions.set(action, {button, shift: variant.shift, plain: variant.plain, name, accel});
                this._popupAllowed = false;
            }
        }
        if (this.grabFailures.length)
            console.warn(`murmur: could not grab ${this.grabFailures.join(', ')}`);
    }

    _ungrabAll() {
        for (const [action, {name}] of this._actions) {
            global.display.ungrab_accelerator(action);
            Main.wm.allowKeybinding(name, Shell.ActionMode.NONE);
        }
        this._actions.clear();
    }

    _grabEscape() {
        if (this._escape)
            return;
        const action = global.display.grab_accelerator('Escape', GRAB_FLAGS);
        if (action === Meta.KeyBindingAction.NONE) {
            console.warn('murmur: could not grab Escape');
            return;
        }
        const name = Meta.external_binding_name_for_action(action);
        Main.wm.allowKeybinding(name, ALLOWED_MODES);
        this._escape = {action, name};
    }

    _ungrabEscape() {
        if (!this._escape)
            return;
        global.display.ungrab_accelerator(this._escape.action);
        Main.wm.allowKeybinding(this._escape.name, Shell.ActionMode.NONE);
        this._escape = null;
    }

    /**
     * Escape is grabbed only while recording (or while the answer bubble wants it), and until
     * the release of an Escape we took.
     */
    _updateEscapeGrab() {
        const recording = this._state === State.HOLDING || this._state === State.LOCKED;
        if (recording || this._escapeHandler)
            this._grabEscape();
        else if (!this._escapeHeld)
            this._ungrabEscape();
        this._updateEnterGrab();
        this._syncActionModes();
    }

    _grabEnter() {
        if (this._enter.size)
            return;
        for (const {accel, keyval} of ENTER_KEYS) {
            const action = global.display.grab_accelerator(accel, GRAB_FLAGS);
            if (action === Meta.KeyBindingAction.NONE) {
                // Enter then reaches the app as usual; a side button still stops the recording.
                console.warn(`murmur: could not grab ${accel}`);
                continue;
            }
            const name = Meta.external_binding_name_for_action(action);
            // Not in the overview, a menu or a dialog: Enter keeps its own meaning there.
            Main.wm.allowKeybinding(name, Shell.ActionMode.NORMAL);
            this._enter.set(action, {name, accel, keyval});
        }
    }

    _ungrabEnter() {
        for (const [action, {name}] of this._enter) {
            global.display.ungrab_accelerator(action);
            Main.wm.allowKeybinding(name, Shell.ActionMode.NONE);
        }
        this._enter.clear();
    }

    /**
     * Enter is grabbed while recording with the dictation's window focused, until the release of
     * an Enter we took (its autorepeat must not reach the app) and until that Enter was passed on
     * (an impatient second tap must not send the text before its last words).
     */
    _updateEnterGrab() {
        if (this._enterPassing)
            return;
        const recording = this._state === State.HOLDING || this._state === State.LOCKED;
        const press = recording ? this._press : this._enterOwed?.press;
        if (this._enterHeld || (press && this._safeDelegate('takesEnter', press)))
            this._grabEnter();
        else
            this._ungrabEnter();
    }

    _onEnterDown(keyval) {
        this._enterHeld = true;
        this._enterTimer = this._clear(this._enterTimer);
        // If the release is ever lost, give the key back anyway.
        this._enterTimer = this._timeout(ESCAPE_RELEASE_GRACE_MS, () => this._onEnterUp());
        if (this._state !== State.HOLDING && this._state !== State.LOCKED)
            return; // another tap while the first one is still owed to the app
        // Two dictations stopped by Enter in quick succession are sent together, by one Enter.
        this._enterOwed?.send?.();
        this._enterOwed = {press: this._press, keyval, send: null};
        this._finishRecording('enter');
    }

    _onEnterUp() {
        this._enterTimer = this._clear(this._enterTimer);
        this._enterTimer = this._afterDispatch(() => {
            this._enterTimer = 0;
            this._enterHeld = false;
            this._sendEnter();
            this._updateEnterGrab();
        });
    }

    /**
     * The dictation is in the app: pass the user's Enter on, once. Waits for the physical key to
     * come up, because Mutter drops a press of a key that another keyboard already holds down.
     *
     * @param {Press} press the recording that the Enter stopped
     * @param {boolean} deliver false: the target is gone, forget the Enter
     * @returns {Promise<void>} resolves when the key was injected or forgotten
     */
    releaseEnter(press, deliver) {
        const owed = this._enterOwed;
        if (owed?.press !== press)
            return Promise.resolve();
        if (!deliver) {
            this._enterOwed = null;
            this._updateEnterGrab();
            return Promise.resolve();
        }
        return new Promise(resolve => {
            owed.send = resolve;
            this._sendEnter();
        });
    }

    _sendEnter() {
        const owed = this._enterOwed;
        if (!owed?.send || this._enterHeld)
            return;
        this._enterOwed = null;
        if (this._safeDelegate('takesEnter', owed.press)) {
            this._ungrabEnter(); // our own grab would swallow the injected key
            this._enterPassing = this._timeout(ENTER_PASS_MS, () => {
                this._enterPassing = 0;
                this._updateEnterGrab(); // a recording may have started meanwhile
            });
            this._keys.chord([owed.keyval]);
        } else {
            this._updateEnterGrab();
        }
        owed.send();
    }

    // ------------------------------------------------------------------ timers

    _timeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), () => {
            this._timers.delete(id);
            try {
                fn();
            } catch (e) {
                logError(e, 'murmur: trigger timer');
            }
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(id);
        return id;
    }

    /**
     * Run fn once Mutter is done with the current key event. A key's own release handler must
     * never ungrab that key: Mutter still uses the binding when the handler returns, and freeing
     * it there corrupts memory and can crash the whole session.
     */
    _afterDispatch(fn) {
        return this._timeout(0, fn);
    }

    /** fn returns true to keep running */
    _interval(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            if (fn())
                return GLib.SOURCE_CONTINUE;
            this._timers.delete(id);
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(id);
        return id;
    }

    _clear(id) {
        if (id && this._timers.delete(id))
            GLib.source_remove(id);
        return 0;
    }

    _clearPressTimers(press) {
        if (!press)
            return;
        press.armTimer = this._clear(press.armTimer);
        press.holdTimer = this._clear(press.holdTimer);
        press.progressTimer = this._clear(press.progressTimer);
        press.watchdogTimer = this._clear(press.watchdogTimer);
        press.capTimer = this._clear(press.capTimer);
        press.releaseTimer = this._clear(press.releaseTimer);
    }

    // ------------------------------------------------------------------ events

    _dispatch(action, down) {
        if (this._escape && action === this._escape.action) {
            this._guarded(null, down, () => (down ? this._onEscapeDown() : this._onEscapeUp()));
            return;
        }
        const enter = this._enter.get(action);
        if (enter) {
            this._guarded(null, down, () => (down ? this._onEnterDown(enter.keyval) : this._onEnterUp()));
            return;
        }
        const grab = this._actions.get(action);
        if (!grab)
            return;
        this._eventUs = GLib.get_monotonic_time();
        this._guarded(grab, down, () => (down ? this._onDown(grab) : this._onUp(grab)));
    }

    /** Remember the event being handled as one that injected nothing into the app. */
    _noteQuietEvent(press = null) {
        this._eventTimes.push({us: this._eventUs, press});
        if (this._eventTimes.length > 8)
            this._eventTimes.shift();
    }

    /**
     * Was this input a side-button event? The idle monitor fires its user-active watch while
     * Mutter processes an input event, right before the key binding runs: the side button's own
     * handler follows within a fraction of a millisecond.
     *
     * @param {number} us GLib.get_monotonic_time() when the watch fired
     * @returns {boolean}
     */
    handledEventNear(us) {
        return this._eventTimes.some(e => e.us >= us - 500 && e.us - us < 2000) ||
            this._quietHolds.some(h => us >= h.from - 500 && us <= h.to + 2000);
    }

    /** Is a side button down right now (a press being timed, held or recording)? */
    get pressActive() {
        return !!this._press;
    }

    /** A hold that injected nothing: its whole span (incl. key autorepeat) was the side button. */
    _noteQuietHold(press) {
        if (!press || !Number.isFinite(press.t0))
            return;
        this._quietHolds.push({from: press.t0, to: this._eventUs});
        if (this._quietHolds.length > 8)
            this._quietHolds.shift();
    }

    /**
     * Safety rule 2: on any exception the pending click is still injected and the state
     * goes back to IDLE (copy/paste must never be lost).
     *
     * @param {object|null} grab the grabbed variant, null for timers/Escape
     * @param {boolean} down press (true) or release (false)
     * @param {Function} fn handler
     */
    _guarded(grab, down, fn) {
        try {
            fn();
        } catch (e) {
            logError(e, 'murmur: trigger');
            this._recover(grab, down);
        }
    }

    _recover(grab, down) {
        const press = this._press;
        const wasPressed = this._state === State.PRESSED;
        try {
            this._clearPressTimers(press);
            this._press = null;
            this._state = State.IDLE;
            if (press?.session)
                this._safeDelegate('aborted', press, 'error');
        } catch (e) {
            logError(e, 'murmur: trigger recovery');
        }
        try {
            if (grab && !grab.plain) {
                if (down)
                    this._keys.chord(ctrlChord(grab.button.letter, grab.shift));
            } else if (grab && down) {
                // Its release will inject the click.
                this._press = this._newPress(grab.button, {fallback: true});
                this._state = State.PRESSED;
            } else if (grab && press && press.button === grab.button && (wasPressed || press.fallback)) {
                this._keys.chord(ctrlChord(press.button.letter, false));
            } else if (!grab && press && wasPressed) {
                // A timer failed before the hold threshold: degrade to a plain click.
                this._press = this._newPress(press.button, {fallback: true});
                this._state = State.PRESSED;
            }
        } catch (e) {
            logError(e, 'murmur: trigger recovery injection');
        }
        try {
            this._updateEscapeGrab();
        } catch (e) {
            logError(e, 'murmur: trigger recovery escape');
        }
    }

    _safeDelegate(method, ...args) {
        try {
            return this._delegate[method]?.(...args);
        } catch (e) {
            logError(e, `murmur: delegate ${method}`);
            return undefined;
        }
    }

    _newPress(button, extra = {}) {
        return {
            button,
            mode: button.mode,
            t0: GLib.get_monotonic_time(),
            armMs: 0,
            holdMs: 0,
            modalCount: Main.modalCount,
            armed: false,
            recording: false,
            locked: false,
            fallback: false,
            session: null,
            beginUs: 0,
            armTimer: 0,
            holdTimer: 0,
            progressTimer: 0,
            watchdogTimer: 0,
            releaseTimer: 0,
            keycode: 0,
            capTimer: 0,
            mods: 0,
            modTicks: 0,
            escArmedUs: 0,
            ...extra,
        };
    }

    _onDown(grab) {
        this._delegate.activity?.();
        switch (this._state) {
        case State.IDLE:
        case State.REFUSED:
            this._downFromIdle(grab);
            return;
        case State.PRESSED:
            // A second press before the hold threshold: the pending press can only be a click.
            this._resolveClick();
            this._downFromIdle(grab);
            return;
        case State.HOLDING:
            this._noteQuietEvent();
            if (grab.button !== this._press.button)
                this._lock();
            else
                this._finishRecording(); // same button again: its release was lost
            return;
        case State.LOCKED:
            this._noteQuietEvent();
            this._finishRecording(); // click either side stops hands-free
        }
    }

    _downFromIdle(grab) {
        if (this._state === State.REFUSED) {
            // The refused hold's release will be ignored (stale).
            this._press = null;
            this._state = State.IDLE;
        }
        if (!grab.plain) {
            // G-Shift macro or a keyboard modifier: the matching shortcut at once, never a hold.
            this._inject(grab.button.letter, grab.shift);
            return;
        }
        if (this._passthroughWanted()) {
            // Paused or fullscreen app: plain copy/paste, no dictation. The shortcut is a
            // complete tap at the press instead of "key down now, key up on release": a Ctrl
            // held by our virtual keyboard is part of the seat-wide modifier mask, so Mutter
            // would resolve the side button's release as <Control>XF86Launch5 (release_pending
            // FALSE) and never report it - Ctrl+V would stay down and autorepeat (VERIFIED in
            // the headless harness: 28 pastes until the next press).
            this._inject(grab.button.letter, false);
            return;
        }
        this._startPress(grab.button);
    }

    _passthroughWanted() {
        if (this._settings.get_boolean('paused'))
            return true;
        return !!global.display.focus_window?.is_fullscreen();
    }

    _startPress(button) {
        const holdMs = Math.max(100, this._settings.get_int('hold-threshold-ms'));
        const armMs = Math.min(Math.max(0, this._settings.get_int('arm-delay-ms')), holdMs);
        const press = this._newPress(button, {armMs, holdMs, mods: seatModifiers()});
        // Use the user's actual binding, including a remapped side button.
        const event = Clutter.get_current_event?.();
        if (event?.type() === Clutter.EventType.KEY_PRESS)
            press.keycode = event.get_key_code();
        this._press = press;
        this._state = State.PRESSED;
        this._noteQuietEvent(press); // forgotten again if it turns out to be a click
        this._delegate.pressStarted(press);
        press.armTimer = this._timeout(armMs, () => this._timerGuard(press, () => this._onArmTime(press)));
        press.holdTimer = this._timeout(holdMs, () => this._timerGuard(press, () => this._onHoldTime(press)));
        press.watchdogTimer = this._interval(WATCHDOG_MS, () => this._watchdog(press));
    }

    _timerGuard(press, fn) {
        if (press !== this._press)
            return;
        try {
            fn();
        } catch (e) {
            logError(e, 'murmur: trigger timer');
            this._recover(null, false);
        }
    }

    _onArmTime(press) {
        press.armTimer = 0;
        if (this._state !== State.PRESSED || press.armed)
            return;
        press.armed = true;
        this._delegate.armReached(press);
        if (press.holdMs > press.armMs) {
            const span = (press.holdMs - press.armMs) * 1000;
            const startUs = press.t0 + press.armMs * 1000;
            press.progressTimer = this._interval(PROGRESS_MS, () => {
                if (press !== this._press || this._state !== State.PRESSED) {
                    press.progressTimer = 0;
                    return false;
                }
                const progress = Math.min(1, Math.max(0, (GLib.get_monotonic_time() - startUs) / span));
                this._safeDelegate('armProgress', press, progress);
                return true;
            });
        }
    }

    _onHoldTime(press) {
        press.holdTimer = 0;
        if (this._state !== State.PRESSED)
            return;
        press.progressTimer = this._clear(press.progressTimer);
        if (!press.armed) {
            press.armTimer = this._clear(press.armTimer);
            press.armed = true;
            this._delegate.armReached(press);
        }
        if (this._delegate.holdReached(press)) {
            this._state = State.HOLDING;
            press.recording = true;
            press.beginUs = GLib.get_monotonic_time();
            press.capTimer = this._timeout(this.pttCapMs, () => this._timerGuard(press, () => this._finishRecording()));
            this._updateEscapeGrab();
        } else {
            // Offline, secure field, daemon error: it was a hold, so its release injects nothing.
            press.watchdogTimer = this._clear(press.watchdogTimer);
            this._state = State.REFUSED;
        }
    }

    // The live input watch runs just before Mutter dispatches shortcuts. Give
    // accelerator-deactivated the first chance, then handle a swallowed release.
    observeRelease(event) {
        const press = this._press;
        if (this._state !== State.HOLDING || !press?.session?.stream || !press.keycode ||
            press.releaseTimer || event.get_key_code() !== press.keycode)
            return;
        const us = GLib.get_monotonic_time();
        press.releaseTimer = this._timeout(0, () => this._timerGuard(press, () => {
            press.releaseTimer = 0;
            if (this._state !== State.HOLDING)
                return;
            this._eventUs = us;
            this._onUp({button: press.button});
        }));
    }

    /**
     * Without a physical release observer Mutter may hide the release when a
     * modal opens or the keyboard modifiers change. End those presses early.
     *
     * @param {Press} press the press being watched
     * @returns {boolean} keep watching
     */
    _watchdog(press) {
        if (press !== this._press) {
            press.watchdogTimer = 0;
            return false;
        }
        if (this._state === State.HOLDING && press.session?.stream && press.keycode &&
            this._delegate.observingLiveInput) {
            // Keep recording for the clipboard during Ctrl+Tab and Alt+Tab.
            if (Main.modalCount !== press.modalCount || this._modifiersChanged(press))
                press.session.stream.stopped ??= 'input';
            return true;
        }
        if (Main.modalCount === press.modalCount) {
            if (!this._modifiersChanged(press))
                return true;
            // Shift/Ctrl/Alt/Super went down during the press: the release will be matched
            // against <Mod>XF86Launch5, which Mutter ignores (release_pending FALSE) - it would
            // never reach us. End the press now: a click (once the modifier is up) or Finish.
            press.watchdogTimer = 0;
            try {
                if (this._state === State.PRESSED)
                    this._resolveClick({waitForModifiers: true});
                else if (this._state === State.HOLDING)
                    this._finishRecording('modifiers');
            } catch (e) {
                logError(e, 'murmur: trigger watchdog');
                this._recover(null, false);
            }
            return false;
        }
        press.watchdogTimer = 0;
        try {
            if (this._state === State.PRESSED) {
                this._clearPressTimers(press);
                this._press = null;
                this._state = State.IDLE;
                this._delegate.aborted(press, 'modal');
            } else if (this._state === State.HOLDING) {
                this._finishRecording('modal');
            }
        } catch (e) {
            logError(e, 'murmur: trigger watchdog');
            this._recover(null, false);
        }
        return false;
    }

    /** @returns {boolean} the keyboard modifiers differ from the press for MOD_CHANGE_TICKS ticks */
    _modifiersChanged(press) {
        // Our own chords (the selection probe's Ctrl+C) put Ctrl on the seat for a moment.
        if (GLib.get_monotonic_time() - (this._keys?.lastUs ?? 0) < MOD_SELF_GRACE_US)
            return false;
        if (seatModifiers() === press.mods) {
            press.modTicks = 0;
            return false;
        }
        press.modTicks++;
        return press.modTicks >= MOD_CHANGE_TICKS;
    }

    _onUp(grab) {
        const press = this._press;
        if (!press || press.button !== grab.button) {
            // A stale release: variant, passthrough, lock key, stop click, refused/aborted hold.
            return;
        }
        switch (this._state) {
        case State.PRESSED:
            this._resolveClick();
            return;
        case State.REFUSED:
            this._noteQuietEvent();
            this._noteQuietHold(press);
            this._press = null;
            this._state = State.IDLE;
            return;
        case State.HOLDING:
            this._noteQuietEvent();
            this._noteQuietHold(press);
            this._finishRecording();
            return;
        case State.LOCKED:
            // hands-free: releasing the button keeps recording
            this._noteQuietEvent();
            this._noteQuietHold(press);
        }
    }

    /** Released before HOLD_MS: hand the app its normal Ctrl+V / Ctrl+C. */
    _resolveClick({waitForModifiers = false} = {}) {
        const press = this._press;
        // a click pastes or copies: its press no longer counts as input that changed nothing
        this._eventTimes = this._eventTimes.filter(e => e.press !== press);
        this._clearPressTimers(press);
        this._press = null;
        this._state = State.IDLE;
        if (!press.fallback)
            this._safeDelegate('clicked', press); // Cancel() if armed; stops a selection probe
        this._inject(press.button.letter, false, {waitForModifiers});
    }

    /**
     * Inject a click's / variant's shortcut. Ctrl+V waits (<= ~160 ms) for a pending clipboard
     * restore of our own last insertion, so the user pastes their clipboard and not the
     * dictation again. With waitForModifiers, a held Shift/Alt/... is waited out first (the
     * user's release was lost under it; the injected Ctrl+V must stay a plain paste).
     */
    _inject(letter, shift, {waitForModifiers = false} = {}) {
        const keyvals = ctrlChord(letter, shift);
        if (waitForModifiers && (seatModifiers() & ~MOD.CONTROL_MASK)) {
            const deadline = GLib.get_monotonic_time() + CLICK_MODIFIER_WAIT_MS * 1000;
            const id = this._interval(MODIFIER_POLL_MS, () => {
                if ((seatModifiers() & ~MOD.CONTROL_MASK) && GLib.get_monotonic_time() < deadline)
                    return true;
                this._pendingChords.delete(id);
                this._inject(letter, shift);
                return false;
            });
            this._pendingChords.set(id, keyvals);
            return;
        }
        const wait = letter === Clutter.KEY_v ? Number(this._safeDelegate('beforePaste')) || 0 : 0;
        if (wait <= 0) {
            this._keys.chord(keyvals);
            return;
        }
        const id = this._timeout(wait, () => {
            this._pendingChords.delete(id);
            this._keys.chord(keyvals);
        });
        this._pendingChords.set(id, keyvals);
    }

    _lock() {
        const press = this._press;
        this._state = State.LOCKED;
        press.locked = true;
        press.releaseTimer = this._clear(press.releaseTimer);
        press.watchdogTimer = this._clear(press.watchdogTimer);
        press.capTimer = this._clear(press.capTimer);
        const elapsedMs = (GLib.get_monotonic_time() - press.beginUs) / 1000;
        press.capTimer = this._timeout(Math.max(0, this.handsFreeCapMs - elapsedMs),
            () => this._timerGuard(press, () => this._finishRecording()));
        this._syncActionModes();
        this._safeDelegate('locked', press);
    }

    _finishRecording(reason = undefined) {
        const press = this._press;
        this._clearPressTimers(press);
        this._press = null;
        this._state = State.IDLE;
        this._updateEscapeGrab();
        try {
            this._delegate.finished(press, {handsFree: press.locked, reason});
        } catch (e) {
            // Never leave the daemon recording: discard the session instead.
            logError(e, 'murmur: finishing a recording');
            this._safeDelegate('aborted', press, 'error');
        }
    }

    _onEscapeDown() {
        this._escapeHeld = true;
        this._escapeTimer = this._clear(this._escapeTimer);
        // If the Escape release is ever lost, give the key back anyway.
        this._escapeTimer = this._timeout(ESCAPE_RELEASE_GRACE_MS, () => {
            this._escapeTimer = 0;
            this._escapeHeld = false;
            this._updateEscapeGrab();
        });
        if (this._state !== State.HOLDING && this._state !== State.LOCKED) {
            const handler = this._escapeHandler;
            this._escapeHandler = null;
            try {
                handler?.();
            } catch (e) {
                logError(e, 'murmur: escape handler');
            }
            return;
        }
        const press = this._press;
        const nowUs = GLib.get_monotonic_time();
        if (this._state === State.LOCKED && (nowUs - press.beginUs) / 1000 >= this.escConfirmAfterMs &&
            !(press.escArmedUs && nowUs - press.escArmedUs <= ESC_CONFIRM_MS * 1000)) {
            // A long hands-free recording: one stray Esc must not discard minutes of speech.
            press.escArmedUs = nowUs;
            this._safeDelegate('escapePending', press, ESC_CONFIRM_MS);
            return;
        }
        this._clearPressTimers(press);
        this._press = null;
        this._state = State.IDLE;
        this._updateEnterGrab();
        this._syncActionModes();
        this._safeDelegate('escaped', press);
    }

    _onEscapeUp() {
        this._escapeTimer = this._clear(this._escapeTimer);
        this._escapeTimer = this._afterDispatch(() => {
            this._escapeTimer = 0;
            this._escapeHeld = false;
            this._updateEscapeGrab();
        });
    }

    /** disable()/regrab(): end an active press through the delegate. */
    _endPress(reason) {
        const press = this._press;
        const state = this._state;
        if (!press)
            return;
        this._clearPressTimers(press);
        this._press = null;
        this._state = State.IDLE;
        this._updateEscapeGrab();
        if (state === State.HOLDING || state === State.LOCKED)
            this._safeDelegate('finished', press, {handsFree: press.locked, reason});
        else if (state === State.PRESSED && !press.fallback)
            this._safeDelegate('aborted', press, reason);
    }
}

// ---------------------------------------------------------------------- remap detection

const G203_KEYBOARD = 'Logitech G203 LIGHTSYNC Gaming Mouse Keyboard';
const HWDB_FILE = '/etc/udev/hwdb.d/70-murmur-g203.hwdb';

function readText(path, cancellable) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).load_contents_async(cancellable, (file, res) => {
            try {
                const [, bytes] = file.load_contents_finish(res);
                resolve(new TextDecoder().decode(bytes));
            } catch {
                resolve(null);
            }
        });
    });
}

function fileExists(path, cancellable) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).query_info_async('standard::type', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, cancellable, (file, res) => {
                try {
                    file.query_info_finish(res);
                    resolve(true);
                } catch {
                    resolve(false);
                }
            });
    });
}

/**
 * Is packaging/70-murmur-g203.hwdb in effect? Read-only: the mouse keyboard interface's udev
 * properties (KEYBOARD_KEY_70019=f14, KEYBOARD_KEY_70006=f15); when the mouse is not plugged
 * in, whether the hwdb file is installed.
 *
 * @param {Gio.Cancellable} cancellable cancelled in disable()
 * @returns {Promise<boolean>}
 */
export async function remapInstalled(cancellable) {
    const devices = await readText('/proc/bus/input/devices', cancellable);
    for (const block of (devices ?? '').split(/\n\s*\n/)) {
        if (!block.includes(`N: Name="${G203_KEYBOARD}"`))
            continue;
        const handler = block.match(/^H: Handlers=.*\b(event\d+)\b/m)?.[1];
        if (!handler)
            continue;
        // eslint-disable-next-line no-await-in-loop
        const dev = (await readText(`/sys/class/input/${handler}/dev`, cancellable))?.trim();
        if (!dev)
            continue;
        // eslint-disable-next-line no-await-in-loop
        const udev = await readText(`/run/udev/data/c${dev}`, cancellable);
        if (udev !== null) {
            return /^E:KEYBOARD_KEY_70019=f14$/m.test(udev) &&
                /^E:KEYBOARD_KEY_70006=f15$/m.test(udev);
        }
    }
    return fileExists(HWDB_FILE, cancellable);
}
