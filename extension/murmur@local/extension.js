// extension.js - Murmur: push-to-talk AI dictation on the mouse side buttons (GNOME Shell 50).
//
// Wiring and the per-session flow (docs/INTERFACES.md sections 1-3):
//   trigger.js   grabs the remapped side buttons, decides click / hold / hands-free
//   daemon.js    io.murmur.Daemon1 client (Arm/Begin/Finish/Cancel/Pasted, signals)
//   inject.js    virtual keyboard, insertion (IM commit or clipboard paste), selection capture
//   answer.js    the command-mode answer bubble (Copy / Insert below)
//   inhibit.js   idle inhibitor while recording (the screen lock would cut hands-free short)
//   sounds.js    start/stop/error cues
//   indicator.js top-bar capsule (ext-ui track; API in docs/DAEMON-INTERNALS.md section E)
// This class is the trigger's delegate: it owns the sessions.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {AnswerBubble, DISMISS_MS} from './answer.js';
import {DaemonClient} from './daemon.js';
import {AudioDucker} from './duck.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';
import {IdleInhibitor} from './inhibit.js';
import {KeyInjector, TextInjector, focusInfo} from './inject.js';
import {MurmurIndicator} from './indicator.js';
import {Sounds} from './sounds.js';
import {State, Trigger, remapInstalled} from './trigger.js';

const FINISH_TIMEOUT_MS = 20000; // safety rule 5
// Enter stops a dictation and waits for its last words (normally 0.4-0.7 s). Never longer than
// this: then it goes to the app anyway and the full text to the clipboard.
const ENTER_WAIT_MS = 2500;
const HISTORY_LIMIT = 5;
const HISTORY_REFRESH_MS = 400;
// Sessions finished by disable() (screen lock) whose Result can no longer arrive: after the
// next enable their text is looked up in the daemon history and put on the clipboard.
const ORPHAN_MAX_AGE_MS = 30 * 60 * 1000;
const RECOVER_POLL_MS = 1000;
const RECOVER_TRIES = 40;

const MSG_OFFLINE = 'Murmur daemon offline';
const MSG_STOPPED = 'Murmur daemon stopped';
const MSG_SECURE = 'Secure field';
const MSG_SECRET = 'Password manager content — not sent';
const MSG_TIMEOUT = 'Murmur timed out';
const MSG_FOCUS_CHANGED = 'Focus changed — press Ctrl+V to paste';
const MSG_KEYS_HELD = 'Keys were held down — press Ctrl+V to paste';
const MSG_REMOTE = 'Remote desktop — press Ctrl+V to paste';
const MSG_NEED_SELECTION = 'Select the text to change first';
const LABEL_NEED_SELECTION = 'Select text first';
const MSG_DICTATION_COPIED = 'Full dictation copied';
const MSG_PARTIAL_COPIED = 'Partial dictation copied';
const MSG_ANSWER_COPIED = 'Answer copied — press Ctrl+V to paste';
const MSG_RECOVERED = 'Finished while the screen was locked — press Ctrl+V to paste';
const MSG_ESC_AGAIN = 'Esc again to discard';
const MSG_START_FAILED = 'Could not start the Murmur service';

// Show the shortcut for the destination, even if dictation began in another app.
function copiedLabel() {
    try {
        const target = focusInfo();
        if (target.win)
            return target.terminal ? 'Copied · Ctrl+Shift+V' : 'Copied · Ctrl+V';
    } catch {
        // The window may be disappearing during delivery.
    }
    return 'Copied';
}

// Browsers and editors reuse the same Meta.Window across tabs. Ignore the
// common unsaved-document marker and unread counts, which can change as we type.
function documentTitle(win) {
    return (win?.get_title() ?? '').replace(/^(?:[*•●]|\(\d+\))\s*/u, '').trimEnd();
}

const COPIED_MESSAGES = {focus: MSG_FOCUS_CHANGED, modifiers: MSG_KEYS_HELD, remote: MSG_REMOTE};

// Module scope on purpose: survives disable()/enable() (the screen lock disables the extension).
const orphans = [];

/** Index right after Activities in the left box (the user's logo menu sits before it). */
function leftBoxIndexAfterActivities() {
    const box = Main.panel._leftBox;
    const activities = Main.panel.statusArea.activities?.container;
    const index = activities ? box.get_children().indexOf(activities) : -1;
    return index + 1;
}

/** GetHistory ts (ISO 8601 string or epoch seconds/ms) -> epoch ms, NaN if unknown. */
function tsMs(ts) {
    if (typeof ts === 'number')
        return ts > 1e12 ? ts : ts * 1000;
    if (typeof ts === 'string')
        return Date.parse(ts);
    return NaN;
}

/**
 * The history entry produced for an orphaned session: same session id when the daemon reports
 * one, else the first entry of a matching mode written after the session was finished.
 *
 * @param {object} orphan {sid, mode, finishedMs}
 * @param {object[]} items GetHistory() newest first
 * @param {Set<object>} used entries already given to another orphan
 * @returns {object|null}
 */
export function matchOrphan(orphan, items, used = new Set()) {
    const modeOk = m => (orphan.mode === 'command' ? m === 'command' || m === 'write' : m === orphan.mode);
    const exact = items.find(it => it?.session && it.session === orphan.sid);
    if (exact)
        return String(exact.text ?? '').trim() ? exact : null;
    for (const it of [...items].reverse()) {
        if (!it || used.has(it) || it.session || !String(it.text ?? '').trim() || !modeOk(it.mode))
            continue;
        if (tsMs(it.ts) >= orphan.finishedMs - 1500)
            return it;
    }
    return null;
}

export default class MurmurExtension extends Extension {
    enable() {
        try {
            this._enable();
        } catch (e) {
            // A half-enabled extension would leave grabs or devices behind: undo, then report.
            try {
                this.disable();
            } catch (e2) {
                logError(e2, 'murmur: cleanup after failed enable');
            }
            throw e;
        }
    }

    _enable() {
        this._settings = this.getSettings();
        this._shuttingDown = false;
        this._sessions = new Map();
        this._liveTyping = false;
        this._cleanDictation = false;
        this._typing = Promise.resolve();
        this._timers = new Set();
        this._counter = 0;
        this._remapOk = null;
        this._historyTimer = 0;
        this._answer = null;
        this._recovering = null;
        this._recoverTries = 0;
        // Test seams (devtools/tests): safety rule 5 value, answer bubble lifetime.
        this.finishTimeoutMs = FINISH_TIMEOUT_MS;
        this.enterWaitMs = ENTER_WAIT_MS;
        this.answerDismissMs = DISMISS_MS;
        this._cancellable = new Gio.Cancellable();
        this._inhibitor = new IdleInhibitor();
        this._ducker = new AudioDucker(getMixerControl, this._settings);
        this._ducker.start();

        this._indicator = new MurmurIndicator(this);
        Main.panel.addToStatusArea('murmur', this._indicator, leftBoxIndexAfterActivities(), 'left');
        this._indicatorIds = [
            this._indicator.connect('history-activated', (_indicator, text) => this._onHistoryActivated(text)),
            this._indicator.connect('start-service', () => this._onStartService()),
        ];
        // If anything else destroys the capsule (e.g. the panel), stop talking to it.
        this._indicatorDestroyId = this._indicator.connect('destroy', () => {
            this._closeAnswer();
            this._indicator = null;
            this._indicatorIds = [];
            this._indicatorDestroyId = 0;
        });
        // The Shell tears its UI down on exit without disabling extensions: stop the daemon
        // watch first so a vanishing daemon cannot call into half-destroyed widgets.
        this._shutdownId = global.connect('shutdown', () => {
            this._shuttingDown = true;
            this._daemon?.disable();
        });

        this._keys = new KeyInjector();
        this._keys.enable();
        this._injector = new TextInjector({keys: this._keys, settings: this._settings});
        this._injector.isSideButtonInput = us => !!this._trigger?.handledEventNear(us);
        this._injector.isSideButtonHeld = () => !!this._trigger?.pressActive;
        this._injector.onKeyRelease = event => this._trigger?.observeRelease(event);
        this._injector.enable();
        this._sounds = new Sounds(this.path, this._settings);

        this._daemon = new DaemonClient({
            online: () => this._onDaemonOnline(),
            offline: wasOnline => this._onDaemonOffline(wasOnline),
            level: (sid, rms, peak) => this._onLevel(sid, rms, peak),
            partial: (sid, text) => this._onPartial(sid, text),
            result: (sid, text, meta) => this._onResult(sid, text, meta),
            error: (sid, code, message) => this._onDaemonError(sid, code, message),
            status: status => this._onStatus(status),
        });
        this._daemon.enable();

        this._trigger = new Trigger({settings: this._settings, keys: this._keys, delegate: this});
        this.grabsChanged(this._trigger.enable());
    }

    disable() {
        this._closeAnswer();
        // Order matters: the trigger may still Finish/Cancel through the daemon client.
        this._trigger?.disable();
        this._trigger = null;
        // Results that can no longer reach us (the screen lock disables the extension): look
        // them up in the history after the next enable.
        for (const session of this._sessions?.values() ?? []) {
            if (session.begun && session.finished)
                orphans.push({sid: session.sid, mode: session.mode, finishedMs: session.finishedMs || Date.now()});
        }
        if (this._recovering)
            orphans.push(...this._recovering);
        this._recovering = null;
        orphans.splice(0, Math.max(0, orphans.length - 5));
        for (const id of this._timers ?? [])
            GLib.source_remove(id);
        this._timers?.clear();
        this._historyTimer = 0;
        for (const session of this._sessions?.values() ?? []) {
            session.probe?.abandon();
            this._forget(session);
        }
        this._ducker?.destroy();
        this._ducker = null;
        this._inhibitor?.destroy();
        this._inhibitor = null;
        this._cancellable?.cancel();
        this._cancellable = null;
        this._daemon?.disable();
        this._daemon = null;
        this._injector?.disable();
        this._injector = null;
        this._keys?.disable();
        this._keys = null;
        this._sounds?.destroy();
        this._sounds = null;
        if (this._shutdownId)
            global.disconnect(this._shutdownId);
        this._shutdownId = 0;
        const indicator = this._indicator;
        this._indicator = null;
        if (indicator) {
            for (const id of this._indicatorIds ?? [])
                indicator.disconnect(id);
            if (this._indicatorDestroyId)
                indicator.disconnect(this._indicatorDestroyId);
            indicator.destroy();
        }
        this._indicatorIds = [];
        this._indicatorDestroyId = 0;
        this._settings = null;
    }

    // ------------------------------------------------------------------ helpers

    /** Indicator calls never break input handling (safety rule 2). */
    _ui(method, ...args) {
        if (this._shuttingDown)
            return;
        try {
            this._indicator?.[method]?.(...args);
        } catch (e) {
            logError(e, `murmur: indicator.${method}`);
        }
    }

    _setState(state, opts = {}) {
        this._ui('setState', state, opts);
    }

    _restState() {
        return this._daemon?.online ? 'idle' : 'offline';
    }

    /** The capsule shows an active press/recording: outcomes of older sessions stay silent. */
    _uiBusy() {
        const state = this._trigger?.state;
        if (state === State.HOLDING || state === State.LOCKED)
            return true;
        return state === State.PRESSED && !!this._trigger.press?.session?.uiArmed;
    }

    _timeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers.delete(id);
            try {
                fn();
            } catch (e) {
                logError(e, 'murmur: timer');
            }
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(id);
        return id;
    }

    _clearTimeout(id) {
        if (id && this._timers?.delete(id))
            GLib.source_remove(id);
        return 0;
    }

    /** A real failure: amber triangle, error cue, unread badge until the menu shows it. */
    _error(message, {sound = true} = {}) {
        this._setState('error', {message});
        if (sound)
            this._sounds?.play('error');
    }

    /** A deliberate refusal (secure field, daemon offline): same flash, no unread badge. */
    _refuse(message) {
        this._setState('error', {message, badge: false});
        this._sounds?.play('error');
    }

    _armContext(session) {
        const info = session.info;
        let accurate = false;
        try {
            accurate = this._settings.get_boolean('accuracy-mode');
        } catch (e) {
            console.debug(`murmur: accuracy-mode: ${e.message}`);
        }
        return {
            app_id: info.appId,
            wm_class: info.wmClass,
            title: info.title,
            is_terminal: info.terminal,
            clean_dictation: session.stream?.clean,
            polish: this._settings.get_string('polish-mode'),
            quality: accurate ? 'accurate' : 'fast',
        };
    }

    /** Hold an idle inhibitor while a session records or waits for its result. */
    _syncInhibit() {
        this._syncDuck();
        if (!this._inhibitor)
            return;
        const state = this._trigger?.state;
        let wanted = state === State.HOLDING || state === State.LOCKED;
        for (const session of this._sessions?.values() ?? []) {
            if (session.begun)
                wanted = true;
        }
        this._inhibitor.set(wanted);
    }

    /**
     * Mute other apps' audio only while actually recording (HOLDING / hands-free LOCKED); the
     * moment the button is released (or recording is cancelled / fails) they play again.
     */
    _syncDuck() {
        if (!this._ducker)
            return;
        const state = this._trigger?.state;
        // holdReached runs just before the trigger switches to HOLDING: count begun sessions too
        let recording = state === State.HOLDING || state === State.LOCKED;
        for (const session of this._sessions?.values() ?? []) {
            if (session.begun && !session.finished)
                recording = true;
        }
        this._ducker.set(recording && !!this._settings?.get_boolean('mute-audio'));
    }

    _refreshHistorySoon() {
        this._historyTimer = this._clearTimeout(this._historyTimer);
        this._historyTimer = this._timeout(HISTORY_REFRESH_MS, () => {
            this._historyTimer = 0;
            this._refreshHistory();
        });
    }

    _refreshHistory() {
        if (!this._daemon?.online)
            return;
        this._daemon.getHistory(HISTORY_LIMIT)
            .then(items => this._ui('setHistory', items.slice(0, HISTORY_LIMIT)))
            .catch(e => console.debug(`murmur: GetHistory: ${e.message}`));
    }

    // ------------------------------------------------------------------ trigger delegate

    /** Any side-button key arrived: the remap is evidently working. */
    activity() {
        if (this._remapOk === false) {
            this._remapOk = true;
            this._ui('setRemapInstalled', true);
        }
    }

    /** The trigger is about to inject the user's Ctrl+V: put their clipboard back first. */
    beforePaste() {
        return this._injector?.prepareUserPaste() ?? 0;
    }

    grabsChanged(failures) {
        if (failures.length) {
            this._remapOk = false;
            this._ui('setRemapInstalled', false);
            return;
        }
        remapInstalled(this._cancellable).then(ok => {
            if (!this._indicator || this._remapOk === true)
                return;
            this._remapOk = ok;
            this._ui('setRemapInstalled', ok);
        }).catch(e => console.debug(`murmur: remap check: ${e.message}`));
    }

    pressStarted(press) {
        // A side-button press dismisses an answer that is still shown.
        this._closeAnswer();
        const info = focusInfo();
        press.session = {
            sid: `${GLib.get_monotonic_time()}-${++this._counter}`,
            mode: press.mode,
            info,
            win: info.win,
            title: documentTitle(info.win),
            focus: Main.inputMethod?.currentFocus ?? null,
            modalCount: press.modalCount,
            armed: false,
            uiArmed: false,
            begun: false,
            finished: false,
            finishedMs: 0,
            handsFree: false,
            refused: null,
            daemonError: null,
            probe: null,
            beginUs: 0,
            timeoutId: 0,
        };
    }

    get observingLiveInput() {
        return this._injector?.observingLiveInput;
    }

    _watchLiveTarget(session) {
        if (session.mode !== 'dictate' || !this._liveTyping || session.stream)
            return;
        // Snapshot this once so prompt, filtering and spacing agree for the entire recording.
        const clean = this._cleanDictation && this._settings.get_boolean('clean-dictation');
        const stream = {written: '', latest: '', stopped: null, queued: false, clean};
        // A slow final from a previous hold must precede the next phrase in
        // the same window. Queue the new stream without blocking its predecessor.
        for (const other of this._sessions.values()) {
            if (other.win === session.win && other.stream)
                stream.previous = other.stream.done;
        }
        stream.done = new Promise(resolve => (stream.complete = resolve));
        session.stream = stream;
        this._injector.watchLive(stream);
        // Latch changes even if the user returns before the next partial or
        // while the last clipboard read is in flight. Never retarget a suffix.
        const check = () => {
            if (session.win !== global.display.focus_window ||
                session.title !== documentTitle(session.win))
                stream.stopped ??= 'focus';
        };
        stream.focusId = global.display.connect('notify::focus-window', check);
        stream.titleId = session.win?.connect('notify::title', check);
        check();
    }

    _forget(session) {
        if (this._sessions.get(session.sid) !== session)
            return;
        this._sessions.delete(session.sid);
        const stream = session.stream;
        if (stream) {
            this._injector?.unwatchLive(stream);
            stream.complete(stream.previous);
        }
        if (stream?.focusId)
            global.display.disconnect(stream.focusId);
        if (stream?.titleId)
            session.win.disconnect(stream.titleId);
    }

    armReached(press) {
        const session = press.session;
        if (session.info.password) {
            // Never open the microphone for a password field. Known now: no "keep holding" fill,
            // the refusal is shown at HOLD_MS (a click before that still pastes).
            session.refused = MSG_SECURE;
            return;
        }
        if (!this._daemon.online)
            return; // refused at HOLD_MS unless the daemon appears before
        session.uiArmed = true;
        this._setState('armed', {mode: session.mode, progress: 0});
        this._sessions.set(session.sid, session);
        this._watchLiveTarget(session);
        session.armed = true;
        this._daemon.arm(session.sid, session.mode, this._armContext(session)).then(ok => {
            if (!ok && !session.finished)
                session.daemonError ??= {code: 'internal', message: 'Murmur daemon did not answer'};
        });
        if (session.mode === 'command')
            session.probe = this._injector.captureSelection({terminal: session.info.terminal});
    }

    armProgress(press, progress) {
        if (press.session?.uiArmed)
            this._setState('armed', {mode: press.mode, progress});
    }

    holdReached(press) {
        const session = press.session;
        let refusal = session.refused;
        let badge = false;
        if (!refusal && !this._daemon.online)
            refusal = MSG_OFFLINE;
        if (!refusal && session.probe?.result?.via === 'secret')
            refusal = MSG_SECRET;
        if (!refusal && session.daemonError) {
            refusal = session.daemonError.message || session.daemonError.code;
            badge = true; // a real failure, not a refusal
        }
        if (refusal) {
            session.probe?.abandon();
            if (session.armed)
                this._daemon.cancel(session.sid);
            this._forget(session);
            if (badge)
                this._error(refusal);
            else
                this._refuse(refusal);
            return false;
        }
        if (!session.armed) {
            // The daemon appeared between ARM_MS and HOLD_MS: Arm now, Begin right after.
            this._sessions.set(session.sid, session);
            this._watchLiveTarget(session);
            session.armed = true;
            this._daemon.arm(session.sid, session.mode, this._armContext(session));
        }
        this._watchLiveTarget(session);
        this._daemon.begin(session.sid);
        session.begun = true;
        session.beginUs = GLib.get_monotonic_time();
        this._ui('setPartial', '');
        this._setState('listening', {mode: session.mode, startedUs: session.beginUs});
        this._sounds.play('start');
        this._syncInhibit();
        return true;
    }

    clicked(press) {
        const session = press.session;
        if (!session)
            return;
        session.probe?.abandon();
        if (session.armed)
            this._daemon?.cancel(session.sid);
        this._forget(session);
        if (session.uiArmed)
            this._setState(this._restState());
    }

    locked(press) {
        const session = press.session;
        session.handsFree = true;
        this._setState('locked', {mode: session.mode, startedUs: session.beginUs});
        this._syncInhibit();
    }

    /** A long hands-free recording got one Esc: ask for a second one. */
    escapePending(press, ms) {
        const session = press.session;
        if (!session)
            return;
        this._setState('locked', {mode: session.mode, startedUs: session.beginUs, notice: session.stream ? "Esc again to stop" : MSG_ESC_AGAIN, noticeMs: ms});
    }

    finished(press, {handsFree, reason} = {}) {
        const session = press.session;
        if (!session)
            return;
        if (session.stream && (reason === 'modifiers' || reason === 'modal'))
            session.stream.stopped ??= reason;
        if (handsFree) {
            // Hands-free side buttons also work with the Murmur menu open: close it so the
            // text goes into the app window rather than counting as "focus changed".
            if (this._indicator?.menu?.isOpen && !this._shuttingDown) {
                try {
                    this._indicator.menu.close();
                } catch (e) {
                    logError(e, 'murmur: closing the menu');
                }
            }
            // A live stream stays bound to its original target, including hands-free.
            if (!session.stream) {
                session.win = global.display.focus_window ?? null;
                session.modalCount = Main.modalCount;
            }
        }
        this._finish(session, !!handsFree, reason === 'disable' || reason === 'regrab');
        if (reason === 'enter')
            this._holdEnter(session, press);
    }

    /**
     * Does an Enter pressed now belong to this dictation? Only in the window that gets its text:
     * while the user works in another window, Enter is theirs and the recording goes on.
     */
    takesEnter(press) {
        const session = press.session;
        const win = global.display.focus_window;
        if (session?.mode !== 'dictate' || !win || Main.modalCount !== session.modalCount)
            return false;
        // Without live typing, a hands-free dictation goes to the window focused at its end.
        return win === session.win || (press.locked && !session.stream && !session.finished);
    }

    /** The user pressed Enter to stop: keep it back until the last words are in the app. */
    _holdEnter(session, press) {
        session.enterPress = press;
        if (session.stream?.stopped) {
            // Nothing more will be typed here (the text goes to the clipboard): no reason to wait.
            this._passEnter(session);
            return;
        }
        session.enterTimer = this._timeout(this.enterWaitMs, () => {
            session.enterTimer = 0;
            // Later words must not land in the emptied field of a message that was just sent.
            session.enterLate = true;
            if (session.stream)
                session.stream.stopped ??= 'enter';
            this._passEnter(session);
        });
    }

    /**
     * Hand the user's own Enter to the app: exactly one per physical press, never on Murmur's
     * initiative, and never into another window.
     */
    async _passEnter(session) {
        const press = session.enterPress;
        if (!press)
            return;
        session.enterPress = null;
        session.enterTimer = this._clearTimeout(session.enterTimer);
        try {
            await this._injector?.settleBeforeEnter();
            await this._injector?.dropSuggestion(session); // one that came up since
            await this._trigger?.releaseEnter(press, session.stream?.stopped !== 'password');
            // The field was sent or moved to a new line: the next dictation starts fresh.
            this._injector?.forgetInsertion(session.win);
        } catch (e) {
            logError(e, 'murmur: passing Enter on');
        }
    }

    escaped(press) {
        this._abort(press);
    }

    aborted(press) {
        this._abort(press);
    }

    _abort(press) {
        const session = press.session;
        if (!session)
            return;
        session.probe?.abandon();
        if (session.armed)
            this._daemon?.cancel(session.sid);
        this._forget(session);
        if (session.uiArmed || session.begun)
            this._setState(this._restState());
        this._syncInhibit();
    }

    _finish(session, handsFree, quiet) {
        session.finished = true;
        session.finishedMs = Date.now();
        session.handsFree = handsFree;
        if (!quiet) {
            this._setState('processing', {mode: session.mode});
            this._sounds.play('stop');
        }
        const send = result => {
            if (!this._daemon || !this._sessions.has(session.sid))
                return;
            if (result?.via === 'secret') {
                // The selection came from a password manager: never send it, nor the request.
                this._daemon.cancel(session.sid);
                this._forget(session);
                this._syncInhibit();
                if (!quiet && !this._uiBusy())
                    this._refuse(MSG_SECRET);
                return;
            }
            const extra = {hands_free: handsFree};
            if (session.mode === 'command')
                extra.selection = result?.text ?? '';
            this._daemon.finish(session.sid, extra);
            session.timeoutId = this._timeout(this.finishTimeoutMs, () => this._onSessionTimeout(session));
        };
        const probe = session.probe;
        if (probe && !probe.done && !quiet)
            probe.promise.then(send);
        else
            send(probe?.result ?? null);
        this._syncInhibit();
    }

    _onSessionTimeout(session) {
        session.timeoutId = 0;
        if (this._sessions.get(session.sid) !== session)
            return;
        this._forget(session);
        this._syncInhibit();
        this._interrupted(session, MSG_TIMEOUT);
    }

    // With no Result, preserve the most recent usable partial. An explicit
    // cancellation never comes here and never replaces the clipboard.
    _interrupted(session, message) {
        const stream = session?.stream;
        const report = copied => {
            if (!this._uiBusy())
                this._error(copied ? `${message} — ${MSG_PARTIAL_COPIED}` : message);
        };
        if (!this._injector || !stream?.latest.trim() || stream.stopped === 'password') {
            report(false);
            return;
        }
        this._injector.copyLive(stream.latest).then(report).catch(() => report(false));
    }

    // ------------------------------------------------------------------ daemon events

    _onStatus(status) {
        this._liveTyping = status.live_typing === true;
        this._cleanDictation = status.clean_dictation === true;
        this._ui('setStatus', status);
    }

    _onDaemonOnline() {
        if (!this._uiBusy())
            this._setState('idle');
        this._daemon.getStatus()
            .then(status => this._onStatus(status))
            .catch(e => console.debug(`murmur: GetStatus: ${e.message}`));
        this._refreshHistory();
        this._recoverOrphans();
    }

    _onDaemonOffline(wasOnline) {
        this._liveTyping = false;
        this._cleanDictation = false;
        let lost = false;
        let partial = null;
        for (const session of [...this._sessions.values()]) {
            if (!session.armed || session.received)
                continue;
            // The daemon dropped these sessions with its bus name: no Result/Error will come.
            session.timeoutId = this._clearTimeout(session.timeoutId);
            session.probe?.abandon();
            session.armed = false;
            this._forget(session);
            lost ||= session.begun;
            if (session.stream?.latest)
                partial = session;
        }
        const press = this._trigger?.press;
        if (press?.session?.begun && (this._trigger.state === State.HOLDING || this._trigger.state === State.LOCKED)) {
            this._trigger.abortRecording();
            lost = true;
        }
        this._syncInhibit();
        if (lost && wasOnline) {
            // 'offline' becomes the base state first, so the error returns to 'offline' when it
            // times out (the indicator only learns online/offline from setState).
            this._setState('offline');
            this._interrupted(partial, MSG_STOPPED);
        } else if (!this._uiBusy()) {
            this._setState('offline');
        }
    }

    _isRecording(sid) {
        const session = this._trigger?.press?.session;
        return !!session && session.sid === sid && session.begun && !session.finished;
    }

    _onLevel(sid, rms, peak) {
        if (this._isRecording(sid))
            this._ui('setLevel', rms, peak);
    }

    _onPartial(sid, text) {
        if (this._isRecording(sid))
            this._ui('setPartial', text);
        const session = this._sessions.get(sid);
        if (session?.stream && session.begun && !session.received)
            this._typeLive(session, text);
    }

    // Live sends cumulative text. Serialize commits, coalesce bursts during a slow
    // paste, and only advance the prefix once the editor has received the suffix.
    _typeLive(session, text) {
        const stream = session.stream;
        stream.latest = text;
        if (stream.previous) {
            stream.waiting ??= stream.previous.then(() => {
                stream.previous = null;
                return this._typeLive(session, stream.latest);
            });
            return stream.waiting;
        }
        if (stream.queued || stream.stopped)
            return this._typing;
        stream.queued = true;
        const injector = this._injector;
        const active = () => this._injector === injector && !stream.stopped &&
            this._sessions.get(session.sid) === session;
        this._typing = this._typing.then(async () => {
            while (active() && stream.latest !== stream.written) {
                const next = stream.latest;
                if (!next.startsWith(stream.written)) {
                    stream.stopped = 'revision';
                    break;
                }
                if (!next.trim())
                    break;
                const reason = await injector.insertLive(next.slice(stream.written.length),
                    session, active);
                if (reason) {
                    stream.stopped ??= reason;
                    break;
                }
                stream.written = next;
            }
        }).catch(e => {
            stream.stopped = 'error';
            logError(e, 'murmur: live typing');
        }).finally(() => {
            stream.queued = false;
        });
        return this._typing;
    }

    _onDaemonError(sid, code, message) {
        const session = this._sessions.get(sid);
        if (!session || session.received)
            return;
        const text = message || code;
        if (!session.finished) {
            session.daemonError = {code, message: text};
            if (!session.begun)
                return; // shown at HOLD_MS; a click stays a click
            // Failed while recording: stop; the button's release injects nothing.
            this._forget(session);
            session.probe?.abandon();
            this._trigger.abortRecording();
            this._syncInhibit();
            this._interrupted(session, text);
            return;
        }
        this._forget(session);
        session.timeoutId = this._clearTimeout(session.timeoutId);
        this._syncInhibit();
        this._interrupted(session, text);
        this._passEnter(session);
        this._refreshHistorySoon();
    }

    _onResult(sid, text, meta) {
        const session = this._sessions.get(sid);
        if (!session || session.received)
            return;
        if (!session.finished) {
            if (!session.begun)
                return; // a Result before Begin breaks the contract: ignore it
            // The daemon ended the session on its own (audio.max_session_s): stop recording here
            // too and deliver the text like any other result.
            if (this._isRecording(sid)) {
                this._trigger.abortRecording();
                this._sounds?.play('stop');
            }
            if (session.handsFree && !session.stream) {
                session.win = global.display.focus_window ?? null;
                session.modalCount = Main.modalCount;
            }
            session.finished = true;
            session.finishedMs = Date.now();
            session.probe?.abandon();
        }
        session.timeoutId = this._clearTimeout(session.timeoutId);
        session.received = true;
        this._deliver(session, text ?? '', meta ?? {}).catch(async e => {
            logError(e, 'murmur: delivering a result');
            // A disappearing window or input method can throw during the final
            // focus check, even when the last partial was already delivered.
            if (session.stream && session.stream.stopped !== 'password' && text &&
                this._sessions.get(sid) === session && this._injector &&
                await this._injector.copyLive(text).catch(() => false)) {
                if (!this._uiBusy())
                    this._setState('copied', {mode: session.mode, message: MSG_DICTATION_COPIED, label: copiedLabel()});
            } else if (!this._uiBusy()) {
                this._error('Could not insert the text');
            }
        }).then(() => this._passEnter(session)).finally(() => {
            this._forget(session);
            this._syncInhibit();
        });
        this._refreshHistorySoon();
    }

    async _deliver(session, text, meta) {
        const t0 = GLib.get_monotonic_time();
        const busy = this._uiBusy();
        const show = (state, opts = {}) => {
            if (!busy && !this._uiBusy())
                this._setState(state, {mode: session.mode, ...opts});
        };
        const kind = meta.kind || (text ? 'insert' : 'empty');
        if (kind === 'need_selection') {
            // An edit command with nothing selected: a visible hint, nothing inserted.
            if (!busy) {
                this._setState('hint', {mode: session.mode, message: MSG_NEED_SELECTION, label: LABEL_NEED_SELECTION});
                this._sounds?.play('error');
            }
            return;
        }
        if (kind === 'empty' || !text) {
            show('empty');
            return;
        }
        if (kind === 'answer') {
            // A command answered a question: show it, never replace the selection, never touch
            // the clipboard unless the user picks Copy.
            this._showAnswer(session, text, busy);
            this._daemon?.pasted(session.sid, false, (GLib.get_monotonic_time() - t0) / 1000);
            return;
        }
        if (session.stream) {
            const injector = this._injector;
            await this._typeLive(session, text);
            if (!injector || this._injector !== injector)
                return;
            const {written, stopped} = session.stream;
            // Switching after the last partial still means the user moved on.
            // Leave any prefix alone and make the entire result pasteable.
            const blocked = stopped === 'password' ? stopped : injector.liveBlock(session) || stopped;
            const ok = !blocked && written === text;
            this._daemon?.pasted(session.sid, ok, (GLib.get_monotonic_time() - t0) / 1000);
            if (ok) {
                await injector.dropSuggestion(session);
                injector.rememberLive(session, text);
                show('success');
            } else if (blocked === 'password') {
                if (!busy)
                    this._refuse(MSG_SECURE);
            } else if (await injector.copyLive(text)) {
                show('copied', {message: MSG_DICTATION_COPIED, label: copiedLabel()});
            }
            return;
        }
        const result = await this._injector.insert(text, {
            win: session.enterLate ? null : session.win, modalCount: session.modalCount, mode: session.mode,
        });
        const pasteMs = (GLib.get_monotonic_time() - t0) / 1000;
        switch (result.method) {
        case 'im':
        case 'clipboard':
            show('success');
            this._daemon?.pasted(session.sid, true, pasteMs);
            break;
        case 'copied':
            show('copied', {message: COPIED_MESSAGES[result.reason] ?? MSG_FOCUS_CHANGED});
            this._daemon?.pasted(session.sid, false, pasteMs);
            break;
        case 'refused':
            if (!busy)
                this._refuse(MSG_SECURE);
            this._daemon?.pasted(session.sid, false, pasteMs);
            break;
        default:
            show('empty');
        }
    }

    // ------------------------------------------------------------------ answers

    _showAnswer(session, text, busy) {
        this._closeAnswer();
        const anchor = this._indicator?.anchorActor ?? this._indicator;
        if (!anchor) {
            this._injector?.copy(text); // no capsule to anchor to: keep the answer somewhere
            return;
        }
        const bubble = new AnswerBubble({
            anchor,
            text,
            canInsert: !session.info.terminal && !session.info.remote && !!session.win,
            onAction: action => this._onAnswerAction(bubble, session, text, action),
            dismissMs: this.answerDismissMs,
        });
        this._answer = bubble;
        this._trigger?.setEscapeHandler(() => bubble.close('escape'));
        if (!busy)
            this._setState('answer', {mode: 'command', message: text});
    }

    /** Dismiss the answer bubble without acting on it (a side-button press, disable). */
    _closeAnswer() {
        const bubble = this._answer;
        if (!bubble)
            return;
        this._answer = null;
        this._trigger?.setEscapeHandler(null);
        bubble.destroy();
    }

    _onAnswerAction(bubble, session, text, action) {
        if (this._answer === bubble) {
            this._answer = null;
            this._trigger?.setEscapeHandler(null);
        }
        if (action === 'copy') {
            this._injector?.copy(text);
            if (!this._uiBusy())
                this._setState('copied', {mode: 'command', message: MSG_ANSWER_COPIED});
        } else if (action === 'insert') {
            this._insertBelow(session, text);
        }
    }

    _insertBelow(session, text) {
        if (!this._injector)
            return;
        this._injector.insertAfterSelection(text, {win: session.win, modalCount: session.modalCount}).then(result => {
            if (this._uiBusy())
                return;
            switch (result.method) {
            case 'im':
            case 'clipboard':
                this._setState('success', {mode: 'command'});
                break;
            case 'copied':
                this._setState('copied', {mode: 'command', message: COPIED_MESSAGES[result.reason] ?? MSG_FOCUS_CHANGED});
                break;
            case 'refused':
                this._refuse(MSG_SECURE);
                break;
            }
        }).catch(e => logError(e, 'murmur: insert below'));
    }

    // ------------------------------------------------------------------ recovery

    /** Results of sessions cut off by the screen lock: find them in the history, copy them. */
    _recoverOrphans() {
        if (this._recovering || !orphans.length)
            return;
        const now = Date.now();
        this._recovering = orphans.splice(0).filter(o => now - o.finishedMs < ORPHAN_MAX_AGE_MS);
        this._recoverTries = 0;
        this._recoverStep();
    }

    _recoverStep() {
        if (!this._recovering?.length || !this._daemon?.online) {
            if (this._recovering && !this._recovering.length)
                this._recovering = null;
            return;
        }
        this._daemon.getHistory(20).then(items => {
            if (!this._recovering)
                return; // disabled meanwhile (the orphans went back to the module list)
            const used = new Set();
            const found = [];
            this._recovering = this._recovering.filter(orphan => {
                const hit = matchOrphan(orphan, items, used);
                if (!hit)
                    return true;
                used.add(hit);
                found.push(hit);
                return false;
            });
            if (found.length) {
                this._injector?.copy(found.map(it => String(it.text)).join('\n\n'));
                if (!this._uiBusy())
                    this._setState('copied', {message: MSG_RECOVERED});
            }
            if (this._recovering.length && ++this._recoverTries < RECOVER_TRIES)
                this._timeout(RECOVER_POLL_MS, () => this._recoverStep());
            else
                this._recovering = null; // never produced (failed or too old): give up quietly
        }).catch(e => {
            console.debug(`murmur: recovery: ${e.message}`);
            if (this._recovering && ++this._recoverTries < RECOVER_TRIES)
                this._timeout(RECOVER_POLL_MS, () => this._recoverStep());
        });
    }

    // ------------------------------------------------------------------ menu actions

    _onHistoryActivated(text) {
        if (!text)
            return;
        this._injector?.copy(text);
        if (!this._uiBusy())
            this._setState('copied');
    }

    _onStartService() {
        if (!this._daemon || this._daemon.online)
            return;
        this._daemon.start().then(ok => {
            if (!ok && this._daemon && !this._daemon.online && !this._uiBusy())
                this._error(MSG_START_FAILED);
        });
    }
}
