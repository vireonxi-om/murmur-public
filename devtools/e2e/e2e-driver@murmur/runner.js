// E2E plan (TEST ONLY): the REAL extension/murmur@local (real indicator.js) against the REAL
// murmurd inside the isolated headless shell (devtools/headless-shell.sh via devtools/e2e/run-e2e.sh).
//
//  * keys: real F14/F15 holds/clicks from a Clutter virtual keyboard (the remapped side buttons);
//  * daemon: `python -m murmur` on the private bus, (re)started / killed by devtools/e2e/supervisor.py
//    with MURMUR_AUDIO_SOURCE=file:<corpus clip>, so every Arm plays the clip from its start;
//  * apps: devtools/testclient.py (GTK4 entry) and devtools/tests/ext-core-client.py (GTK4 TextView
//    with/without text-input, VTE terminal with/without text-input);
//  * clocks: GLib.get_monotonic_time() here and time.monotonic() in the clients/supervisor are the
//    same CLOCK_MONOTONIC, so "release -> text in the app" is measured across processes.
// Observation only: the driver wraps the extension's DaemonClient/indicator/injector methods to
// timestamp them and subscribes to the daemon's signals on the private bus; it never changes them.
// Results: $MURMUR_TEST_OUT/e2e-results.json (+ e2e-sessions.jsonl, e2e-tests.jsonl, shots/), then DONE.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';

import {
    nowUs, sleep, waitFor, appendLine, readText, readJsonLines, clipboardGet, clipboardSet, summarize,
    Channel, cpuSample, cpuDelta, nameOwner, vardictTypes, terminalSafe,
} from './util.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot_area');

const OUT = GLib.getenv('MURMUR_TEST_OUT');
const ROOT = GLib.getenv('MURMUR_E2E_ROOT');
const AUDIO = `${ROOT}/tests/audio`;
const XDG = GLib.getenv('MURMUR_E2E_XDG') || '';
const SHOTS = GLib.getenv('MURMUR_E2E_SHOTS') || `${OUT}/shots`;
const SHOT_PREFIX = GLib.getenv('MURMUR_E2E_SHOT_PREFIX') || 'e2e';
const TAIL_MS = Number(GLib.getenv('MURMUR_E2E_TAIL_MS') || '300');
const UUID = 'murmur@local';
const BUS_NAME = 'io.murmur.Daemon';
const KEY = {F14: 184, F15: 185, LEFTSHIFT: 42, LEFTCTRL: 29, ESC: 1};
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
};
const CLIENT_NAMES = {test: null, tvIm: 'tv-im', tvNoIm: 'tv-noim', termIm: 'term-im', termNoIm: 'term-noim'};
const IM_EXPECTED = {test: true, tvIm: true, tvNoIm: false, termIm: true, termNoIm: false};
const TERMINAL = {termIm: true, termNoIm: true};
// docs/INTERFACES.md "Dictionaries" (+ remap_installed, documented in daemon/README.md)
const STATUS_TYPES = {
    version: 's', ready: 'b', auth: 's', auth_message: 's', mic: 's', stt_model: 's', llm_model: 's',
    region: 's', warm: 'b', last_total_ms: 'u', remap_installed: 'b',
};
const META_TYPES = {
    kind: 's', raw: 's', mode: 's', polished: 'b', stt_model: 's', llm_model: 's', audio_ms: 'u',
    stt_final_ms: 'u', llm_ms: 'u', total_ms: 'u',
};
const JS_TYPE = {s: 'string', b: 'boolean', u: 'number', d: 'number'};

const DEFAULT_PLAN = [
    'startup', 'status_types', 'clicks', 'dictation', 'command', 'write', 'consecutive', 'overlap',
    'hands_free', 'esc_cancel', 'cpu', 'kill_recording', 'offline_clicks', 'restart', 'term_recording',
    'kill_processing', 'bad_host', 'recover', 'history',
].join(',');
const DEFAULT_CLIPS = [
    '01-short-reply', '03-fillers', '04-self-correction-time', '07-tech-azure-gnome', '08-tech-commands',
    '12-numbers-currency', '15-question-weather', '18-spoken-punctuation',
].join(',');
const list = (name, dflt) => (GLib.getenv(name) ?? dflt).split(',').map(s => s.trim()).filter(Boolean);
const PLAN = list('MURMUR_E2E_PLAN', DEFAULT_PLAN);
const CLIPS = list('MURMUR_E2E_CLIPS', DEFAULT_CLIPS);
const TARGETS = list('MURMUR_E2E_TARGETS', 'tvIm,tvNoIm,termIm');
// extra clip:target pairs (the Ptyxis-like terminal without text-input = clipboard + Ctrl+Shift+V)
const EXTRA = list('MURMUR_E2E_EXTRA', '08-tech-commands:termNoIm,18-spoken-punctuation:termNoIm').map(s => {
    const [clip, target] = s.split(':');
    return {clip, target};
});
const SHOT_SESSION = GLib.getenv('MURMUR_E2E_SHOT_SESSION') ?? '03-fillers:tvIm';
const COMMAND_CLIPS = list('MURMUR_E2E_COMMAND_CLIPS', '19-command-formal,20-command-bullets,21-command-grammar');

const cpLen = s => [...s].length;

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

const dedupe = seq => seq.filter((x, i) => x !== seq[i - 1]);


/** Size + mtime of the real Murmur files (the E2E must never touch them). */
function realHomeFingerprint(home) {
    return ['.local/share/murmur/history.jsonl', '.config/murmur/config.toml', '.config/murmur/dictionary.txt'].map(rel => {
        try {
            const info = Gio.File.new_for_path(`${home}/${rel}`).query_info('standard::size,time::modified', Gio.FileQueryInfoFlags.NONE, null);
            return `${rel}:${info.get_size()}:${info.get_attribute_uint64('time::modified')}`;
        } catch {
            return `${rel}:absent`;
        }
    }).join('|');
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
        this.results = {plan: PLAN, clips: CLIPS, targets: TARGETS, extra: EXTRA, tail_ms: TAIL_MS,
            tests: {}, sessions: [], shots: [], daemon_starts: [], started_us: nowUs()};
        this.ui = [];            // indicator calls (except setLevel)
        this.levelCalls = [];    // setLevel t_us
        this.calls = [];         // DaemonClient calls made by the extension
        this.inserts = [];       // TextInjector.insert() outcomes
        this.daemonEvents = [];  // extension online/offline callbacks
        this.sig = [];           // daemon signals seen on the bus (Level kept apart)
        this.levels = new Map(); // sid -> [t_us] of Level signals
        this.owners = [];        // NameOwnerChanged for io.murmur.Daemon
        this.down = new Set();
        this.stateHooks = [];
        this.daemonPid = 0;
        this.daemonClip = null;
        this.clients = Object.fromEntries(Object.entries(CLIENT_NAMES).map(([k, n]) => [k, Channel.client(OUT, n)]));
        this.sup = new Channel(`${OUT}/sup.jsonl`, `${OUT}/sup-cmd.jsonl`, 'supervisor');
        this.corpus = Object.fromEntries(JSON.parse(readText(`${AUDIO}/corpus.json`) ?? '[]')
            .map(e => [e.file.replace(/\.wav$/, ''), e]));
    }

    get m() {
        return Main.extensionManager.lookup(UUID)?.stateObj ?? null;
    }

    get ind() {
        return this.m?._indicator ?? null;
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
            const mon = global.display.get_monitor_geometry(global.display.get_primary_monitor());
            this.mon = mon;
            // The headless pointer starts on the hot corner: move it away (warps skip barriers).
            this.seat.warp_pointer(Math.round(mon.width / 2), Math.round(mon.height / 2));
            if (Main.overview.visible)
                Main.overview.hide();
            GLib.mkdir_with_parents(SHOTS, 0o755);
            const d2dl = GLib.getenv('MURMUR_E2E_D2DL');
            if (d2dl && GLib.file_test(d2dl, GLib.FileTest.EXISTS)) {
                // --look: dash2dock-lite's generated panel CSS, as in devtools/ui-gallery@murmur
                St.ThemeContext.get_for_stage(global.stage).get_theme().load_stylesheet(Gio.File.new_for_path(d2dl));
            }
            await sleep(200);
            GLib.file_set_contents(`${OUT}/driver-ready`, `${nowUs()}\n`);
            await this._setup();
            for (const name of PLAN) {
                const fn = this[`_t_${name}`];
                const t = new TestContext(name);
                const t0 = nowUs();
                try {
                    if (!fn)
                        throw new Error('unknown test');
                    // eslint-disable-next-line no-await-in-loop
                    await Promise.race([fn.call(this, t), sleep(600000).then(() => {
                        throw new Error('test timed out (600 s)');
                    })]);
                } catch (e) {
                    t.check('no exception', false, {error: `${e}`, stack: `${e?.stack ?? ''}`.split('\n').slice(0, 8)});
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
                appendLine(`${OUT}/e2e-tests.jsonl`, {test: name, ...rec});
                log(`e2e-driver: ${name}: ${rec.verdict} (${rec.checks.filter(c => c.ok).length}/${rec.checks.length})`);
            }
        } catch (e) {
            this.results.fatal = `${e}\n${e?.stack ?? ''}`;
            logError(e, 'e2e-driver');
        } finally {
            try {
                await this.sup.send({cmd: 'stop'}, 10000);
            } catch (e) {
                this.results.stop_error = `${e}`;
            }
            const tests = Object.values(this.results.tests);
            this.results.summary = {
                tests: tests.length,
                passed: tests.filter(r => r.verdict === 'PASS').length,
                checks: tests.reduce((n, r) => n + r.checks.length, 0),
                checks_passed: tests.reduce((n, r) => n + r.checks.filter(c => c.ok).length, 0),
                failed: Object.entries(this.results.tests).filter(([, r]) => r.verdict !== 'PASS').map(([k]) => k),
                total_ms: Math.round((nowUs() - this.results.started_us) / 1000),
            };
            this.results.ui = this.ui;
            this.results.calls = this.calls;
            this.results.inserts = this.inserts;
            this.results.daemon_events = this.daemonEvents;
            this.results.signals = this.sig;
            this.results.owners = this.owners;
            GLib.file_set_contents(`${OUT}/e2e-results.json`, JSON.stringify(this.results, null, 1));
            GLib.file_set_contents(`${OUT}/DONE`, 'e2e\n');
        }
    }

    async _setup() {
        const ext = await waitFor(() => {
            const e = Main.extensionManager.lookup(UUID);
            return e?.state === ExtensionState.ACTIVE && e.stateObj?._trigger ? e : null;
        }, 15000);
        if (!ext)
            throw new Error(`${UUID} not ACTIVE: state=${Main.extensionManager.lookup(UUID)?.state} error=${Main.extensionManager.lookup(UUID)?.error}`);
        for (const title of Object.values(WIN)) {
            // eslint-disable-next-line no-await-in-loop
            if (!await waitFor(() => this._win(title), 25000))
                throw new Error(`client window "${title}" did not appear`);
        }
        for (const ch of Object.values(this.clients)) {
            // eslint-disable-next-line no-await-in-loop
            if (!await waitFor(() => ch.events().some(e => e.ev === 'ready'), 20000, 50))
                throw new Error(`client ${ch.name} not ready`);
        }
        if (!await waitFor(() => this.sup.events().some(e => e.ev === 'ready'), 20000, 50))
            throw new Error(`supervisor not ready: ${JSON.stringify(this.sup.events().slice(0, 3))}`);
        await waitFor(() => {
            const last = Math.max(...Object.values(this.clients).map(ch =>
                ch.events().filter(e => e.ev === 'window_active').at(-1)?.t_us ?? 0));
            return nowUs() - last > 800000;
        }, 8000, 50);
        this._wrapIndicator();
        this._wrapExtension();
        this._subscribe();
        this.armMs = this.m._settings.get_int('arm-delay-ms');
        this.holdThresholdMs = this.m._settings.get_int('hold-threshold-ms');
        this.results.setup = {
            grabbed: this.m._trigger.grabbedAccelerators,
            grab_failures: this.m._trigger.grabFailures,
            arm_ms: this.armMs,
            hold_ms: this.holdThresholdMs,
            indicator_state: this.ind?._state,
            daemon_online: this.m._daemon.online,
            panel_height: Main.panel.height,
            monitor: [this.mon.width, this.mon.height],
            animations: St.Settings.get().enable_animations,
            windows: Object.values(WIN).map(t => ({title: t, wm_class: this._win(t)?.get_wm_class()})),
            corpus_clips: Object.keys(this.corpus).length,
            xdg: XDG,
        };
    }

    async _cleanupAfterTest(t) {
        try {
            for (const code of [...this.down])
                this.key(code, R); // a test that failed half-way may have left a key down
            await this._sanitize();
            const m = this.m;
            if (m?._trigger && m._trigger.state !== 'idle') {
                await waitFor(() => m._trigger.state === 'idle', 3000);
                t.data.left_state = m._trigger.state;
            }
            await sleep(200);
        } catch (e) {
            t.data.cleanup_error = `${e}`;
        }
    }

    _wrapIndicator() {
        const ind = this.ind;
        if (!ind || ind.__e2eWrapped)
            return;
        ind.__e2eWrapped = true;
        const origLevel = ind.setLevel.bind(ind);
        ind.setLevel = (rms, peak) => {
            this.levelCalls.push(nowUs());
            this.lastLevel = [rms, peak];
            return origLevel(rms, peak);
        };
        for (const method of ['setState', 'setPartial', 'setStatus', 'setHistory', 'setRemapInstalled']) {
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
                const rec = {t_us: nowUs(), method, args: copy};
                this.ui.push(rec);
                const r = orig(...args);
                if (method === 'setState')
                    this._onUiState(args[0]);
                return r;
            };
        }
    }

    _onUiState(state) {
        const hook = this.stateHooks.find(h => h.state === state);
        if (!hook)
            return;
        this.stateHooks = this.stateHooks.filter(h => h !== hook);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, hook.delay, () => {
            this._shoot(hook.name).catch(e => logError(e, 'e2e shot'));
            return GLib.SOURCE_REMOVE;
        });
    }

    _wrapExtension() {
        const m = this.m;
        const d = m._daemon;
        for (const method of ['arm', 'begin', 'finish', 'cancel', 'pasted']) {
            const orig = d[method].bind(d);
            d[method] = (...args) => {
                let copy;
                try {
                    copy = JSON.parse(JSON.stringify(args));
                } catch {
                    copy = args.map(a => `${a}`);
                }
                this.calls.push({t_us: nowUs(), method, args: copy});
                return orig(...args);
            };
        }
        this._realHomeBefore ??= realHomeFingerprint(GLib.get_home_dir());
        const inj = m._injector;
        // Non-IM continuation spacing (spaceFromHistory) off for unrelated cases; _t_consecutive turns it on.
        inj.continuationMs = 0;
        // A real edit comes with a key or a click: model clear/set_text/select as one (Shift tap).
        for (const ch of Object.values(this.clients)) {
            if (ch.rawSend)
                continue;
            const send = ch.send.bind(ch);
            ch.rawSend = send;
            ch.send = async (cmd, timeoutMs) => {
                const ack = await send(cmd, timeoutMs);
                if (['clear', 'set_text', 'select', 'select_all'].includes(cmd?.cmd)) {
                    this.key(KEY.LEFTSHIFT, P);
                    this.key(KEY.LEFTSHIFT, R);
                    await sleep(25);
                }
                return ack;
            };
        }
        const origInsert = inj.insert.bind(inj);
        inj.insert = async (text, target) => {
            const t = nowUs();
            const r = await origInsert(text, target);
            this.inserts.push({t_us: t, t_end_us: nowUs(), method: r?.method, ms: r?.ms, chars: cpLen(text)});
            return r;
        };
        const origOnline = m._onDaemonOnline.bind(m);
        m._onDaemonOnline = () => {
            this.daemonEvents.push({t_us: nowUs(), ev: 'online'});
            return origOnline();
        };
        const origOffline = m._onDaemonOffline.bind(m);
        m._onDaemonOffline = wasOnline => {
            this.daemonEvents.push({t_us: nowUs(), ev: 'offline', wasOnline});
            return origOffline(wasOnline);
        };
    }

    _subscribe() {
        const conn = Gio.DBus.session;
        this._subIds = [
            conn.signal_subscribe(null, 'io.murmur.Daemon1', null, '/io/murmur/Daemon', null,
                Gio.DBusSignalFlags.NONE, (_c, sender, _p, _i, name, params) => {
                    try {
                        this._onBusSignal(sender, name, params);
                    } catch (e) {
                        logError(e, 'e2e bus signal');
                    }
                }),
            conn.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
                '/org/freedesktop/DBus', BUS_NAME, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                    const [, oldOwner, newOwner] = params.deepUnpack();
                    this.owners.push({t_us: nowUs(), old: oldOwner, new: newOwner});
                }),
        ];
    }

    _onBusSignal(sender, name, params) {
        const t = nowUs();
        const str = i => params.get_child_value(i).get_string()[0];
        switch (name) {
        case 'Level': {
            const sid = str(0);
            let l = this.levels.get(sid);
            if (!l) {
                l = [];
                this.levels.set(sid, l);
            }
            l.push(t);
            return;
        }
        case 'Result': {
            const meta = params.get_child_value(2);
            this.sig.push({t_us: t, signal: name, sender, sid: str(0), text: str(1), meta: meta.recursiveUnpack(),
                meta_types: vardictTypes(meta)});
            return;
        }
        case 'Error':
            this.sig.push({t_us: t, signal: name, sender, sid: str(0), code: str(1), message: str(2)});
            return;
        case 'StatusChanged': {
            const st = params.get_child_value(0);
            this.sig.push({t_us: t, signal: name, sender, status: st.recursiveUnpack(), types: vardictTypes(st)});
            return;
        }
        case 'Partial':
            this.sig.push({t_us: t, signal: name, sender, sid: str(0), chars: cpLen(str(1))});
            return;
        default:
            this.sig.push({t_us: t, signal: name, sender, sid: str(0)});
        }
    }

    /** What the capsule shows right now (state, base online flag, menu status line). */
    capsule() {
        const ind = this.ind;
        let line = null;
        try {
            line = ind?._statusLine?.()?.[0] ?? null;
        } catch {
            line = null;
        }
        return {state: ind?._state, online_flag: ind?._online, status_line: line};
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

    async _sleepUntil(tUs) {
        const ms = (tUs - nowUs()) / 1000;
        if (ms > 0)
            await sleep(ms);
    }

    async waitText(key, since, text, timeoutMs = 3000) {
        return waitFor(() => this.clients[key].since(since, e =>
            (e.ev === 'text_changed' || e.ev === 'entry_changed') && e.text === text)[0], timeoutMs);
    }

    async waitClipboard(text, timeoutMs = 1500) {
        return waitFor(async () => (await clipboardGet()) === text, timeoutMs, 10);
    }

    async textOf(key) {
        return (await this.clients[key].send({cmd: 'state'}))?.text ?? null;
    }

    termPath(key) {
        return `${OUT}/term-${CLIENT_NAMES[key]}.bin`;
    }

    clientKeys(key, since, pred = () => true, kind = 'key_pressed') {
        return this.clients[key].since(since, e => e.ev === kind && pred(e));
    }

    async _shoot(name, wide = false) {
        const ind = this.ind;
        if (!ind)
            return null;
        const [ix] = ind.get_transformed_position();
        const [iw] = ind.get_transformed_size();
        const ph = Main.panel.height;
        const rect = wide ? [0, 0, this.mon.width, ph] : [0, 0, Math.max(200, Math.ceil(ix + iw + 40)), ph];
        const path = `${SHOTS}/${SHOT_PREFIX}-${name}.png`;
        const t = nowUs();
        const stream = Gio.File.new_for_path(path).replace(null, false, Gio.FileCreateFlags.NONE, null);
        await new Shell.Screenshot().screenshot_area(rect[0], rect[1], rect[2], rect[3], stream);
        stream.close(null);
        const rec = {name, path, rect, t_us: t, ms: Math.round((nowUs() - t) / 1000), state: ind._state,
            mode: ind._mode, capsule_w: ind._w?.value ?? null, ix: Math.round(ix), iw: Math.round(iw),
            last_level: this.lastLevel ?? null, trigger: this.m?._trigger?.state};
        this.results.shots.push(rec);
        return rec;
    }

    // ------------------------------------------------------------------ daemon control

    async _startDaemon(clip, {waitWarm = true, env = null} = {}) {
        const tCmd = nowUs();
        const ack = await this.sup.send({cmd: 'start', clip: `${AUDIO}/${clip}.wav`, ...(env ? {env} : {})}, 20000);
        if (!ack || ack.error)
            throw new Error(`supervisor start ${clip}: ${ack?.error ?? 'no ack'}`);
        this.daemonPid = ack.pid;
        this.daemonClip = clip;
        const tSpawn = ack.spawned_us;
        const onlineEv = await waitFor(() => this.daemonEvents.find(e => e.ev === 'online' && e.t_us > tSpawn), 20000, 5);
        if (!onlineEv)
            throw new Error(`extension did not come online for ${clip}: ${readText(`${OUT}/daemon.log`)?.slice(-800)}`);
        const owner = this.owners.find(o => o.t_us > tSpawn && o.new);
        let status = null;
        let tWarm = null;
        if (waitWarm) {
            status = await waitFor(async () => {
                try {
                    const s = await this.m._daemon.getStatus();
                    return s.ready && s.warm ? s : null;
                } catch {
                    return null;
                }
            }, 30000, 50);
            tWarm = nowUs();
            if (!status)
                throw new Error(`daemon not ready+warm (${clip})`);
        }
        const rec = {
            clip, pid: ack.pid, n: ack.n,
            cmd_to_spawn_ms: (tSpawn - tCmd) / 1000,
            spawn_to_name_owner_ms: owner ? (owner.t_us - tSpawn) / 1000 : null,
            name_owner_to_ext_online_ms: owner ? (onlineEv.t_us - owner.t_us) / 1000 : null,
            spawn_to_ext_online_ms: (onlineEv.t_us - tSpawn) / 1000,
            spawn_to_ready_warm_ms: tWarm ? (tWarm - tSpawn) / 1000 : null,
            status,
        };
        this.results.daemon_starts.push(rec);
        this.daemonEnv = env;
        await sleep(250); // initial GetStatus / GetHistory of the extension
        return rec;
    }

    async _ensureDaemon(clip) {
        if (this.daemonClip === clip && this.m._daemon.online && !this.daemonEnv)
            return null;
        return this._startDaemon(clip);
    }

    // ------------------------------------------------------------------ one dictation / command

    async _dictate(o) {
        const {clip, target} = o;
        const mode = o.mode ?? 'dictate';
        const key = mode === 'dictate' ? KEY.F14 : KEY.F15;
        const entry = this.corpus[clip];
        if (!entry)
            throw new Error(`unknown clip ${clip}`);
        if (this.daemonClip !== clip)
            throw new Error(`the daemon plays ${this.daemonClip}, not ${clip}`);
        const ch = this.clients[target];
        const term = !!TERMINAL[target];
        const prefix = o.prefix ?? '';
        const selection = o.selection ?? '';
        const suffix = o.suffix ?? '';
        const shots = o.shots ?? null; // null | 'dictate' | 'command'
        const rec = {label: o.label ?? `${clip}/${target}`, kind: mode, clip, target, prefix, selection, suffix,
            terminal: term, corpus_kind: entry.kind, reference: entry.polished, verbatim: entry.verbatim,
            expected_example: entry.expected_example ?? null, speech_end_ms: Math.round(entry.speech_end_s * 1000),
            with_screenshots: !!shots, daemon_pid: this.daemonPid};
        await this._focus(target);
        const keep = !!o.keepText; // continue after what the field already holds (no reset)
        if (term) {
            if (!keep)
                await ch.send({cmd: 'clear'});
        } else if (!keep) {
            await ch.send({cmd: 'set_text', text: prefix + selection + suffix});
            if (selection) {
                const a = cpLen(prefix);
                const sel = await ch.send({cmd: 'select', start: a, end: a + cpLen(selection)});
                rec.selected_ok = sel?.selected === selection;
            }
        }
        const termBefore = term && keep ? readText(this.termPath(target)) ?? '' : '';
        const before = term ? termBefore : keep ? (await this.textOf(target)) ?? '' : prefix + selection + suffix;
        {
            const im = Main.inputMethod;
            const sur = im.currentFocus ? im.getSurroundingText() : null;
            rec.before_text = before;
            rec.im_surrounding = sur ? {text: sur[0], cursor: sur[1], anchor: sur[2]} : null;
        }
        const sentinel = `E2E-SENTINEL ${clip} ${target} ✓`;
        clipboardSet(sentinel);
        await sleep(40);
        const holdMs = Math.max(1300, this.armMs + rec.speech_end_ms + TAIL_MS);
        rec.hold_ms = holdMs;
        const u = nowUs();
        const levelCalls0 = this.levelCalls.length;
        const t0 = this.key(key, P);
        let c0 = null;
        let c1 = null;
        if (shots === 'dictate') {
            await this._sleepUntil(t0 + 650e3);
            await this._shoot('armed');
        }
        const beginCall = await waitFor(() => this.calls.find(c => c.t_us >= t0 && c.method === 'begin'), 2500, 2);
        const tb = beginCall?.t_us ?? t0 + 1000e3;
        const tRelease = t0 + holdMs * 1000;
        const steps = [{at: tb + 300e3, fn: () => {
            c0 = cpuSample(this.daemonPid);
        }}];
        if (shots === 'dictate') {
            steps.push({at: tb + 1500e3, fn: () => this._shoot('listening-1')});
            steps.push({at: tb + 3000e3, fn: () => this._shoot('listening-2')});
            steps.push({at: tb + 3150e3, fn: () => this._shoot('panel-listening', true)});
        } else if (shots === 'command') {
            steps.push({at: tb + 700e3, fn: () => this._shoot('command-listening')});
        }
        steps.push({at: tRelease - 60e3, fn: () => {
            c1 = cpuSample(this.daemonPid);
        }});
        steps.sort((a, b) => a.at - b.at);
        for (const s of steps) {
            if (s.at > tRelease)
                continue;
            // eslint-disable-next-line no-await-in-loop
            await this._sleepUntil(s.at);
            // eslint-disable-next-line no-await-in-loop
            await s.fn();
        }
        await this._sleepUntil(tRelease);
        if (shots === 'dictate')
            this.stateHooks.push({state: 'success', name: 'success', delay: 420});
        else if (shots === 'command')
            this.stateHooks.push({state: 'success', name: 'command-success', delay: 420});
        const t1 = this.key(key, R);
        const cRel = cpuSample(this.daemonPid);
        if (shots) {
            await this._sleepUntil(t1 + 300e3);
            await this._shoot(shots === 'command' ? 'command-processing' : 'processing');
        }
        const armCall = this.calls.find(c => c.t_us >= t0 && c.method === 'arm');
        const sid = armCall?.args[0] ?? null;
        Object.assign(rec, {
            sid, t0_us: t0, t1_us: t1,
            arm_ms: armCall ? (armCall.t_us - t0) / 1000 : null,
            begin_ms: beginCall ? (beginCall.t_us - t0) / 1000 : null,
            arm_context: armCall?.args[2] ?? null,
        });
        const outcome = await waitFor(() => this.sig.find(s => s.sid === sid && sid &&
            (s.signal === 'Result' || s.signal === 'Error')), 25000, 3);
        const cRes = cpuSample(this.daemonPid);
        const finishCall = this.calls.find(c => c.t_us >= t0 && c.method === 'finish' && c.args[0] === sid);
        rec.finish_after_release_ms = finishCall ? (finishCall.t_us - t1) / 1000 : null;
        rec.finish_extra = finishCall?.args[1] ?? null;
        rec.cpu_listening = c0 && c1 ? cpuDelta(c0, c1) : null;
        rec.cpu_processing = outcome ? cpuDelta(cRel, cRes) : null;
        if (!outcome) {
            rec.outcome = 'none';
        } else if (outcome.signal === 'Error') {
            rec.outcome = 'Error';
            rec.error = {code: outcome.code, message: outcome.message};
            rec.result_after_release_ms = (outcome.t_us - t1) / 1000;
        } else {
            rec.outcome = 'Result';
            rec.result_after_release_ms = (outcome.t_us - t1) / 1000;
            rec.result_text = outcome.text;
            rec.meta = outcome.meta;
            rec.meta_types = outcome.meta_types;
            const kind = outcome.meta?.kind;
            if (kind === 'insert' && outcome.text) {
                const ins = term ? terminalSafe(outcome.text) : outcome.text;
                rec.expected_insert = ins;
                if (term) {
                    const path = this.termPath(target);
                    const wantPty = termBefore + ins;
                    const seen = await waitFor(() => (readText(path) === wantPty ? nowUs() : null), 10000, 3);
                    rec.t_file_seen_us = seen;
                    // VTE "commit" events (IM commit or paste) after the release, cumulative
                    let acc = '';
                    let tCommit = null;
                    for (const e of ch.since(t1, x => x.ev === 'commit')) {
                        acc += e.text;
                        if (acc === ins) {
                            tCommit = e.t_us;
                            break;
                        }
                    }
                    rec.t_text_us = tCommit ?? seen;
                    rec.text_time_source = tCommit ? 'vte-commit' : 'pty-file-poll';
                    const bytes = readText(path) ?? '';
                    rec.inserted_text = bytes;
                    rec.text_ok = bytes === wantPty;
                    rec.newline_in_pty = /[\r\n]/.test(bytes);
                    rec.commits = ch.since(t1, x => x.ev === 'commit').length;
                    rec.paste_actions = ch.since(t1, x => x.ev === 'action' && x.action === 'paste-clipboard').length;
                } else {
                    const full = selection && !keep ? prefix + ins + suffix : before + ins;
                    rec.expected_full = full;
                    // continuing after existing text, a fix may add a separating space
                    const alt = keep && before ? `${before} ${ins}` : null;
                    const ev = await waitFor(() => ch.since(t1, e => e.ev === 'text_changed' &&
                        (e.text === full || (alt !== null && e.text === alt)))[0], 10000, 3);
                    rec.t_text_us = ev?.t_us ?? null;
                    rec.text_time_source = 'gtk-buffer-changed';
                    await sleep(60);
                    rec.inserted_text = await this.textOf(target);
                    rec.leading_space_added = alt !== null && ev?.text === alt;
                    rec.text_ok = !!ev && rec.inserted_text === ev.text;
                    rec.buffer_changes_after_release = ch.since(t1, e => e.ev === 'text_changed').length;
                }
                rec.release_to_text_ms = rec.t_text_us ? (rec.t_text_us - t1) / 1000 : null;
                rec.result_to_text_ms = rec.t_text_us ? (rec.t_text_us - outcome.t_us) / 1000 : null;
            } else if (kind === 'answer') {
                rec.answer_copied = await this.waitClipboard(outcome.text, 2000);
            }
        }
        // clipboard restore (800 ms) and the success state (1030 ms) play out
        await sleep(1150);
        rec.clipboard_after = await clipboardGet();
        rec.clipboard_is_sentinel = rec.clipboard_after === sentinel;
        const insert = this.inserts.find(i => i.t_us >= t1);
        rec.insert_method = insert?.method ?? null;
        rec.insert_ms = insert?.ms ?? null;
        const pasted = this.calls.find(c => c.t_us >= t1 && c.method === 'pasted' && c.args[0] === sid);
        rec.pasted = pasted ? {ok: pasted.args[1], paste_ms: pasted.args[2]} : null;
        rec.ui = dedupe(this.states(u));
        rec.ctrl_v_keys = this.clientKeys(target, t1, k => (k.name === 'v' || k.name === 'V') && (k.state & CTRL)).length;
        rec.app_saw_f_keys = this.clientKeys(target, t0, k => /Launch|F1[45]/.test(k.name)).length;
        const lv = this.levels.get(sid) ?? [];
        const win0 = c0?.t_us ?? tb;
        const win1 = c1?.t_us ?? t1;
        const inWin = lv.filter(x => x >= win0 && x <= win1).length;
        rec.levels = {
            total: lv.length,
            first_after_arm_ms: lv.length && armCall ? (lv[0] - armCall.t_us) / 1000 : null,
            hz_listening: win1 > win0 ? Math.round(inWin / ((win1 - win0) / 1e6) * 10) / 10 : null,
            after_finish: finishCall ? lv.filter(x => x > finishCall.t_us + 100e3).length : null,
            set_level_calls: this.levelCalls.slice(levelCalls0).filter(x => x >= tb && x <= t1).length,
        };
        const live = this.sig.find(s => s.signal === 'Live' && s.sid === sid);
        rec.live_after_arm_ms = live && armCall ? (live.t_us - armCall.t_us) / 1000 : null;
        rec.partials = this.sig.filter(s => s.signal === 'Partial' && s.sid === sid).length;
        this.stateHooks = [];
        this.results.sessions.push(rec);
        appendLine(`${OUT}/e2e-sessions.jsonl`, rec);
        return rec;
    }

    _sessionChecks(t, rec) {
        const tag = rec.label;
        t.check(`${tag}: Arm at ~300 ms, Begin at ~1000 ms`, rec.arm_ms >= 280 && rec.arm_ms < 400 && rec.begin_ms >= 980 && rec.begin_ms < 1120,
            {arm_ms: rec.arm_ms, begin_ms: rec.begin_ms});
        t.check(`${tag}: Result (not Error)`, rec.outcome === 'Result' && rec.meta?.kind === 'insert',
            {outcome: rec.outcome, error: rec.error, kind: rec.meta?.kind});
        t.check(`${tag}: text in the app exactly once`, rec.text_ok, {inserted: rec.inserted_text, expected: rec.expected_full ?? rec.expected_insert});
        t.check(`${tag}: UI armed -> listening -> processing -> success`, inOrder(rec.ui, ['armed', 'listening', 'processing', 'success']), {ui: rec.ui});
        t.check(`${tag}: Pasted(ok=true)`, rec.pasted?.ok === true, {pasted: rec.pasted});
        t.check(`${tag}: user's clipboard intact afterwards`, rec.clipboard_is_sentinel, {clipboard: rec.clipboard_after});
        if (rec.terminal)
            t.check(`${tag}: no newline reached the pty`, rec.newline_in_pty === false, {bytes: rec.inserted_text});
        t.check(`${tag}: F14/F15 never reached the app`, rec.app_saw_f_keys === 0);
    }

    // ------------------------------------------------------------------ tests

    async _t_startup(t) {
        const ind = this.ind;
        t.check('before the daemon: extension offline, capsule offline', !this.m._daemon.online && ind?._state === 'offline',
            {online: this.m._daemon.online, state: ind?._state});
        t.check('8 side-button accelerators grabbed', this.m._trigger.grabbedAccelerators.length === 8,
            {grabbed: this.m._trigger.grabbedAccelerators});
        const u = nowUs();
        const s = await this._startDaemon(CLIPS[0] ?? '01-short-reply');
        t.data.start = s;
        t.check('daemon owns io.murmur.Daemon on the private bus', !!await nameOwner(BUS_NAME));
        t.check('extension online < 2 s after spawn', s.spawn_to_ext_online_ms < 2000, {ms: s.spawn_to_ext_online_ms});
        t.check('GetStatus ready + warm (MAI socket open, auth ok)', s.status?.ready === true && s.status?.warm === true &&
            s.status?.auth === 'ok', {status: s.status});
        t.check('capsule idle after the daemon appeared', this.states(u).includes('idle') && ind._state === 'idle', {states: this.states(u)});
        const st = this.uiCalls(u, 'setStatus');
        t.check('status pushed to the indicator (GetStatus + StatusChanged)', st.length >= 1 && st.some(c => c.args[0]?.version),
            {n: st.length, last: st.at(-1)?.args[0]});
        t.check('history pushed to the indicator', this.uiCalls(u, 'setHistory').length >= 1);
    }

    async _t_status_types(t) {
        const proxy = this.m._daemon._proxy;
        t.check('extension has a live GJS proxy', !!proxy);
        const [raw] = await proxy.GetStatusAsync();
        const types = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v instanceof GLib.Variant ? v.get_type_string() : `js:${typeof v}`]));
        t.data.raw_types = types;
        for (const [k, sig] of Object.entries(STATUS_TYPES))
            t.check(`GetStatus.${k} is '${sig}'`, types[k] === sig, {got: types[k]});
        const extra = Object.keys(types).filter(k => !(k in STATUS_TYPES));
        t.check('no undocumented GetStatus keys', extra.length === 0, {extra});
        const js = await this.m._daemon.getStatus();
        t.data.js = js;
        const bad = Object.entries(STATUS_TYPES).filter(([k, sig]) => typeof js[k] !== JS_TYPE[sig] ||
            (sig === 'u' && !(Number.isInteger(js[k]) && js[k] >= 0)));
        t.check('DaemonClient.getStatus() -> plain JS values of the right types', bad.length === 0, {bad});
        const version = await this.m._daemon.ping();
        t.check('Ping() = status.version', version === js.version, {version, status_version: js.version});
        const changed = this.sig.filter(s => s.signal === 'StatusChanged');
        const badChanged = changed.filter(s => Object.entries(s.types).some(([k, sig]) => STATUS_TYPES[k] && STATUS_TYPES[k] !== sig));
        t.check('StatusChanged values use the contract types', changed.length > 0 && badChanged.length === 0,
            {n: changed.length, bad: badChanged.map(s => s.types)});
        t.data.status_changed_n = changed.length;
        t.data.last_status_changed = changed.at(-1)?.status;
    }

    async _t_clicks(t) {
        await this._focus('test');
        const start = nowUs();
        const lat = [];
        for (let i = 0; i < 4; i++) {
            // eslint-disable-next-line no-await-in-loop
            await this.clients.test.send({cmd: 'clear'});
            const text = `paste ✓ ünïcødé #${i}`;
            clipboardSet(text);
            // eslint-disable-next-line no-await-in-loop
            await sleep(30);
            // eslint-disable-next-line no-await-in-loop
            const {t0, t1} = await this.tap(KEY.F14, 60 + i * 50);
            // eslint-disable-next-line no-await-in-loop
            const ev = await this.waitText('test', t0, text, 1500);
            lat.push(ev ? (ev.t_us - t1) / 1000 : null);
            // eslint-disable-next-line no-await-in-loop
            await sleep(80);
            const changes = this.clients.test.since(t0, e => e.ev === 'entry_changed').map(e => e.text);
            t.check(`paste click #${i} (${60 + i * 50} ms): pasted exactly once`, ev && changes.at(-1) === text &&
                changes.filter(c => c === text).length === 1, {changes});
        }
        t.data.paste_release_to_text_ms = summarize(lat);
        const lat2 = [];
        for (let i = 0; i < 3; i++) {
            const text = `copy ✓ — ünïcødé #${i}`;
            // eslint-disable-next-line no-await-in-loop
            await this.clients.test.send({cmd: 'set_text', text});
            // eslint-disable-next-line no-await-in-loop
            await this.clients.test.send({cmd: 'select', start: 0, end: -1});
            clipboardSet('SENTINEL-before-copy');
            // eslint-disable-next-line no-await-in-loop
            await sleep(30);
            // eslint-disable-next-line no-await-in-loop
            const {t1} = await this.tap(KEY.F15, 70 + i * 50);
            // eslint-disable-next-line no-await-in-loop
            const ok = await this.waitClipboard(text, 1500);
            lat2.push(ok ? (nowUs() - t1) / 1000 : null);
            // eslint-disable-next-line no-await-in-loop
            t.check(`copy click #${i}: clipboard = selection`, ok, {got: ok ? text : await clipboardGet()});
        }
        t.data.copy_release_to_clipboard_ms_upper_bound = summarize(lat2);
        t.check('fast clicks never called the daemon', this.calls.filter(c => c.t_us >= start).length === 0,
            {calls: this.calls.filter(c => c.t_us >= start).map(c => c.method)});
        const keys = this.clientKeys('test', start);
        t.check('app received Ctrl+V and Ctrl+C', keys.some(k => k.name === 'v' && (k.state & CTRL)) &&
            keys.some(k => k.name === 'c' && (k.state & CTRL)));
        t.check('F14/F15 never reached the app', keys.every(k => !/Launch|F1[45]/.test(k.name)));
        // G-Shift macro: Shift + rear -> Ctrl+Shift+V at once, no daemon
        const g0 = nowUs();
        this.key(KEY.LEFTSHIFT, P);
        await sleep(15);
        const gt = this.key(KEY.F14, P);
        await sleep(60);
        this.key(KEY.F14, R);
        await sleep(15);
        this.key(KEY.LEFTSHIFT, R);
        await sleep(250);
        const gv = this.clientKeys('test', gt, k => (k.name === 'V' || k.name === 'v') && (k.state & CTRL) && (k.state & SHIFT));
        t.check('Shift+F14 (G-Shift) -> Ctrl+Shift+V at once, no daemon call', gv.length === 1 &&
            this.calls.filter(c => c.t_us >= g0).length === 0, {n: gv.length});
        // slow click on the rear button: armed (real Arm + Cancel), still a plain paste
        await this.clients.test.send({cmd: 'clear'});
        const slow = 'slow paste ✓';
        clipboardSet(slow);
        await sleep(30);
        const sp = await this.tap(KEY.F14, 650);
        const pasted = await this.waitText('test', sp.t0, slow, 1500);
        await sleep(1500);
        let arm = this.calls.find(c => c.t_us >= sp.t0 && c.method === 'arm');
        let sid = arm?.args[0];
        let cancel = this.calls.find(c => c.t_us >= sp.t0 && c.method === 'cancel' && c.args[0] === sid);
        let lv = this.levels.get(sid) ?? [];
        t.data.slow_paste = {arm_ms: arm ? (arm.t_us - sp.t0) / 1000 : null,
            cancel_after_release_ms: cancel ? (cancel.t_us - sp.t1) / 1000 : null, levels: lv.length,
            levels_after_cancel_100ms: cancel ? lv.filter(x => x > cancel.t_us + 100e3).length : null};
        t.check('slow paste click: Arm at ~300 ms, Cancel right after the release, no Begin/Finish',
            arm && cancel && t.data.slow_paste.arm_ms >= 280 && t.data.slow_paste.arm_ms < 400 && cancel.t_us >= sp.t1 &&
            t.data.slow_paste.cancel_after_release_ms < 80 &&
            !this.calls.some(c => c.t_us >= sp.t0 && (c.method === 'begin' || c.method === 'finish')), t.data.slow_paste);
        t.check('slow paste click: the real daemon sent levels while armed, none after Cancel',
            lv.length > 5 && t.data.slow_paste.levels_after_cancel_100ms === 0, t.data.slow_paste);
        t.check('slow paste click: no Result/Error for the cancelled session',
            !this.sig.some(s => s.sid === sid && (s.signal === 'Result' || s.signal === 'Error')));
        t.check('slow paste click: pasted exactly once', !!pasted &&
            this.clients.test.since(sp.t0, e => e.ev === 'entry_changed').filter(e => e.text === slow).length === 1);
        // slow click on the front button: selection probe at ARM + Cancel; the click's copy wins
        const sel = 'slow copy ✓ — ünïcødé';
        await this.clients.test.send({cmd: 'set_text', text: sel});
        await this.clients.test.send({cmd: 'select', start: 0, end: -1});
        clipboardSet('SENTINEL-slow-copy');
        await sleep(30);
        const sc = await this.tap(KEY.F15, 650);
        const copied = await this.waitClipboard(sel, 1500);
        await sleep(1200);
        arm = this.calls.find(c => c.t_us >= sc.t0 && c.method === 'arm');
        sid = arm?.args[0];
        cancel = this.calls.find(c => c.t_us >= sc.t0 && c.method === 'cancel' && c.args[0] === sid);
        lv = this.levels.get(sid) ?? [];
        t.check('slow copy click: Arm(command) + Cancel, clipboard = selection',
            arm?.args[1] === 'command' && !!cancel && copied && (await clipboardGet()) === sel,
            {arm_mode: arm?.args[1], cancel: !!cancel, clipboard: await clipboardGet()});
        t.check('slow copy click: no Result/Error, no levels after Cancel',
            !this.sig.some(s => s.sid === sid && (s.signal === 'Result' || s.signal === 'Error')) &&
            (cancel ? lv.filter(x => x > cancel.t_us + 100e3).length === 0 : false));
        t.data.ui_after_clicks = this.ind._state;
        t.check('capsule back to idle', this.ind._state === 'idle', {state: this.ind._state});
    }

    async _t_dictation(t) {
        const shotSession = SHOT_SESSION;
        for (const clip of CLIPS) {
            // eslint-disable-next-line no-await-in-loop
            await this._ensureDaemon(clip);
            const targets = [...TARGETS, ...EXTRA.filter(e => e.clip === clip).map(e => e.target)];
            for (const target of targets) {
                const shots = shotSession === `${clip}:${target}` ? 'dictate' : null;
                // eslint-disable-next-line no-await-in-loop
                const rec = await this._dictate({clip, target, shots});
                this._sessionChecks(t, rec);
                if (rec.target === 'tvIm' || rec.target === 'termIm')
                    t.check(`${rec.label}: inserted by IM commit (no Ctrl+V)`, rec.insert_method === 'im' && rec.ctrl_v_keys === 0,
                        {method: rec.insert_method, ctrl_v: rec.ctrl_v_keys});
                else
                    t.check(`${rec.label}: inserted through the clipboard (one Ctrl+V)`, rec.insert_method === 'clipboard' && rec.ctrl_v_keys === 1,
                        {method: rec.insert_method, ctrl_v: rec.ctrl_v_keys});
            }
        }
        const dict = this.results.sessions.filter(r => r.kind === 'dictate' && r.release_to_text_ms !== null && r.release_to_text_ms !== undefined);
        t.data.release_to_text_ms = summarize(dict.map(r => r.release_to_text_ms));
        t.data.release_to_result_ms = summarize(dict.map(r => r.result_after_release_ms));
        t.data.result_to_text_ms = summarize(dict.map(r => r.result_to_text_ms));
        t.data.stt_final_ms = summarize(dict.map(r => r.meta?.stt_final_ms));
        t.data.llm_ms = summarize(dict.map(r => r.meta?.llm_ms));
        t.data.total_ms = summarize(dict.map(r => r.meta?.total_ms));
    }

    async _t_command(t) {
        for (const [i, clip] of COMMAND_CLIPS.entries()) {
            const entry = this.corpus[clip];
            // eslint-disable-next-line no-await-in-loop
            await this._ensureDaemon(clip);
            const targets = i === 0 ? ['tvIm', 'tvNoIm'] : ['tvIm'];
            for (const target of targets) {
                // eslint-disable-next-line no-await-in-loop
                const rec = await this._dictate({clip, target, mode: 'command', prefix: 'Note: ', selection: entry.selection,
                    suffix: ' [end]', label: `${clip}/${target}`, shots: i === 0 && target === 'tvIm' ? 'command' : null});
                t.check(`${rec.label}: selection set in the app`, rec.selected_ok === true);
                t.check(`${rec.label}: Arm(command) + Finish carries the selection`, rec.arm_context && rec.finish_extra?.selection === entry.selection,
                    {selection: rec.finish_extra?.selection});
                t.check(`${rec.label}: Result kind insert, mode command`, rec.outcome === 'Result' && rec.meta?.kind === 'insert' &&
                    rec.meta?.mode === 'command', {outcome: rec.outcome, meta: rec.meta, error: rec.error});
                t.check(`${rec.label}: the selection was replaced (prefix/suffix kept)`, rec.text_ok &&
                    !rec.inserted_text.includes(entry.selection), {inserted: rec.inserted_text});
                t.check(`${rec.label}: UI listening(command) -> processing -> success`,
                    inOrder(rec.ui, ['armed', 'listening', 'processing', 'success']), {ui: rec.ui});
                t.check(`${rec.label}: user's clipboard intact (probe + insert restored it)`, rec.clipboard_is_sentinel,
                    {clipboard: rec.clipboard_after});
            }
        }
    }

    async _t_write(t) {
        const clip = '22-command-generate';
        await this._ensureDaemon(clip);
        const rec = await this._dictate({clip, target: 'tvIm', mode: 'write', prefix: 'Draft: ', selection: '', label: `${clip}/tvIm`});
        t.check('no selection -> Finish selection "" (write mode)', rec.finish_extra?.selection === '', {extra: rec.finish_extra});
        t.check('Result kind insert, mode write', rec.outcome === 'Result' && rec.meta?.kind === 'insert' && rec.meta?.mode === 'write',
            {meta: rec.meta, error: rec.error});
        t.check('generated text inserted at the cursor after the existing text', rec.text_ok && rec.inserted_text.startsWith('Draft: ') &&
            rec.inserted_text.length > 'Draft: '.length + 20, {inserted: rec.inserted_text});
        t.check('mentions Priya', /priya/i.test(rec.result_text ?? ''), {text: rec.result_text});
        t.check('clipboard unchanged', rec.clipboard_is_sentinel);
    }

    async _t_cpu_idle(t) {
        if (!this.m._daemon.online)
            await this._startDaemon(CLIPS[0] ?? '01-short-reply');
        await sleep(2000);
        const c0 = cpuSample(this.daemonPid);
        await sleep(5000);
        const c1 = cpuSample(this.daemonPid);
        t.data.idle = cpuDelta(c0, c1);
        t.data.capsule_state = this.ind._state;
        t.check('measured', true, t.data.idle);
    }

    async _t_cpu(t) {
        // gnome-shell CPU: idle vs listening with real Level signals, measured on equal terms.
        // GTK stops blinking the text cursor 10 s after the last input (gtk-cursor-blink-timeout),
        // and the side-button keys are grabbed (the app sees no input), so after an 11 s wait
        // neither window has a blinking cursor.
        const clip = GLib.getenv('MURMUR_E2E_CPU_CLIP') || '11-long-ramble';
        await this._ensureDaemon(clip);
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        await sleep(11000);
        const i0 = cpuSample(this.daemonPid);
        await sleep(6000);
        const i1 = cpuSample(this.daemonPid);
        t.data.idle = cpuDelta(i0, i1);
        const rec = await this._dictate({clip, target: 'tvIm', label: `${clip}/tvIm (cpu)`});
        t.data.listening = rec.cpu_listening;
        t.data.processing = rec.cpu_processing;
        t.data.levels = rec.levels;
        t.data.release_to_text_ms = rec.release_to_text_ms;
        t.data.delta_shell_pct = rec.cpu_listening ? Math.round((rec.cpu_listening.shell_cpu_pct - t.data.idle.shell_cpu_pct) * 10) / 10 : null;
        t.data.delta_main_thread_pct = rec.cpu_listening ? Math.round((rec.cpu_listening.shell_main_thread_pct - t.data.idle.shell_main_thread_pct) * 10) / 10 : null;
        t.check('measured idle and listening', !!rec.cpu_listening && rec.text_ok, {idle: t.data.idle, listening: rec.cpu_listening});
    }

    async _t_consecutive(t) {
        // Normal use: a second dictation into the same field right after the first one (the
        // field keeps what the first one inserted). research/product-spec.md "Spacing (P0 when
        // surrounding text is available)": prepend a space when the character before the caret
        // is not whitespace / an opening bracket / a quote.
        const a = '01-short-reply';
        const b = '15-question-weather';
        const targets = list('MURMUR_E2E_CONSECUTIVE_TARGETS', 'tvIm,tvNoIm,termIm');
        await this._ensureDaemon(a);
        const firsts = {};
        for (const target of targets)
            // eslint-disable-next-line no-await-in-loop
            firsts[target] = await this._dictate({clip: a, target, label: `${a}/${target} (1st of 2)`});
        await this._ensureDaemon(b);
        t.data.targets = {};
        const inj = this.m._injector;
        inj.continuationMs = 120000; // the second dictation continues the first (non-IM targets)
        for (const target of targets) {
            // eslint-disable-next-line no-await-in-loop
            const r2 = await this._dictate({clip: b, target, keepText: true, label: `${b}/${target} (2nd of 2, same field)`});
            const spacing = {...(inj.lastSpacing ?? {})};
            const r1 = firsts[target];
            const field = r2.inserted_text ?? '';
            const joint = [...(r1.inserted_text ?? '')].length;
            const chars = [...field];
            t.data.targets[target] = {first: r1.result_text, second: r2.result_text, field, im_surrounding: r2.im_surrounding,
                joint: chars.slice(Math.max(0, joint - 10), joint + 10).join('')};
            t.check(`${target}: both inserted`, r1.text_ok && r2.text_ok, t.data.targets[target]);
            t.data.targets[target].spacing = spacing;
            const spaced = /\s/.test(chars[joint] ?? '') || /\s$/.test(r1.inserted_text ?? '');
            // Terminals without usable surrounding text never get a guessed space (bash
            // HISTCONTROL=ignorespace would hide the command); everything else must be spaced.
            if (target.startsWith('term') && spacing.rule !== 'surrounding')
                t.check(`${target}: no guessed space in a terminal without surrounding text`, !spaced, {joint: t.data.targets[target].joint, spacing});
            else
                t.check(`${target}: the second dictation is separated from the first by a space`, spaced, {joint: t.data.targets[target].joint, spacing});
        }
        inj.continuationMs = 0;
        t.data.arm_context_keys = Object.keys(this.calls.filter(c => c.method === 'arm').at(-1)?.args[2] ?? {});
    }

    async _t_overlap(t) {
        // Release, then hold again 30 ms later while the first one is still processing.
        const clip = '01-short-reply';
        await this._ensureDaemon(clip);
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        clipboardSet('OVL ✓');
        await sleep(40);
        const hold = this.armMs + Math.round(this.corpus[clip].speech_end_s * 1000) + TAIL_MS;
        const u = nowUs();
        const a = await this.tap(KEY.F14, hold);
        await sleep(30);
        const t2 = this.key(KEY.F14, P);
        const first = await waitFor(() => this.clients.tvIm.since(a.t1, e => e.ev === 'text_changed' && e.text.length > 0)[0], 5000, 3);
        const trigDuringFirstInsert = this.m._trigger.state;
        await this._sleepUntil(t2 + hold * 1000);
        const t3 = this.key(KEY.F14, R);
        const arms = this.calls.filter(c => c.t_us >= u && c.method === 'arm');
        const sid1 = arms[0]?.args[0];
        const sid2 = arms[1]?.args[0];
        const r1 = this.sig.find(s => s.signal === 'Result' && s.sid === sid1);
        const r2 = await waitFor(() => this.sig.find(s => (s.signal === 'Result' || s.signal === 'Error') && s.sid === sid2), 15000, 5);
        // the second dictation continues the first in the same field: one separating space
        // (inject.js spacing rule), unless it starts with punctuation
        const sep = /^[\s.,;:!?)\]}]/.test(r2?.text ?? '') || /\s$/.test(first?.text ?? '') ? '' : ' ';
        const want = (first?.text ?? '') + sep + (r2?.text ?? '');
        const second = r2?.text ? await waitFor(() => this.clients.tvIm.since(t3, e => e.ev === 'text_changed' && e.text === want)[0], 5000, 3) : null;
        await sleep(1200);
        const between = this.uiCalls(first?.t_us ?? u).filter(c => c.t_us < t3).map(c => c.args[0]);
        Object.assign(t.data, {
            sessions: arms.length, first_inserted_after_second_press_ms: first ? (first.t_us - t2) / 1000 : null,
            second_release_to_text_ms: second ? (second.t_us - t3) / 1000 : null, trigger_during_first_insert: trigDuringFirstInsert,
            r1: r1?.text, r2: r2?.text ?? r2?.message, field: await this.textOf('tvIm'), ui_between: dedupe(between),
            r2_meta: r2?.meta,
        });
        t.check('two sessions armed', arms.length === 2);
        t.check('first result inserted while the second button was down', !!first && first.t_us > t2 && first.t_us < t3 &&
            ['pressed', 'holding'].includes(trigDuringFirstInsert), t.data);
        t.check('second result inserted after its release', !!second, t.data);
        t.check('no success flash during the second hold', !between.includes('success'), {between: t.data.ui_between});
    }

    async _t_hands_free(t) {
        const clip = '03-fillers';
        await this._ensureDaemon(clip);
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'clear'});
        clipboardSet('HF ✓');
        await sleep(40);
        const u = nowUs();
        const t0 = this.key(KEY.F14, P);
        await sleep(1200);
        const tLock = this.key(KEY.F15, P);
        await sleep(70);
        this.key(KEY.F15, R);
        await sleep(230);
        this.key(KEY.F14, R);
        await sleep(1500);
        const lockedState = this.m._trigger.state;
        await this._shoot('locked');
        await this._sleepUntil(t0 + (this.armMs + Math.round(this.corpus[clip].speech_end_s * 1000) + TAIL_MS) * 1000);
        const stop = await this.tap(KEY.F14, 80);
        const sid = this.calls.find(c => c.t_us >= t0 && c.method === 'arm')?.args[0];
        const res = await waitFor(() => this.sig.find(s => s.sid === sid && (s.signal === 'Result' || s.signal === 'Error')), 15000, 5);
        const ev = res?.text ? await waitFor(() => this.clients.tvIm.since(stop.t0, e => e.ev === 'text_changed' && e.text === res.text)[0], 5000, 3) : null;
        await sleep(1200);
        const fin = this.calls.find(c => c.t_us >= t0 && c.method === 'finish' && c.args[0] === sid);
        const ui = dedupe(this.states(u));
        Object.assign(t.data, {locked_state: lockedState, finish_after_stop_press_ms: fin ? (fin.t_us - stop.t0) / 1000 : null,
            finish_extra: fin?.args[1], stop_press_to_text_ms: ev ? (ev.t_us - stop.t0) / 1000 : null, text: res?.text, meta: res?.meta, ui,
            locked_ui_after_lock_ms: (() => {
                const c = this.uiCalls(tLock).find(x => x.args[0] === 'locked');
                return c ? (c.t_us - tLock) / 1000 : null;
            })()});
        t.check('locked (hands-free) after the front click, recording continues after both releases', lockedState === 'locked', t.data);
        t.check('a click stops it: Finish(hands_free=true) on the press', fin && t.data.finish_after_stop_press_ms < 60 && fin.args[1]?.hands_free === true,
            {ms: t.data.finish_after_stop_press_ms, extra: fin?.args[1]});
        t.check('Result inserted', res?.signal === 'Result' && !!ev, {text: res?.text, error: res?.message});
        t.check('no Ctrl+V / Ctrl+C injected during the gesture', this.clientKeys('tvIm', t0, k => k.name === 'v' || k.name === 'c').length === 0);
        t.check('UI listening -> locked -> processing -> success', inOrder(ui, ['listening', 'locked', 'processing', 'success']), {ui});
    }

    async _t_esc_cancel(t) {
        const clip = '03-fillers';
        await this._ensureDaemon(clip);
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'keep'});
        const u = nowUs();
        const t0 = this.key(KEY.F14, P);
        const begin = await waitFor(() => this.calls.find(c => c.t_us >= t0 && c.method === 'begin'), 2500, 2);
        await this._sleepUntil((begin?.t_us ?? t0 + 1e6) + 1500e3);
        const tEsc = this.key(KEY.ESC, P);
        await sleep(50);
        this.key(KEY.ESC, R);
        await sleep(300);
        const t1 = this.key(KEY.F14, R);
        await sleep(2500);
        const sid = this.calls.find(c => c.t_us >= t0 && c.method === 'arm')?.args[0];
        const cancel = this.calls.find(c => c.t_us >= t0 && c.method === 'cancel' && c.args[0] === sid);
        const lv = this.levels.get(sid) ?? [];
        Object.assign(t.data, {cancel_after_esc_ms: cancel ? (cancel.t_us - tEsc) / 1000 : null,
            levels_after_cancel_100ms: cancel ? lv.filter(x => x > cancel.t_us + 100e3).length : null,
            outcome_signals: this.sig.filter(s => s.sid === sid && (s.signal === 'Result' || s.signal === 'Error')).length,
            ui: dedupe(this.states(u))});
        t.check('Esc -> Cancel() at once', cancel && t.data.cancel_after_esc_ms < 60, t.data);
        t.check('the real daemon stopped: no levels after Cancel, no Result/Error', t.data.levels_after_cancel_100ms === 0 &&
            t.data.outcome_signals === 0, t.data);
        t.check('nothing inserted, no click on release, Escape not seen by the app', (await this.textOf('tvIm')) === 'keep' &&
            this.clientKeys('tvIm', t1, k => k.name === 'v').length === 0 && this.clientKeys('tvIm', t0, k => k.name === 'Escape').length === 0);
        t.check('capsule back to idle', this.ind._state === 'idle', {state: this.ind._state});
    }

    async _t_bad_host(t) {
        // Azure unreachable (here: a resource host that does not resolve), like a laptop offline.
        const conf = `${XDG}/config/murmur/bad-host.toml`;
        GLib.file_set_contents(conf, `[polish]\ndictionary_path = "${XDG}/config/murmur/dictionary.txt"\n` +
            '[azure]\nresource_host = "murmur-e2e-no-such-resource"\n');
        const s = await this._startDaemon('01-short-reply', {waitWarm: false, env: {MURMUR_CONFIG: conf}});
        await sleep(3000);
        const st = await this.m._daemon.getStatus();
        t.data.status_before = {ready: st.ready, warm: st.warm, auth: st.auth, stt_model: st.stt_model};
        t.data.start = s;
        const rec = await this._dictate({clip: '01-short-reply', target: 'tvIm', label: '01-short-reply/tvIm (Azure host unreachable)'});
        const err = this.uiCalls(rec.t1_us ?? 0).find(c => c.args[0] === 'error');
        Object.assign(t.data, {outcome: rec.outcome, error: rec.error, release_to_outcome_ms: rec.result_after_release_ms,
            ui: rec.ui, ui_error_message: err?.args[1]?.message, inserted: rec.inserted_text ?? null});
        await this._shoot('azure-unreachable-error');
        t.check('status shows the STT connection is not warm', st.warm === false, t.data.status_before);
        t.check('dictation -> Error (not a hang, not a silent empty result)', rec.outcome === 'Error', {outcome: rec.outcome, error: rec.error});
        t.check('error reported within 5 s of the release', rec.result_after_release_ms < 5000, {ms: rec.result_after_release_ms});
        t.check('UI error with a message', !!err?.args[1]?.message, {message: err?.args[1]?.message});
        t.check('nothing inserted', (await this.textOf('tvIm')) === '');
        await this._startDaemon('01-short-reply');
    }

    async _t_kill_recording(t) {
        await this._ensureDaemon('03-fillers');
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'kill-test'});
        clipboardSet('KILL-CLIP ✓');
        await sleep(40);
        const u = nowUs();
        const pid = this.daemonPid;
        const t0 = this.key(KEY.F14, P);
        const begin = await waitFor(() => this.calls.find(c => c.t_us >= t0 && c.method === 'begin'), 2500, 2);
        await this._sleepUntil((begin?.t_us ?? t0 + 1e6) + 1500e3);
        const stateBefore = this.m._trigger.state;
        const ack = await this.sup.send({cmd: 'signal', sig: 'KILL'});
        const tKill = ack?.signalled_us ?? nowUs();
        const err = await waitFor(() => this.uiCalls(tKill).find(c => c.args[0] === 'error'), 3000, 2);
        const stateAfter = this.m._trigger.state;
        const vanish = this.owners.find(o => o.t_us >= tKill && !o.new);
        if (err) {
            await this._sleepUntil(err.t_us + 350e3);
            await this._shoot('error-daemon-stopped');
        }
        await this._sleepUntil((err?.t_us ?? tKill) + 1000e3);
        t.data.capsule_1s_after_error = this.capsule();
        const t1 = this.key(KEY.F14, R);
        await sleep(600);
        const exited = this.sup.events().find(e => e.ev === 'exited' && e.pid === pid);
        const arm = this.calls.find(c => c.t_us >= t0 && c.method === 'arm');
        const sid = arm?.args[0];
        Object.assign(t.data, {
            kill_to_name_vanished_ms: vanish ? (vanish.t_us - tKill) / 1000 : null,
            kill_to_ui_error_ms: err ? (err.t_us - tKill) / 1000 : null,
            ui_error: err?.args[1], trigger_before: stateBefore, trigger_after_error: stateAfter,
            trigger_after_release: this.m._trigger.state, exited,
            ui: dedupe(this.states(u)),
        });
        t.check('recording before the kill', stateBefore === 'holding');
        t.check('daemon process killed (SIGKILL)', exited?.rc === -9, {exited});
        t.check('UI error "Murmur daemon stopped" right away', err?.args[1]?.message === 'Murmur daemon stopped' &&
            t.data.kill_to_ui_error_ms < 300, {ms: t.data.kill_to_ui_error_ms, opts: err?.args[1]});
        t.check('recording stopped while the button is still held (refused)', stateAfter === 'refused', {stateAfter});
        t.check('release injects nothing; trigger idle; Escape released', this.m._trigger.state === 'idle' &&
            !this.m._trigger.grabbedAccelerators.includes('Escape') &&
            this.clientKeys('tvIm', t1, k => k.name === 'v').length === 0 && (await this.textOf('tvIm')) === 'kill-test');
        t.check('no Finish sent, extension offline', !this.calls.some(c => c.t_us >= t0 && c.method === 'finish' && c.args[0] === sid) &&
            !this.m._daemon.online);
        // what the capsule shows once the error times out (4 s)
        const tErr = err?.t_us ?? tKill;
        await this._sleepUntil(tErr + 4600e3);
        t.data.capsule_after_error = this.capsule();
        await this._shoot('after-kill-error-timeout');
        t.check('capsule shows offline after the error timed out (daemon is gone)', this.ind._state === 'offline',
            t.data.capsule_after_error);
        this.daemonClip = null;
        this.daemonPid = 0;
    }

    async _t_offline_clicks(t) {
        t.check('daemon offline', !this.m._daemon.online && !await nameOwner(BUS_NAME));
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
        t.check('offline hold: nothing injected', (await this.textOf('test')) === '' &&
            this.clientKeys('test', r.t1, k => k.name === 'v').length === 0);
        await this._sleepUntil((err?.t_us ?? u2) + 4600e3);
        t.data.capsule_after_offline_error = this.capsule();
        t.check('capsule shows offline after that error timed out', this.ind._state === 'offline', t.data.capsule_after_offline_error);
    }

    async _t_restart(t) {
        const u = nowUs();
        const s = await this._startDaemon('01-short-reply', {waitWarm: false});
        t.data.start = s;
        t.check('extension back online via the name watch', this.m._daemon.online, s);
        t.check('online < 2 s after the restart', s.spawn_to_ext_online_ms < 2000, {ms: s.spawn_to_ext_online_ms});
        t.check('capsule idle again', this.states(u).includes('idle') && this.ind._state === 'idle', {states: this.states(u), now: this.ind._state});
        // dictate right away (the backends may still be warming up)
        const st0 = await this.m._daemon.getStatus();
        t.data.status_at_first_press = {ready: st0.ready, warm: st0.warm, auth: st0.auth};
        const rec = await this._dictate({clip: '01-short-reply', target: 'tvIm', label: '01-short-reply/tvIm (right after restart)'});
        this._sessionChecks(t, rec);
        t.data.release_to_text_ms = rec.release_to_text_ms;
    }

    async _t_term_recording(t) {
        await this._ensureDaemon('03-fillers');
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'term-test'});
        clipboardSet('TERM-CLIP ✓');
        await sleep(40);
        const u = nowUs();
        const pid = this.daemonPid;
        const t0 = this.key(KEY.F14, P);
        const begin = await waitFor(() => this.calls.find(c => c.t_us >= t0 && c.method === 'begin'), 2500, 2);
        await this._sleepUntil((begin?.t_us ?? t0 + 1e6) + 1200e3);
        const ack = await this.sup.send({cmd: 'signal', sig: 'TERM'});
        const tTerm = ack?.signalled_us ?? nowUs();
        const arm = this.calls.find(c => c.t_us >= t0 && c.method === 'arm');
        const sid = arm?.args[0];
        const daemonErr = await waitFor(() => this.sig.find(s => s.signal === 'Error' && s.sid === sid), 4000, 2);
        const vanish = await waitFor(() => this.owners.find(o => o.t_us >= tTerm && !o.new), 6000, 2);
        const errCall = await waitFor(() => this.uiCalls(tTerm).find(c => c.args[0] === 'error'), 3000, 2);
        const tErr = errCall?.t_us ?? tTerm;
        await this._sleepUntil(tErr + 1000e3);
        const shown1s = this.capsule();
        await this._shoot('term-error-plus-1s');
        const t1 = this.key(KEY.F14, R);
        await sleep(400);
        const exited = this.sup.events().find(e => e.ev === 'exited' && e.pid === pid);
        const states = this.uiCalls(tTerm);
        const offCall = states.find(c => c.args[0] === 'offline' && c.t_us >= tErr);
        const releaseOk = this.m._trigger.state === 'idle' && (await this.textOf('tvIm')) === 'term-test' &&
            this.clientKeys('tvIm', t1, k => k.name === 'v').length === 0;
        await this._sleepUntil(tErr + 4600e3);
        Object.assign(t.data, {
            daemon_error: daemonErr ? {code: daemonErr.code, message: daemonErr.message, after_term_ms: (daemonErr.t_us - tTerm) / 1000} : null,
            name_vanished_after_term_ms: vanish ? (vanish.t_us - tTerm) / 1000 : null,
            ui_calls_after_term: dedupe(states.map(c => c.args[0])),
            error_to_offline_call_ms: errCall && offCall ? (offCall.t_us - errCall.t_us) / 1000 : null,
            capsule_1s_after_error: shown1s,
            capsule_after_error: this.capsule(),
            exited,
        });
        t.check('SIGTERM mid-recording: daemon emits Error(internal) for the recording session before leaving',
            daemonErr?.code === 'internal', t.data.daemon_error ?? {});
        t.check('daemon exited cleanly (rc 0)', exited?.rc === 0, {exited});
        t.check('UI error shown', !!errCall, {ui: t.data.ui_calls_after_term});
        t.check('the capsule still shows the error 1 s later (not replaced by offline)', shown1s.state === 'error',
            {shown1s, error_to_offline_call_ms: t.data.error_to_offline_call_ms});
        t.check('release injects nothing, trigger idle', releaseOk);
        t.check('capsule offline after the error timed out', this.ind._state === 'offline', t.data.capsule_after_error);
        t.data.ui = dedupe(this.states(u));
        this.daemonClip = null;
        this.daemonPid = 0;
    }

    async _t_kill_processing(t) {
        await this._startDaemon('01-short-reply');
        await this._focus('tvIm');
        await this.clients.tvIm.send({cmd: 'set_text', text: 'kill-processing'});
        clipboardSet('KP ✓');
        await sleep(40);
        const u = nowUs();
        const pid = this.daemonPid;
        const holdMs = this.armMs + Math.round(this.corpus['01-short-reply'].speech_end_s * 1000) + TAIL_MS;
        const t0 = this.key(KEY.F14, P);
        await sleep(holdMs);
        const t1 = this.key(KEY.F14, R);
        const fin = await waitFor(() => this.calls.find(c => c.t_us >= t1 && c.method === 'finish'), 1000, 1);
        const ack = await this.sup.send({cmd: 'signal', sig: 'KILL'});
        const tKill = ack?.signalled_us ?? nowUs();
        const sid = fin?.args[0];
        const err = await waitFor(() => this.uiCalls(tKill).find(c => c.args[0] === 'error'), 3000, 2);
        await sleep(1500);
        Object.assign(t.data, {
            kill_after_finish_ms: fin ? (tKill - fin.t_us) / 1000 : null,
            ui: dedupe(this.states(u)), ui_error: err?.args[1],
            result_or_error_signal: this.sig.filter(s => s.sid === sid && (s.signal === 'Result' || s.signal === 'Error')).length,
            sessions_left: this.m._sessions.size,
        });
        t.check('killed while processing (after Finish, before Result)', !!fin && t.data.result_or_error_signal === 0, t.data);
        t.check('UI processing -> error "Murmur daemon stopped"', inOrder(t.data.ui, ['processing', 'error']) &&
            err?.args[1]?.message === 'Murmur daemon stopped', {ui: t.data.ui, opts: err?.args[1]});
        t.check('nothing inserted, session dropped (no 20 s timeout pending)', (await this.textOf('tvIm')) === 'kill-processing' &&
            t.data.sessions_left === 0);
        await this._sleepUntil((err?.t_us ?? tKill) + 4600e3);
        t.data.capsule_after_error = this.capsule();
        t.check('capsule shows offline after the error timed out', this.ind._state === 'offline', t.data.capsule_after_error);
        this.daemonClip = null;
        this.daemonPid = 0;
    }

    async _t_recover(t) {
        const s = await this._startDaemon('15-question-weather');
        t.data.start = s;
        const rec = await this._dictate({clip: '15-question-weather', target: 'tvIm', label: '15-question-weather/tvIm (after the kills)'});
        this._sessionChecks(t, rec);
        const rec2 = await this._dictate({clip: '15-question-weather', target: 'tvNoIm', label: '15-question-weather/tvNoIm (after the kills)'});
        this._sessionChecks(t, rec2);
    }

    async _t_history(t) {
        const items = await this.m._daemon.getHistory(0);
        const inserted = this.sig.filter(s => s.signal === 'Result' && s.text && ['insert', 'answer'].includes(s.meta?.kind));
        t.data.history_items = items.length;
        t.data.results_with_text = inserted.length;
        t.check('GetHistory(0) has one entry per Result with text (across daemon restarts)', items.length === inserted.length,
            {history: items.length, results: inserted.length});
        t.check('GetHistory items carry {ts, mode, app, raw, text, total_ms}', items.length > 0 && items.every(i =>
            typeof i.ts === 'string' && typeof i.mode === 'string' && typeof i.text === 'string' && typeof i.raw === 'string' &&
            typeof i.total_ms === 'number' && 'app' in i), {first: items[0]});
        const file = XDG ? readJsonLines(`${XDG}/data/murmur/history.jsonl`) : [];
        t.data.history_file_entries = file.length;
        const insertedSids = new Set(this.results.sessions.filter(r => r.pasted?.ok).map(r => r.sid));
        const missing = file.filter(e => insertedSids.has(e.session) && (e.pasted !== true || typeof e.paste_ms !== 'number'));
        t.check('history file (temp XDG) has pasted=true + paste_ms for every inserted session', file.length > 0 && missing.length === 0 &&
            [...insertedSids].every(sid => file.some(e => e.session === sid)), {missing: missing.map(e => e.session), file: file.length});
        const sh = this.ui.filter(c => c.method === 'setHistory').at(-1)?.args[0] ?? [];
        t.check('indicator got the newest history (<= 5 rows)', Array.isArray(sh) && sh.length > 0 && sh.length <= 5 &&
            sh[0].text === items[0]?.text, {rows: sh.length});
        const home = GLib.get_home_dir();
        // Murmur may be really installed on this machine: compare before/after instead of "absent".
        const after = realHomeFingerprint(home);
        t.check('nothing written to the real ~/.local/share/murmur or ~/.config/murmur',
            after === this._realHomeBefore, {before: this._realHomeBefore, after});
    }
}
