// Murmur UI gallery — TEST-ONLY extension for the isolated headless shell (devtools/headless-shell.sh).
// It mounts the REAL extension/murmur@local/indicator.js (imported from $MURMUR_UI_EXT) in the
// top bar exactly like ext-core does (left box, right after the Activities button), drives it
// through every state of the Indicator API (docs/DAEMON-INTERNALS.md §E), animates levels,
// opens the menu, exercises the API/GSettings bindings, measures frame cost and writes PNGs +
// gallery.json into $MURMUR_UI_SHOTS / $MURMUR_TEST_OUT. Does nothing without MURMUR_TEST_OUT.
//
// Env: MURMUR_UI_EXT (dir of the real extension), MURMUR_UI_SHOTS (PNG dir), MURMUR_UI_PLAN
// (comma list: states,morph,menu,api,perf), MURMUR_UI_D2DL (copy of dash2dock-lite's generated
// panel CSS), MURMUR_UI_SETTLE_MS, MURMUR_UI_PERF_SECONDS, MURMUR_UI_TAG (file name prefix).

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot_area');

const OUT = GLib.getenv('MURMUR_TEST_OUT');
const EXT_DIR = GLib.getenv('MURMUR_UI_EXT');
const SHOTS = GLib.getenv('MURMUR_UI_SHOTS') || (OUT ? `${OUT}/shots` : null);
const PLAN = new Set((GLib.getenv('MURMUR_UI_PLAN') || 'states,morph,menu,api').split(',').map(s => s.trim()));
const D2DL = GLib.getenv('MURMUR_UI_D2DL');
const TAG = GLib.getenv('MURMUR_UI_TAG') || '';
const SETTLE_MS = Number(GLib.getenv('MURMUR_UI_SETTLE_MS') || '1500');
const PERF_S = Number(GLib.getenv('MURMUR_UI_PERF_SECONDS') || '5');

const now = () => GLib.get_monotonic_time();
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, ms), () => {
    r();
    return GLib.SOURCE_REMOVE;
}));
const rgba = c => [c.red, c.green, c.blue, +(c.alpha / 255).toFixed(3)];

function readText(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return new TextDecoder().decode(bytes);
    } catch {
        return '';
    }
}

function cpuSample() {
    const stat = readText('/proc/self/stat');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(fields[11]) + Number(fields[12]);
    const sched = readText('/proc/self/schedstat').trim().split(/\s+/);
    return {t: now(), cpuMs: ticks * 10, mainNs: Number(sched[0])};
}

function cpuDelta(a, b) {
    const wallMs = (b.t - a.t) / 1000;
    return {
        wall_ms: Math.round(wallMs),
        process_cpu_pct: Math.round(((b.cpuMs - a.cpuMs) / wallMs) * 1000) / 10,
        main_thread_cpu_pct: Math.round(((b.mainNs - a.mainNs) / 1e6 / wallMs) * 1000) / 10,
    };
}

function stats(values) {
    const v = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length)
        return {n: 0};
    const q = p => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))];
    const r = x => Math.round(x * 10) / 10;
    return {n: v.length, p50: r(q(0.5)), p95: r(q(0.95)), max: r(v[v.length - 1]), mean: r(v.reduce((a, b) => a + b, 0) / v.length)};
}

// synthetic speech: perceptual 0..1 levels (noise floor ~0.12, syllables ~4.3 Hz, phrases)
function speechLevel(t, loud = 1) {
    const phrase = Math.max(0, Math.sin(2 * Math.PI * 0.42 * t + 0.6)) ** 0.6;
    const syll = (0.5 + 0.5 * Math.sin(2 * Math.PI * 4.3 * t)) ** 1.6;
    const jitter = 0.04 * Math.sin(2 * Math.PI * 13.7 * t) + 0.03 * Math.sin(2 * Math.PI * 23.1 * t + 1);
    const rms = Math.max(0, Math.min(1, 0.12 + loud * 0.62 * phrase * (0.35 + 0.65 * syll) + jitter));
    return [rms, Math.min(1, rms + 0.10 + 0.05 * Math.abs(jitter) * 10)];
}

export default class MurmurUiGallery extends Extension {
    enable() {
        if (!OUT)
            return;
        this._results = {plan: [...PLAN], errors: [], shots: [], checks: {}};
        this._feeder = 0;
        this._run().catch(e => {
            this._results.errors.push(`${e}\n${e.stack}`);
            logError(e, 'murmur-ui-gallery');
        }).finally(() => {
            this._stopFeeder();
            GLib.file_set_contents(`${OUT}/gallery${TAG ? `-${TAG}` : ''}.json`, JSON.stringify(this._results, null, 2));
            GLib.file_set_contents(`${OUT}/DONE`, '');
        });
    }

    disable() {
        this._stopFeeder();
        this._ind?.destroy();
        this._ind = null;
    }

    // ------------------------------------------------------------- setup ----
    async _run() {
        const R = this._results;
        const seat = Clutter.get_default_backend().get_default_seat();
        this._ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._seat = seat;
        const mon = global.display.get_monitor_geometry(global.display.get_primary_monitor());
        this._mon = mon;
        this._move(Math.round(mon.width / 2), Math.round(mon.height / 2));   // off the hot corner

        await sleep(SETTLE_MS);
        if (Main.overview.visible) {
            Main.overview.hide();
            await sleep(600);
        }
        GLib.mkdir_with_parents(SHOTS, 0o755);

        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        if (D2DL && GLib.file_test(D2DL, GLib.FileTest.EXISTS))
            theme.load_stylesheet(Gio.File.new_for_path(D2DL));
        theme.load_stylesheet(Gio.File.new_for_path(`${EXT_DIR}/stylesheet.css`));
        await sleep(200);

        const src = Gio.SettingsSchemaSource.new_from_directory(`${this.path}/schemas`,
            Gio.SettingsSchemaSource.get_default(), false);
        this._settings = new Gio.Settings({settings_schema: src.lookup('org.gnome.shell.extensions.murmur', false)});
        this._fakeExt = {
            uuid: 'murmur@local',
            path: EXT_DIR,
            metadata: {uuid: 'murmur@local'},
            getSettings: () => this._settings,
        };
        if (PLAN.has('integration')) {
            await this._stepIntegration();
            return;
        }
        this._mod = await import(`file://${EXT_DIR}/indicator.js`);
        this._mount();
        await sleep(300);

        const st = St.Settings.get();
        R.env = {
            panelHeight: Main.panel.height,
            leftBox: Main.panel._leftBox.get_children().map(c => (c.child ?? c).constructor.name),
            indicatorIndex: Main.panel._leftBox.get_children().indexOf(this._ind.container),
            stylesheet: theme.application_stylesheet?.get_path?.() ?? null,
            panelBg: rgba(Main.panel.get_theme_node().get_background_color()),
            panelClasses: Main.panel.get_style_class_name(),
            inkFromThemeNode: rgba(this._ind.get_theme_node().get_foreground_color()),
            buttonHpadding: this._ind.get_theme_node().get_length('-natural-hpadding'),
            accent: st.accent_color, enableAnimations: st.enable_animations, highContrast: st.high_contrast,
            resourceScale: this._ind._capsule.get_resource_scale(),
            refreshHz: global.stage.peek_stage_views()[0]?.get_refresh_rate() ?? null,
            fontName: new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).get_string('font-name'),
        };

        this._ind.setStatus({
            version: '0.1.0', ready: true, auth: 'ok', auth_message: '', mic: 'Webcam C270 Mono',
            stt_model: 'MAI-Transcribe-2-Streaming', llm_model: 'gpt-5.6-luna', region: 'South India',
            warm: true, last_total_ms: 812,
        });
        const nowS = Date.now() / 1000;
        this._ind.setHistory([
            {ts: nowS - 40, mode: 'dictate', text: "Let's move the stand-up to 10:30 tomorrow and share the deck before.", total_ms: 812},
            {ts: nowS - 9 * 60, mode: 'command', text: 'Thanks for the quick turnaround — I reviewed the draft and it looks great.', total_ms: 1240},
            {ts: nowS - 3700, mode: 'dictate', text: 'Ship it once the latency numbers are under one second.', total_ms: 790},
            {ts: nowS - 26 * 3600, mode: 'dictate', text: 'Remind me to call the bank about the South India invoice.', total_ms: 905},
            {ts: nowS - 4 * 86400, mode: 'write', text: 'Okay, so the plan is: benchmark first, then pick the model.', total_ms: 1530},
        ]);
        this._ind.setRemapInstalled(true);
        await sleep(300);

        if (PLAN.has('states'))
            await this._stepStates();
        if (PLAN.has('morph'))
            await this._stepMorph();
        if (PLAN.has('menu'))
            await this._stepMenu();
        if (PLAN.has('api'))
            await this._stepApi();
        if (PLAN.has('perf'))
            await this._stepPerf();
    }

    // observe-only: the REAL murmur@local (ext-core's extension.js) mounted the indicator itself
    async _stepIntegration() {
        const R = this._results;
        let ind = null;
        for (let i = 0; i < 50 && !ind; i++) {
            ind = Main.panel.statusArea.murmur ?? null;
            if (!ind)
                await sleep(100);
        }
        R.integration = {mounted: !!ind};
        if (!ind)
            return;
        this._ind = ind;
        await sleep(1500);
        R.integration = {
            mounted: true,
            className: ind.constructor.name,
            leftBox: Main.panel._leftBox.get_children().map(c => (c.child ?? c).constructor.name),
            state: ind._state, online: ind._online, remapOk: ind._remapOk,
            accessibleName: ind.accessible_name,
            capsuleW: ind._w?.value,
            timelinePlaying: !!ind._timeline?.is_playing?.(),
            sources: ind._sources?.size,
        };
        await this._shoot('int-00-panel');
        const m = await this._menuShot('int-01-menu');
        R.integration.menu = m.menu;
        R.integration.statusLine = ind._statusLabel?.text;
        ind.menu.close(0);
    }

    _mount() {
        const act = Main.panel.statusArea.activities?.container;
        const idx = act ? act.get_parent().get_children().indexOf(act) + 1 : 0;
        this._ind = new this._mod.MurmurIndicator(this._fakeExt);
        Main.panel.addToStatusArea('murmur', this._ind, idx, 'left');
        this._results.mountIndex = idx;
    }

    _move(x, y) {
        this._seat.warp_pointer(x, y);
        this._ptr.notify_absolute_motion(now(), x, y);
    }

    _click(x, y) {
        this._move(x, y);
        const t = now();
        this._ptr.notify_button(t, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
        this._ptr.notify_button(t + 30000, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
    }

    _centreOf(actor) {
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        return [Math.round(x + w / 2), Math.round(y + h / 2)];
    }

    async _shoot(name, rect = null) {
        const [ix] = this._ind.get_transformed_position();
        const [iw] = this._ind.get_transformed_size();
        const ph = Main.panel.height;
        const r = rect ?? [0, 0, Math.max(200, Math.ceil(ix + iw + 40)), ph];
        const path = `${SHOTS}/${TAG ? `${TAG}-` : ''}${name}.png`;
        const stream = Gio.File.new_for_path(path).replace(null, false, Gio.FileCreateFlags.NONE, null);
        await new Shell.Screenshot().screenshot_area(r[0], r[1], r[2], r[3], stream);
        stream.close(null);
        this._results.shots.push({name, path, rect: r, capsuleW: this._ind._w?.value, state: this._ind._state,
            ix: Math.round(ix) - r[0], iw: Math.round(iw)});
        return path;
    }

    _startFeeder(fn) {
        this._stopFeeder();
        const t0 = now();
        this._feeder = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const t = (now() - t0) / 1e6;
            const [r, p] = fn(t);
            this._ind.setLevel(r, p);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopFeeder() {
        if (this._feeder)
            GLib.source_remove(this._feeder);
        this._feeder = 0;
    }

    // ------------------------------------------------------------ states ----
    async _stepStates() {
        const ind = this._ind;
        const [cx, cy] = this._centreOf(ind);
        const shots = [];
        const S = async (name, fn, waitMs = 700) => {
            await fn();
            await sleep(waitMs);
            shots.push(await this._shoot(name));
        };
        await S('00-idle', () => ind.setState('idle'));
        await S('01-idle-hover', () => this._move(cx, cy), 400);
        this._move(Math.round(this._mon.width / 2), Math.round(this._mon.height / 2));
        await sleep(300);
        await S('02-idle-open', () => ind.menu.open(0), 300);
        ind.menu.close(0);
        await sleep(300);
        await S('03-armed-start', () => ind.setState('armed', {mode: 'dictate', progress: 0}), 16);
        ind.setState('idle');
        await sleep(400);
        // hold the progress still by re-asserting it (the indicator auto-advances otherwise)
        const armedAt = async (name, mode, p) => {
            ind.setState('armed', {mode, progress: p});
            await sleep(120);
            ind.setState('armed', {mode, progress: p});
            ind._armRate = 0;          // freeze auto-advance for a deterministic still
            ind._arm.jump(p);
            ind._kick(true);
            await sleep(60);
            shots.push(await this._shoot(name));
            ind.setState('idle');
            await sleep(400);
        };
        await armedAt('04-armed-dictate-50', 'dictate', 0.5);
        await armedAt('05-armed-dictate-95', 'dictate', 0.95);
        await armedAt('06-armed-command-60', 'command', 0.6);

        this._startFeeder(t => speechLevel(t + 1.85));
        await S('07-listening-dictate', () => ind.setState('listening', {mode: 'dictate'}), 900);
        await S('08-listening-dictate-b', async () => {}, 230);
        this._startFeeder(t => speechLevel(t, 0.15));
        await S('09-listening-dictate-quiet', async () => {}, 700);
        this._stopFeeder();
        ind.setState('idle');
        await sleep(500);
        await S('10-listening-no-input', () => ind.setState('listening', {mode: 'dictate'}), 1300);
        ind.setState('idle');
        await sleep(500);
        this._startFeeder(t => speechLevel(t + 1.85));
        await S('11-listening-command', () => ind.setState('listening', {mode: 'command'}), 900);
        await S('12-locked-dictate', () => {
            ind.setState('idle');
            ind.setState('listening', {mode: 'dictate'});
            ind.setState('locked', {mode: 'dictate', startedUs: now() - 12.3e6});
        }, 900);
        await S('13-locked-command', () => ind.setState('locked', {mode: 'command', startedUs: now() - 65.3e6}), 900);
        await S('14-locked-amber', () => {
            ind.setState('listening', {mode: 'dictate'});
            ind.setState('locked', {mode: 'dictate', startedUs: now() - 14.5 * 60e6});
        }, 900);
        this._stopFeeder();
        await S('15-processing-dictate', () => {
            ind.setState('listening', {mode: 'dictate'});
            ind.setState('processing', {mode: 'dictate'});
        }, 720);
        await S('16-processing-command', () => {
            ind.setState('listening', {mode: 'command'});
            ind.setState('processing', {mode: 'command'});
        }, 720);
        await S('17-success', () => ind.setState('success', {mode: 'dictate'}), 560);
        await sleep(1200);
        await S('18-copied', () => ind.setState('copied', {}), 560);
        await sleep(1400);
        await S('19-empty', () => ind.setState('empty', {}), 400);
        await sleep(900);
        await S('20-error', () => ind.setState('error', {message: 'Can’t reach Azure (South India)'}), 600);
        await S('21-idle-badge', async () => {}, 4200);
        await S('22-offline', () => ind.setState('offline'), 800);
        await S('23-idle-recovered', () => ind.setState('idle'), 700);
        await S('24-paused', () => this._settings.set_boolean('paused', true), 700);
        this._settings.set_boolean('paused', false);
        await sleep(500);
        await S('25-focus', () => ind.grab_key_focus(), 400);
        global.stage.set_key_focus(null);
        await sleep(300);
        // High Contrast (org.gnome.desktop.a11y.interface, private keyfile backend)
        const a11y = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'});
        a11y.set_boolean('high-contrast', true);
        await sleep(500);
        this._startFeeder(t => speechLevel(t + 1.85));
        await S('26-hc-listening', () => ind.setState('listening', {mode: 'dictate'}), 900);
        await S('27-hc-listening-command', () => {
            ind.setState('idle');
            ind.setState('listening', {mode: 'command'});
        }, 900);
        this._stopFeeder();
        await S('28-hc-error', () => ind.setState('error', {message: 'x'}), 600);
        ind.setState('idle');
        a11y.set_boolean('high-contrast', false);
        await sleep(600);
        // a wide panel crop with every neighbour for context
        ind.setState('listening', {mode: 'dictate'});
        this._startFeeder(t => speechLevel(t + 1.2));
        await sleep(900);
        shots.push(await this._shoot('29-panel-listening', [0, 0, this._mon.width, Main.panel.height]));
        this._stopFeeder();
        ind.setState('idle');
        await sleep(600);
        shots.push(await this._shoot('30-panel-idle', [0, 0, this._mon.width, Main.panel.height]));
        // review fixes: answer (UX-1), need_selection hint (UX-4), Esc confirmation (UX-7),
        // setup badge at rest (UX-11)
        await S('31-answer', () => {
            ind.setState('processing', {mode: 'command'});
            ind.setState('answer', {mode: 'command', message: '4,500 rupees'});
        }, 500);
        await sleep(1300);
        await S('32-hint', () => ind.setState('hint', {mode: 'command', message: 'Select the text to change first',
            label: 'Select text first'}), 600);
        await sleep(1500);
        this._startFeeder(t => speechLevel(t + 1.2));
        await S('33-locked-notice', () => {
            ind.setState('listening', {mode: 'dictate'});
            ind.setState('locked', {mode: 'dictate', startedUs: now() - 72.3e6});
            ind.setState('locked', {mode: 'dictate', notice: 'Esc again to discard', noticeMs: 3000});
        }, 700);
        this._stopFeeder();
        ind.setState('idle');
        await sleep(500);
        await S('34-idle-setup-badge', () => ind.setRemapInstalled(false), 700);
        ind.setRemapInstalled(true);
        await sleep(400);
        this._results.checks.statesShot = shots.length;
    }

    // ------------------------------------------------------------- morph ----
    // filmstrips: frames at fixed times after each transition
    async _stepMorph() {
        const ind = this._ind;
        const strip = async (prefix, start, times) => {
            const t0 = now();
            await start();
            for (const ms of times) {
                const wait = ms - (now() - t0) / 1000;
                if (wait > 0)
                    await sleep(wait);
                await this._shoot(`${prefix}-${String(ms).padStart(4, '0')}`);
            }
        };
        ind.setState('idle');
        await sleep(600);
        // press -> armed at 300 ms -> hold threshold at 1000 ms (progress auto-advances)
        await strip('m1-arm', () => ind.setState('armed', {mode: 'dictate', progress: 0}), [0, 120, 240, 360, 480, 600, 690]);
        this._startFeeder(t => speechLevel(t + 0.05));
        await strip('m2-listen', () => ind.setState('listening', {mode: 'dictate'}), [0, 40, 80, 120, 180, 260, 400]);
        await sleep(600);
        this._stopFeeder();
        await strip('m3-process', () => ind.setState('processing', {mode: 'dictate'}), [0, 60, 120, 200, 400, 600]);
        await strip('m4-success', () => ind.setState('success', {}), [0, 60, 120, 180, 260, 400, 1000, 1100, 1200, 1350, 1600]);
        await sleep(400);
        this._startFeeder(t => speechLevel(t + 0.4));
        ind.setState('armed', {mode: 'command', progress: 0.9});
        await sleep(80);
        await strip('m5-command', () => ind.setState('listening', {mode: 'command'}), [0, 60, 120, 200, 400]);
        await strip('m6-lock', () => ind.setState('locked', {mode: 'command', startedUs: now()}), [0, 80, 160, 300, 500]);
        this._stopFeeder();
        await strip('m7-error', () => ind.setState('error', {message: 'Azure is busy'}), [0, 60, 120, 200, 300, 4100, 4250, 4400, 4700]);
        await sleep(400);
        ind.setState('idle');
        await sleep(500);
    }

    // -------------------------------------------------------------- menu ----
    async _menuShot(name) {
        const ind = this._ind;
        ind.menu.open(0);
        await sleep(350);
        const [mx, my] = ind.menu.box.get_transformed_position();
        const [mw, mh] = ind.menu.box.get_transformed_size();
        const rect = [0, 0, Math.ceil(mx + mw + 40), Math.ceil(my + mh + 44)];
        const p = await this._shoot(name, rect);
        return {path: p, menu: {x: mx, y: my, w: mw, h: mh}};
    }

    async _stepMenu() {
        const ind = this._ind;
        const R = this._results;
        ind.setState('idle');
        this._move(Math.round(this._mon.width / 2), Math.round(this._mon.height / 2));
        await sleep(500);
        const m1 = await this._menuShot('menu-00-ready');
        const [cx] = this._centreOf(ind);
        R.menu = {
            ready: m1.menu,
            capsuleLeft: ind.get_transformed_position()[0] + 2 + 3,
            capsuleCentre: cx,
            rowHeights: ind.menu._getMenuItems().filter(i => i.visible).map(i => [i.constructor.name, i.get_height()]),
        };
        // hover the first transcript row with the real (virtual) pointer
        const row0 = ind._recentRows[0];
        const [rx, ry] = this._centreOf(row0);
        this._move(rx, ry);
        await sleep(250);
        await this._shoot('menu-01-hover', [0, 0, Math.ceil(m1.menu.x + m1.menu.w + 40), Math.ceil(m1.menu.y + m1.menu.h + 44)]);
        R.menu.hoverBg = rgba(row0.get_theme_node().get_background_color());
        R.menu.hoverPseudo = row0.get_style_pseudo_class();
        // keyboard focus on a segment
        this._move(Math.round(this._mon.width / 2), Math.round(this._mon.height / 2));
        await sleep(150);
        const segBtn = ind._holdSeg._buttons[1][1];
        segBtn.grab_key_focus();
        await sleep(200);
        R.menu.segmentFocus = {hasKeyFocus: segBtn.has_key_focus(), pseudo: segBtn.get_style_pseudo_class(),
            stageFocus: global.stage.get_key_focus()?.constructor?.name ?? null,
            border: (() => { try { const c = segBtn.get_theme_node().get_border_color(St.Side.TOP); return rgba(c); } catch (e) { return `${e}`; } })(),
            shadow: (() => { try { return !!segBtn.get_theme_node().get_box_shadow(); } catch (e) { return `${e}`; } })()};
        await this._shoot('menu-02-segment-focus', [0, 0, Math.ceil(m1.menu.x + m1.menu.w + 40), Math.ceil(m1.menu.y + m1.menu.h + 44)]);
        ind.menu.close(0);
        await sleep(250);

        // problems: remap missing + sign-in expired, while listening (header mirrors the state)
        ind.setRemapInstalled(false);
        ind.setStatus({...ind._status, auth: 'expired', auth_message: 'Run az login, then try again', ready: false});
        await sleep(100);
        const m2 = await this._menuShot('menu-03-alerts');
        R.menu.alerts = m2.menu;
        ind.menu.close(0);
        ind.setRemapInstalled(true);
        ind.setStatus({...ind._status, auth: 'ok', auth_message: '', ready: true});

        this._startFeeder(t => speechLevel(t + 1.2));
        ind.setState('listening', {mode: 'command'});
        ind.setPartial('make this more formal and keep it short');
        await sleep(500);
        await this._menuShot('menu-04-listening-command');
        ind.menu.close(0);
        this._stopFeeder();
        ind.setState('idle');

        // offline, empty history, paused
        ind.setHistory([]);
        ind.setState('offline');
        await sleep(500);
        await this._menuShot('menu-05-offline-empty');
        ind.menu.close(0);
        ind.setState('idle');
        this._settings.set_boolean('paused', true);
        await sleep(400);
        await this._menuShot('menu-06-paused');
        ind.menu.close(0);
        this._settings.set_boolean('paused', false);
        const nowS = Date.now() / 1000;
        ind.setHistory([
            {ts: nowS - 40, mode: 'dictate', text: "Let's move the stand-up to 10:30 tomorrow and share the deck before.", total_ms: 812},
            {ts: nowS - 9 * 60, mode: 'command', text: 'Thanks for the quick turnaround — I reviewed the draft and it looks great.', total_ms: 1240},
        ]);
        await sleep(300);

        // accuracy mode on: switch right under AI polish, Models shows the accurate model
        this._settings.set_boolean('accuracy-mode', true);
        await sleep(200);
        await this._menuShot('menu-07-accuracy');
        ind.menu.close(0);
        this._settings.set_boolean('accuracy-mode', false);
        // a failure seen later: the menu still says what went wrong (UX-3)
        ind.setState('error', {message: 'Microphone unavailable'});
        await sleep(4400);
        await this._shoot('35-idle-error-badge');
        await this._menuShot('menu-08-last-error');
        ind.menu.close(0);
        await sleep(200);
        // offline: Start Murmur Service row (UX-8)
        ind.setState('offline');
        await sleep(500);
        await this._menuShot('menu-09-offline-start');
        ind.menu.close(0);
        ind.setState('idle');
        await sleep(400);
        // the answer bubble under the capsule (UX-1)
        const {AnswerBubble} = await import(`file://${EXT_DIR}/answer.js`);
        const shootBubble = async (name, text, canInsert) => {
            ind.setState('answer', {mode: 'command', message: text});
            const b = new AnswerBubble({anchor: ind.anchorActor, text, canInsert, onAction: () => {}});
            await sleep(450);
            const [bx, by] = b.actor.get_transformed_position();
            const [bw, bh] = b.actor.get_transformed_size();
            await this._shoot(name, [0, 0, Math.ceil(bx + bw + 30), Math.ceil(by + bh + 30)]);
            const geom = {x: bx, y: by, w: bw, h: bh};
            b.destroy();
            await sleep(300);
            return geom;
        };
        R.menu.answerBubble = await shootBubble('menu-10-answer-bubble', '4,500 rupees', true);
        R.menu.answerBubbleLong = await shootBubble('menu-11-answer-bubble-long',
            'The error means pip could not find a wheel of torch==2.9.0 for Python 3.14: that version only ships ' +
            'wheels up to Python 3.13. Use a Python 3.13 virtual environment, or install the nightly build that ' +
            'supports 3.14. The rest of the requirements resolved fine, so only this one package blocks the install. ' +
            'After switching, run pip install -r requirements.txt again; the cached downloads make it quick.', false);
        ind.setState('idle');
        await sleep(300);
    }

    // --------------------------------------------------------------- api ----
    async _stepApi() {
        const ind = this._ind;
        const C = this._results.checks;
        const S = this._settings;
        // history-activated via a real click on the first row
        const got = [];
        const hid = ind.connect('history-activated', (_i, text) => got.push(text));
        ind.menu.open(0);
        await sleep(300);
        const [rx, ry] = this._centreOf(ind._recentRows[0]);
        this._click(rx, ry);
        await sleep(300);
        C.historyActivated = {texts: got, menuClosedAfterClick: !ind.menu.isOpen,
            ok: got.length === 1 && got[0].startsWith("Let's move the stand-up")};
        ind.disconnect(hid);

        // segmented controls (real clicks) -> GSettings
        ind.menu.open(0);
        await sleep(300);
        const seg = ind._polishSeg._buttons;
        const before = S.get_string('polish-mode');
        const [ax, ay] = this._centreOf(seg[1][1]);
        this._click(ax, ay);
        await sleep(200);
        const afterAlways = S.get_string('polish-mode');
        const [ox, oy] = this._centreOf(seg[2][1]);
        this._click(ox, oy);
        await sleep(200);
        const afterOff = S.get_string('polish-mode');
        C.polishSegment = {before, afterAlways, afterOff, menuStillOpen: ind.menu.isOpen,
            checkedOff: seg[2][1].checked && !seg[0][1].checked,
            ok: before === 'smart' && afterAlways === 'always' && afterOff === 'off'};
        const hold = ind._holdSeg._buttons;
        const [hx, hy] = this._centreOf(hold[0][1]);
        this._click(hx, hy);
        await sleep(200);
        C.holdSegment = {value: S.get_int('hold-threshold-ms'), ok: S.get_int('hold-threshold-ms') === 600};
        // external change -> UI follows
        S.set_string('polish-mode', 'smart');
        S.set_int('hold-threshold-ms', 1200);
        await sleep(100);
        C.settingsToUi = {smartChecked: seg[0][1].checked, hold1200Checked: hold[3][1].checked,
            ok: seg[0][1].checked && hold[3][1].checked && !hold[0][1].checked};
        S.set_int('hold-threshold-ms', 1000);
        // switches (real click on Sounds; it closes the menu like any GNOME switch item)
        const [sx, sy] = this._centreOf(ind._soundsItem);
        this._click(sx, sy);
        await sleep(250);
        C.soundsSwitch = {value: S.get_boolean('sounds'), ok: S.get_boolean('sounds') === false};
        S.set_boolean('sounds', true);
        await sleep(50);
        C.soundsSync = {itemState: ind._soundsItem.state, ok: ind._soundsItem.state === true};
        S.set_boolean('paused', true);
        await sleep(50);
        C.pausedSync = {itemState: ind._pauseItem.state, ok: ind._pauseItem.state === true && ind.accessible_name === 'Murmur, paused'};
        S.set_boolean('paused', false);
        ind.menu.close(0);
        await sleep(200);

        // keyboard: Down walks every focusable row/segment; Left/Right stay inside a segmented
        // control (PanelMenu.Button would otherwise jump to the neighbouring panel menu)
        {
            const kbd = this._seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
            const key = async sym => {
                const t = now();
                kbd.notify_keyval(t, sym, Clutter.KeyState.PRESSED);
                kbd.notify_keyval(t + 20000, sym, Clutter.KeyState.RELEASED);
                await sleep(60);
            };
            const describe = a => {
                if (!a)
                    return null;
                if (a.label_actor?.text)
                    return a.label_actor.text.slice(0, 24);
                if (a.label)
                    return `[${a.label}]`;
                return a.constructor.name;
            };
            ind.menu.open(0);
            await sleep(250);
            ind.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
            await sleep(80);
            const walk = [describe(global.stage.get_key_focus())];
            for (let i = 0; i < 16; i++) {
                await key(Clutter.KEY_Down);
                walk.push(describe(global.stage.get_key_focus()));
            }
            // Left/Right inside the hold-time segments
            ind._holdSeg._buttons[1][1].grab_key_focus();
            await sleep(60);
            await key(Clutter.KEY_Right);
            const afterRight = describe(global.stage.get_key_focus());
            await key(Clutter.KEY_Left);
            await key(Clutter.KEY_Left);
            const afterLeft = describe(global.stage.get_key_focus());
            const stillOpen = ind.menu.isOpen;
            // Enter on a focused segment picks it
            await key(Clutter.KEY_Return);
            const picked = S.get_int('hold-threshold-ms');
            ind.menu.close(0);
            kbd.run_dispose?.();
            const reached = new Set(walk);
            C.keyboard = {walk, afterRight, afterLeft, stillOpen, picked,
                ok: afterRight === '[1 s]' && afterLeft === '[0.6 s]' && stillOpen && picked === 600 &&
                    reached.has('[Smart]') && [...reached].some(n => n?.startsWith?.('Copy Diagnostics'))};
            S.set_int('hold-threshold-ms', 1000);
            await sleep(200);
        }

        // robustness: bad input never throws
        const bad = [];
        for (const fn of [
            () => ind.setState('bogus'),
            () => ind.setState('listening'),
            () => ind.setLevel(NaN, undefined),
            () => ind.setLevel('x', null),
            () => ind.setState('idle', null),
            () => ind.setHistory(null),
            () => ind.setHistory([{ts: 'yesterday?', mode: 'zzz', text: null}, {}]),
            () => ind.setStatus(null),
            () => ind.setStatus({last_total_ms: 'abc'}),
            () => ind.setPartial(undefined),
            () => ind.setRemapInstalled(undefined),
            () => ind.setState('armed', {progress: 'abc', mode: 'weird'}),
        ]) {
            try {
                fn();
            } catch (e) {
                bad.push(`${e}`);
            }
        }
        C.badInputThrows = {errors: bad, ok: bad.length === 0};
        ind.setRemapInstalled(true);
        ind.setStatus({ready: true, auth: 'ok', mic: 'Webcam C270 Mono', stt_model: 'MAI-Transcribe-2-Streaming', llm_model: 'gpt-5.6-luna', last_total_ms: 812});
        ind.setState('idle');
        await sleep(400);

        // auto-return timings
        const t0 = now();
        ind.setState('success', {});
        let tIdle = null;
        while ((now() - t0) / 1000 < 2500) {
            await sleep(20);
            if (ind._state === 'idle') {
                tIdle = Math.round((now() - t0) / 1000);
                break;
            }
        }
        C.successAutoReturnMs = {ms: tIdle, ok: tIdle !== null && tIdle >= 1000 && tIdle <= 1200};
        await sleep(700);
        const timelineStopped = !ind._timeline?.is_playing();
        C.timelineStopsAtRest = {stopped: timelineStopped, ok: timelineStopped};

        ind.setState('offline');
        await sleep(100);
        ind.setState('error', {message: 'Murmur daemon offline'});
        const t1 = now();
        let back = null;
        while ((now() - t1) / 1000 < 5500) {
            await sleep(50);
            if (ind._state !== 'error') {
                back = {state: ind._state, ms: Math.round((now() - t1) / 1000)};
                break;
            }
        }
        C.errorReturnsToOffline = {...back, ok: back?.state === 'offline' && back.ms >= 3950 && back.ms <= 4300};
        ind.setState('idle');
        ind.setState('error', {message: 'x'});
        // E2E-2: an explicit base state no longer cuts a result short: wait for its return
        // (4 s) and the badge's entrance (300 ms delay + spring)
        await sleep(4900);
        const badgeShown = ind._badge.value > 0.5;
        ind.menu.open(0);
        await sleep(300);
        ind.menu.close(0);
        await sleep(300);
        C.badgeClearsOnMenuOpen = {shown: badgeShown, after: ind._badge.value, ok: badgeShown && ind._badge.value < 0.01};

        // reduce motion: springs jump, waveform still live, <= 30 fps
        const stS = St.Settings.get();
        const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        const animBefore = iface.get_boolean('enable-animations');
        iface.set_boolean('enable-animations', false);
        await sleep(200);
        ind.setState('listening', {mode: 'dictate'});
        const wAfter = ind._w.value;
        this._startFeeder(t => speechLevel(t));
        const f0 = ind.frameCount ?? 0;
        const tt = now();
        await sleep(1000);
        const fps = ((ind.frameCount ?? 0) - f0) / ((now() - tt) / 1e6);
        this._stopFeeder();
        C.reduceMotion = {enableAnimations: stS.enable_animations, widthJumped: wAfter, fps: Math.round(fps),
            ok: !stS.enable_animations && wAfter === 42 && fps <= 32 && fps >= 20};
        ind.setState('idle');
        iface.set_boolean('enable-animations', animBefore);
        await sleep(400);

        // accessible names
        const names = {};
        for (const [st, o] of [['idle', {}], ['listening', {mode: 'command'}], ['locked', {mode: 'dictate', startedUs: now()}],
            ['processing', {mode: 'dictate'}], ['success', {}], ['error', {message: 'Can’t reach Azure'}], ['offline', {}]]) {
            ind.setState(st, o);
            names[st] = ind.accessible_name;
        }
        C.accessibleNames = {names, ok: Object.values(names).every(n => n.startsWith('Murmur'))};
        ind.setState('idle');
        await sleep(300);

        // diagnostics text: no transcript text in it
        const diag = ind._diagnostics();
        C.diagnostics = {text: diag, ok: !diag.includes('stand-up') && diag.includes('Murmur diagnostics')};

        // ---- review fixes
        await this._stepApiFixes(C);

        // destroy -> unmounted, no sources left, then mount again
        const sourcesBefore = ind._sources.size;
        ind.setState('processing', {mode: 'dictate'});
        await sleep(50);
        ind.destroy();
        await sleep(100);
        C.destroy = {statusAreaGone: !Main.panel.statusArea.murmur, sourcesLeft: ind._sources.size,
            sourcesBefore, timelinePlaying: !!ind._timeline?.is_playing?.(),
            ok: !Main.panel.statusArea.murmur && ind._sources.size === 0};
        this._mount();
        await sleep(300);
        C.remount = {ok: Main.panel.statusArea.murmur === this._ind};
        // destroyed from C (parent container torn down): cleanup must still run
        {
            const ind2 = this._ind;
            ind2.setState('success', {});      // leaves a pending auto-return timeout
            await sleep(50);
            const pending = ind2._sources.size;
            ind2.container.destroy();
            await sleep(1300);                  // past the success hold: the timeout must not fire
            C.destroyFromParent = {pendingBefore: pending, destroyed: ind2._destroyed,
                sourcesLeft: ind2._sources.size, statusAreaGone: !Main.panel.statusArea.murmur,
                ok: pending > 0 && ind2._destroyed && ind2._sources.size === 0 && !Main.panel.statusArea.murmur};
            this._mount();
            await sleep(300);
        }
    }

    async _stepApiFixes(C) {
        const ind = this._ind;
        const S = this._settings;
        const waitState = async (pred, ms) => {
            const t0 = now();
            while ((now() - t0) / 1000 < ms) {
                if (pred())
                    return true;
                await sleep(25);
            }
            return pred();
        };
        // start from a clean rest (earlier steps may have left a result on screen)
        await waitState(() => !['success', 'copied', 'empty', 'error', 'answer', 'hint'].includes(ind._state), 4600);
        ind.setState('idle');
        ind.setRemapInstalled(true);
        ind.setStatus({ready: true, auth: 'ok', mic: 'Webcam C270 Mono', stt_model: 'MAI-Transcribe-2-Streaming', llm_model: 'gpt-5.6-luna'});
        await sleep(300);

        // UX-3: the failure stays readable after the 4 s triangle: idle status + a11y + menu
        ind.setState('error', {message: 'Microphone unavailable'});
        await waitState(() => ind._state === 'idle', 4600);
        await sleep(700); // the badge pops in 300 ms after the return
        const a11yIdle = ind.accessible_name;
        const badgeIdle = ind._badge.value > 0.5;
        ind.menu.open(0);
        await sleep(250);
        const statusOpen = ind._statusLabel.text;
        const warnOpen = ind._statusLabel.has_style_class_name('murmur-status-warn');
        const detailOpen = ind._detailLabel.text;
        const a11yOpen = ind.accessible_name;
        ind.menu.close(0);
        await sleep(250);
        const statusAfter = ind._statusLine()[0];
        C.lastErrorInMenu = {a11yIdle, badgeIdle, statusOpen, warnOpen, detailOpen, a11yOpen, statusAfter,
            ok: badgeIdle && /Last error: Microphone unavailable/.test(a11yIdle) && statusOpen === 'Microphone unavailable' &&
                warnOpen && /Last dictation/.test(detailOpen) && !/Unread/.test(a11yOpen) && /^Ready/.test(statusAfter) &&
                ind._badge.value < 0.5};

        // UX-13: a deliberate refusal flashes without an unread badge
        ind.setState('error', {message: 'Secure field', badge: false});
        const refusalBadge = ind._badgeOn;
        await waitState(() => ind._state === 'idle', 4600);
        C.refusalNoBadge = {badgeOn: refusalBadge, badge: ind._badge.value, status: ind._statusLine()[0],
            ok: !refusalBadge && ind._badge.value < 0.05 && /^Ready/.test(ind._statusLine()[0])};

        // E2E-2: the daemon leaves the bus right after its error: the error stays, returns offline
        ind.setState('error', {message: 'Murmur daemon stopped'});
        await sleep(100);
        ind.setState('offline');
        await sleep(900);
        const stillError = ind._state;
        await waitState(() => ind._state !== 'error', 4000);
        C.baseStateKeepsResult = {after1s: stillError, final: ind._state, online: ind._online,
            ok: stillError === 'error' && ind._state === 'offline' && ind._online === false};
        ind.setState('idle');
        ind._badgeOn = false;
        ind._lastError = null;
        ind.menu.open(0);
        ind.menu.close(0);
        await sleep(300);

        // UX-11 / UX-5: setup problems show at rest (amber dot) until fixed; not cleared by the menu
        ind.setRemapInstalled(false);
        await sleep(400);
        const remapBadge = ind._badge.value > 0.5;
        const remapName = ind.accessible_name;
        ind.menu.open(0);
        await sleep(200);
        ind.menu.close(0);
        await sleep(300);
        const afterMenu = ind._badge.value > 0.5;
        ind.setRemapInstalled(true);
        await sleep(300);
        const cleared = ind._badge.value < 0.05;
        ind.setStatus({...ind._status, auth: 'error', auth_message: 'Azure sign-in not checked yet'});
        await sleep(400);
        const authErrorEarly = ind._badge.value > 0.5;
        await sleep(3000);
        const authErrorLate = ind._badge.value > 0.5;
        ind.setStatus({...ind._status, auth: 'ok', auth_message: ''});
        await sleep(300);
        C.attentionBadge = {remapBadge, remapName, afterMenu, cleared, authErrorEarly, authErrorLate, end: ind._badge.value,
            ok: remapBadge && /one-time setup/.test(remapName) && afterMenu && cleared && !authErrorEarly && authErrorLate &&
                ind._badge.value < 0.05};

        // UX-4: need_selection is a visible hint (wider capsule with a label), ~1.8 s
        const tH = now();
        ind.setState('hint', {mode: 'command', message: 'Select the text to change first', label: 'Select text first'});
        await sleep(500);
        const hintW = ind._w.value, hintVisible = ind._hintActor.visible, hintName = ind.accessible_name;
        await waitState(() => ind._state !== 'hint', 2500);
        C.hintState = {width: hintW, visible: hintVisible, name: hintName, ms: Math.round((now() - tH) / 1000),
            ok: hintW > 70 && hintVisible && /select the text/i.test(hintName) && (now() - tH) / 1000 >= 1750};
        await sleep(300);

        // UX-1: answer state: sparkle centred on glass, a11y carries the answer, back to rest
        ind.setState('processing', {mode: 'command'});
        await sleep(300);
        const tA = now();
        ind.setState('answer', {mode: 'command', message: '4,500 rupees'});
        await sleep(600);
        const [sx] = ind._sparkleActor.get_transformed_position();
        const [cx0] = ind._capsule.get_transformed_position();
        const sparkleOffset = sx + 8 - (cx0 + 3 + ind._w.value / 2);
        const answerName = ind.accessible_name;
        await waitState(() => ind._state !== 'answer', 2500);
        C.answerState = {sparkleVisible: ind._sparkle.value, sparkleOffset, name: answerName, ms: Math.round((now() - tA) / 1000),
            ok: Math.abs(sparkleOffset) <= 1.5 && /answer: 4,500 rupees/.test(answerName) && (now() - tA) / 1000 >= 1450};
        await sleep(300);

        // UX-7: the hands-free notice replaces the timer (amber), then the timer comes back
        ind.setState('listening', {mode: 'dictate'});
        ind.setState('locked', {mode: 'dictate', startedUs: now() - 30e6});
        await sleep(300);
        ind.setState('locked', {mode: 'dictate', notice: 'Esc again to discard', noticeMs: 800});
        await sleep(200);
        const noticeText = ind._timerText, noticeStatus = ind._statusLabel.text, noticeName = ind.accessible_name;
        await sleep(900);
        C.lockedNotice = {noticeText, noticeStatus, noticeName, after: ind._timerText,
            ok: noticeText === 'Esc again to discard' && /Esc again/.test(noticeName) && /^0:3\d$/.test(ind._timerText)};
        ind.setState('idle');
        await sleep(300);

        // accuracy mode switch: right under AI polish, writes GSettings, Models row follows
        const items = ind.menu._getMenuItems();
        const polishRow = items.findIndex(i => i.get_children?.().some(c => c === ind._polishSeg));
        const accIdx = items.indexOf(ind._accuracyItem);
        ind._accuracyItem.toggle();
        await sleep(100);
        const on = S.get_boolean('accuracy-mode');
        const models = ind._modelRow._murmurValue.text;
        S.set_boolean('accuracy-mode', false);
        await sleep(100);
        C.accuracySwitch = {polishRow, accIdx, on, models, detail: ind._accuracyItem._murmurDetail?.text,
            switchOff: ind._accuracyItem.state, modelsOff: ind._modelRow._murmurValue.text,
            ok: accIdx === polishRow + 1 && on && models.includes(ind._status.llm_accurate_model || ind._status.llm_model) && !ind._accuracyItem.state &&
                ind._accuracyItem._murmurDetail?.text === 'Allow extra time for cleanup' && /gpt-5\.6-luna/.test(ind._modelRow._murmurValue.text)};

        // UX-8: offline menu offers Start Murmur Service; activating it emits 'start-service'
        let started = 0;
        const sid = ind.connect('start-service', () => started++);
        const hiddenOnline = !ind._startItem.visible;
        ind.setState('offline');
        await sleep(100);
        const shownOffline = ind._startItem.visible;
        ind._startItem.activate(null);
        await sleep(100);
        ind.disconnect(sid);
        ind.setState('idle');
        await sleep(100);
        C.startServiceRow = {hiddenOnline, shownOffline, started, hiddenAgain: !ind._startItem.visible,
            ok: hiddenOnline && shownOffline && started === 1 && !ind._startItem.visible};
    }

    // -------------------------------------------------------------- perf ----
    async _stepPerf() {
        const ind = this._ind;
        const R = this._results;
        ind.setState('idle');
        await sleep(800);
        const hz = global.stage.peek_stage_views()[0]?.get_refresh_rate() ?? 60;
        let paints = 0;
        const pid = global.stage.connect('after-paint', () => paints++);
        // instrument the frame handler (instance property wrap, no change to indicator.js)
        const frameUs = [];
        let ticks = 0;
        const orig = ind._onFrame.bind(ind);
        let inHandler = false, repaintsInHandler = 0;
        ind._onFrame = force => {
            ticks++;
            const t0 = now();
            const before = ind.frameCount ?? 0;
            inHandler = true;
            orig(force);
            inHandler = false;
            if ((ind.frameCount ?? 0) !== before)
                frameUs.push(now() - t0);
        };
        const repaints = {};
        const rid = [];
        for (const [name, a] of [['glow', ind._glowArea], ['tint', ind._tintArea], ['rim', ind._rimArea], ['shimmer', ind._shimmerArea]]) {
            repaints[name] = 0;
            rid.push([a, a.connect('repaint', () => {
                repaints[name]++;
                if (inHandler)
                    repaintsInHandler++;
            })]);
        }
        // which actor properties actually change (each change queues a redraw)
        const propSets = {};
        const nid = [];
        const watch = (actor, tag, props) => {
            for (const prop of props) {
                const k = `${tag}.${prop}`;
                propSets[k] = 0;
                nid.push([actor, actor.connect(`notify::${prop}`, () => propSets[k]++)]);
            }
        };
        ind._barActors.forEach((b, i) => watch(b, `bar${i}`, ['scale-y', 'translation-x', 'translation-y', 'opacity']));
        watch(ind._glowArea, 'glow', ['opacity']);
        watch(ind._sparkleActor, 'sparkle', ['translation-x', 'scale-x', 'opacity']);
        // stage paint duration per frame (main thread): before-paint -> after-paint
        const paintUs = [];
        let paintT0 = 0;
        const sid = [];
        try {
            sid.push(global.stage.connect('before-paint', () => {
                paintT0 = now();
            }));
            sid.push(global.stage.connect('after-paint', () => {
                if (paintT0)
                    paintUs.push(now() - paintT0);
                paintT0 = 0;
            }));
        } catch (e) {
            this._results.errors.push(`paint timing: ${e}`);
        }
        const phase = async (label, enter, seconds, feed) => {
            if (feed)
                this._startFeeder(feed);          // levels flow from the start, as from Arm/Begin
            await enter();
            await sleep(500);                     // skip the entry transition
            frameUs.length = 0;
            paintUs.length = 0;
            repaintsInHandler = 0;
            for (const k in propSets)
                propSets[k] = 0;
            ticks = 0;
            paints = 0;
            for (const k in repaints)
                repaints[k] = 0;
            const f0 = ind.frameCount ?? 0;
            const c0 = cpuSample();
            await sleep(seconds * 1000);
            const c1 = cpuSample();
            const frames = (ind.frameCount ?? 0) - f0;
            this._stopFeeder();
            return {
                label, seconds, refresh_hz: hz,
                timeline_ticks_per_s: Math.round(ticks / seconds),
                applied_frames_per_s: Math.round(frames / seconds * 10) / 10,
                stage_paints_per_s: Math.round(paints / seconds * 10) / 10,
                frame_handler_us: stats(frameUs),
                stage_paint_us: stats(paintUs),
                repaints_inside_handler: repaintsInHandler,
                property_changes_per_s: Object.fromEntries(Object.entries(propSets)
                    .filter(([, v]) => v > 0).map(([k, v]) => [k, Math.round(v / seconds * 10) / 10])),
                layer_repaints_per_s: Object.fromEntries(Object.entries(repaints).map(([k, v]) => [k, Math.round(v / seconds * 10) / 10])),
                cpu: cpuDelta(c0, c1),
            };
        };
        const out = [];
        out.push(await phase('idle (timeline stopped)', async () => ind.setState('idle'), PERF_S, null));
        // baseline: the cheapest possible 60 fps panel animation (one 2x12 St.Widget, scale_y only,
        // same 60 fps cap) = Clutter/Mutter's inherent per-frame cost of animating anything in the panel
        {
            const probe = new St.Widget({style: 'background-color: white;', width: 2, height: 12,
                y_align: Clutter.ActorAlign.CENTER});
            probe.set_pivot_point(0.5, 0.5);
            Main.panel._rightBox.insert_child_at_index(probe, 0);
            const tl = Clutter.Timeline.new_for_actor(probe, 1000);
            tl.set_repeat_count(-1);
            let last = 0, n = 0;
            tl.connect('new-frame', () => {
                const t = now();
                if (t - last < 14500)
                    return;
                last = t;
                n++;
                probe.scale_y = 0.3 + 0.7 * Math.abs(Math.sin(t / 2e5));
            });
            const base = await phase('BASELINE: one St.Widget scale_y at 60 fps (no Murmur work)', async () => tl.start(), PERF_S, null);
            base.applied_frames_per_s = Math.round(n / (PERF_S + 0.5));
            tl.stop();
            probe.destroy();
            out.push(base);
        }
        out.push(await phase('listening dictation, 60 Hz levels', async () => ind.setState('listening', {mode: 'dictate'}), PERF_S, t => speechLevel(t)));
        out.push(await phase('listening dictation, silent pause (noise floor only)', async () => {
            ind.setState('idle');
            ind.setState('listening', {mode: 'dictate'});
        }, PERF_S, () => [0.12, 0.2]));
        out.push(await phase('listening command (iris drift), 60 Hz levels', async () => {
            ind.setState('idle');
            ind.setState('listening', {mode: 'command'});
        }, PERF_S, t => speechLevel(t)));
        out.push(await phase('hands-free dictation, 60 Hz levels', async () => {
            ind.setState('idle');
            ind.setState('listening', {mode: 'dictate'});
            ind.setState('locked', {mode: 'dictate', startedUs: now()});
        }, PERF_S, t => speechLevel(t)));
        out.push(await phase('processing (shimmer)', async () => ind.setState('processing', {mode: 'dictate'}), Math.min(3, PERF_S), null));
        out.push(await phase('idle again', async () => ind.setState('idle'), Math.min(3, PERF_S), null));
        global.stage.disconnect(pid);
        for (const id of sid)
            global.stage.disconnect(id);
        for (const [a, id] of nid)
            a.disconnect(id);
        for (const [a, id] of rid)
            a.disconnect(id);
        ind._onFrame = orig;
        R.perf = out;
    }
}
