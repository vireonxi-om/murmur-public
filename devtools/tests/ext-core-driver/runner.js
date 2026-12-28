// ext-core test plan (TEST ONLY). Runs inside the isolated headless shell next to murmur@local.
// Emits real F14/F15 (+Shift/Ctrl, Esc) key holds through its own virtual keyboard, talks to
// devtools/fake-daemon.py on the private bus and to the GTK test clients, and checks what the
// apps received, what the daemon was called with (timestamps) and what the indicator was told.
// Results: $MURMUR_TEST_OUT/ext-core-results.json (+ ext-core-tests.jsonl), then DONE.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';

import {
    nowUs, sleep, waitFor, appendLine, readJsonLines, clipboardGet, clipboardSet, summarize,
    ClientChannel, fakeControl, fakeConfigure, nameHasOwner,
} from './util.js';

const OUT = GLib.getenv('MURMUR_TEST_OUT');
const UUID = 'murmur@local';
const KEY = {F14: 184, F15: 185, F16: 186, LEFTSHIFT: 42, LEFTCTRL: 29, LEFTALT: 56, TAB: 15, ESC: 1, ENTER: 28, KPENTER: 96};
const P = Clutter.KeyState.PRESSED;
const R = Clutter.KeyState.RELEASED;
const CTRL = 4;
const SHIFT = 1;
const WIN = {
    test: 'Murmur Test Client',
    tvIm: 'Murmur TextView IM',
    tvNoIm: 'Murmur TextView noIM',
    termIm: 'Murmur Terminal IM',
    termNoIm: 'Murmur Terminal noIM',
    password: 'Murmur Password',
};
const CLIENT_NAMES = {test: null, tvIm: 'tv-im', tvNoIm: 'tv-noim', termIm: 'term-im', termNoIm: 'term-noim', password: 'pw'};
const IM_EXPECTED = {test: true, tvIm: true, tvNoIm: false, termIm: true, termNoIm: false, password: true};
const ACCELS = ['XF86Launch5', 'XF86Launch6'].flatMap(k =>
    ['', '<Shift>', '<Control>', '<Control><Shift>'].map(p => `${p}${k}`));
const GRAB_FLAGS = Meta.KeyBindingFlags.TRIGGER_RELEASE | Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;

const DEFAULT_PLAN = [
    'units', 'click_paste', 'click_copy', 'slow_click_paste', 'slow_click_copy', 'variants',
    'live_typing', 'live_fallback', 'live_spacing', 'live_filter', 'live_target', 'live_app_switch',
    'enter_stops', 'enter_hands_free', 'enter_edges', 'enter_plain', 'grab_release', 'live_suggestions',
    'hold_dictate_im', 'mute_audio', 'hold_dictate_clipboard', 'terminal_im', 'terminal_clipboard',
    'command_selection', 'command_write', 'command_terminal', 'answer', 'answer_actions', 'empty_kinds',
    'focus_changed', 'hands_free', 'esc_cancel', 'esc_cancel_locked', 'esc_confirm', 'daemon_error',
    'error_mid_recording', 'password', 'secret_probe', 'fullscreen_passthrough', 'paused_passthrough',
    'modal_watchdog', 'modifier_release', 'caps', 'overlap', 'timeout', 'history_activated',
    'daemon_offline', 'daemon_stop_error', 'start_service', 'daemon_finished', 'leading_space',
    'shift_paste', 'click_after_insert', 'rich_clipboard', 'slow_owner', 'restore_timing',
    'menu_handsfree', 'accuracy_mode', 'screen_lock', 'settings_timing', 'settings_regrab', 'sounds',
    'lifecycle', 'im_large_commit',
].join(',');

const MULTI = 'Line one — ünïcødé ✓ 🎤\nLine two: “quotes”, <tags> & a\ttab\n\nLast line.';
// Client commands that edit a field the way a user would by typing or clicking. The clients do
// it programmatically (no input event), so the driver adds a 1-px pointer nudge: real edits
// always come with input, and Murmur's leading-space rule relies on seeing it (inject.js).
const USER_EDIT_CMDS = new Set(['clear', 'set_text', 'select', 'select_all', 'feed']);

function inOrder(seq, wanted) {
    let i = 0;
    for (const s of seq) {
        if (s === wanted[i])
            i++;
        if (i === wanted.length)
            return true;
    }
    return false;
}

class TestContext {
    constructor(name) {
        this.name = name;
        this.checks = [];
        this.data = {};
    }

    check(name, ok, detail = {}) {
        this.checks.push({name, ok: !!ok, ...detail});
        return !!ok;
    }
}

export class Runner {
    constructor() {
        this.plan = (GLib.getenv('MURMUR_EXTCORE_PLAN') || DEFAULT_PLAN).split(',').map(s => s.trim()).filter(Boolean);
        this.results = {plan: this.plan, tests: {}, started_us: nowUs()};
        this.ui = [];
        this.down = new Set();
        this.clients = Object.fromEntries(Object.entries(CLIENT_NAMES).map(([k, n]) => [k, new ClientChannel(OUT, n)]));
    }

    get m() {
        return Main.extensionManager.lookup(UUID)?.stateObj ?? null;
    }

    // ------------------------------------------------------------------ plumbing

    async run() {
        try {
            if (Main.layoutManager._startingUp) {
                await new Promise(resolve => {
                    const id = Main.layoutManager.connect('startup-complete', () => {
                        Main.layoutManager.disconnect(id);
                        resolve();
                    });
                });
            }
            this.seat = global.stage.context.get_backend().get_default_seat();
            this.kbd = this.seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
            this.ptr = this.seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
            for (const ch of Object.values(this.clients)) {
                const send = ch.send.bind(ch);
                ch.rawSend = send;
                ch.send = async (cmd, timeoutMs) => {
                    const ack = await send(cmd, timeoutMs);
                    if (USER_EDIT_CMDS.has(cmd.cmd)) {
                        // A real edit comes with a key or a click (pointer motion alone can't edit
                        // text, and Murmur's spacing gate ignores it): tap Shift into the window.
                        this._userKeyTap();
                        await sleep(25); // a real edit is never within ms of the next press
                    }
                    return ack;
                };
            }
            // The headless pointer starts on the hot corner: move it away (warps skip barriers).
            this.seat.warp_pointer(800, 450);
            if (Main.overview.visible)
                Main.overview.hide();
            await sleep(200);
            GLib.file_set_contents(`${OUT}/driver-ready`, `${nowUs()}\n`);
            await this._setup();
            for (const name of this.plan) {
                const fn = this[`_t_${name}`];
                const t = new TestContext(name);
                const t0 = nowUs();
                try {
                    if (!fn)
                        throw new Error('unknown test');
                    // eslint-disable-next-line no-await-in-loop
                    await Promise.race([fn.call(this, t), sleep(60000).then(() => {
                        throw new Error('test timed out (60 s)');
                    })]);
                } catch (e) {
                    t.check('no exception', false, {error: `${e}`, stack: `${e?.stack ?? ''}`.split('\n').slice(0, 6)});
                }
                // eslint-disable-next-line no-await-in-loop
                await this._cleanupAfterTest(t);
                const rec = {
                    verdict: t.checks.length && t.checks.every(c => c.ok) ? 'PASS' : 'FAIL',
                    ms: Math.round((nowUs() - t0) / 1000),
                    checks: t.checks,
                    data: t.data,
                };
                this.results.tests[name] = rec;
                appendLine(`${OUT}/ext-core-tests.jsonl`, {test: name, ...rec});
                log(`ext-core-driver: ${name}: ${rec.verdict} (${rec.checks.filter(c => c.ok).length}/${rec.checks.length})`);
            }
        } catch (e) {
            this.results.fatal = `${e}\n${e?.stack ?? ''}`;
            logError(e, 'ext-core-driver');
        } finally {
            const tests = Object.values(this.results.tests);
            this.results.summary = {
                tests: tests.length,
                passed: tests.filter(r => r.verdict === 'PASS').length,
                checks: tests.reduce((n, r) => n + r.checks.length, 0),
                checks_passed: tests.reduce((n, r) => n + r.checks.filter(c => c.ok).length, 0),
                failed: Object.entries(this.results.tests).filter(([, r]) => r.verdict !== 'PASS').map(([k]) => k),
                total_ms: Math.round((nowUs() - this.results.started_us) / 1000),
            };
            GLib.file_set_contents(`${OUT}/ext-core-results.json`, JSON.stringify(this.results, null, 2));
            GLib.file_set_contents(`${OUT}/DONE`, 'ext-core\n');
        }
    }

    async _setup() {
        const ext = await waitFor(() => {
            const e = Main.extensionManager.lookup(UUID);
            return e?.state === ExtensionState.ACTIVE && e.stateObj?._trigger ? e : null;
        }, 15000);
        if (!ext)
            throw new Error(`${UUID} not ACTIVE: state=${Main.extensionManager.lookup(UUID)?.state} error=${Main.extensionManager.lookup(UUID)?.error}`);
        // Non-IM continuation spacing (inject.js spaceFromHistory) would make unrelated cases that
        // clear a field and dictate again depend on each other: off, except in _t_leading_space.
        ext.stateObj._injector.continuationMs = 0;
        for (const title of Object.values(WIN)) {
            // eslint-disable-next-line no-await-in-loop
            if (!await waitFor(() => this._win(title), 25000))
                throw new Error(`client window "${title}" did not appear`);
        }
        if (!await waitFor(() => nameHasOwner('io.murmur.FakeControl'), 20000, 50))
            throw new Error('fake daemon not on the bus');
        // Clients map their windows at different times and each new window takes the focus:
        // wait until every client is ready and nothing has changed focus for 800 ms.
        for (const ch of Object.values(this.clients)) {
            // eslint-disable-next-line no-await-in-loop
            if (!await waitFor(() => ch.events().some(e => e.ev === 'ready'), 20000, 50))
                throw new Error(`client ${ch.name} not ready`);
        }
        await waitFor(() => {
            const last = Math.max(...Object.values(this.clients).map(ch =>
                ch.events().filter(e => e.ev === 'window_active').at(-1)?.t_us ?? 0));
            return nowUs() - last > 800000;
        }, 8000, 50);
        this._wrapIndicator();
        if (!await waitFor(() => this.m._daemon?.online, 5000))
            throw new Error('daemon client did not go online');
        this.results.setup = {
            grabbed: this.m._trigger.grabbedAccelerators,
            grab_failures: this.m._trigger.grabFailures,
            windows: Object.values(WIN).map(t => ({title: t, wm_class: this._win(t)?.get_wm_class()})),
            indicator_is_stub: Array.isArray(this.m._indicator.calls),
        };
    }

    async _cleanupAfterTest(t) {
        try {
            for (const code of [...this.down])
                this.key(code, R); // a test that failed half-way may have left a key down
            await this._sanitize();
            await fakeConfigure({queue: [], result_delay_ms: 120});
            const m = this.m;
            if (m?._trigger && m._trigger.state !== 'idle') {
                await waitFor(() => m._trigger.state === 'idle', 2000);
                t.data.left_state = m._trigger.state;
            }
            await sleep(150);
        } catch (e) {
            t.data.cleanup_error = `${e}`;
        }
    }

    _wrapIndicator() {
        const ind = this.m?._indicator;
        if (!ind || ind.__extcoreWrapped)
            return;
        ind.__extcoreWrapped = true;
        for (const method of ['setState', 'setLevel', 'setPartial', 'setStatus', 'setHistory', 'setRemapInstalled']) {
            const orig = ind[method]?.bind(ind);
            if (!orig)
                continue;
            ind[method] = (...args) => {
                let copy;
                try {
                    copy = JSON.parse(JSON.stringify(args));
                } catch {
                    copy = [`${args[0]}`];
                }
                this.ui.push({t_us: nowUs(), method, args: copy});
                return orig(...args);
            };
        }
    }

    uiCalls(since, method = 'setState') {
        return this.ui.filter(c => c.t_us >= since && c.method === method);
    }

    states(since) {
        return this.uiCalls(since).map(c => c.args[0]);
    }

    _win(title) {
        return global.get_window_actors().map(a => a.meta_window).find(w => w?.get_title() === title) ?? null;
    }

    async _sanitize() {
        if (Main.overview.visible) {
            Main.overview.hide();
            await waitFor(() => !Main.overview.visible && !Main.overview.animationInProgress, 2000);
        }
        Main.panel.menuManager?.activeMenu?.close();
        await waitFor(() => Main.modalCount === 0, 2000);
    }

    async _focus(key) {
        await this._sanitize();
        const win = this._win(WIN[key]);
        if (!win)
            throw new Error(`window ${WIN[key]} not found`);
        for (let attempt = 0; attempt < 4; attempt++) {
            win.activate(global.get_current_time());
            // eslint-disable-next-line no-await-in-loop
            await waitFor(() => global.display.focus_window === win, 2000);
            // eslint-disable-next-line no-await-in-loop
            await this.clients[key].send({cmd: 'focus'});
            if (IM_EXPECTED[key])
                // eslint-disable-next-line no-await-in-loop
                await waitFor(() => !!Main.inputMethod.currentFocus, 1500);
            // eslint-disable-next-line no-await-in-loop
            await sleep(80);
            if (global.display.focus_window === win)
                return win;
        }
        throw new Error(`could not focus ${WIN[key]}`);
    }

    key(code, state) {
        const t = nowUs();
        this.kbd.notify_key(t, code, state);
        if (state === P)
            this.down.add(code);
        else
            this.down.delete(code);
        return t;
    }

    async tap(code, holdMs) {
        const t0 = this.key(code, P);
        await sleep(holdMs);
        const t1 = this.key(code, R);
        return {t0, t1};
    }

    fake() {
        return readJsonLines(`${OUT}/fake-daemon.jsonl`);
    }

    fakeCalls(since, method = null) {
        return this.fake().filter(r => r.ev === 'call' && r.t_us >= since && (!method || r.method === method));
    }

    fakeEmits(since, signal) {
        return this.fake().filter(r => r.ev === 'emit' && r.t_us >= since && r.signal === signal);
    }

    clientKeys(key, since, pred = () => true, kind = 'key_pressed') {
        return this.clients[key].since(since, e => e.ev === kind && pred(e));
    }

    async textOf(key) {
        return (await this.clients[key].send({cmd: 'state'}))?.text ?? null;
    }

    async waitText(key, since, text, timeoutMs = 3000) {
        return waitFor(() => this.clients[key].since(since, e =>
            (e.ev === 'text_changed' || e.ev === 'entry_changed') && e.text === text)[0], timeoutMs);
    }

    async waitClipboard(text, timeoutMs = 1500) {
        return waitFor(async () => (await clipboardGet()) === text, timeoutMs, 10);
    }

    termText(key) {
        try {
            const [, bytes] = GLib.file_get_contents(`${OUT}/term-${CLIENT_NAMES[key]}.bin`);
            return new TextDecoder().decode(bytes);
        } catch {
            return null;
        }
    }

    /** Session timings measured from the key events: daemon call arrival vs press/release. */
    sessionTimes(t0, t1) {
        const arm = this.fakeCalls(t0, 'Arm')[0];
        const sid = arm?.args.session;
        const of = method => this.fakeCalls(t0, method).find(c => c.args.session === sid);
        const begin = of('Begin');
        const finish = of('Finish');
        const result = this.fakeEmits(t0, 'Result').find(e => e.args.session === sid);
        return {
            sid, arm, begin, finish, result, cancel: of('Cancel'), pasted: of('Pasted'),
            arm_ms: arm ? (arm.t_us - t0) / 1000 : null,
            begin_ms: begin ? (begin.t_us - t0) / 1000 : null,
            finish_after_release_ms: finish && t1 ? (finish.t_us - t1) / 1000 : null,
        };
    }

    // ------------------------------------------------------------------ tests: clicks

    async _t_click_paste(t) {
        await this._focus('test');
        const start = nowUs();
        const lat = [];
        for (let i = 0; i < 6; i++) {
            // eslint-disable-next-line no-await-in-loop
            await this.clients.test.send({cmd: 'clear'});
            const text = `paste ✓ ünïcødé #${i}`;
            clipboardSet(text);
            // eslint-disable-next-line no-await-in-loop
            await sleep(30);
            // eslint-disable-next-line no-await-in-loop
            const {t0, t1} = await this.tap(KEY.F14, 50 + i * 30);
            // eslint-disable-next-line no-await-in-loop
            const ev = await this.waitText('test', t0, text, 1500);
            lat.push(ev ? (ev.t_us - t1) / 1000 : null);
            // eslint-disable-next-line no-await-in-loop
            await sleep(80);
            const changes = this.clients.test.since(t0, e => e.ev === 'entry_changed').map(e => e.text);
            t.check(`click #${i} (${50 + i * 30} ms) pasted exactly once`, ev && changes.at(-1) === text &&
                changes.filter(c => c === text).length === 1, {changes});
            t.check(`click #${i}: paste after the release, not the press`, ev && ev.t_us >= t1, {});
        }
        t.data.release_to_text_ms = summarize(lat);
        t.check('no Arm/Begin for clicks (< ARM_MS)', this.fakeCalls(start).filter(c => c.method !== 'GetHistory').length === 0,
            {calls: this.fakeCalls(start).map(c => c.method)});
        const keys = this.clientKeys('test', start);
        t.check('app received Ctrl+V keys', keys.some(k => k.name === 'Control_L') && keys.some(k => k.name === 'v' && (k.state & CTRL)),
            {keys: keys.slice(0, 4).map(k => `${k.name}:${k.state}`)});
        t.check('the grabbed F14 never reached the app', keys.every(k => !/Launch5|F14/.test(k.name)));
        t.check('no armed UI for clicks', !this.states(start).includes('armed'), {states: this.states(start)});
    }

    async _t_click_copy(t) {
        await this._focus('test');
        const start = nowUs();
        const lat = [];
        for (let i = 0; i < 4; i++) {
            const text = `copy me ✓ — ünïcødé #${i}`;
            // eslint-disable-next-line no-await-in-loop
            await this.clients.test.send({cmd: 'set_text', text});
            // eslint-disable-next-line no-await-in-loop
            await this.clients.test.send({cmd: 'select', start: 0, end: -1});
            clipboardSet('SENTINEL-before-copy');
            // eslint-disable-next-line no-await-in-loop
            await sleep(30);
            // eslint-disable-next-line no-await-in-loop
            const {t1} = await this.tap(KEY.F15, 60 + i * 30);
            // eslint-disable-next-line no-await-in-loop
            const ok = await this.waitClipboard(text);
            lat.push(ok ? (nowUs() - t1) / 1000 : null);
            t.check(`click #${i}: clipboard = selection`, ok, {got: ok ? text : await clipboardGet()});
        }
        t.data.release_to_clipboard_ms_upper_bound = summarize(lat);
        t.check('no daemon calls for clicks', this.fakeCalls(start).filter(c => c.method !== 'GetHistory').length === 0);
        t.check('app received Ctrl+C keys', this.clientKeys('test', start, k => k.name === 'c' && (k.state & CTRL)).length >= 4);
    }

    async _t_slow_click_paste(t) {
        await this._focus('test');
        await this.clients.test.send({cmd: 'clear'});
        const text = 'slow click paste ✓';
        clipboardSet(text);
        await sleep(30);
        const u = nowUs();
        const {t0, t1} = await this.tap(KEY.F14, 650);
        const ev = await this.waitText('test', t0, text, 1500);
        await sleep(150);
        const s = this.sessionTimes(t0, t1);
        t.data.arm_ms = s.arm_ms;
        t.check('Arm(dictate) at ~ARM_MS (300 ms)', s.arm && s.arm.args.mode === 'dictate' && s.arm_ms >= 280 && s.arm_ms <= 380, {arm_ms: s.arm_ms});
        t.check('Cancel(same session) right after the release', s.cancel && s.cancel.t_us >= t1 && (s.cancel.t_us - t1) / 1000 < 80,
            {cancel_after_release_ms: s.cancel ? (s.cancel.t_us - t1) / 1000 : null});
        t.check('no Begin/Finish', !s.begin && !s.finish);
        t.check('click still pasted (Ctrl+V)', ev && this.clients.test.since(t0, e => e.ev === 'entry_changed').at(-1)?.text === text);
        const armed = this.uiCalls(u).filter(c => c.args[0] === 'armed');
        const progress = armed.map(c => c.args[1]?.progress);
        t.data.armed_updates = armed.length;
        t.data.progress_last = progress.at(-1);
        t.check('UI armed with a rising fill', armed.length >= 5 && progress.every((p, i) => i === 0 || p >= progress[i - 1]) &&
            progress[0] === 0 && progress.at(-1) > 0.4 && progress.at(-1) < 0.6, {first: progress[0], last: progress.at(-1)});
        t.check('UI back to idle after the click', this.states(t1).at(-1) === 'idle', {states: this.states(t1)});
    }

    async _t_slow_click_copy(t) {
        await this._focus('test');
        const text = 'probe me ✓ — ünïcødé';
        await this.clients.test.send({cmd: 'set_text', text});
        await this.clients.test.send({cmd: 'select', start: 0, end: -1});
        clipboardSet('SENTINEL-4');
        await sleep(30);
        const t0 = this.key(KEY.F15, P);
        await sleep(560);
        const mid = await clipboardGet();
        await sleep(90);
        const t1 = this.key(KEY.F15, R);
        const ok = await this.waitClipboard(text, 1500);
        await sleep(100);
        const s = this.sessionTimes(t0, t1);
        const copies = this.clientKeys('test', t0, k => k.name === 'c' && (k.state & CTRL));
        t.data.copy_keys_ms = copies.map(k => (k.t_us - t0) / 1000);
        t.check('Arm(command) at ~300 ms', s.arm?.args.mode === 'command' && s.arm_ms >= 280 && s.arm_ms <= 380, {arm_ms: s.arm_ms});
        t.check('selection probe Ctrl+C at ARM time', copies.length >= 1 && (copies[0].t_us - t0) / 1000 >= 280 && (copies[0].t_us - t0) / 1000 < 420);
        t.check('probe restored the clipboard during the hold', mid === 'SENTINEL-4', {mid});
        t.check('click Ctrl+C after the release', copies.length === 2 && copies[1].t_us >= t1);
        t.check('final clipboard = selection (the click wins)', ok, {got: await clipboardGet()});
        t.check('Cancel, no Begin', !!s.cancel && !s.begin);
    }

    async _t_variants(t) {
        await this._focus('test');
        const start = nowUs();
        // a) G-Shift macro on the rear button: Shift down, F14 down/up (the mouse's ~250 ms macro), Shift up
        await this.clients.test.send({cmd: 'clear'});
        clipboardSet('variant paste ✓');
        await sleep(30);
        this.key(KEY.LEFTSHIFT, P);
        await sleep(15);
        let t0 = this.key(KEY.F14, P);
        await sleep(60);
        this.key(KEY.F14, R);
        await sleep(15);
        this.key(KEY.LEFTSHIFT, R);
        await sleep(250);
        let v = this.clientKeys('test', t0, k => (k.name === 'V' || k.name === 'v') && (k.state & CTRL) && (k.state & SHIFT));
        t.check('Shift+F14 -> Ctrl+Shift+V at once (on press)', v.length === 1 && (v[0].t_us - t0) / 1000 < 40,
            {ms: v[0] ? (v[0].t_us - t0) / 1000 : null, n: v.length});
        t.data.gtk_entry_after_ctrl_shift_v = await this.textOf('test');

        // b) G-Shift macro on the front button
        await this.clients.test.send({cmd: 'set_text', text: 'shift copy ✓'});
        await this.clients.test.send({cmd: 'select', start: 0, end: -1});
        this.key(KEY.LEFTSHIFT, P);
        await sleep(15);
        t0 = this.key(KEY.F15, P);
        await sleep(60);
        this.key(KEY.F15, R);
        await sleep(15);
        this.key(KEY.LEFTSHIFT, R);
        await sleep(250);
        v = this.clientKeys('test', t0, k => (k.name === 'C' || k.name === 'c') && (k.state & CTRL) && (k.state & SHIFT));
        t.check('Shift+F15 -> Ctrl+Shift+C at once', v.length === 1 && (v[0].t_us - t0) / 1000 < 40, {n: v.length});

        // c) keyboard Ctrl held + rear -> Ctrl+V (pastes)
        await this.clients.test.send({cmd: 'clear'});
        clipboardSet('ctrl variant ✓');
        await sleep(30);
        this.key(KEY.LEFTCTRL, P);
        await sleep(15);
        t0 = this.key(KEY.F14, P);
        await sleep(60);
        this.key(KEY.F14, R);
        await sleep(15);
        this.key(KEY.LEFTCTRL, R);
        const pasted = await this.waitText('test', t0, 'ctrl variant ✓', 1000);
        v = this.clientKeys('test', t0, k => k.name === 'v' && (k.state & CTRL) && !(k.state & SHIFT));
        t.check('Ctrl+F14 -> Ctrl+V at once (pasted)', pasted && v.length === 1 && (v[0].t_us - t0) / 1000 < 40, {n: v.length});

        // d) keyboard Ctrl+Shift + front
        await this.clients.test.send({cmd: 'set_text', text: 'ctrl shift ✓'});
        await this.clients.test.send({cmd: 'select', start: 0, end: -1});
        this.key(KEY.LEFTCTRL, P);
        this.key(KEY.LEFTSHIFT, P);
        await sleep(15);
        t0 = this.key(KEY.F15, P);
        await sleep(60);
        this.key(KEY.F15, R);
        await sleep(15);
        this.key(KEY.LEFTSHIFT, R);
        this.key(KEY.LEFTCTRL, R);
        await sleep(200);
        v = this.clientKeys('test', t0, k => (k.name === 'C' || k.name === 'c') && (k.state & CTRL) && (k.state & SHIFT));
        t.check('Ctrl+Shift+F15 -> Ctrl+Shift+C at once', v.length === 1, {n: v.length});

        // e) a long G-Shift hold never becomes a dictation
        this.key(KEY.LEFTSHIFT, P);
        await sleep(15);
        t0 = this.key(KEY.F14, P);
        await sleep(1500);
        this.key(KEY.F14, R);
        await sleep(15);
        this.key(KEY.LEFTSHIFT, R);
        await sleep(200);
        v = this.clientKeys('test', t0, k => (k.name === 'V' || k.name === 'v') && (k.state & CTRL));
        t.check('Shift+F14 held 1.5 s: one shortcut, no hold', v.length === 1, {n: v.length});
        t.check('variants never call the daemon', this.fakeCalls(start).filter(c => c.method !== 'GetHistory').length === 0,
            {calls: this.fakeCalls(start).map(c => c.method)});
        t.check('variants never reached the app as F14/F15', this.clientKeys('test', start).every(k => !/Launch|F1[45]/.test(k.name)));
    }

    // ------------------------------------------------------------------ tests: dictation

    async _t_mute_audio(t) {
        // While listening, other apps are muted (duck.js); on release they play again. The
        // headless Shell has no audio server, so the ducker's own state is checked; duck.js
        // itself is tested against the real PipeWire by devtools/tests/duck-test.js --live.
        const d = this.m._ducker;
        t.check('ducker exists', !!d);
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        const settings = this.m._settings;
        settings.set_boolean('mute-audio', true);
        await fakeConfigure({queue: [{text: 'quiet please'}]});
        const seen = {before: d.active, armed: null, listening: null, released: null};
        const t0 = this.key(KEY.F14, P);
        await sleep(600);
        seen.armed = d.active;          // armed (300-1000 ms): not recording yet
        await sleep(700);
        seen.listening = d.active;      // past HOLD_MS: recording
        this.key(KEY.F14, R);
        await sleep(30);
        seen.released = d.active;       // released: audio back at once
        await this.waitText('tvIm', t0, 'quiet please', 3000);
        t.data.mute_on = seen;
        t.check('not muted while only armed (a slow click never mutes)', seen.before === false && seen.armed === false, seen);
        t.check('muted while listening', seen.listening === true, seen);
        t.check('unmuted within 30 ms of release (before the text arrives)', seen.released === false, seen);
        // a quick click never mutes
        const c0 = this.key(KEY.F14, P);
        await sleep(80);
        const clickActive = d.active;
        this.key(KEY.F14, R);
        await this.waitText('tvIm', c0, null, 500).catch(() => null);
        t.check('quick click: never muted', clickActive === false);
        // switch off -> recording does not mute
        settings.set_boolean('mute-audio', false);
        await fakeConfigure({queue: [{text: ' again'}]});
        const t2 = this.key(KEY.F14, P);
        await sleep(1300);
        const offActive = d.active;
        this.key(KEY.F14, R);
        await waitFor(async () => /again/.test(await this.textOf('tvIm') ?? '') || null, 3000);
        t.check('"Mute audio while listening" off: nothing muted', offActive === false);
        // Esc cancel unmutes too
        settings.set_boolean('mute-audio', true);
        this.key(KEY.F14, P);
        await sleep(1300);
        const escBefore = d.active;
        this.key(KEY.ESC, P); this.key(KEY.ESC, R);
        await sleep(30);
        const escAfter = d.active;
        this.key(KEY.F14, R);
        await sleep(100);
        t.check('Esc cancel: unmuted at once', escBefore === true && escAfter === false, {escBefore, escAfter});
        t.data.t2 = t2;
    }

    async _t_live_typing(t) {
        const prefix = 'um,  hello';
        const mid = prefix + ' world 🎤';
        const final = mid + '... uh.';
        const config = {live_typing: true, partials: [prefix, prefix, mid, mid], queue: [{text: final}]};
        try {
            await fakeConfigure(config);
            await fakeControl('EmitStatus');
            await waitFor(() => this.m._liveTyping, 1000);
            for (const key of ['tvIm', 'tvNoIm']) {
                await this._focus(key);
                await this.clients[key].send({cmd: 'clear'});
                clipboardSet('keep my clipboard');
                await fakeConfigure(config);
                const start = this.key(KEY.F14, P);
                const before = await this.waitText(key, start, mid, 2600);
                t.check(key + ' types before release', !!before && !this.fakeCalls(start, 'Finish').length,
                    {text: await this.textOf(key)});
                this.key(KEY.F14, R);
                await this.waitText(key, start, final, 1400);
                await sleep(250);
                const actual = await this.textOf(key);
                t.check(key + ' exact suffix only', actual === final, {actual});
                t.check(key + ' clipboard restored', !!await this.waitClipboard('keep my clipboard'));
            }
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await this.clients.tvNoIm.send({cmd: 'clear'});
            await fakeConfigure(config);
            const start = this.key(KEY.F14, P);
            await this.waitText('tvIm', start, prefix, 2300);
            this._win(WIN.tvNoIm).activate(global.get_current_time());
            await sleep(350);
            this.key(KEY.F14, R);
            await sleep(450);
            t.check('never continue in another window', (await this.textOf('tvNoIm')) === '' &&
                (await this.textOf('tvIm')) === prefix);
            t.check('window change copies the whole result after a prefix', await clipboardGet() === final &&
                this.states(start).includes('copied') && !this.states(start).includes('error'));
            const paste = await this.tap(KEY.F14, 70);
            await this.waitText('tvNoIm', paste.t0, final, 1500);
            t.check('rear tap pastes the full recovery once in the new window',
                await this.textOf('tvNoIm') === final && await this.textOf('tvIm') === prefix &&
                !this.fakeCalls(paste.t0, 'Begin').length);
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure(config);
            clipboardSet('leave alone');
            const cancel = this.key(KEY.F14, P);
            await this.waitText('tvIm', cancel, prefix, 2300);
            await this.tap(KEY.ESC, 40);
            await sleep(220);
            this.key(KEY.F14, R);
            await sleep(220);
            t.check('Esc leaves committed text and stops new typing', (await this.textOf('tvIm')) === prefix);
            t.check('Esc does not copy', await clipboardGet() === 'leave alone');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure({queue: [{text: 'command only'}]});
            const cmd = this.key(KEY.F15, P);
            await sleep(1560);
            t.check('command speech stays out of editor', (await this.textOf('tvIm')) === '');
            this.key(KEY.F15, R);
            t.check('command result delivered once', !!await this.waitText('tvIm', cmd, 'command only'));
        } finally {
            await fakeConfigure({live_typing: false, partials: []});
            await fakeControl('EmitStatus');
        }
    }

    async _t_live_fallback(t) {
        const prefix = 'Already typed';
        const final = prefix + ' and still speaking.';
        const begin = async (key, result, partials = [prefix]) => {
            await this._focus(key);
            await this.clients[key].send({cmd: 'clear'});
            clipboardSet('before');
            await fakeConfigure({live_typing: true, partials, queue: [result]});
            const start = this.key(KEY.F14, P);
            await this.waitText(key, start, prefix, 2500);
            return start;
        };
        const title = async (key, name) => {
            await this.clients[key].send({cmd: 'set_title', title: name});
            await waitFor(() => global.display.focus_window?.get_title() === name, 500);
        };
        try {
            await fakeConfigure({live_typing: true});
            await fakeControl('EmitStatus');
            await waitFor(() => this.m._liveTyping, 1000);
            for (const key of ['tvIm', 'tvNoIm']) {
                const start = await begin(key, {text: final, delay_ms: 10});
                await title(key, 'A different tab');
                await title(key, WIN[key]);
                this.key(KEY.F14, R);
                await this.waitClipboard(final);
                await sleep(900); // previous suffix clipboard restore would have run
                const actual = await this.textOf(key);
                t.check(key + ' switching tabs and back keeps just the prefix', actual === prefix, {actual});
                t.check(key + ' entire result stays on clipboard', await clipboardGet() === final);
                t.check(key + ' copied outcome, no error', this.states(start).includes('copied') &&
                    !this.states(start).includes('error') && this.sessionTimes(start).pasted?.args.ok === false);
            }

            await begin('tvIm', {text: prefix});
            this.key(KEY.F14, R);
            await title('tvIm', 'Different tab after release');
            t.check('focus lost after last word still copies', !!await this.waitClipboard(prefix));
            await title('tvIm', WIN.tvIm);

            await begin('tvIm', {text: final});
            await title('tvIm', '* ' + WIN.tvIm);
            this.key(KEY.F14, R);
            await waitFor(async () => await this.textOf('tvIm') === final, 1500);
            t.check('unsaved marker is harmless', await this.textOf('tvIm') === final &&
                await clipboardGet() === 'before');
            await title('tvIm', WIN.tvIm);

            const corrected = 'Revised first word.';
            await begin('tvIm', {text: corrected});
            this.key(KEY.F14, R);
            t.check('a revision copies the entire corrected result', !!await this.waitClipboard(corrected) &&
                await this.textOf('tvIm') === prefix);

            await begin('tvIm', {text: final});
            const real = this.m._injector.insertLive;
            try {
                this.m._injector.insertLive = async () => 'error';
                this.key(KEY.F14, R);
                t.check('insertion failure copies all words', !!await this.waitClipboard(final) &&
                    await this.textOf('tvIm') === prefix);
            } finally {
                this.m._injector.insertLive = real;
            }

            await begin('tvIm', {error: ['network', 'Lost connection']});
            this.key(KEY.F14, R);
            t.check('interrupted speech preserves available words', !!await this.waitClipboard(prefix));
            t.check('all live sessions released', this.m._sessions.size === 0);
        } finally {
            for (const key of ['tvIm', 'tvNoIm'])
                await this.clients[key].send({cmd: 'set_title', title: WIN[key]});
            await fakeConfigure({live_typing: false, partials: []});
            await fakeControl('EmitStatus');
        }
    }

    async _t_live_spacing(t) {
        const inj = this.m._injector;
        const before = inj.continuationMs;
        inj.continuationMs = 120000;
        try {
            await fakeConfigure({live_typing: true, clean_dictation: true});
            await fakeControl('EmitStatus');
            await waitFor(() => this.m._cleanDictation, 1000);
            for (const key of ['tvIm', 'tvNoIm']) {
                await this._focus(key);
                await this.clients[key].send({cmd: 'clear'});
                inj._lastByWin.clear();
                clipboardSet('keep');
                for (const [part, final, expected] of [
                    ['Alpha', 'Alpha one.', 'Alpha one.'],
                    ['Beta', 'Beta two.', 'Alpha one. Beta two.'],
                ]) {
                    await fakeConfigure({partials: [part], queue: [{text: final}]});
                    const down = this.key(KEY.F14, P);
                    await this.waitText(key, down, expected.slice(0, -final.length) + part, 2200);
                    this.key(KEY.F14, R);
                    const ev = await this.waitText(key, down, expected, 1600);
                    await sleep(220);
                    t.check(key + ' consecutive clean live phrases: ' + part, !!ev &&
                        (await this.textOf(key)) === expected, {text: await this.textOf(key), spacing: inj.lastSpacing});
                }
                t.check(key + ' successful live typing restores clipboard', !!await this.waitClipboard('keep'));
            }
        } finally {
            inj.continuationMs = before;
            inj._lastByWin.clear();
            await fakeConfigure({live_typing: false, clean_dictation: false, partials: []});
            await fakeControl('EmitStatus');
        }
    }

    async _t_live_filter(t) {
        const ind = this.m._indicator;
        const settings = this.m._settings;
        try {
            await fakeConfigure({live_typing: true, clean_dictation: true});
            await fakeControl('EmitStatus');
            await waitFor(() => this.m._cleanDictation, 1000);
            t.check('skip fillers is enabled by default and replaces Azure controls',
                ind._cleanItem.visible && ind._cleanItem.state && !ind._accuracyItem.visible &&
                !ind._polishSeg.get_parent().visible);
            await this._focus('tvIm');
            for (const enabled of [false, true]) {
                ind._cleanItem.toggle();
                await sleep(60);
                t.check('switch persists ' + enabled, settings.get_boolean('clean-dictation') === enabled);
                await this.clients.tvIm.send({cmd: 'clear'});
                const text = enabled ? 'Hello' : 'Um, hello';
                await fakeConfigure({partials: [text], queue: [{text}]});
                const down = this.key(KEY.F14, P);
                const got = await this.waitText('tvIm', down, text, 2200);
                const stream = this.m._trigger.press?.session?.stream;
                const up = this.key(KEY.F14, R);
                const s = this.sessionTimes(down, up);
                t.check('next hold sends filter choice and matches live spacing ' + enabled,
                    !!got && stream?.clean === enabled && s.arm?.args.context.clean_dictation === enabled,
                    {ctx: s.arm?.args.context, clean: stream?.clean});
                await waitFor(() => !this.m._sessions.size, 1800);
            }
        } finally {
            settings.reset('clean-dictation');
            await fakeConfigure({live_typing: false, clean_dictation: false, partials: []});
            await fakeControl('EmitStatus');
            await waitFor(() => !this.m._cleanDictation, 1000);
        }
        t.check('Azure retains its original controls', !ind._cleanItem.visible &&
            ind._accuracyItem.visible && ind._polishSeg.get_parent().visible);
    }

    async _t_live_target(t) {
        const prefix = 'A few words';
        const final = prefix + ' spoken later.';
        const begin = async key => {
            await this._focus(key);
            await this.clients[key].send({cmd: 'clear'});
            clipboardSet('before');
            await fakeConfigure({live_typing: true, partials: [prefix], queue: [{text: final, delay_ms: 20}]});
            const down = this.key(KEY.F14, P);
            const ev = await this.waitText(key, down, prefix, 2300);
            await sleep(100);
            t.check('live prefix delivered to ' + key, !!ev, {text: await this.textOf(key)});
            return down;
        };
        try {
            await fakeConfigure({live_typing: true, clean_dictation: true});
            await fakeControl('EmitStatus');
            await waitFor(() => this.m._liveTyping, 1000);
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await this.clients.tvIm.send({cmd: 'blur_editor'});
            t.check('editor lost text focus without changing windows', !!await waitFor(() =>
                !Main.inputMethod.currentFocus && global.display.focus_window === this._win(WIN.tvIm), 700));
            clipboardSet('before');
            await fakeConfigure({partials: [prefix], queue: [{text: final}]});
            const noField = await this.tap(KEY.F14, 1500);
            t.check('no focused editor copies everything without a blind paste', !!await this.waitClipboard(final) &&
                this.states(noField.t0).includes('copied') && !this.clientKeys('tvIm', noField.t0,
                    e => e.name === 'v').length && await this.textOf('tvIm') === '');
            for (const key of ['tvIm', 'tvNoIm']) {
                const down = await begin(key);
                this.key(KEY.LEFTCTRL, P);
                await this.tap(KEY.TAB, 32);
                this.key(KEY.LEFTCTRL, R);
                await sleep(100);
                this.key(KEY.F14, R);
                t.check(key + ' quick Ctrl+Tab, identical title', !!await this.waitClipboard(final) &&
                    (await this.textOf(key)) === prefix && this.states(down).includes('copied'),
                    {text: await this.textOf(key), ui: this.states(down)});
                await begin(key);
                const r = global.display.focus_window.get_frame_rect();
                this.seat.warp_pointer(r.x + 100, r.y + 120);
                this.ptr.notify_absolute_motion(nowUs(), r.x + 100, r.y + 120);
                await sleep(30);
                this.ptr.notify_button(nowUs(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
                await sleep(40);
                this.ptr.notify_button(nowUs(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
                await sleep(40);
                this.key(KEY.F14, R);
                t.check(key + ' click within the same window protects the new field',
                    !!await this.waitClipboard(final) && await this.textOf(key) === prefix);
            }
            await begin('tvNoIm');
            // Simulate the brief period when our injected Ctrl+V can still
            // be generating its own modifier events. A real Tab must win.
            this.m._injector._keys.lastUs = nowUs();
            this.key(KEY.LEFTCTRL, P);
            await this.tap(KEY.TAB, 14);
            this.key(KEY.LEFTCTRL, R);
            await sleep(100);
            this.key(KEY.F14, R);
            t.check('Ctrl+Tab during a paste still stops typing and copies',
                !!await this.waitClipboard(final) && await this.textOf('tvNoIm') === prefix);
            await sleep(900);
            t.check('no later clipboard restore replaces the full recovery copy', await clipboardGet() === final);
            await begin('tvIm');
            const surrounding = Main.inputMethod.getSurroundingText;
            try {
                Main.inputMethod.getSurroundingText = () => { throw new Error('lost input context'); };
                this.key(KEY.F14, R);
                t.check('unreadable input context at release still copies the full result',
                    !!await this.waitClipboard(final) && await this.textOf('tvIm') === prefix);
            } finally {
                Main.inputMethod.getSurroundingText = surrounding;
            }
            for (const delay of [50, 380]) {
                const start = await begin('tvIm');
                this.key(KEY.LEFTCTRL, P);
                await this.tap(KEY.TAB, 20);
                await sleep(delay - 20);
                t.check('hold continues through a ' + delay + ' ms Ctrl+Tab',
                    this.m._trigger.state === 'holding' && !this.fakeCalls(start, 'Finish').length);
                this.key(KEY.F14, R);
                await sleep(20);
                this.key(KEY.LEFTCTRL, R);
                t.check('button up under Ctrl after ' + delay + ' ms finishes once and copies',
                    !!await this.waitClipboard(final) && this.m._trigger.state === 'idle' &&
                    this.fakeCalls(start, 'Finish').length === 1 && await this.textOf('tvIm') === prefix,
                    {state: this.m._trigger.state, finishes: this.fakeCalls(start, 'Finish').length});
            }
            const modalStart = await begin('tvIm');
            const actor = new St.Widget({reactive: true});
            Main.uiGroup.add_child(actor);
            const grab = Main.pushModal(actor, {actionMode: Shell.ActionMode.NONE});
            try {
                await sleep(320);
                t.check('holding through a window switcher keeps recording',
                    this.m._trigger.state === 'holding' && !this.fakeCalls(modalStart, 'Finish').length);
                this.key(KEY.F14, R);
                await sleep(120);
            } finally {
                Main.popModal(grab);
                actor.destroy();
            }
            t.check('button up inside modal finishes once and copies',
                !!await this.waitClipboard(final) && this.m._trigger.state === 'idle' &&
                this.fakeCalls(modalStart, 'Finish').length === 1);
            const lockStart = await begin('tvIm');
            await this.tap(KEY.F15, 50);
            this.key(KEY.F14, R);
            await sleep(150);
            t.check('rear release after locking keeps recording', this.m._trigger.state === 'locked' &&
                !this.fakeCalls(lockStart, 'Finish').length);
            await this.tap(KEY.F14, 50);
            t.check('one tap stops hands-free, inserts once', !!await this.waitText('tvIm', lockStart, final, 1200) &&
                this.fakeCalls(lockStart, 'Finish').length === 1);
            await begin('tvIm');
            const commit = Main.inputMethod.commit;
            try {
                Main.inputMethod.commit = () => {};
                this.key(KEY.F14, R);
                t.check('a silently ignored IM commit copies the full result',
                    !!await this.waitClipboard(final) && await this.textOf('tvIm') === prefix);
            } finally {
                Main.inputMethod.commit = commit;
            }
            await begin('tvIm');
            await this._focus('password');
            this.key(KEY.F14, R);
            await sleep(400);
            t.check('moving into a password field never puts speech on the clipboard',
                await clipboardGet() === 'before' && await this.textOf('password') === '');
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure({partials: ['First'], queue: [{text: 'First one.', delay_ms: 1850}]});
            const a = await this.tap(KEY.F14, 1400);
            await sleep(100);
            await fakeConfigure({partials: ['Second'], queue: [{text: 'Second two.', delay_ms: 10}]});
            await this.tap(KEY.F14, 1370);
            t.check('overlapping final and next live partial stay in speaking order',
                !!await this.waitText('tvIm', a.t0, 'First one. Second two.', 1800),
                {text: await this.textOf('tvIm')});
            await sleep(200);
            t.check('no leftover session, target watch or IM listener', !this.m._sessions.size &&
                !this.m._injector._liveStreams.size && !this.m._injector._waiters.size);
        } finally {
            await fakeConfigure({live_typing: false, clean_dictation: false, partials: []});
            await fakeControl('EmitStatus');
        }
    }

    async _t_live_app_switch(t) {
        // Cross the editor/terminal boundary in both directions. Read actual PTY
        // bytes to catch stray suffixes, duplicate pastes and accidental Enter.
        const prefix = 'Already typed';
        const final = prefix + ' while speaking in a different app.';
        const read = async key => key.startsWith('term') ? this.termText(key) || '' : this.textOf(key);
        const pairs = [['tvIm', 'termNoIm'], ['termNoIm', 'tvIm'],
            ['tvNoIm', 'termIm'], ['termIm', 'tvNoIm']];
        try {
            await fakeConfigure({live_typing: true, clean_dictation: true});
            await fakeControl('EmitStatus');
            await waitFor(() => this.m._liveTyping, 1000);
            for (const [from, to] of pairs) {
                const label = from + ' -> ' + to;
                for (const key of [from, to])
                    await this.clients[key].send({cmd: 'clear'});
                await this._focus(from);
                clipboardSet('previous clipboard');
                await fakeConfigure({partials: [prefix, prefix + ' while speaking'], queue: [{text: final}]});
                const start = this.key(KEY.F14, P);
                t.check(label + ' initial words', !!await waitFor(async () => await read(from) === prefix, 2300));
                this._win(WIN[to]).activate(global.get_current_time());
                await sleep(530);
                this.key(KEY.F14, R);
                await this.waitClipboard(final);
                await sleep(880); // wait past the original clipboard restore timer
                const original = await read(from), other = await read(to);
                t.check(label + ' no stray text', original === prefix && other === '', {original, other});
                t.check(label + ' copied full phrase', await clipboardGet() === final &&
                    this.states(start).includes('copied') && !this.states(start).includes('error'));
                const hint = this.uiCalls(start).find(c => c.args[0] === 'copied')?.args[1]?.label;
                const expected = to.startsWith('term') ? 'Copied · Ctrl+Shift+V' : 'Copied · Ctrl+V';
                t.check(label + ' shows destination paste shortcut', hint === expected, {hint});
                if (to.startsWith('term')) {
                    this.key(KEY.LEFTCTRL, P);
                    this.key(KEY.LEFTSHIFT, P);
                    await this.tap(47, 40); // V
                    this.key(KEY.LEFTSHIFT, R);
                    this.key(KEY.LEFTCTRL, R);
                } else {
                    await this.tap(KEY.F14, 70);
                }
                await sleep(320);
                const pasted = await read(to);
                t.check(label + ' pasted once in new app', pasted === final, {pasted});
            }
        } finally {
            await fakeConfigure({live_typing: false, clean_dictation: false, partials: []});
            await fakeControl('EmitStatus');
        }
    }

    // ------------------------------------------------------------------ tests: Enter

    async _live(on) {
        await fakeConfigure({live_typing: on, clean_dictation: on, partials: [], queue: []});
        await fakeControl('EmitStatus');
        await waitFor(() => this.m._liveTyping === on, 1000);
    }

    enters(key, since) {
        return this.clientKeys(key, since, k => k.name === 'Return' || k.name === 'KP_Enter');
    }

    enterGrabbed() {
        return this.m._trigger.grabbedAccelerators.some(a => a === 'Return' || a === 'KP_Enter');
    }

    async _t_enter_stops(t) {
        // Holding the side button, Enter pressed: the last words arrive first, then one Enter.
        const prefix = 'Send this';
        const final = prefix + ' with every last word.';
        const read = async key => key.startsWith('term') ? this.termText(key) || '' : this.textOf(key);
        try {
            await this._live(true);
            for (const key of ['tvIm', 'tvNoIm', 'termIm', 'termNoIm']) {
                await this._focus(key);
                await this.clients[key].send({cmd: 'clear'});
                clipboardSet('keep');
                await fakeConfigure({partials: [prefix], queue: [{text: final, delay_ms: 400}]});
                const start = this.key(KEY.F14, P);
                t.check(key + ' live words first', !!await waitFor(async () => await read(key) === prefix, 2300));
                const code = key === 'tvNoIm' ? KEY.KPENTER : KEY.ENTER;
                const {t0} = await this.tap(code, 60);
                const fin = await waitFor(() => this.fakeCalls(start, 'Finish')[0], 500);
                t.check(key + ' Enter stops the recording at once', !!fin && (fin.t_us - t0) / 1000 < 80 &&
                    this.m._trigger.state === 'idle', {ms: fin ? (fin.t_us - t0) / 1000 : null});
                const want = final + (key.startsWith('term') ? '\r' : '\n');
                const got = await waitFor(async () => await read(key) === want, 2500);
                await sleep(300); // nothing may follow
                t.check(key + ' whole text, then exactly one Enter', !!got && await read(key) === want, {text: await read(key)});
                const keys = this.enters(key, start);
                t.check(key + ' one Enter key reached the app', keys.length === 1, {n: keys.length});
                t.data[key + '_enter_delay_ms'] = keys[0] ? (keys[0].t_us - t0) / 1000 : null;
                this.key(KEY.F14, R);
                await sleep(120);
                t.check(key + ' releasing the button afterwards does nothing', await read(key) === want &&
                    this.fakeCalls(start, 'Finish').length === 1 && !this.fakeCalls(start, 'Cancel').length);
                t.check(key + ' clipboard restored', !!await this.waitClipboard('keep'));
                t.check(key + ' Enter given back', !this.enterGrabbed());
            }
            // the next dictation starts on a fresh line: no continuation space
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure({partials: ['One'], queue: [{text: 'One'}]});
            this.key(KEY.F14, P);
            await waitFor(async () => await this.textOf('tvIm') === 'One', 2300);
            await this.tap(KEY.ENTER, 40);
            await waitFor(async () => await this.textOf('tvIm') === 'One\n', 1500);
            this.key(KEY.F14, R);
            await fakeConfigure({partials: ['Two'], queue: [{text: 'Two'}]});
            await sleep(100);
            this.key(KEY.F14, P);
            await waitFor(async () => (await this.textOf('tvIm')).includes('Two'), 2300);
            this.key(KEY.F14, R);
            await sleep(400);
            t.check('next dictation after Enter has no leading space', await this.textOf('tvIm') === 'One\nTwo',
                {text: await this.textOf('tvIm')});
        } finally {
            await this._live(false);
        }
    }

    async _t_enter_hands_free(t) {
        // Hold rear, click front, let go of the mouse: it keeps recording and typing until Enter.
        const parts = ['Hands', 'Hands free', 'Hands free typing', 'Hands free typing goes on'];
        const final = parts.at(-1) + ' and stops.';
        try {
            await this._live(true);
            for (const key of ['tvIm', 'tvNoIm']) {
                await this._focus(key);
                await this.clients[key].send({cmd: 'clear'});
                await fakeConfigure({partials: parts, queue: [{text: final, delay_ms: 300}]});
                const start = this.key(KEY.F14, P);
                await waitFor(() => this.m._trigger.state === 'holding', 2000);
                await this.tap(KEY.F15, 60);
                this.key(KEY.F14, R);
                const released = nowUs();
                t.check(key + ' locked after both buttons are released', this.m._trigger.state === 'locked' ||
                    !!await waitFor(() => this.m._trigger.state === 'locked', 200));
                t.check(key + ' keeps typing with the mouse untouched', !!await this.waitText(key, released, parts.at(-1), 3000) ||
                    await this.textOf(key) === parts.at(-1), {text: await this.textOf(key)});
                await sleep(600);
                t.check(key + ' still recording', this.m._trigger.state === 'locked' && !this.fakeCalls(start, 'Finish').length);
                await this.tap(KEY.ENTER, 60);
                const ok = await waitFor(async () => await this.textOf(key) === final + '\n', 2000);
                await sleep(250);
                t.check(key + ' Enter ends hands-free: full text, one Enter', !!ok && this.m._trigger.state === 'idle' &&
                    this.enters(key, start).length === 1 && await this.textOf(key) === final + '\n', {text: await this.textOf(key)});
                t.check(key + ' one Finish, told it was hands-free', this.fakeCalls(start, 'Finish').length === 1);
            }
        } finally {
            await this._live(false);
        }
    }

    async _t_enter_edges(t) {
        const prefix = 'Edge';
        const final = prefix + ' case words.';
        const begin = async (queue, key = 'tvIm') => {
            await this._focus(key);
            await this.clients[key].send({cmd: 'clear'});
            await fakeConfigure({partials: [prefix], queue});
            const start = this.key(KEY.F14, P);
            await waitFor(async () => await this.textOf(key) === prefix, 2300);
            return start;
        };
        try {
            await this._live(true);
            // impatient double tap
            let start = await begin([{text: final, delay_ms: 500}]);
            await this.tap(KEY.ENTER, 40);
            await sleep(80);
            await this.tap(KEY.ENTER, 40);
            await sleep(900);
            t.check('double tap: one Enter, after the whole text', await this.textOf('tvIm') === final + '\n' &&
                this.enters('tvIm', start).length === 1, {text: await this.textOf('tvIm'), n: this.enters('tvIm', start).length});
            this.key(KEY.F14, R);

            // Enter held down for longer than the result takes
            start = await begin([{text: final, delay_ms: 100}]);
            await this.tap(KEY.ENTER, 800);
            await sleep(300);
            t.check('held Enter: one Enter, after its release', await this.textOf('tvIm') === final + '\n' &&
                this.enters('tvIm', start).length === 1, {text: await this.textOf('tvIm'), n: this.enters('tvIm', start).length});
            this.key(KEY.F14, R);

            // the service is slow: Enter goes at the limit, late words go to the clipboard only
            this.m.enterWaitMs = 500;
            clipboardSet('before');
            start = await begin([{text: final, delay_ms: 1200}]);
            await this.tap(KEY.ENTER, 40);
            await sleep(800);
            t.check('slow result: Enter passed at the limit', await this.textOf('tvIm') === prefix + '\n', {text: await this.textOf('tvIm')});
            t.check('slow result: full text on the clipboard', !!await this.waitClipboard(final, 2000));
            await sleep(200);
            t.check('slow result: late words never typed after the Enter', await this.textOf('tvIm') === prefix + '\n' &&
                this.enters('tvIm', start).length === 1, {text: await this.textOf('tvIm')});
            this.key(KEY.F14, R);
            this.m.enterWaitMs = 2500;

            // the service fails after Enter
            start = await begin([{error: ['network', 'gone']}]);
            await this.tap(KEY.ENTER, 40);
            await sleep(600);
            t.check('service error: the Enter is not lost', await this.textOf('tvIm') === prefix + '\n' &&
                this.enters('tvIm', start).length === 1, {text: await this.textOf('tvIm')});
            this.key(KEY.F14, R);

            // Shift+Enter is a new line in chat apps: it is the app's, recording goes on
            start = await begin([{text: final}]);
            this.key(KEY.LEFTSHIFT, P);
            await sleep(20);
            await this.tap(KEY.ENTER, 40);
            this.key(KEY.LEFTSHIFT, R);
            await sleep(120);
            t.check('Shift+Enter reaches the app at once', this.enters('tvIm', start).length === 1);
            await this.tap(KEY.ESC, 40);
            this.key(KEY.F14, R);
            await sleep(150);

            // hands-free, working in another window: Enter there is the user's
            await this.clients.tvNoIm.send({cmd: 'clear'});
            start = await begin([{text: final}]);
            await this.tap(KEY.F15, 60);
            this.key(KEY.F14, R);
            await this._focus('tvNoIm');
            const other = nowUs();
            await this.tap(KEY.ENTER, 40);
            await sleep(200);
            t.check('Enter in another window goes there at once and does not stop the recording',
                this.enters('tvNoIm', other).length === 1 && this.m._trigger.state === 'locked' &&
                !this.fakeCalls(start, 'Finish').length);
            // back in the dictation's window, where typing has already stopped: no waiting
            await this._focus('tvIm');
            const back = nowUs();
            await this.tap(KEY.ENTER, 40);
            await waitFor(() => this.enters('tvIm', back)[0], 1000);
            await sleep(400);
            t.check('back in its window, Enter stops it and passes once', this.m._trigger.state === 'idle' &&
                this.enters('tvIm', back).length === 1 && this.fakeCalls(start, 'Finish').length === 1);
            t.check('the full text is on the clipboard', await clipboardGet() === final, {got: await clipboardGet()});

            // focus leaves while the last words are on their way: never an Enter in the new window
            await this.clients.tvNoIm.send({cmd: 'clear'});
            start = await begin([{text: final, delay_ms: 700}]);
            await this.tap(KEY.ENTER, 40);
            await sleep(60);
            this._win(WIN.tvNoIm).activate(global.get_current_time());
            await sleep(1100);
            t.check('focus left after Enter: nothing pressed in the new window', await this.textOf('tvNoIm') === '' &&
                !this.enters('tvNoIm', start).length && await clipboardGet() === final);
            this.key(KEY.F14, R);
            t.check('nothing left over', !this.enterGrabbed() && !this.m._trigger._enterOwed && this.m._sessions.size === 0,
                {grabs: this.m._trigger.grabbedAccelerators, sessions: this.m._sessions.size});
        } finally {
            if (this.m)
                this.m.enterWaitMs = 2500;
            await this._live(false);
        }
    }

    // Mutter still uses a key's binding when its release handler returns: ungrabbing that key in
    // there corrupts memory and crashes the shell seconds later, in an unrelated GC.
    async _t_grab_release(t) {
        const trigger = this.m._trigger;
        const dispatch = trigger._dispatch;
        const ungrab = global.display.ungrab_accelerator;
        let current = null;
        let count = 0;
        const unsafe = [];
        trigger._dispatch = function (action, down) {
            current = action;
            try {
                return dispatch.call(this, action, down);
            } finally {
                current = null;
            }
        };
        global.display.ungrab_accelerator = function (action) {
            count++;
            if (action === current)
                unsafe.push(Meta.external_binding_name_for_action(action));
            return ungrab.call(global.display, action);
        };
        try {
            await this._live(true);
            for (const code of [KEY.ESC, KEY.ENTER]) {
                await this._focus('tvIm');
                await this.clients.tvIm.send({cmd: 'clear'});
                await fakeConfigure({partials: ['Grab'], queue: [{text: 'Grab test.'}]});
                this.key(KEY.F14, P);
                await waitFor(async () => await this.textOf('tvIm') === 'Grab', 2300);
                await this.tap(code, 40);
                await sleep(700);
                this.key(KEY.F14, R);
                await sleep(150);
            }
            t.check('Escape and Enter were given back', count >= 2 && !this.enterGrabbed() &&
                !trigger.grabbedAccelerators.includes('Escape'), {count, grabs: trigger.grabbedAccelerators});
            t.check('never inside the key\'s own handler', unsafe.length === 0, {unsafe});
        } finally {
            delete trigger._dispatch;
            delete global.display.ungrab_accelerator;
            await this._live(false);
        }
    }

    async _t_live_suggestions(t) {
        // Inline completion adds selected text behind ours. Speech types over it, and a suggestion
        // left at the end is removed, so Enter sends what was said.
        const suggestion = 'Whatever.test';
        // GTK does not report a programmatic selection. Report it here, the way Chrome does
        // (recorded: ["Whatever.test", 4, 13]), until the client's next own report.
        const im = Main.inputMethod;
        const real = im.getSurroundingText;
        let report = null;
        const reportId = im.connect('surrounding-text-set', () => (report = null));
        im.getSurroundingText = () => report ?? real.call(im);
        const say = async (partials, final, {enter = false, delay = 0} = {}) => {
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'suggest'});
            await this.clients.tvIm.send({cmd: 'clear'});
            await this.clients.tvIm.send({cmd: 'suggest', text: suggestion, delay_ms: delay});
            clipboardSet('keep');
            await fakeConfigure({partials, queue: [{text: final, delay_ms: 150}]});
            const start = this.key(KEY.F14, P);
            if (await waitFor(() => this.clients.tvIm.since(start, e => e.ev === 'suggested')[0], 2300))
                report = [suggestion, 4, suggestion.length];
            await sleep(400);
            if (enter)
                await this.tap(KEY.ENTER, 40);
            this.key(KEY.F14, R);
            await sleep(900);
            return start;
        };
        const ok = async (name, start, want) => {
            const text = await this.textOf('tvIm');
            const suggested = this.clients.tvIm.since(start, e => e.ev === 'suggested').length;
            t.check(name, text === want && suggested > 0 && !this.states(start).includes('copied') &&
                await clipboardGet() === 'keep', {text, suggested, states: this.states(start).slice(-3)});
        };
        try {
            await this._live(true);
            // 'What' stays for ~200 ms, long enough for the suggestion to be reported
            const words = ['What', 'What', 'What', 'What', 'What is', 'What is the date'];
            await ok('speech types over the suggestion', await say(words, 'What is the date today?'), 'What is the date today?');
            await ok('a suggestion that comes up late', await say(words, 'What is the date today?', {delay: 45}), 'What is the date today?');
            await ok('a suggestion left at the end is removed', await say(['What'], 'What'), 'What');
            await ok('Enter sends the words, not the suggestion', await say(['What'], 'What', {enter: true}), 'What\n');
            await ok('whole sentence, then Enter', await say(words, 'What is the date today?', {enter: true}), 'What is the date today?\n');

            // Not a suggestion: the user's own text stood behind the caret and gets selected.
            await this.clients.tvIm.send({cmd: 'suggest'});
            await this.clients.tvIm.send({cmd: 'set_text', text: 'my own words'});
            await this.clients.tvIm.send({cmd: 'select', start: 0, end: 0});
            await sleep(60);
            await fakeConfigure({partials: ['New '], queue: [{text: 'New text '}]});
            const start = this.key(KEY.F14, P);
            await this.waitText('tvIm', start, 'New my own words', 2300);
            await this.clients.tvIm.rawSend({cmd: 'select', start: 4, end: -1});
            report = ['New my own words', 4, 16];
            await sleep(80);
            this.key(KEY.F14, R);
            await sleep(500);
            t.check("the user's own selected text is never typed over", await this.textOf('tvIm') === 'New my own words' &&
                await clipboardGet() === 'New text ', {text: await this.textOf('tvIm'), clip: await clipboardGet()});
        } finally {
            im.disconnect(reportId);
            im.getSurroundingText = real;
            await this.clients.tvIm.send({cmd: 'suggest'});
            await this._live(false);
        }
    }

    /** Real Chrome (ext-core-run.sh --chrome): its address bar completes "what" to whatever.test. */
    async _t_chrome_address_bar(t) {
        const ready = await waitFor(() => GLib.file_test(`${OUT}/chrome-ready`, GLib.FileTest.EXISTS), 25000, 50);
        const win = global.get_window_actors().map(a => a.meta_window).find(w => w.get_wm_class() === 'google-chrome');
        t.check('Chrome started', !!ready && !!win);
        const im = Main.inputMethod;
        const bar = () => im.getSurroundingText();
        const open = async () => {
            await this._sanitize(); // a starting window can leave the overview open
            // Chrome does not report an emptied bar: that it was empty shows in the result instead
            const focused = () => global.display.focus_window === win && !!im.currentFocus;
            for (let i = 0; i < 5; i++) {
                win.activate(global.get_current_time());
                await waitFor(() => global.display.focus_window === win, 1000);
                await sleep(200);
                this.key(KEY.LEFTCTRL, P);
                await this.tap(38, 30); // L: the address bar
                await sleep(150);
                await this.tap(30, 30); // A
                this.key(KEY.LEFTCTRL, R);
                await this.tap(111, 30); // Delete
                if (await waitFor(focused, 700))
                    break;
            }
            t.check('address bar focused', focused(), {bar: bar(), win: global.display.focus_window?.get_title()});
            clipboardSet('keep');
            await sleep(200);
        };
        try {
            await this._live(true);
            for (const [final, enter] of [['What is the date today?', false], ['What', false], ['What is the date today?', true], ['What', true]]) {
                await open();
                const words = final === 'What' ? ['What'] : ['What', 'What is', 'What is the date'];
                await fakeConfigure({partials: words, queue: [{text: final, delay_ms: 200}]});
                let completed = false;
                const id = im.connect('surrounding-text-set', () => (completed ||= /^whatever\.test/i.test(bar()[0] ?? '')));
                const start = this.key(KEY.F14, P);
                await sleep(1900);
                if (enter)
                    await this.tap(KEY.ENTER, 40);
                this.key(KEY.F14, R);
                await sleep(1300);
                im.disconnect(id);
                const label = `"${final}"${enter ? ' + Enter' : ''}: `;
                t.check(label + 'Chrome did suggest', completed);
                t.check(label + 'typed to the end, nothing copied', !this.states(start).includes('copied') &&
                    await clipboardGet() === 'keep', {states: this.states(start).slice(-3), bar: bar()});
                if (enter)
                    t.check(label + 'searches for the words, not the suggestion', /google\.com/.test(win.get_title()) &&
                        bar()[0] !== final, {title: win.get_title(), bar: bar()});
                else
                    t.check(label + 'only the spoken words are left', bar()[0] === final && bar()[1] === bar()[2], {bar: bar()});
            }
        } finally {
            await this._live(false);
        }
    }

    async _t_enter_plain(t) {
        // Not recording: Enter is untouched. Live typing off: Enter still stops, inserts, sends.
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        let t0 = nowUs();
        await this.tap(KEY.ENTER, 40);
        await sleep(100);
        const plain = this.enters('tvIm', t0);
        t.check('idle: Enter goes straight to the app', plain.length === 1 && (plain[0].t_us - t0) / 1000 < 40);
        // a command is not a message: Enter keeps its normal meaning while one is recorded
        await fakeConfigure({queue: [{text: 'cmd'}]});
        t0 = this.key(KEY.F15, P);
        await waitFor(() => this.m._trigger.state === 'holding', 2000);
        t.check('command mode: Enter not taken', !this.enterGrabbed());
        await this.tap(KEY.ESC, 40);
        this.key(KEY.F15, R);
        await sleep(150);
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'typed at the end', delay_ms: 250}]});
        t0 = this.key(KEY.F14, P);
        await waitFor(() => this.m._trigger.state === 'holding', 2000);
        await sleep(100);
        await this.tap(KEY.ENTER, 40);
        await sleep(800);
        this.key(KEY.F14, R);
        t.check('live typing off: text, then one Enter', await this.textOf('tvIm') === 'typed at the end\n' &&
            this.enters('tvIm', t0).length === 1, {text: await this.textOf('tvIm')});
        t.check('Enter given back', !this.enterGrabbed());
    }

    async _t_hold_dictate_im(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        clipboardSet('CLIP-6 ✓');
        await fakeConfigure({queue: [{text: MULTI}], result_delay_ms: 120});
        const u = nowUs();
        const {t0, t1} = await this.tap(KEY.F14, 1500);
        const ev = await this.waitText('tvIm', t0, MULTI, 3000);
        await sleep(250);
        const s = this.sessionTimes(t0, t1);
        Object.assign(t.data, {arm_ms: s.arm_ms, begin_ms: s.begin_ms, finish_after_release_ms: s.finish_after_release_ms,
            result_to_text_ms: ev && s.result ? (ev.t_us - s.result.t_us) / 1000 : null,
            release_to_text_ms: ev ? (ev.t_us - t1) / 1000 : null, context: s.arm?.args.context});
        t.check('Arm(dictate) at ~300 ms', s.arm?.args.mode === 'dictate' && s.arm_ms >= 280 && s.arm_ms <= 380, {arm_ms: s.arm_ms});
        t.check('Begin at ~1000 ms', s.begin_ms >= 980 && s.begin_ms <= 1100, {begin_ms: s.begin_ms});
        t.check('Finish on release', s.finish_after_release_ms >= 0 && s.finish_after_release_ms < 60, {ms: s.finish_after_release_ms});
        const ctx = s.arm?.args.context ?? {};
        t.check('Arm context', ctx.title === WIN.tvIm && ctx.wm_class === 'dev.murmur.ExtCore.tv_im' &&
            ctx.is_terminal === false && ctx.polish === 'smart' && typeof ctx.app_id === 'string', {ctx});
        t.check('Arm context quality=fast (accuracy mode off)', ctx.quality === 'fast', {ctx});
        t.check('no synthetic "window:N" app_id (E2E-8)', !String(ctx.app_id).startsWith('window:'), {app_id: ctx.app_id});
        t.check('Finish extra (dictate: hands_free=false, no selection)', s.finish?.args.extra.hands_free === false &&
            !('selection' in (s.finish?.args.extra ?? {})), {extra: s.finish?.args.extra});
        const final = await this.textOf('tvIm');
        t.check('multi-line unicode text inserted exactly once', !!ev && final === MULTI, {final});
        t.check('inserted by IM commit: no Ctrl+V sent', this.clientKeys('tvIm', t0, k => k.name === 'v').length === 0);
        t.check('clipboard untouched', (await clipboardGet()) === 'CLIP-6 ✓');
        t.check('Pasted(ok=true)', s.pasted?.args.ok === true, {pasted: s.pasted?.args});
        const st = this.states(u);
        t.data.ui = st.filter((x, i) => x !== st[i - 1]);
        t.check('UI armed -> listening -> processing -> success', inOrder(st, ['armed', 'listening', 'processing', 'success']), {ui: t.data.ui});
        const listening = this.uiCalls(u).find(c => c.args[0] === 'listening');
        t.check('listening carries mode + startedUs', listening?.args[1]?.mode === 'dictate' && listening.args[1].startedUs > 0);
        t.check('levels forwarded while listening', this.uiCalls(u, 'setLevel').length > 0 || (this.m._indicator._levels ?? 0) > 0);
    }

    async _t_hold_dictate_clipboard(t) {
        await this._focus('tvNoIm');
        t.check('client has no IM focus (clipboard path)', !Main.inputMethod.currentFocus);
        await this.clients.tvNoIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-7 ✓');
        const text = `${MULTI}\n— via clipboard`;
        await fakeConfigure({queue: [{text}]});
        const {t0, t1} = await this.tap(KEY.F14, 1300);
        const ev = await this.waitText('tvNoIm', t0, text, 3000);
        const tIns = nowUs();
        const clipRightAfter = await clipboardGet();
        const restored = await waitFor(async () => (await clipboardGet()) === 'USER-CLIP-7 ✓', 1500, 10);
        const tRestore = nowUs();
        const s = this.sessionTimes(t0, t1);
        Object.assign(t.data, {result_to_text_ms: ev && s.result ? (ev.t_us - s.result.t_us) / 1000 : null,
            restore_after_insert_ms_upper_bound: (tRestore - (ev?.t_us ?? tIns)) / 1000});
        t.check('text pasted exactly (multi-line, unicode)', !!ev && (await this.textOf('tvNoIm')) === text);
        t.check('Ctrl+V injected', this.clientKeys('tvNoIm', t1, k => k.name === 'v' && (k.state & CTRL) && !(k.state & SHIFT)).length === 1);
        t.check('our text on the clipboard right after the paste', clipRightAfter === text);
        t.check('previous clipboard restored ~800 ms later', restored && t.data.restore_after_insert_ms_upper_bound >= 600 &&
            t.data.restore_after_insert_ms_upper_bound < 1300, {ms: t.data.restore_after_insert_ms_upper_bound});
        t.check('Pasted(ok=true)', s.pasted?.args.ok === true);
    }

    async _t_terminal_im(t) {
        await this._focus('termIm');
        t.check('VTE has IM focus with purpose TERMINAL', Main.inputMethod.currentFocus &&
            Main.inputMethod.content_purpose === Clutter.InputContentPurpose.TERMINAL);
        await this.clients.termIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'echo one\necho two\n'}]});
        const {t0, t1} = await this.tap(KEY.F14, 1300);
        const got = await waitFor(() => this.termText('termIm') || null, 3000);
        await sleep(200);
        const s = this.sessionTimes(t0, t1);
        const bytes = this.termText('termIm') ?? '';
        t.data.pty_bytes = JSON.stringify(bytes);
        t.check('Arm context is_terminal', s.arm?.args.context.is_terminal === true);
        t.check('newlines became spaces, no Enter reached the pty', got && bytes === 'echo one echo two' && !/[\r\n]/.test(bytes), {bytes});
        t.check('committed via IM', this.clients.termIm.since(t1, e => e.ev === 'commit').length >= 1);
    }

    async _t_terminal_clipboard(t) {
        await this._focus('termNoIm');
        const win = this._win(WIN.termNoIm);
        t.check('no IM focus; terminal recognised by wm_class', !Main.inputMethod.currentFocus && win.get_wm_class() === 'org.gnome.Ptyxis',
            {wm_class: win.get_wm_class()});
        await this.clients.termNoIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-9');
        await fakeConfigure({queue: [{text: 'ls -la\nwc -l\n'}]});
        const {t0, t1} = await this.tap(KEY.F14, 1300);
        const got = await waitFor(() => this.termText('termNoIm') || null, 3000);
        await sleep(150);
        const s = this.sessionTimes(t0, t1);
        const bytes = this.termText('termNoIm') ?? '';
        t.data.pty_bytes = JSON.stringify(bytes);
        t.check('Arm context is_terminal (wm_class)', s.arm?.args.context.is_terminal === true && s.arm?.args.context.wm_class === 'org.gnome.Ptyxis');
        t.check('pasted with Ctrl+Shift+V', this.clientKeys('termNoIm', t1, k => k.name === 'V' && (k.state & CTRL) && (k.state & SHIFT)).length === 1 &&
            this.clients.termNoIm.since(t1, e => e.ev === 'action' && e.action === 'paste-clipboard').length === 1);
        t.check('newlines became spaces, no Enter', got && bytes === 'ls -la wc -l', {bytes});
        t.check('clipboard restored after ~800 ms', await this.waitClipboard('USER-CLIP-9', 1500));
    }

    // ------------------------------------------------------------------ tests: command mode

    async _t_command_selection(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'hello world'});
        const sel = await this.clients.tvIm.send({cmd: 'select', start: 6, end: 11});
        t.check('client selected "world"', sel?.selected === 'world');
        clipboardSet('USER-CLIP-10');
        await fakeConfigure({queue: [{text: 'WORLD!', kind: 'insert'}]});
        const u = nowUs();
        const t0 = this.key(KEY.F15, P);
        await sleep(650);
        const mid = await clipboardGet();
        await sleep(650);
        const t1 = this.key(KEY.F15, R);
        const ev = await this.waitText('tvIm', t0, 'hello WORLD!', 3000);
        await sleep(150);
        const s = this.sessionTimes(t0, t1);
        const probeKey = this.clientKeys('tvIm', t0, k => k.name === 'c' && (k.state & CTRL))[0];
        t.data.probe_key_ms = probeKey ? (probeKey.t_us - t0) / 1000 : null;
        Object.assign(t.data, {arm_ms: s.arm_ms, begin_ms: s.begin_ms, finish_after_release_ms: s.finish_after_release_ms});
        t.check('Arm(command) at ~300 ms', s.arm?.args.mode === 'command' && s.arm_ms >= 280 && s.arm_ms <= 380, {arm_ms: s.arm_ms});
        t.check('selection probe (Ctrl+C) at ARM time', t.data.probe_key_ms >= 280 && t.data.probe_key_ms < 420, {ms: t.data.probe_key_ms});
        t.check('clipboard restored right after the probe', mid === 'USER-CLIP-10', {mid});
        t.check('Finish carries the selection', s.finish?.args.extra.selection === 'world' && s.finish?.args.extra.hands_free === false,
            {extra: s.finish?.args.extra});
        t.check('result replaced the selection', !!ev && (await this.textOf('tvIm')) === 'hello WORLD!');
        t.check('clipboard still the user\'s', (await clipboardGet()) === 'USER-CLIP-10');
        const listening = this.uiCalls(u).find(c => c.args[0] === 'listening');
        t.check('UI listening in command mode', listening?.args[1]?.mode === 'command');
    }

    async _t_command_write(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'Dear team,'});
        clipboardSet('USER-CLIP-11');
        await fakeConfigure({queue: [{text: ' Thanks for the update.'}]});
        const {t0, t1} = await this.tap(KEY.F15, 1300);
        const ev = await this.waitText('tvIm', t0, 'Dear team, Thanks for the update.', 3000);
        const s = this.sessionTimes(t0, t1);
        t.check('no selection -> Finish selection "" (write mode)', s.finish?.args.extra.selection === '', {extra: s.finish?.args.extra});
        t.check('written text inserted at the cursor', !!ev);
        t.check('clipboard unchanged (nothing was copied)', (await clipboardGet()) === 'USER-CLIP-11');
    }

    async _t_command_terminal(t) {
        await this._focus('termIm');
        await this.clients.termIm.send({cmd: 'clear'});
        await this.clients.termIm.send({cmd: 'feed', text: 'hello terminal world'});
        const sa = await this.clients.termIm.send({cmd: 'select_all'});
        t.check('terminal has a selection', sa?.has_selection === true);
        clipboardSet('USER-CLIP-T');
        await fakeConfigure({queue: [{text: 'ls'}]});
        const t0 = this.key(KEY.F15, P);
        await sleep(700);
        const mid = await clipboardGet();
        await sleep(600);
        const t1 = this.key(KEY.F15, R);
        await waitFor(() => this.termText('termIm') === 'ls' || null, 3000);
        const s = this.sessionTimes(t0, t1);
        const probe = this.clientKeys('termIm', t0, k => (k.name === 'C' || k.name === 'c') && (k.state & CTRL) && (k.state & SHIFT))[0];
        t.check('terminal probe uses Ctrl+Shift+C', !!probe && this.clients.termIm.since(t0, e => e.ev === 'action' && e.action === 'copy-clipboard').length === 1,
            {probe_ms: probe ? (probe.t_us - t0) / 1000 : null});
        t.check('no plain Ctrl+C (SIGINT) sent to the terminal', this.clientKeys('termIm', t0, k => k.name === 'c' && (k.state & CTRL) && !(k.state & SHIFT)).length === 0);
        t.check('Finish selection = terminal selection', (s.finish?.args.extra.selection ?? '').includes('hello terminal world'),
            {selection: s.finish?.args.extra.selection});
        t.check('clipboard restored', mid === 'USER-CLIP-T' && (await clipboardGet()) === 'USER-CLIP-T', {mid});
        t.check('result typed without Enter', this.termText('termIm') === 'ls');
    }

    async _t_answer(t) {
        // UX-1: an answer is SHOWN (bubble under the capsule), never typed, and the clipboard is
        // left alone until the user picks Copy.
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'The total is 42 of 120.'});
        await this.clients.tvIm.send({cmd: 'select', start: 0, end: -1});
        clipboardSet('USER-CLIP-12');
        await fakeConfigure({queue: [{text: '35%', kind: 'answer'}]});
        const u = nowUs();
        const {t0, t1} = await this.tap(KEY.F15, 1300);
        const bubble = await waitFor(() => this.m._answer, 3000);
        await sleep(400);
        const s = this.sessionTimes(t0, t1);
        t.check('answer shown in a bubble under the capsule', !!bubble && bubble.label.text === '35%' &&
            bubble.actor.mapped && bubble.actor.opacity > 200, {text: bubble?.label?.text, mapped: bubble?.actor?.mapped});
        const [, by] = bubble?.actor.get_transformed_position() ?? [0, 0];
        t.check('bubble sits under the panel', by >= Main.panel.height, {y: by, panel: Main.panel.height});
        t.check('clipboard untouched (no silent copy)', (await clipboardGet()) === 'USER-CLIP-12');
        t.check('selection NOT replaced', (await this.textOf('tvIm')) === 'The total is 42 of 120.');
        const answer = this.uiCalls(u).find(c => c.args[0] === 'answer');
        t.check('UI answer state with the text (not "copied")', answer?.args[1]?.message === '35%' &&
            !this.states(u).includes('copied'), {states: this.states(u)});
        t.check('accessible name carries the answer', /answer: 35%/.test(this.m._indicator.accessible_name ?? ''),
            {name: this.m._indicator.accessible_name});
        t.check('Pasted(ok=false)', s.pasted?.args.ok === false);
        t.check('bubble still there after the capsule returned to rest', await (async () => {
            await sleep(1500);
            return this.m._answer === bubble && !bubble.closed;
        })());
        // Escape dismisses it, without reaching the app; Escape is given back afterwards
        t.check('Escape grabbed while the answer is shown', this.m._trigger.grabbedAccelerators.includes('Escape'));
        const tEsc = this.key(KEY.ESC, P);
        await sleep(40);
        this.key(KEY.ESC, R);
        await sleep(200);
        t.check('Esc closes the bubble', bubble.closed && !this.m._answer);
        t.check('that Escape did not reach the app', this.clientKeys('tvIm', tEsc, k => k.name === 'Escape').length === 0);
        t.check('Escape released afterwards', !this.m._trigger.grabbedAccelerators.includes('Escape'));
        const tEsc2 = this.key(KEY.ESC, P);
        await sleep(40);
        this.key(KEY.ESC, R);
        await sleep(200);
        t.check('next Escape reaches the app', this.clientKeys('tvIm', tEsc2, k => k.name === 'Escape').length === 1);
        t.check('clipboard still the user\'s', (await clipboardGet()) === 'USER-CLIP-12');
    }

    _pointerClick(actor) {
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        const cx = Math.round(x + w / 2), cy = Math.round(y + h / 2);
        this.seat.warp_pointer(cx, cy);
        this.ptr.notify_absolute_motion(nowUs(), cx, cy);
        const t = nowUs();
        this.ptr.notify_button(t, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
        this.ptr.notify_button(t + 30000, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
        return {x: cx, y: cy};
    }

    _userKeyTap() {
        this.key(KEY.LEFTSHIFT, P);
        this.key(KEY.LEFTSHIFT, R);
    }

    _nudgePointer() {
        this.ptr.notify_relative_motion(nowUs(), 1, 0);
        this.ptr.notify_relative_motion(nowUs(), -1, 0);
    }

    _parkPointer() {
        this.seat.warp_pointer(800, 600);
        this.ptr.notify_absolute_motion(nowUs(), 800, 600);
    }

    async _t_answer_actions(t) {
        const ask = async (answer, text) => {
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'set_text', text});
            await this.clients.tvIm.send({cmd: 'select', start: 0, end: -1});
            await fakeConfigure({queue: [{text: answer, kind: 'answer'}]});
            const r = await this.tap(KEY.F15, 1300);
            const bubble = await waitFor(() => this.m._answer, 3000);
            await sleep(250);
            return {r, bubble};
        };
        // Copy: the only path that writes the clipboard
        clipboardSet('USER-CLIP-13');
        let {bubble} = await ask('4,500 rupees', 'Invoice A 1,500\nInvoice B 3,000');
        const u = nowUs();
        this._pointerClick(bubble.copyButton);
        await sleep(250);
        this._parkPointer();
        t.check('Copy: answer on the clipboard, bubble closed', (await clipboardGet()) === '4,500 rupees' && bubble.closed);
        t.check('Copy: UI copied', this.uiCalls(u).some(c => c.args[0] === 'copied' && /Answer copied/.test(c.args[1]?.message ?? '')));
        t.check('Copy: the app keeps the keyboard focus', global.display.focus_window === this._win(WIN.tvIm));
        t.check('Copy: text unchanged', (await this.textOf('tvIm')) === 'Invoice A 1,500\nInvoice B 3,000');
        // Insert below: after the selection, on a new line, selection text kept
        ({bubble} = await ask('Total: 4,500', 'Line one\nLine two'));
        t.check('Insert below offered in a text field', !!bubble.insertButton);
        const tIns = nowUs();
        this._pointerClick(bubble.insertButton);
        const ev = await this.waitText('tvIm', tIns, 'Line one\nLine two\nTotal: 4,500', 2000);
        this._parkPointer();
        await sleep(200);
        t.check('Insert below: answer inserted after the selection', !!ev, {text: await this.textOf('tvIm')});
        // a side-button press dismisses the bubble
        ({bubble} = await ask('dismiss me', 'abc'));
        clipboardSet('CLICK-PASTE');
        await this.clients.tvIm.send({cmd: 'clear'});
        await sleep(30);
        const c = await this.tap(KEY.F14, 70);
        await this.waitText('tvIm', c.t0, 'CLICK-PASTE', 1500);
        t.check('a side-button click dismisses the bubble (and still pastes)', bubble.closed && !this.m._answer &&
            (await this.textOf('tvIm')) === 'CLICK-PASTE');
        // auto-dismiss after the (scaled) timeout
        const before = this.m.answerDismissMs;
        this.m.answerDismissMs = 800;
        try {
            ({bubble} = await ask('short lived', 'abc'));
            await sleep(1300);
            t.check('auto-dismissed after the timeout', bubble.closed && !this.m._answer &&
                !this.m._trigger.grabbedAccelerators.includes('Escape'));
        } finally {
            this.m.answerDismissMs = before;
        }
        // terminals: Copy only
        await this._focus('termIm');
        await this.clients.termIm.send({cmd: 'clear'});
        await this.clients.termIm.send({cmd: 'feed', text: 'error: failed'});
        await this.clients.termIm.send({cmd: 'select_all'});
        await fakeConfigure({queue: [{text: 'It failed.', kind: 'answer'}]});
        await this.tap(KEY.F15, 1300);
        bubble = await waitFor(() => this.m._answer, 3000);
        t.check('terminal: no Insert below, nothing typed at the prompt', !!bubble && !bubble.insertButton &&
            (this.termText('termIm') ?? '') === '');
        bubble?.close('close');
    }

    async _t_empty_kinds(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'abc'});
        await fakeConfigure({queue: [{text: '', kind: 'empty'}]});
        let u = nowUs();
        let r = await this.tap(KEY.F14, 1200);
        await waitFor(() => this.uiCalls(u).find(c => c.args[0] === 'empty'), 2000);
        await sleep(150);
        let s = this.sessionTimes(r.t0, r.t1);
        t.check('empty result: UI empty, nothing inserted, no Pasted', this.states(u).includes('empty') &&
            (await this.textOf('tvIm')) === 'abc' && !s.pasted);
        await fakeConfigure({queue: [{text: '', kind: 'need_selection'}]});
        u = nowUs();
        r = await this.tap(KEY.F15, 1200);
        await waitFor(() => this.uiCalls(u).find(c => c.args[0] === 'hint'), 2000);
        await sleep(450);
        s = this.sessionTimes(r.t0, r.t1);
        const call = this.uiCalls(u).find(c => c.args[0] === 'hint');
        const ind = this.m._indicator;
        t.check('need_selection: visible hint state, nothing inserted', call?.args[1]?.message === 'Select the text to change first' &&
            call?.args[1]?.label === 'Select text first' && (await this.textOf('tvIm')) === 'abc', {opts: call?.args[1]});
        t.check('hint is drawn: capsule widened to a label', ind._state === 'hint' && ind._w.value > 60 &&
            ind._hintActor.visible && ind._hintA.value > 0.5, {w: ind._w.value, hintA: ind._hintA.value});
        t.check('hint accessible name', /select the text/i.test(ind.accessible_name ?? ''), {name: ind.accessible_name});
        await waitFor(() => ind._state !== 'hint', 2500);
        t.check('hint lasts ~1.8 s, then rest', ind._state === 'idle' && (nowUs() - call.t_us) / 1000 >= 1700,
            {ms: (nowUs() - call.t_us) / 1000});
    }

    async _t_focus_changed(t) {
        await this._focus('test');
        await this.clients.test.send({cmd: 'clear'});
        await this.clients.tvNoIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-15');
        await fakeConfigure({queue: [{text: 'focus test ✓'}]});
        const u = nowUs();
        const t0 = this.key(KEY.F14, P);
        await sleep(1150);
        const other = this._win(WIN.tvNoIm);
        other.activate(global.get_current_time());
        await waitFor(() => global.display.focus_window === other, 1000);
        await sleep(100);
        const t1 = this.key(KEY.F14, R);
        const ok = await this.waitClipboard('focus test ✓', 2000);
        await sleep(200);
        const s = this.sessionTimes(t0, t1);
        t.check('focus moved during the hold', global.display.focus_window === other);
        t.check('copied instead of inserted', ok && (await this.textOf('test')) === '' && (await this.textOf('tvNoIm')) === '');
        const copied = this.uiCalls(u).find(c => c.args[0] === 'copied');
        t.check('UI copied (focus changed)', !!copied, {opts: copied?.args[1]});
        t.check('Pasted(ok=false)', s.pasted?.args.ok === false);
        t.check('no paste keys sent to the new window', this.clientKeys('tvNoIm', t1, k => k.name === 'v').length === 0);
    }

    async _t_hands_free(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'hands free ✓'}]});
        const u = nowUs();
        const t0 = this.key(KEY.F14, P);
        await sleep(1200);
        const tLock = this.key(KEY.F15, P);
        await sleep(80);
        this.key(KEY.F15, R);
        await sleep(200);
        this.key(KEY.F14, R);
        await sleep(1500);
        const stateWhileLocked = this.m._trigger.state;
        const finishBeforeStop = this.fakeCalls(t0, 'Finish').length;
        const {t0: tStop} = await this.tap(KEY.F14, 80);
        const ev = await this.waitText('tvIm', t0, 'hands free ✓', 3000);
        await sleep(150);
        const s = this.sessionTimes(t0, null);
        t.check('still recording after both buttons were released', stateWhileLocked === 'locked' && finishBeforeStop === 0);
        t.check('a click stops it (Finish on the press)', s.finish && (s.finish.t_us - tStop) / 1000 >= 0 && (s.finish.t_us - tStop) / 1000 < 60,
            {ms: s.finish ? (s.finish.t_us - tStop) / 1000 : null});
        t.check('Finish hands_free=true', s.finish?.args.extra.hands_free === true);
        t.check('text inserted', !!ev && (await this.textOf('tvIm')) === 'hands free ✓');
        t.check('no Ctrl+V/Ctrl+C injected during the whole gesture', this.clientKeys('tvIm', t0, k => k.name === 'v' || k.name === 'c').length === 0);
        const locked = this.uiCalls(u).find(c => c.args[0] === 'locked');
        t.check('UI locked after the other button', locked && locked.t_us >= tLock && locked.args[1]?.startedUs > 0);
        t.check('UI ... -> locked -> processing -> success', inOrder(this.states(u), ['listening', 'locked', 'processing', 'success']));
    }

    async _t_esc_cancel(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'keep'});
        const u = nowUs();
        const t0 = this.key(KEY.F14, P);
        await sleep(1200);
        const escGrabbed = this.m._trigger.grabbedAccelerators.includes('Escape');
        const tEsc = this.key(KEY.ESC, P);
        await sleep(50);
        this.key(KEY.ESC, R);
        await sleep(150);
        const escAfter = this.m._trigger.grabbedAccelerators.includes('Escape');
        const t1 = this.key(KEY.F14, R);
        await sleep(500);
        const s = this.sessionTimes(t0, t1);
        t.check('Escape grabbed only while recording', escGrabbed && !escAfter);
        t.check('Esc -> Cancel()', s.cancel && (s.cancel.t_us - tEsc) / 1000 < 60, {ms: s.cancel ? (s.cancel.t_us - tEsc) / 1000 : null});
        t.check('no Finish, nothing inserted, no click on release', !s.finish && (await this.textOf('tvIm')) === 'keep' &&
            this.clientKeys('tvIm', t0, k => k.name === 'v').length === 0);
        t.check('the app did not see that Escape', this.clientKeys('tvIm', t0, k => k.name === 'Escape').length === 0 &&
            this.clientKeys('tvIm', t0, k => k.name === 'Escape', 'key_released').length === 0);
        t.check('UI back to idle', this.states(tEsc).includes('idle') && !this.states(tEsc).includes('processing'));
        const tEsc2 = this.key(KEY.ESC, P);
        await sleep(40);
        this.key(KEY.ESC, R);
        await sleep(200);
        t.check('Escape reaches apps again afterwards', this.clientKeys('tvIm', tEsc2, k => k.name === 'Escape').length === 1);
        t.data.ui = this.states(u);
    }

    async _t_esc_cancel_locked(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'keep2'});
        const t0 = this.key(KEY.F14, P);
        await sleep(1150);
        await this.tap(KEY.F15, 70);
        await sleep(100);
        this.key(KEY.F14, R);
        await sleep(300);
        const locked = this.m._trigger.state === 'locked';
        const tEsc = this.key(KEY.ESC, P);
        await sleep(40);
        this.key(KEY.ESC, R);
        await sleep(400);
        const s = this.sessionTimes(t0, null);
        t.check('locked before Esc', locked);
        t.check('Esc cancels hands-free', s.cancel && s.cancel.t_us >= tEsc && !s.finish && (await this.textOf('tvIm')) === 'keep2');
        t.check('trigger idle, Escape released', this.m._trigger.state === 'idle' && !this.m._trigger.grabbedAccelerators.includes('Escape'));
    }

    async _t_daemon_error(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'unchanged'});
        const message = "Can't reach Azure (South India)";
        await fakeConfigure({queue: [{error: ['network', message]}]});
        const u = nowUs();
        const {t0, t1} = await this.tap(KEY.F14, 1300);
        const err = await waitFor(() => this.uiCalls(u).find(c => c.args[0] === 'error'), 3000);
        await sleep(150);
        const s = this.sessionTimes(t0, t1);
        t.check('UI error with the daemon message', err?.args[1]?.message === message, {opts: err?.args[1]});
        t.check('nothing inserted, no Pasted', (await this.textOf('tvIm')) === 'unchanged' && !s.pasted);
    }

    async _t_error_mid_recording(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'unchanged-2'});
        const u = nowUs();
        const t0 = this.key(KEY.F14, P);
        await sleep(1250);
        const tErr = nowUs();
        const hit = await fakeControl('EmitErrorNow', new GLib.Variant('(ss)', ['mic', 'Microphone unavailable']));
        await waitFor(() => this.uiCalls(tErr).find(c => c.args[0] === 'error'), 1000);
        const stateAfterError = this.m._trigger.state;
        await sleep(300);
        const t1 = this.key(KEY.F14, R);
        await sleep(400);
        const s = this.sessionTimes(t0, t1);
        const err = this.uiCalls(u).find(c => c.args[0] === 'error');
        t.check('error emitted for the recording session', hit?.[0]?.length === 1);
        t.check('UI error right away', err?.args[1]?.message === 'Microphone unavailable' && (err.t_us - tErr) / 1000 < 100);
        t.check('recording stopped (button still held, release ignored)', stateAfterError === 'refused' && this.m._trigger.state === 'idle',
            {stateAfterError});
        t.check('no Finish, nothing injected on release', !s.finish && this.clientKeys('tvIm', t1, k => k.name === 'v').length === 0 &&
            (await this.textOf('tvIm')) === 'unchanged-2');
        t.check('Escape not left grabbed', !this.m._trigger.grabbedAccelerators.includes('Escape'));
    }

    async _t_password(t) {
        await this._focus('password');
        t.check('password field: IM purpose PASSWORD', Main.inputMethod.currentFocus &&
            Main.inputMethod.content_purpose === Clutter.InputContentPurpose.PASSWORD);
        await this.clients.password.send({cmd: 'clear'});
        clipboardSet('pw-paste ✓');
        await sleep(30);
        let r = await this.tap(KEY.F14, 70);
        const pasted = await this.waitText('password', r.t0, 'pw-paste ✓', 1500);
        t.check('a click still pastes into a password field', !!pasted);
        await this.clients.password.send({cmd: 'clear'});
        this.m._indicator._badgeOn = false; // earlier tests' real errors left it on
        const u = nowUs();
        r = await this.tap(KEY.F14, 1300);
        await sleep(400);
        const err = this.uiCalls(u).find(c => c.args[0] === 'error');
        t.check('hold refused: no Arm (mic never opened)', this.fakeCalls(r.t0).filter(c => c.method === 'Arm').length === 0);
        t.check('UI error "Secure field" at HOLD_MS', err?.args[1]?.message === 'Secure field' &&
            (err.t_us - r.t0) / 1000 >= 950 && (err.t_us - r.t0) / 1000 < 1150, {ms: err ? (err.t_us - r.t0) / 1000 : null});
        t.check('nothing injected on release', (await this.textOf('password')) === '' && this.clientKeys('password', r.t1, k => k.name === 'v').length === 0);
        t.check('no "keep holding" fill for a refused hold (UX-13)', !this.states(u).includes('armed'), {states: this.states(u)});
        t.check('refusal leaves no unread badge', err?.args[1]?.badge === false && this.m._indicator._badgeOn === false);
    }

    async _passthroughHold(t, key, label) {
        await this.clients[key].send({cmd: 'clear'});
        clipboardSet('PT');
        await sleep(40);
        const t0 = this.key(KEY.F14, P);
        await sleep(1300);
        const t1 = this.key(KEY.F14, R);
        await sleep(300);
        const pressed = this.clientKeys(key, t0);
        const released = this.clientKeys(key, t0, () => true, 'key_released');
        const ms = e => (e ? (e.t_us - t0) / 1000 : null);
        const vDown = pressed.filter(k => k.name === 'v');
        const vUp = released.filter(k => k.name === 'v');
        const ctrlDown = pressed.filter(k => k.name === 'Control_L');
        const ctrlUp = released.filter(k => k.name === 'Control_L');
        t.data[label] = {ctrl_down_ms: ms(ctrlDown[0]), v_down_ms: ms(vDown[0]), v_up_ms: ms(vUp[0]), ctrl_up_ms: ms(ctrlUp[0]),
            release_ms: (t1 - t0) / 1000, text: await this.textOf(key), keys_after_release: pressed.filter(k => k.t_us >= t1).length};
        t.check(`${label}: Ctrl+V tapped at the press`, vDown.length === 1 && ms(vDown[0]) < 40 && (vDown[0].state & CTRL) &&
            vUp.length === 1 && ms(vUp[0]) < 40 && ctrlUp.length === 1 && ms(ctrlUp[0]) < 40, t.data[label]);
        t.check(`${label}: nothing at the release, no key left down`, t.data[label].keys_after_release === 0 &&
            ctrlDown.length === ctrlUp.length && vDown.length === vUp.length);
        t.check(`${label}: no daemon calls, no armed UI`, this.fakeCalls(t0).filter(c => c.method !== 'GetHistory').length === 0 &&
            !this.states(t0).includes('armed'));
        t.check(`${label}: the app pasted exactly once`, t.data[label].text === 'PT', {text: t.data[label].text});
    }

    async _t_fullscreen_passthrough(t) {
        const win = await this._focus('tvNoIm');
        win.make_fullscreen();
        await waitFor(() => win.is_fullscreen(), 2000);
        await this._focus('tvNoIm');
        t.check('window is fullscreen', win.is_fullscreen());
        await this._passthroughHold(t, 'tvNoIm', 'fullscreen');
        win.unmake_fullscreen();
        await waitFor(() => !win.is_fullscreen(), 2000);
    }

    async _t_paused_passthrough(t) {
        await this._focus('tvNoIm');
        this.m._settings.set_boolean('paused', true);
        try {
            await this._passthroughHold(t, 'tvNoIm', 'paused');
            const r = await this.tap(KEY.F15, 1200);
            await sleep(300);
            t.check('paused: front hold is a plain Ctrl+C hold too', this.fakeCalls(r.t0).filter(c => c.method !== 'GetHistory').length === 0 &&
                this.clientKeys('tvNoIm', r.t0, k => k.name === 'c' && (k.state & CTRL)).length >= 1);
        } finally {
            this.m._settings.set_boolean('paused', false);
        }
    }

    async _t_modal_watchdog(t) {
        // A) HOLDING, then a modal with ActionMode.NONE swallows the release
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'modal ✓', delay_ms: 600}]});
        const t0 = this.key(KEY.F14, P);
        await sleep(1200);
        let actor = new St.Widget({reactive: true});
        Main.uiGroup.add_child(actor);
        let grab = Main.pushModal(actor, {actionMode: Shell.ActionMode.NONE});
        const tModal = nowUs();
        await sleep(150);
        this.key(KEY.F14, R); // filtered by the modal: never delivered
        await sleep(150);
        Main.popModal(grab);
        actor.destroy();
        const ev = await this.waitText('tvIm', t0, 'modal ✓', 3000);
        const s = this.sessionTimes(t0, null);
        t.check('modal during a hold -> Finish within ~100 ms', s.finish && (s.finish.t_us - tModal) / 1000 < 220,
            {ms: s.finish ? (s.finish.t_us - tModal) / 1000 : null});
        t.check('not stuck: idle, Escape released', this.m._trigger.state === 'idle' && !this.m._trigger.grabbedAccelerators.includes('Escape'));
        t.check('result still inserted once the modal closed', !!ev);
        // B) PRESSED (before ARM), modal swallows the release
        await this._focus('tvIm');
        const t2 = this.key(KEY.F14, P);
        await sleep(120);
        actor = new St.Widget({reactive: true});
        Main.uiGroup.add_child(actor);
        grab = Main.pushModal(actor, {actionMode: Shell.ActionMode.NONE});
        await sleep(150);
        this.key(KEY.F14, R);
        await sleep(150);
        Main.popModal(grab);
        actor.destroy();
        await sleep(300);
        t.check('modal before ARM -> aborted: no Arm, idle', this.fakeCalls(t2, 'Arm').length === 0 && this.m._trigger.state === 'idle');
        t.check('next click works normally', await (async () => {
            await this.clients.tvIm.send({cmd: 'clear'});
            clipboardSet('after modal ✓');
            await sleep(30);
            const r = await this.tap(KEY.F14, 60);
            return !!await this.waitText('tvIm', r.t0, 'after modal ✓', 1500);
        })());
    }

    async _t_caps(t) {
        const trigger = this.m._trigger;
        t.data.defaults = {ptt_cap_ms: trigger.pttCapMs, hands_free_cap_ms: trigger.handsFreeCapMs, finish_timeout_ms: this.m.finishTimeoutMs};
        t.check('contract caps: PTT 5 min, hands-free 15 min, Finish timeout 20 s',
            trigger.pttCapMs === 300000 && trigger.handsFreeCapMs === 900000 && this.m.finishTimeoutMs === 20000);
        trigger.pttCapMs = 1500;
        trigger.handsFreeCapMs = 2500;
        try {
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure({queue: [{text: 'cap ✓'}, {text: ' free cap ✓'}]});
            let t0 = this.key(KEY.F14, P);
            await sleep(3000);
            this.key(KEY.F14, R);
            await this.waitText('tvIm', t0, 'cap ✓', 2000);
            let s = this.sessionTimes(t0, null);
            t.check('push-to-talk cap -> auto Finish (cap scaled to 1.5 s)', s.finish && (s.finish.t_us - t0) / 1000 > 2400 && (s.finish.t_us - t0) / 1000 < 2700,
                {finish_ms: s.finish ? (s.finish.t_us - t0) / 1000 : null});
            t0 = this.key(KEY.F14, P);
            await sleep(1150);
            await this.tap(KEY.F15, 60);
            await sleep(100);
            this.key(KEY.F14, R);
            await sleep(3000);
            s = this.sessionTimes(t0, null);
            t.check('hands-free cap -> auto Finish (cap scaled to 2.5 s)', s.finish && s.finish.args.extra.hands_free === true &&
                (s.finish.t_us - t0) / 1000 > 3400 && (s.finish.t_us - t0) / 1000 < 3700, {finish_ms: s.finish ? (s.finish.t_us - t0) / 1000 : null});
            t.check('both inserted', !!await this.waitText('tvIm', t0, 'cap ✓ free cap ✓', 2000));
        } finally {
            trigger.pttCapMs = 300000;
            trigger.handsFreeCapMs = 900000;
        }
    }

    async _t_overlap(t) {
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'first ✓', delay_ms: 450}, {text: ' second ✓', delay_ms: 100}]});
        const u = nowUs();
        const a = await this.tap(KEY.F14, 1150);
        await sleep(30);
        const t2 = this.key(KEY.F14, P);
        const first = await this.waitText('tvIm', a.t0, 'first ✓', 2000);
        const stateDuringSecond = this.m._trigger.state;
        await sleep(Math.max(0, 1300 - (nowUs() - t2) / 1000));
        const t3 = this.key(KEY.F14, R);
        const second = await this.waitText('tvIm', a.t0, 'first ✓ second ✓', 3000);
        const between = this.uiCalls(first?.t_us ?? u).filter(c => c.t_us < t3).map(c => c.args[0]);
        t.check('first result inserted while the second hold was active', !!first && first.t_us > t2 && first.t_us < t3);
        t.check('second result inserted after it', !!second);
        t.check('UI kept showing the active hold (no success flash)', !between.includes('success'), {between, stateDuringSecond});
    }

    async _t_timeout(t) {
        const m = this.m;
        const before = m.finishTimeoutMs;
        m.finishTimeoutMs = 1500;
        try {
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'set_text', text: 'no reply'});
            await fakeConfigure({queue: [{no_reply: true}]});
            const u = nowUs();
            const {t1} = await this.tap(KEY.F14, 1200);
            const err = await waitFor(() => this.uiCalls(u).find(c => c.args[0] === 'error'), 3000);
            t.check('no Result/Error -> UI error timeout after the (scaled) Finish timeout', err?.args[1]?.message === 'Murmur timed out' &&
                (err.t_us - t1) / 1000 > 1400 && (err.t_us - t1) / 1000 < 1800, {ms: err ? (err.t_us - t1) / 1000 : null});
            t.check('session dropped', m._sessions.size === 0);
            t.data.default_finish_timeout_ms = before;
        } finally {
            m.finishTimeoutMs = before;
        }
    }

    async _t_history_activated(t) {
        const u0 = nowUs();
        await fakeControl('EmitStatus');
        await waitFor(() => this.uiCalls(u0, 'setStatus').length, 1000);
        clipboardSet('X');
        const u = nowUs();
        this.m._indicator.emit('history-activated', 'from history ✓');
        t.check('history row copied', await this.waitClipboard('from history ✓', 1000));
        t.check('UI copied', this.states(u).includes('copied'));
        t.check('history pushed to the indicator', this.ui.some(c => c.method === 'setHistory' && Array.isArray(c.args[0])));
        t.check('StatusChanged pushed to the indicator', this.uiCalls(u0, 'setStatus').some(c => c.args[0]?.version?.startsWith('fake')));
    }

    async _t_daemon_offline(t) {
        const u = nowUs();
        await fakeControl('ReleaseName');
        await waitFor(() => !this.m._daemon.online, 2000);
        t.check('offline when the daemon leaves the bus', !this.m._daemon.online && this.states(u).includes('offline'));
        await this._focus('test');
        await this.clients.test.send({cmd: 'clear'});
        clipboardSet('OFF-PASTE ✓');
        await sleep(30);
        let r = await this.tap(KEY.F14, 70);
        t.check('offline: click still pastes', !!await this.waitText('test', r.t0, 'OFF-PASTE ✓', 1500));
        await this.clients.test.send({cmd: 'set_text', text: 'off copy ✓'});
        await this.clients.test.send({cmd: 'select', start: 0, end: -1});
        clipboardSet('S');
        await sleep(30);
        await this.tap(KEY.F15, 70);
        t.check('offline: click still copies', await this.waitClipboard('off copy ✓', 1500));
        await this.clients.test.send({cmd: 'clear'});
        clipboardSet('MUST-NOT-PASTE');
        const u2 = nowUs();
        r = await this.tap(KEY.F14, 1300);
        await sleep(500);
        const err = this.uiCalls(u2).find(c => c.args[0] === 'error');
        t.check('offline hold -> UI error "Murmur daemon offline" at HOLD_MS', err?.args[1]?.message === 'Murmur daemon offline' &&
            (err.t_us - r.t0) / 1000 >= 950 && (err.t_us - r.t0) / 1000 < 1150, {ms: err ? (err.t_us - r.t0) / 1000 : null});
        t.check('offline hold: nothing injected on release', (await this.textOf('test')) === '' &&
            this.clientKeys('test', r.t1, k => k.name === 'v').length === 0);
        const r2 = await this.tap(KEY.F15, 1300);
        await sleep(300);
        t.check('offline front hold: no selection probe (no Ctrl+C), no click', this.clientKeys('test', r2.t0, k => k.name === 'c').length === 0);
        const u3 = nowUs();
        await fakeControl('AcquireName');
        await waitFor(() => this.m._daemon.online, 2000);
        await sleep(200);
        t.check('back online -> idle + status', this.m._daemon.online && this.states(u3).includes('idle') &&
            this.uiCalls(u3, 'setStatus').length >= 1);
        // the daemon vanishes in the middle of a recording
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'vanish'});
        const u4 = nowUs();
        const t0 = this.key(KEY.F14, P);
        await sleep(1250);
        await fakeControl('ReleaseName');
        await waitFor(() => this.uiCalls(u4).find(c => c.args[0] === 'error'), 1500);
        const stateAfter = this.m._trigger.state;
        await sleep(200);
        const t1 = this.key(KEY.F14, R);
        await sleep(300);
        const err4 = this.uiCalls(u4).find(c => c.args[0] === 'error');
        t.check('daemon gone mid-recording -> UI error, recording stopped', err4?.args[1]?.message === 'Murmur daemon stopped' && stateAfter === 'refused');
        t.check('no click injected on that release', this.clientKeys('tvIm', t1, k => k.name === 'v').length === 0 &&
            (await this.textOf('tvIm')) === 'vanish' && this.m._trigger.state === 'idle');
        t.data.ms_press_to_vanish = (nowUs() - t0) / 1000;
        const ind = this.m._indicator;
        await waitFor(() => ind._state !== 'error', 5000, 50);
        t.check('after the error the capsule rests offline, not "Ready" (E2E-1)', ind._state === 'offline' &&
            ind._online === false && /isn.t running/.test(ind._statusLabel.text), {state: ind._state, status: ind._statusLabel.text});
        await fakeControl('AcquireName');
        await waitFor(() => this.m._daemon.online, 2000);
    }

    // ------------------------------------------------------------------ fixes (review findings)

    /** Pure helpers from the staged extension (same module instances as the extension's). */
    async _t_units(t) {
        const base = `file://${this.m.path}`;
        const inj = await import(`${base}/inject.js`);
        const ext = await import(`${base}/extension.js`);
        // SEC-6: C1, NEL/LS/PS, bidi and zero-width formatting never reach a terminal
        const evil = 'ls\u0085rm\u2028a\u2029b\u202eevil\u2066x\u2069\u200by\ufeffz\u009b31m\u061c';
        const safe = inj.terminalSafe(evil);
        t.check('terminalSafe: NEL/LS/PS -> spaces, C1/bidi/zero-width dropped', safe === 'ls rm a bevilxyz31m', {safe: JSON.stringify(safe)});
        t.check('terminalSafe: CR/LF/tab/ESC as before', inj.terminalSafe('echo a\r\necho b\tc\x1b[2J\n') === 'echo a echo b c[2J');
        // SS-5: the most valuable single flavour is kept
        t.check('pickFlavour: image beats text', inj.pickFlavour(['text/html', 'text/plain;charset=utf-8', 'image/png']) === 'image/png');
        t.check('pickFlavour: copied files -> text/uri-list', inj.pickFlavour(['text/uri-list', 'text/plain;charset=utf-8', 'x-special/gnome-copied-files']) === 'text/uri-list');
        t.check('pickFlavour: rich text keeps plain text', inj.pickFlavour(['text/html', 'text/plain;charset=utf-8']) === 'text/plain;charset=utf-8');
        // SEC-4: remote desktops / VM viewers are copy-only targets
        t.check('isRemoteDesktop', inj.isRemoteDesktop(['org.remmina.Remmina']) && inj.isRemoteDesktop(['xfreerdp']) &&
            !inj.isRemoteDesktop(['org.gnome.TextEditor', 'firefox']));
        // E2E-3: leading space only after Murmur's own last insertion, never over a selection
        const ls = inj.spaceFromSurrounding, hs = inj.spaceFromHistory;
        t.check('spaceFromSurrounding', ls('B.', ['A.', 2, 2]) === ' B.' && ls('B.', ['A.', 2, 0]) === null &&
            ls('B.', ['typed A.', 8, 8]) === ' B.' && ls(', b', ['A', 1, 1]) === ', b' && ls('B', ['(', 1, 1]) === 'B' &&
            ls('B', ['', 0, 0]) === 'B' && ls('B', null) === null && ls('B', ['A ', 2, 2]) === 'B');
        t.check('spaceFromHistory', hs('B.', {text: 'A.', us: 1e6}, 2e6) === ' B.' && hs('B.', {text: 'A.', us: 0}, 121e6) === 'B.' &&
            hs('B.', null, 1) === 'B.' && hs(', b', {text: 'A', us: 0}, 1) === ', b' && hs('B.', {text: 'A.', us: 0}, 1, 0) === 'B.');
        // SS-1: the IM commit limit leaves room under libwayland's 4096-byte message
        t.check('IM commit limit well under 4083 bytes', inj.IM_COMMIT_MAX_BYTES > 0 && inj.IM_COMMIT_MAX_BYTES <= 3000);
        // SS-3: orphan matching (ISO and epoch timestamps, session ids when present)
        const fin = Date.now() - 5000;
        const items = [
            {ts: new Date(fin + 900).toISOString(), mode: 'dictate', text: 'mine'},
            {ts: new Date(fin - 60000).toISOString(), mode: 'dictate', text: 'older'},
        ];
        t.check('matchOrphan by time and mode', ext.matchOrphan({sid: 'a', mode: 'dictate', finishedMs: fin}, items)?.text === 'mine' &&
            ext.matchOrphan({sid: 'a', mode: 'command', finishedMs: fin}, items) === null &&
            ext.matchOrphan({sid: 'b', mode: 'dictate', finishedMs: fin}, [{session: 'b', ts: 0, mode: 'dictate', text: 'exact'}])?.text === 'exact');
    }

    async _t_esc_confirm(t) {
        // UX-7: one stray Esc must not discard a long hands-free recording
        const trigger = this.m._trigger;
        t.data.default_confirm_after_ms = trigger.escConfirmAfterMs;
        trigger.escConfirmAfterMs = 1000;
        try {
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'set_text', text: 'keep3'});
            const t0 = this.key(KEY.F14, P);
            await sleep(1150);
            await this.tap(KEY.F15, 70);
            await sleep(100);
            this.key(KEY.F14, R);
            await sleep(1100);
            const u = nowUs();
            const tEsc = this.key(KEY.ESC, P);
            await sleep(40);
            this.key(KEY.ESC, R);
            await sleep(250);
            t.check('first Esc: still recording, no Cancel', trigger.state === 'locked' && this.fakeCalls(t0, 'Cancel').length === 0);
            const notice = this.uiCalls(u).find(c => c.args[0] === 'locked' && c.args[1]?.notice);
            t.check('"Esc again to discard" shown', notice?.args[1]?.notice === 'Esc again to discard' &&
                this.m._indicator._timerText === 'Esc again to discard', {opts: notice?.args[1]});
            t.check('that Escape did not reach the app', this.clientKeys('tvIm', tEsc, k => k.name === 'Escape').length === 0);
            await sleep(2300); // the confirmation window (2 s) passes
            t.check('notice gone after 2 s, timer back', this.m._indicator._timerText !== 'Esc again to discard' && trigger.state === 'locked',
                {timer: this.m._indicator._timerText});
            this.key(KEY.ESC, P);
            await sleep(40);
            this.key(KEY.ESC, R);
            await sleep(150);
            t.check('a late single Esc asks again', trigger.state === 'locked' && this.fakeCalls(t0, 'Cancel').length === 0);
            const tEsc3 = this.key(KEY.ESC, P);
            await sleep(40);
            this.key(KEY.ESC, R);
            await sleep(300);
            const s = this.sessionTimes(t0, null);
            t.check('second Esc within 2 s: Cancel, nothing inserted', s.cancel && s.cancel.t_us >= tEsc3 && !s.finish &&
                (await this.textOf('tvIm')) === 'keep3' && trigger.state === 'idle');
            t.check('Escape released', !trigger.grabbedAccelerators.includes('Escape'));
        } finally {
            trigger.escConfirmAfterMs = t.data.default_confirm_after_ms;
        }
        t.check('default: confirmation for hands-free longer than 10 s', t.data.default_confirm_after_ms === 10000);
    }

    async _t_secret_probe(t) {
        // SEC-3: a password manager's copy (x-kde-passwordManagerHint) is never read or sent
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'hunter2-secret'});
        await this.clients.tvIm.send({cmd: 'select', start: 0, end: -1});
        await this.clients.tvIm.send({cmd: 'secret_copy', on: true});
        clipboardSet('USER-CLIP-PW');
        try {
            await fakeConfigure({queue: [{text: 'must not run'}]});
            const u = nowUs();
            const {t0, t1} = await this.tap(KEY.F15, 1300);
            await sleep(400);
            const s = this.sessionTimes(t0, t1);
            const copied = this.clients.tvIm.since(t0, e => e.ev === 'secret_copied').length;
            t.check('the app published a marked secret on the probe Ctrl+C', copied === 1);
            t.check('hold refused: Cancel, no Begin/Finish', !!s.cancel && !s.begin && !s.finish);
            const err = this.uiCalls(u).find(c => c.args[0] === 'error');
            t.check('UI says it was not sent (no unread badge)', /not sent/.test(err?.args[1]?.message ?? '') && err.args[1].badge === false,
                {opts: err?.args[1]});
            t.check('user clipboard restored', (await clipboardGet()) === 'USER-CLIP-PW');
            t.check('selection untouched', (await this.textOf('tvIm')) === 'hunter2-secret');
        } finally {
            await this.clients.tvIm.send({cmd: 'secret_copy', on: false});
        }
    }

    async _t_modifier_release(t) {
        // SS-2: a keyboard modifier pressed mid-press makes Mutter drop the side button's release
        await this._focus('test');
        await this.clients.test.send({cmd: 'clear'});
        clipboardSet('MOD-PASTE ✓');
        await sleep(30);
        const t0 = this.key(KEY.F14, P);
        await sleep(60);
        const tShift = this.key(KEY.LEFTSHIFT, P);
        await sleep(40);
        this.key(KEY.F14, R); // matched as <Shift>XF86Launch5: never reported to us
        await sleep(350);
        const stateWhileShift = this.m._trigger.state;
        const textWhileShift = await this.textOf('test');
        const tUp = this.key(KEY.LEFTSHIFT, R);
        const ev = await this.waitText('test', t0, 'MOD-PASTE ✓', 1500);
        await sleep(1100); // past ARM_MS and HOLD_MS: no ghost recording may start
        const calls = this.fakeCalls(t0).filter(c => c.method !== 'GetHistory').map(c => c.method);
        t.check('press ended by the watchdog while Shift was held', stateWhileShift === 'idle', {stateWhileShift});
        t.check('the click waited for Shift to go up, then pasted once', textWhileShift === '' && !!ev && ev.t_us >= tUp &&
            this.clients.test.since(t0, e => e.ev === 'entry_changed').filter(e => e.text === 'MOD-PASTE ✓').length === 1,
            {textWhileShift, ms_after_shift_up: ev ? (ev.t_us - tUp) / 1000 : null});
        const v = this.clientKeys('test', t0, k => k.name === 'v' || k.name === 'V');
        t.check('it was a plain Ctrl+V', v.length === 1 && (v[0].state & CTRL) && !(v[0].state & SHIFT), {keys: v.map(k => `${k.name}:${k.state}`)});
        t.check('no ghost recording (no Arm/Begin)', !calls.includes('Arm') && !calls.includes('Begin'), {calls});
        t.data.detect_ms = (tUp - tShift) / 1000;
        // Ctrl pressed during a dictation hold: the recording finishes instead of running on
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'mod hold ✓'}]});
        const h0 = this.key(KEY.F14, P);
        await sleep(1250);
        const tCtrl = this.key(KEY.LEFTCTRL, P);
        await sleep(50);
        this.key(KEY.F14, R);
        await sleep(400);
        this.key(KEY.LEFTCTRL, R);
        const ev2 = await this.waitText('tvIm', h0, 'mod hold ✓', 3000);
        const s = this.sessionTimes(h0, null);
        t.check('HOLDING + Ctrl: Finish within ~250 ms', s.finish && (s.finish.t_us - tCtrl) / 1000 < 400,
            {ms: s.finish ? (s.finish.t_us - tCtrl) / 1000 : null});
        t.check('text inserted, trigger idle, Escape released', !!ev2 && this.m._trigger.state === 'idle' &&
            !this.m._trigger.grabbedAccelerators.includes('Escape'));
        // a G-Shift macro on the other button still locks hands-free (no false Finish)
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'gshift lock ✓'}]});
        const g0 = this.key(KEY.F14, P);
        await sleep(1200);
        this.key(KEY.LEFTSHIFT, P);
        await sleep(15);
        this.key(KEY.F15, P);
        await sleep(60);
        this.key(KEY.F15, R);
        await sleep(15);
        this.key(KEY.LEFTSHIFT, R);
        await sleep(400);
        const lockedState = this.m._trigger.state;
        const finishEarly = this.fakeCalls(g0, 'Finish').length;
        this.key(KEY.F14, R);
        await sleep(300);
        const stop = await this.tap(KEY.F14, 70);
        const ev3 = await this.waitText('tvIm', g0, 'gshift lock ✓', 3000);
        t.check('G-Shift + front during a hold: locked, no Finish', lockedState === 'locked' && finishEarly === 0, {lockedState});
        t.check('then a click stops it', !!ev3 && this.sessionTimes(g0, null).finish?.t_us >= stop.t0);
    }

    async _t_daemon_stop_error(t) {
        // E2E-2: systemctl stop = Error("Murmur daemon stopped"), then the name vanishes ~100 ms
        // later: the error must stay visible, then rest on 'offline'
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'stopped'});
        const t0 = this.key(KEY.F14, P);
        await sleep(1250);
        const tErr = nowUs();
        await fakeControl('EmitErrorNow', new GLib.Variant('(ss)', ['internal', 'Murmur daemon stopped']));
        await sleep(100);
        await fakeControl('ReleaseName');
        await waitFor(() => !this.m._daemon.online, 2000);
        this.key(KEY.F14, R);
        await sleep(900);
        const ind = this.m._indicator;
        t.check('error still shown 1 s after the stop', ind._state === 'error' && /stopped/.test(ind._opts?.message ?? ''),
            {state: ind._state});
        await waitFor(() => ind._state !== 'error', 5000, 50);
        t.check('then offline (not idle)', ind._state === 'offline' && !ind._online, {state: ind._state});
        t.check('error visible ~4 s', (nowUs() - tErr) / 1000 >= 3900);
        void t0;
        await fakeControl('AcquireName');
        await waitFor(() => this.m._daemon.online, 2000);
        await waitFor(() => ind._state === 'idle', 2000);
        t.check('back online -> idle', ind._state === 'idle');
    }

    async _t_start_service(t) {
        // UX-8: offline menu offers "Start Murmur Service" (an explicit D-Bus activation)
        const ind = this.m._indicator;
        t.check('online: no start row', ind._startItem && !ind._startItem.visible);
        await fakeControl('ReleaseName');
        await waitFor(() => !this.m._daemon.online, 2000);
        await sleep(100);
        t.check('offline: "Start Murmur Service" row shown', ind._startItem.visible && ind._startItem.label?.text === 'Start Murmur Service');
        const u = nowUs();
        ind._startItem.activate(Clutter.get_current_event());
        // the private bus allows no activation: the start fails and says so
        const err = await waitFor(() => this.uiCalls(u).find(c => c.args[0] === 'error'), 5000);
        t.check('start attempted without NO_AUTO_START; failure shown', /Could not start/.test(err?.args[1]?.message ?? ''),
            {opts: err?.args[1]});
        await fakeControl('AcquireName');
        await waitFor(() => this.m._daemon.online, 2000);
        await sleep(100);
        t.check('online again: row hidden', !ind._startItem.visible);
        // with the daemon on the bus, start() is a plain Ping that succeeds
        t.check('start() resolves true when the daemon answers', await this.m._daemon.start());
    }

    async _t_daemon_finished(t) {
        // SS-7: the daemon ends a session on its own (audio.max_session_s) while it records
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        const u = nowUs();
        const t0 = this.key(KEY.F14, P);
        await sleep(1150);
        await this.tap(KEY.F15, 70);
        await sleep(100);
        this.key(KEY.F14, R);
        await sleep(400);
        const lockedBefore = this.m._trigger.state === 'locked';
        const tR = nowUs();
        const hit = await fakeControl('EmitResultNow', new GLib.Variant('(s)', ['max length ✓']));
        const ev = await this.waitText('tvIm', t0, 'max length ✓', 2000);
        await sleep(200);
        t.check('daemon-finished session while hands-free', lockedBefore && hit?.[0]?.length === 1);
        t.check('its text is inserted', !!ev);
        t.check('recording stopped here too: trigger idle, Escape released', this.m._trigger.state === 'idle' &&
            !this.m._trigger.grabbedAccelerators.includes('Escape'));
        t.check('UI success (not stuck listening)', this.uiCalls(tR).some(c => c.args[0] === 'success') &&
            this.m._indicator._state !== 'locked');
        const finishBefore = this.fakeCalls(t0, 'Finish').length;
        clipboardSet('AFTER ✓');
        await sleep(30);
        const c = await this.tap(KEY.F14, 70);
        await this.waitText('tvIm', c.t0, 'max length ✓AFTER ✓', 1500);
        t.check('the next click is just a paste (no Finish, no timeout error)', this.fakeCalls(t0, 'Finish').length === finishBefore &&
            finishBefore === 0);
        t.data.ui = this.states(u);
    }

    async _t_leading_space(t) {
        const inj = this.m._injector;
        inj.continuationMs = 120000;
        try {
            await this._leadingSpace(t);
        } finally {
            inj.continuationMs = 0;
        }
    }

    async _leadingSpace(t) {
        // non-IM target (Chromium/Electron path): the 2-minute continuation rule
        await this._focus('tvNoIm');
        await this.clients.tvNoIm.send({cmd: 'clear'});
        this.m._injector._lastByWin.clear();
        await fakeConfigure({queue: [{text: 'Alpha one.'}, {text: 'Beta two.'}]});
        let r0 = await this.tap(KEY.F14, 1200);
        await this.waitText('tvNoIm', r0.t0, 'Alpha one.', 3000);
        await sleep(300);
        r0 = await this.tap(KEY.F14, 1200);
        t.check('non-IM: second dictation separated by one space',
            !!await this.waitText('tvNoIm', r0.t0, 'Alpha one. Beta two.', 3000), {text: await this.textOf('tvNoIm')});
        // E2E-3: consecutive dictations into the same field get a separating space
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'Sounds good, see you tomorrow!'}, {text: "What's the weather?"}]});
        const tClear = nowUs();
        let r = await this.tap(KEY.F14, 1200);
        await this.waitText('tvIm', r.t0, 'Sounds good, see you tomorrow!', 3000);
        t.data.first_spacing = {...this.m._injector.lastSpacing, t0: r.t0, tClear,
            events: this.m._trigger._eventTimes.map(e => e.us)};
        await sleep(300);
        r = await this.tap(KEY.F14, 1200);
        const ev = await this.waitText('tvIm', r.t0, "Sounds good, see you tomorrow! What's the weather?", 3000);
        t.data.second_spacing = {...this.m._injector.lastSpacing, t0: r.t0, events: this.m._trigger._eventTimes.map(e => e.us)};
        t.check('second dictation separated by one space', !!ev, {text: await this.textOf('tvIm')});
        // a command replacing a selection is inserted as is (no double space)
        await this.clients.tvIm.send({cmd: 'set_text', text: 'Note: he and me went.'});
        await this.clients.tvIm.send({cmd: 'select', start: 6, end: 21});
        await fakeConfigure({queue: [{text: 'He and I went.', kind: 'insert'}]});
        r = await this.tap(KEY.F15, 1300);
        const ev2 = await this.waitText('tvIm', r.t0, 'Note: He and I went.', 3000);
        t.check('command replacement unchanged (no extra space)', !!ev2, {text: await this.textOf('tvIm')});
        // the app cleared the field itself (a chat app after sending): GTK4 does not resend the
        // surrounding text, which still ends with our dictation -> no space in the empty field
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'Message one.'}, {text: 'Message two.'}]});
        r = await this.tap(KEY.F14, 1200);
        await this.waitText('tvIm', r.t0, 'Message one.', 3000);
        await sleep(200);
        await this.clients.tvIm.send({cmd: 'clear'});
        await sleep(200);
        r = await this.tap(KEY.F14, 1200);
        t.check('after the app cleared the field: no leading space', !!await this.waitText('tvIm', r.t0, 'Message two.', 3000),
            {text: await this.textOf('tvIm')});
        // residual (documented): an app that changes the field with NO user input at all between
        // two dictations is invisible to the Shell (GTK4 reports nothing): data only, not a check
        await fakeConfigure({queue: [{text: 'Zero input.'}]});
        await sleep(200);
        await this.clients.tvIm.rawSend({cmd: 'clear'});
        await sleep(100);
        r = await this.tap(KEY.F14, 1200);
        await waitFor(async () => /Zero input/.test(await this.textOf('tvIm') ?? '') || null, 3000);
        t.data.residual_zero_input_clear = await this.textOf('tvIm');
        // text that starts with punctuation never gets a space
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'Hello'}, {text: ', world.'}]});
        r = await this.tap(KEY.F14, 1200);
        await this.waitText('tvIm', r.t0, 'Hello', 3000);
        await sleep(300);
        r = await this.tap(KEY.F14, 1200);
        t.check('no space before punctuation', !!await this.waitText('tvIm', r.t0, 'Hello, world.', 3000), {text: await this.textOf('tvIm')});
    }

    async _t_shift_paste(t) {
        // SS-4: a modifier held when the Result arrives would turn the injected Ctrl+V into
        // another shortcut: wait for it, or leave the text on the clipboard ("copied")
        await this._focus('tvNoIm');
        await this.clients.tvNoIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-S');
        await fakeConfigure({queue: [{text: 'shift safe ✓', delay_ms: 300}]});
        const {t0} = await this.tap(KEY.F14, 1200);
        await sleep(150);
        this.key(KEY.LEFTSHIFT, P);
        await sleep(750);
        const textWhileShift = await this.textOf('tvNoIm');
        const tUp = this.key(KEY.LEFTSHIFT, R);
        const ev = await this.waitText('tvNoIm', t0, 'shift safe ✓', 2000);
        const s = this.sessionTimes(t0, null);
        const v = this.clientKeys('tvNoIm', t0, k => k.name === 'v' || k.name === 'V');
        t.check('paste waited for Shift to be released', textWhileShift === '' && !!ev && ev.t_us >= tUp, {textWhileShift});
        t.check('plain Ctrl+V', v.length === 1 && (v[0].state & CTRL) && !(v[0].state & SHIFT), {keys: v.map(k => `${k.name}:${k.state}`)});
        t.check('user clipboard restored', await this.waitClipboard('USER-CLIP-S', 1500));
        t.check('Pasted(ok=true)', s.pasted?.args.ok === true);
        // Alt held past the wait: nothing pasted, the text stays on the clipboard, UI "copied"
        await this.clients.tvNoIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-A');
        await fakeConfigure({queue: [{text: 'alt held ✓', delay_ms: 200}]});
        const u = nowUs();
        const a = await this.tap(KEY.F14, 1200);
        await sleep(100);
        this.key(KEY.LEFTALT, P);
        await sleep(2300);
        this.key(KEY.LEFTALT, R);
        await sleep(200);
        const copied = this.uiCalls(u).find(c => c.args[0] === 'copied');
        t.check('Alt held: copied instead, with a hint', /Keys were held/.test(copied?.args[1]?.message ?? ''), {opts: copied?.args[1]});
        t.check('the text stays on the clipboard (no restore over it), nothing typed', (await clipboardGet()) === 'alt held ✓' &&
            (await this.textOf('tvNoIm')) === '' && this.sessionTimes(a.t0, null).pasted?.args.ok === false);
    }

    async _t_click_after_insert(t) {
        // SS-6: a paste click right after a clipboard-path insertion pastes the user's clipboard
        await this._focus('tvNoIm');
        await this.clients.tvNoIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-B');
        await fakeConfigure({queue: [{text: 'DICTATED-B'}]});
        const r = await this.tap(KEY.F14, 1200);
        const ev = await this.waitText('tvNoIm', r.t0, 'DICTATED-B', 3000);
        await sleep(250);
        const c = await this.tap(KEY.F14, 70);
        const ok = await this.waitText('tvNoIm', c.t0, 'DICTATED-BUSER-CLIP-B', 1500);
        await sleep(200);
        t.check('dictation inserted', !!ev);
        t.check('the click pasted the user clipboard, not the dictation again', !!ok, {text: await this.textOf('tvNoIm')});
        // a click 40 ms after the insertion: waits until our paste was read, then restores
        await this.clients.tvNoIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-B2');
        await fakeConfigure({queue: [{text: 'DICTATED-B2'}]});
        const r2 = await this.tap(KEY.F14, 1200);
        const ev2 = await this.waitText('tvNoIm', r2.t0, 'DICTATED-B2', 3000);
        const c2 = this.key(KEY.F14, P);
        await sleep(40);
        this.key(KEY.F14, R);
        const ok2 = await this.waitText('tvNoIm', c2, 'DICTATED-B2USER-CLIP-B2', 1500);
        t.check('very fast click: still the right texts in order', !!ev2 && !!ok2, {text: await this.textOf('tvNoIm')});
    }

    /** Run fn and wait until an app (not a St memory source) takes CLIPBOARD. */
    async _appTakesClipboard(fn, ms = 2000) {
        const sel = global.display.get_selection();
        let taken = false;
        const id = sel.connect('owner-changed', (_s, type, source) => {
            if (type === Meta.SelectionType.SELECTION_CLIPBOARD && source && !(source instanceof Meta.SelectionSourceMemory))
                taken = true;
        });
        try {
            await fn();
            return !!await waitFor(() => taken, ms, 10);
        } finally {
            sel.disconnect(id);
        }
    }

    async _waitOwner(pred, ms = 2000) {
        return waitFor(() => pred(St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD)), ms, 10);
    }

    _clipboardBytes(mime) {
        return new Promise(resolve => St.Clipboard.get_default().get_content(St.ClipboardType.CLIPBOARD, mime,
            (_c, bytes) => resolve(bytes ? [...bytes.toArray()] : null)));
    }

    async _t_rich_clipboard(t) {
        // SS-5: an image or a file list on the clipboard survives a clipboard-path dictation
        await this._focus('tvNoIm');
        await this.clients.tvNoIm.send({cmd: 'clear'});
        const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 250, 251, 252];
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', new GLib.Bytes(new Uint8Array(png)));
        await fakeConfigure({queue: [{text: 'over an image ✓'}, {text: ' over files ✓'}]});
        let r = await this.tap(KEY.F14, 1200);
        const ev = await this.waitText('tvNoIm', r.t0, 'over an image ✓', 3000);
        const back = await this._waitOwner(m => m.includes('image/png'), 2000);
        const bytes = back ? await this._clipboardBytes('image/png') : null;
        t.check('image restored after the paste (image/png, same bytes)', !!ev && !!back && JSON.stringify(bytes) === JSON.stringify(png),
            {mimes: St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD)});
        // a file copy (GTK owner offering a file list + text + gnome-copied-files)
        const uris = 'file:///tmp/a.txt\r\nfile:///tmp/b.png\r\n';
        await this._appTakesClipboard(() => this.clients.tvNoIm.send({cmd: 'set_clipboard', formats: {
            'text/uri-list': uris, 'text/plain;charset=utf-8': '/tmp/a.txt\n/tmp/b.png',
            'x-special/gnome-copied-files': 'copy\nfile:///tmp/a.txt\nfile:///tmp/b.png'}}));
        r = await this.tap(KEY.F14, 1200);
        const ev2 = await this.waitText('tvNoIm', r.t0, 'over an image ✓ over files ✓', 3000) ??
            await this.waitText('tvNoIm', r.t0, 'over an image ✓over files ✓', 100);
        const back2 = await this._waitOwner(m => m.includes('text/uri-list'), 2000);
        const got = back2 ? new TextDecoder().decode(new Uint8Array(await this._clipboardBytes('text/uri-list') ?? [])) : null;
        t.check('file list restored as text/uri-list (not plain-text paths)', !!ev2 && got === uris,
            {mimes: St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD), got});
    }

    async _t_slow_owner(t) {
        // SS-8: an owner slower than the 200 ms save timeout is still restored (late answer)
        await this._focus('tvNoIm');
        await this.clients.tvNoIm.send({cmd: 'clear'});
        t.check('slow owner took the clipboard', await this._appTakesClipboard(() =>
            this.clients.tvNoIm.send({cmd: 'set_clipboard', formats: {'text/plain;charset=utf-8': 'USER-SLOW'}, delay_ms: 450})));
        await fakeConfigure({queue: [{text: 'DICTATED-SLOW'}]});
        const r = await this.tap(KEY.F14, 1200);
        const ev = await this.waitText('tvNoIm', r.t0, 'DICTATED-SLOW', 3000);
        const tIns = nowUs();
        const restored = await this.waitClipboard('USER-SLOW', 3000);
        t.check('dictation pasted without waiting for the slow owner', !!ev);
        t.check('slow owner (450 ms) still restored afterwards', restored, {clipboard: await clipboardGet()});
        t.data.restore_after_insert_ms = (nowUs() - tIns) / 1000;
        // the probe path: a slow owner is not wiped by unset_owner after the command's copy
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'probe me'});
        await this.clients.tvNoIm.send({cmd: 'focus'});
        await this._focus('tvNoIm');
        t.check('slow owner took the clipboard again', await this._appTakesClipboard(() =>
            this.clients.tvNoIm.send({cmd: 'set_clipboard', formats: {'text/plain;charset=utf-8': 'USER-SLOW-2'}, delay_ms: 450})));
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'select', start: 0, end: -1});
        await fakeConfigure({queue: [{text: 'PROBED', kind: 'insert'}]});
        const p = await this.tap(KEY.F15, 1400);
        await this.waitText('tvIm', p.t0, 'PROBED', 3000);
        const s = this.sessionTimes(p.t0, p.t1);
        t.check('probe read the selection', s.finish?.args.extra.selection === 'probe me', {extra: s.finish?.args.extra});
        t.check('the slow user clipboard is put back, not wiped', await this.waitClipboard('USER-SLOW-2', 3000),
            {clipboard: await clipboardGet(), mimes: St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD)});
    }

    async _t_restore_timing(t) {
        // SS-9: a restore is never run sooner than 150 ms after our own Ctrl+V (white box)
        const inj = this.m._injector;
        const enc = s => new TextEncoder().encode(s);
        clipboardSet('OURS');
        inj._pendingRestore = {saved: {mime: 'text/plain;charset=utf-8', data: enc('USER-OLD')}, late: null,
            generation: inj._generation, pastedUs: nowUs() - 20000, timer: 0};
        const wait = inj._flushRestore();
        const mid = await clipboardGet();
        await sleep(wait + 40);
        const after = await clipboardGet();
        t.check('fresh paste: flush deferred to ~150 ms after it', wait >= 110 && wait <= 135 && mid === 'OURS' && after === 'USER-OLD',
            {wait, mid, after});
        clipboardSet('OURS-2');
        inj._pendingRestore = {saved: {mime: 'text/plain;charset=utf-8', data: enc('USER-OLD-2')}, late: null,
            generation: inj._generation, pastedUs: nowUs() - 400000, timer: 0};
        const wait2 = inj.prepareUserPaste();
        t.check('older paste: restored at once before the user paste', wait2 === 0 && (await clipboardGet()) === 'USER-OLD-2');
        clipboardSet('OURS-3');
        inj._pendingRestore = {saved: {mime: 'text/plain;charset=utf-8', data: enc('USER-OLD-3')}, late: null,
            generation: inj._generation, pastedUs: nowUs() - 10000, timer: 0};
        const wait3 = inj.prepareUserPaste();
        t.check('click right after a paste waits (restore + 10 ms)', wait3 >= 130 && wait3 <= 160, {wait3});
        await sleep(wait3 + 20);
        t.check('...and the restore ran first', (await clipboardGet()) === 'USER-OLD-3');
        inj._pendingRestore = null;
    }

    async _t_menu_handsfree(t) {
        // UX-12: with the Murmur menu open during hands-free, a side-button click still stops it
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'menu stop ✓'}]});
        const t0 = this.key(KEY.F14, P);
        await sleep(1150);
        await this.tap(KEY.F15, 70);
        await sleep(100);
        this.key(KEY.F14, R);
        await sleep(300);
        const ind = this.m._indicator;
        ind.menu.open();
        await sleep(300);
        t.check('menu open while hands-free', ind.menu.isOpen && Main.modalCount > 0 && this.m._trigger.state === 'locked');
        const stop = await this.tap(KEY.F14, 70);
        const ev = await this.waitText('tvIm', t0, 'menu stop ✓', 3000);
        const s = this.sessionTimes(t0, null);
        t.check('the click stopped hands-free (Finish) with the menu open', s.finish && s.finish.t_us >= stop.t0 &&
            s.finish.args.extra.hands_free === true);
        t.check('menu closed, text inserted into the app (not "copied")', !ind.menu.isOpen && !!ev);
        const name = [...this.m._trigger._actions.values()][0].name;
        t.check('popup mode allowed only while hands-free', (Main.wm._allowedKeybindings?.[name] & Shell.ActionMode.POPUP) === 0);
        // with the menu open outside hands-free, side buttons stay inert (as before)
    }

    async _t_accuracy_mode(t) {
        const settings = this.m._settings;
        const ind = this.m._indicator;
        t.check('accuracy-mode defaults to false', settings.get_boolean('accuracy-mode') === false);
        t.check('menu switch under AI polish, off', ind._accuracyItem && ind._accuracyItem.state === false &&
            ind._accuracyItem._murmurDetail?.text === 'Allow extra time for cleanup');
        const normalModels = ind._modelRow._murmurValue.text;
        settings.set_boolean('accuracy-mode', true);
        try {
            await sleep(50);
            t.check('switch follows GSettings; Models row follows daemon', ind._accuracyItem.state === true &&
                ind._modelRow._murmurValue.text.includes(ind._status.llm_accurate_model || ind._status.llm_model), {models: ind._modelRow._murmurValue.text});
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure({queue: [{text: 'accurate ✓'}]});
            const r = await this.tap(KEY.F14, 1200);
            await this.waitText('tvIm', r.t0, 'accurate ✓', 3000);
            const s = this.sessionTimes(r.t0, r.t1);
            t.check('Arm context quality=accurate', s.arm?.args.context.quality === 'accurate', {ctx: s.arm?.args.context});
            // the switch writes GSettings
            ind._accuracyItem.toggle();
            await sleep(50);
            t.check('menu switch writes accuracy-mode', settings.get_boolean('accuracy-mode') === false);
        } finally {
            settings.reset('accuracy-mode');
        }
        await sleep(50);
        t.check('Models row back to the fast model', ind._modelRow._murmurValue.text === normalModels);
    }

    async _t_screen_lock(t) {
        // SS-3 / UX-2: hands-free keeps the session from idling; a lock still never loses text
        const UNLOCK = 'unlock-dialog';
        this.m._inhibitor.busName = 'io.murmur.FakeSession';
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await fakeConfigure({queue: [{text: 'locked away ✓'}], result_delay_ms: 300});
        const t0 = this.key(KEY.F14, P);
        await sleep(1150);
        await this.tap(KEY.F15, 70);
        await sleep(100);
        this.key(KEY.F14, R);
        await sleep(300);
        const inhibit = this.fakeCalls(t0, 'Inhibit');
        t.check('idle inhibited while recording (flags 8 = idle)', inhibit.length === 1 && inhibit[0].args.flags === 8 &&
            this.m._inhibitor.active, {calls: inhibit.map(c => c.args)});
        t.check('hands-free locked', this.m._trigger.state === 'locked');
        const tLock = nowUs();
        Main.sessionMode.pushMode(UNLOCK);
        let popped = false;
        try {
            const off = await waitFor(() => Main.extensionManager.lookup(UUID)?.state === ExtensionState.INACTIVE, 3000);
            const fin = this.fakeCalls(tLock, 'Finish')[0];
            t.check('screen lock disables the extension; Finish(hands_free) sent', !!off && fin?.args.extra.hands_free === true);
            await waitFor(() => this.fakeEmits(tLock, 'Result').length, 3000);
            await sleep(200);
            t.check('inhibitor released on disable', this.fakeCalls(t0, 'Uninhibit').length === 1);
            Main.sessionMode.popMode(UNLOCK);
            popped = true;
            await waitFor(() => Main.extensionManager.lookup(UUID)?.state === ExtensionState.ACTIVE, 5000);
            this._wrapIndicator();
            const u = nowUs();
            await waitFor(() => this.m._daemon?.online, 3000);
            const ok = await this.waitClipboard('locked away ✓', 5000);
            const ind = this.m._indicator;
            const shown = ind?._state === 'copied' ? ind._opts?.message : null;
            await sleep(100);
            t.check('after unlock: the result is on the clipboard', ok, {clipboard: await clipboardGet()});
            const copied = this.uiCalls(u - 500000).find(c => c.args[0] === 'copied');
            t.check('...and the capsule says so', /screen was locked/.test(copied?.args[1]?.message ?? shown ?? ''),
                {opts: copied?.args[1], shown});
            t.check('nothing typed into the app', (await this.textOf('tvIm')) === '');
        } finally {
            if (!popped)
                Main.sessionMode.popMode(UNLOCK);
            await waitFor(() => Main.extensionManager.lookup(UUID)?.state === ExtensionState.ACTIVE, 5000);
            this._wrapIndicator();
            await waitFor(() => this.m._daemon?.online, 3000);
        }
        // push-to-talk: Inhibit at Begin, Uninhibit once the result is in
        this.m._inhibitor.busName = 'io.murmur.FakeSession';
        await this._focus('tvIm');
        await fakeConfigure({queue: [{text: 'ptt ✓'}]});
        const p0 = nowUs();
        const r = await this.tap(KEY.F14, 1200);
        await this.waitText('tvIm', r.t0, 'ptt ✓', 3000);
        await sleep(200);
        const inh = this.fakeCalls(p0, 'Inhibit');
        const un = this.fakeCalls(p0, 'Uninhibit');
        t.check('PTT: one Inhibit at Begin, Uninhibit after the result', inh.length === 1 && un.length === 1 &&
            un[0].t_us >= this.sessionTimes(r.t0, r.t1).result?.t_us && !this.m._inhibitor.active,
            {inhibit: inh.length, uninhibit: un.length});
        t.check('quick clicks never inhibit', await (async () => {
            const c0 = nowUs();
            clipboardSet('x');
            await this.tap(KEY.F14, 60);
            await sleep(150);
            return this.fakeCalls(c0, 'Inhibit').length === 0;
        })());
    }

    async _t_im_large_commit(t) {
        // SS-1: a text-input commit over ~4 KB kills GTK/Chrome clients (libwayland's 4096-byte
        // message limit). Long results must go through the clipboard instead.
        const chunk = 'Lorem ipsum dolor sit amet, ünïcødé ✓ — consectetur adipiscing elit. ';
        let big = '';
        while (new TextEncoder().encode(big).length < 6000)
            big += chunk;
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        clipboardSet('USER-CLIP-L');
        await fakeConfigure({queue: [{text: big}], result_delay_ms: 120});
        const {t0, t1} = await this.tap(KEY.F14, 1300);
        const ev = await this.waitText('tvIm', t0, big, 4000);
        await sleep(200);
        const s = this.sessionTimes(t0, t1);
        const alive = (await this.textOf('tvIm')) === big;
        t.data.bytes = new TextEncoder().encode(big).length;
        t.check(`${t.data.bytes}-byte result inserted intact`, !!ev);
        t.check('the app survived (still answers)', alive);
        t.check('inserted by paste (one Ctrl+V), not one huge IM commit', this.clientKeys('tvIm', t1, k => k.name === 'v' && (k.state & CTRL)).length === 1);
        t.check('user clipboard restored', await this.waitClipboard('USER-CLIP-L', 1500));
        t.check('Pasted(ok=true)', s.pasted?.args.ok === true);
        // the limit itself: 2048 bytes still go through the IM
        await this.clients.tvIm.send({cmd: 'clear'});
        const edge = 'a'.repeat(2048);
        await fakeConfigure({queue: [{text: edge}]});
        const e = await this.tap(KEY.F14, 1200);
        const ev2 = await this.waitText('tvIm', e.t0, edge, 3000);
        t.check('2048 bytes: IM commit (no Ctrl+V)', !!ev2 && this.clientKeys('tvIm', e.t1, k => k.name === 'v').length === 0);
        // a terminal with text-input (VTE): Ctrl+Shift+V paste, no newline, terminal alive
        await this._focus('termIm');
        await this.clients.termIm.send({cmd: 'clear'});
        const longCmd = `echo ${'x'.repeat(4990)}`;
        await fakeConfigure({queue: [{text: `${longCmd}\n`}]});
        const v = await this.tap(KEY.F14, 1200);
        const got = await waitFor(() => (this.termText('termIm') ?? '').length >= longCmd.length || null, 4000);
        await sleep(200);
        const termAlive = !!(await this.clients.termIm.send({cmd: 'state'}, 2000));
        t.check('5 KB into a VTE with text-input: pasted whole, no Enter, terminal alive', !!got &&
            this.termText('termIm') === longCmd && termAlive &&
            this.clientKeys('termIm', v.t1, k => k.name === 'V' && (k.state & CTRL) && (k.state & SHIFT)).length === 1,
            {len: (this.termText('termIm') ?? '').length, termAlive});
    }

    // ------------------------------------------------------------------ settings, sounds

    async _t_settings_timing(t) {
        const settings = this.m._settings;
        settings.set_int('arm-delay-ms', 150);
        settings.set_int('hold-threshold-ms', 600);
        settings.set_string('polish-mode', 'off');
        try {
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure({queue: [{text: 'timing ✓'}]});
            const {t0, t1} = await this.tap(KEY.F14, 900);
            await this.waitText('tvIm', t0, 'timing ✓', 3000);
            const s = this.sessionTimes(t0, t1);
            t.check('arm-delay-ms=150 -> Arm at ~150 ms', s.arm_ms >= 130 && s.arm_ms < 230, {arm_ms: s.arm_ms});
            t.check('hold-threshold-ms=600 -> Begin at ~600 ms', s.begin_ms >= 580 && s.begin_ms < 700, {begin_ms: s.begin_ms});
            t.check('polish-mode=off reaches the daemon', s.arm?.args.context.polish === 'off');
            // a 450 ms press is now a click again only below 600 ms
            await this.clients.tvIm.send({cmd: 'clear'});
            clipboardSet('short ✓');
            await sleep(30);
            const r = await this.tap(KEY.F14, 450);
            t.check('450 ms press with HOLD_MS=600 is a click (pasted, Cancel sent)', !!await this.waitText('tvIm', r.t0, 'short ✓', 1500) &&
                this.fakeCalls(r.t0, 'Cancel').length === 1 && this.fakeCalls(r.t0, 'Begin').length === 0);
        } finally {
            settings.reset('arm-delay-ms');
            settings.reset('hold-threshold-ms');
            settings.reset('polish-mode');
        }
    }

    async _t_settings_regrab(t) {
        const m = this.m;
        m._settings.set_string('dictate-key', 'XF86Launch7');
        try {
            await sleep(100);
            const grabbed = m._trigger.grabbedAccelerators;
            t.check('dictate-key change re-grabs the new key (+variants)', grabbed.includes('XF86Launch7') &&
                grabbed.includes('<Control><Shift>XF86Launch7') && !grabbed.includes('XF86Launch5'), {grabbed});
            await this._focus('test');
            await this.clients.test.send({cmd: 'clear'});
            clipboardSet('regrab ✓');
            await sleep(30);
            let r = await this.tap(KEY.F16, 60);
            t.check('the new key works as the rear button (click pastes)', !!await this.waitText('test', r.t0, 'regrab ✓', 1500));
            r = await this.tap(KEY.F14, 60);
            await sleep(150);
            t.check('the old key is no longer grabbed (reaches the app)', this.clientKeys('test', r.t0, k => /Launch5/.test(k.name)).length === 1);
        } finally {
            m._settings.reset('dictate-key');
        }
        await sleep(100);
        t.check('reset re-grabs XF86Launch5', m._trigger.grabbedAccelerators.includes('XF86Launch5') &&
            !m._trigger.grabbedAccelerators.includes('XF86Launch7'));
    }

    async _t_sounds(t) {
        const player = global.display.get_sound_player();
        const played = [];
        const orig = player.play_from_file;
        player.play_from_file = function (file, description, cancellable) {
            played.push({t_us: nowUs(), file: file.get_basename(), description, path_exists: file.query_exists(null)});
            return orig.call(this, file, description, cancellable);
        };
        try {
            await this._focus('tvIm');
            await this.clients.tvIm.send({cmd: 'clear'});
            await fakeConfigure({queue: [{text: 'sound ✓'}, {error: ['network', 'boom']}]});
            const a = await this.tap(KEY.F14, 1200);
            await this.waitText('tvIm', a.t0, 'sound ✓', 3000);
            const sa = this.sessionTimes(a.t0, a.t1);
            const start = played.find(p => p.file === 'start.wav');
            const stop = played.find(p => p.file === 'stop.wav');
            t.check('start cue at Begin, stop cue at release', start && stop && sa.begin && Math.abs(start.t_us - sa.begin.t_us) / 1000 < 30 &&
                stop.t_us >= a.t1 && (stop.t_us - a.t1) / 1000 < 30, {played: played.map(p => p.file)});
            t.check('cue files exist in the extension', played.every(p => p.path_exists));
            const nb = played.length;
            const b = await this.tap(KEY.F14, 1200);
            await waitFor(() => played.slice(nb).find(p => p.file === 'error.wav'), 2000);
            t.check('error cue on Error', played.slice(nb).map(p => p.file).join(',') === 'start.wav,stop.wav,error.wav',
                {played: played.slice(nb).map(p => p.file)});
            this.m._settings.set_boolean('sounds', false);
            const nc = played.length;
            await fakeConfigure({queue: [{text: ' quiet'}]});
            const c = await this.tap(KEY.F14, 1200);
            await this.waitText('tvIm', c.t0, 'sound ✓ quiet', 3000);
            t.check('sounds=false -> no cues', played.length === nc);
            t.data.played = played.map(p => p.file);
            void b;
        } finally {
            this.m._settings.reset('sounds');
            delete player.play_from_file;
        }
    }

    // ------------------------------------------------------------------ lifecycle

    _instrument() {
        // Records every timer, signal handler and bus watch whose DIRECT caller is a file of
        // murmur@local (connections made by GNOME Shell code on the extension's behalf, e.g.
        // popupMenu.js gestures inside the indicator's menu items, are not counted).
        const rec = {sources: [], handlers: [], jsHandlers: [], watches: new Map(), destroyed: new WeakSet()};
        const origConnect = GObject.Object.prototype.connect;
        const caller = () => {
            const frames = (new Error().stack ?? '').split('\n');
            // [0] = caller(), [1] = the patch wrapper, [2] = whoever called the patched function
            const frame = frames[2] ?? '';
            const m = frame.match(/\/murmur@local\/([\w.-]+\.js):(\d+)/);
            return m ? `${m[1]}:${m[2]}` : null;
        };
        const saved = [];
        const patch = (obj, name, make) => {
            const orig = obj[name];
            saved.push([obj, name, orig]);
            obj[name] = make(orig);
        };
        for (const fn of ['timeout_add', 'timeout_add_seconds', 'idle_add', 'timeout_add_once', 'idle_add_once']) {
            patch(GLib, fn, orig => function (...args) {
                const at = caller();
                const id = orig.apply(this, args);
                if (at)
                    rec.sources.push({id, fn, at});
                return id;
            });
        }
        for (const fn of ['connect', 'connect_after']) {
            patch(GObject.Object.prototype, fn, orig => function (...args) {
                const at = caller();
                const id = orig.apply(this, args);
                if (at) {
                    rec.handlers.push({obj: this, id, signal: args[0], type: this.constructor?.name, at});
                    // Destroyed actors drop their handlers; remember them so the check never
                    // touches a disposed object (that only produces Gjs-CRITICAL noise).
                    if (this instanceof Clutter.Actor && !rec.destroyed.has(this) && !this.__extcoreWatched) {
                        this.__extcoreWatched = true;
                        origConnect.call(this, 'destroy', actor => rec.destroyed.add(actor));
                    }
                }
                return id;
            });
        }
        patch(Gio.DBusProxy.prototype, 'connectSignal', orig => function (...args) {
            const at = caller();
            const id = orig.apply(this, args);
            if (at)
                rec.jsHandlers.push({obj: this, id, signal: args[0], at});
            return id;
        });
        patch(Gio, 'bus_watch_name', orig => (...args) => {
            const at = caller();
            const id = orig(...args);
            if (at)
                rec.watches.set(id, 'watching');
            return id;
        });
        patch(Gio, 'bus_unwatch_name', orig => id => {
            if (rec.watches.has(id))
                rec.watches.set(id, 'unwatched');
            return orig(id);
        });
        return {rec, restore: () => saved.reverse().forEach(([obj, name, orig]) => {
            obj[name] = orig;
        })};
    }

    _virtualKeyboards() {
        return this.seat.list_devices().filter(d => d.get_device_type() === Clutter.InputDeviceType.KEYBOARD_DEVICE &&
            d.get_device_name() === 'Virtual keyboard device for seat').length;
    }

    async _setEnabled(enabled) {
        const em = Main.extensionManager;
        if (enabled)
            em.enableExtension(UUID);
        else
            em.disableExtension(UUID);
        const want = enabled ? ExtensionState.ACTIVE : ExtensionState.INACTIVE;
        const ok = await waitFor(() => em.lookup(UUID)?.state === want, 5000);
        if (enabled && ok)
            this._wrapIndicator();
        return !!ok;
    }

    _leakCheck(t, cycle, inst, names) {
        const ctx = GLib.MainContext.default();
        const isCore = x => !x.at.startsWith('indicator.js') && !x.at.startsWith('draw.js');
        const liveAll = inst.rec.sources.filter(s => {
            const src = ctx.find_source_by_id(s.id);
            return src && !src.is_destroyed();
        });
        const liveHandlersAll = inst.rec.handlers.filter(h => {
            if (inst.rec.destroyed.has(h.obj))
                return false;
            try {
                return GObject.signal_handler_is_connected(h.obj, h.id);
            } catch {
                return false;
            }
        });
        const liveSources = liveAll.filter(isCore);
        const liveHandlers = liveHandlersAll.filter(isCore);
        const liveJs = inst.rec.jsHandlers.filter(h => !!h.obj._signalConnections?.[h.id]);
        const watching = [...inst.rec.watches.values()].filter(v => v === 'watching').length;
        const regrab = ACCELS.concat(['Escape', 'Return', 'KP_Enter']).map(a => {
            const action = global.display.grab_accelerator(a, GRAB_FLAGS);
            if (action !== Meta.KeyBindingAction.NONE)
                global.display.ungrab_accelerator(action);
            return {a, free: action !== Meta.KeyBindingAction.NONE};
        });
        const busy = regrab.filter(r => !r.free).map(r => r.a);
        const allowed = names.filter(n => (Main.wm._allowedKeybindings?.[n] ?? 0) !== Shell.ActionMode.NONE);
        const panel = Main.panel.statusArea.murmur;
        const detail = {
            sources_created: inst.rec.sources.length,
            sources_created_by_core: inst.rec.sources.filter(isCore).length,
            live_sources: liveSources.map(s => s.at),
            handlers_created: inst.rec.handlers.length,
            handlers_created_by_core: inst.rec.handlers.filter(isCore).length,
            live_handlers: liveHandlers.map(h => `${h.type}::${h.signal}@${h.at}`),
            indicator_live_sources: liveAll.filter(x => !isCore(x)).map(x => x.at),
            indicator_live_handlers: liveHandlersAll.filter(x => !isCore(x)).map(h => `${h.type}::${h.signal}@${h.at}`),
            js_handlers_created: inst.rec.jsHandlers.length,
            live_js_handlers: liveJs.map(h => h.signal),
            bus_watches_still_active: watching,
            accelerators_still_grabbed: busy,
            keybindings_still_allowed: allowed,
            virtual_keyboards: this._virtualKeyboards(),
            indicator_in_panel: !!panel,
        };
        t.check(`cycle ${cycle}: no grabs left (8 side-button variants, Escape and Enter re-grabbable)`, busy.length === 0 && allowed.length === 0, detail);
        t.check(`cycle ${cycle}: virtual keyboard disposed`, detail.virtual_keyboards === this.baseKeyboards - 1, {kbds: detail.virtual_keyboards, base: this.baseKeyboards});
        t.check(`cycle ${cycle}: no ext-core timers left`, liveSources.length === 0, {live: detail.live_sources, created: detail.sources_created_by_core});
        t.check(`cycle ${cycle}: no ext-core signal handlers / bus watches left`, liveHandlers.length === 0 && liveJs.length === 0 && watching === 0,
            {live: detail.live_handlers, js: detail.live_js_handlers, watches: watching, created: detail.handlers_created_by_core});
        t.check(`cycle ${cycle}: indicator removed`, !panel && !Main.panel._leftBox.get_children().some(c => c.get_first_child?.()?.constructor?.name === 'MurmurIndicator'));
        return detail;
    }

    async _t_lifecycle(t) {
        this.baseKeyboards = this._virtualKeyboards();
        t.data.base_virtual_keyboards = this.baseKeyboards;
        t.data.cycles = [];
        for (let cycle = 1; cycle <= 5; cycle++) {
            const inst = this._instrument();
            let names = [];
            try {
                // re-enable under instrumentation (cycle 1 instruments the already-enabled instance
                // by cycling it once first so that everything it creates is recorded)
                // eslint-disable-next-line no-await-in-loop
                if (!await this._setEnabled(false))
                    throw new Error('disable failed');
                // eslint-disable-next-line no-await-in-loop
                if (!await this._setEnabled(true))
                    throw new Error('enable failed');
                // eslint-disable-next-line no-await-in-loop
                await waitFor(() => this.m._daemon?.online, 3000);
                // eslint-disable-next-line no-await-in-loop
                await waitFor(() => !this.m._recovering, 5000);
                if (cycle > 1 && (cycle - 1) % 2 === 1) {
                    // the recording disabled in the previous cycle: its result was recovered
                    // eslint-disable-next-line no-await-in-loop
                    t.check(`cycle ${cycle}: previous cycle's interrupted result recovered to the clipboard`,
                        // eslint-disable-next-line no-await-in-loop
                        (await clipboardGet()) === 'never inserted', {clipboard: await clipboardGet()});
                }
                const m = this.m;
                names = [...m._trigger._actions.values()].map(a => a.name);
                t.check(`cycle ${cycle}: re-enabled, 8 accelerators grabbed, daemon online`,
                    m._trigger.grabbedAccelerators.length === 8 && m._daemon.online, {grabbed: m._trigger.grabbedAccelerators});
                // exercise it: click, dictation with a result, then (odd cycles) disable mid-recording
                // eslint-disable-next-line no-await-in-loop
                await this._focus('tvIm');
                // eslint-disable-next-line no-await-in-loop
                await this.clients.tvIm.send({cmd: 'clear'});
                clipboardSet(`cycle ${cycle} ✓`);
                // eslint-disable-next-line no-await-in-loop
                await sleep(30);
                // eslint-disable-next-line no-await-in-loop
                const c = await this.tap(KEY.F14, 60);
                // eslint-disable-next-line no-await-in-loop
                t.check(`cycle ${cycle}: click pastes`, !!await this.waitText('tvIm', c.t0, `cycle ${cycle} ✓`, 1500));
                // eslint-disable-next-line no-await-in-loop
                await fakeConfigure({queue: [{text: ` dictated ${cycle}`}, {text: 'never inserted'}]});
                // eslint-disable-next-line no-await-in-loop
                const d = await this.tap(KEY.F15, 1200);
                // eslint-disable-next-line no-await-in-loop
                t.check(`cycle ${cycle}: dictation works`, !!await this.waitText('tvIm', d.t0, `cycle ${cycle} ✓ dictated ${cycle}`, 3000));
                if (cycle % 2 === 1) {
                    const t0 = this.key(KEY.F14, P);
                    // eslint-disable-next-line no-await-in-loop
                    await sleep(1150); // HOLDING (Escape grabbed, cap timer, levels)
                    // eslint-disable-next-line no-await-in-loop
                    await this._setEnabled(false);
                    this.key(KEY.F14, R); // ungrabbed now: reaches the app as a stray release
                    // eslint-disable-next-line no-await-in-loop
                    await sleep(200);
                    const fin = this.fakeCalls(t0, 'Finish')[0];
                    t.check(`cycle ${cycle}: disable while recording sends Finish`, !!fin, {});
                } else {
                    // eslint-disable-next-line no-await-in-loop
                    await this._setEnabled(false);
                }
                // eslint-disable-next-line no-await-in-loop
                await sleep(150); // device removal is asynchronous (input thread)
                t.data.cycles.push(this._leakCheck(t, cycle, inst, names));
            } finally {
                inst.restore();
            }
        }
        // leave it enabled and working
        t.check('re-enabled after 5 cycles', await this._setEnabled(true));
        await waitFor(() => this.m._daemon?.online, 3000);
        await waitFor(() => !this.m._recovering, 5000);
        await this._focus('test');
        await this.clients.test.send({cmd: 'clear'});
        clipboardSet('after lifecycle ✓');
        await sleep(30);
        const r = await this.tap(KEY.F14, 60);
        t.check('works after the cycles', !!await this.waitText('test', r.t0, 'after lifecycle ✓', 1500));
        t.check('remap state reported to the indicator', this.ui.some(c => c.method === 'setRemapInstalled' && typeof c.args[0] === 'boolean'),
            {calls: this.ui.filter(c => c.method === 'setRemapInstalled').map(c => c.args[0])});
    }
}
