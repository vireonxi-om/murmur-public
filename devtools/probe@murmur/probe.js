// Murmur probe runner: decisive experiments inside an isolated headless GNOME Shell 50.
// Results: $MURMUR_TEST_OUT/probe.jsonl (one record per step), probe-summary.json, DONE.
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

import {
    nowUs, sleep, waitFor, appendLine, writeJson, summarize, clipboardGetText,
    cpuSample, cpuDelta, ClientChannel,
} from './util.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot');
Gio._promisify(Shell.Screenshot.prototype, 'screenshot_area');

const BTN = {PRESS: Clutter.EventType.BUTTON_PRESS, RELEASE: Clutter.EventType.BUTTON_RELEASE};
const EVENT_NAMES = Object.fromEntries(Object.entries(Clutter.EventType).map(([k, v]) => [v, k]));
const PRESSED = Clutter.ButtonState.PRESSED;
const RELEASED = Clutter.ButtonState.RELEASED;
const KEY_P = Clutter.KeyState.PRESSED;
const KEY_R = Clutter.KeyState.RELEASED;
// evdev keycodes (linux/input-event-codes.h)
const EV_KEY_LEFTCTRL = 29;
const EV_KEY_C = 46;
const EV_KEY_V = 47;

export const PASTE_TEXT = 'murmur paste test ✓ — ünïcødé';
const CLIENT_TITLE = 'Murmur Test Client';
const DEFAULT_PLAN = 'info,indicator,client,filter,filterui,reinject,accel,paste,pastesrc,restore,copy,primary,screenshot,perf';

/**
 * CLIPBOARD owner implemented in JS that would record when the target app reads the payload.
 * Registered lazily: GJS 1.88 rejects it ("VFunc read_async accepts another callback as a
 * parameter. This is not supported"), which would otherwise break module loading.
 */
let _TrackingSource = null;
function getTrackingSource() {
    if (_TrackingSource)
        return _TrackingSource;
    _TrackingSource = GObject.registerClass(
    class MurmurTrackingSource extends Meta.SelectionSource {
        _init(text, onRead = null) {
            super._init();
            this._bytes = new GLib.Bytes(new TextEncoder().encode(text));
            this._onRead = onRead;
            this.reads = [];
            this.restoredAt = 0;
        }

        vfunc_get_mimetypes() {
            return ['text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING', 'STRING', 'TEXT'];
        }

        vfunc_read_async(mimetype, cancellable, callback) {
            this.reads.push({mimetype, t_us: nowUs()});
            const task = Gio.Task.new(this, cancellable, callback);
            task.return_boolean(true);
            if (this.reads.length === 1)
                this._onRead?.();
        }

        vfunc_read_finish(_result) {
            return Gio.MemoryInputStream.new_from_bytes(this._bytes);
        }
    });
    return _TrackingSource;
}

function devInfo(dev) {
    if (!dev)
        return null;
    return {
        name: dev.get_device_name(),
        node: dev.get_device_node(),
        type: dev.get_device_type(),
        vendor: dev.get_vendor_id(),
        product: dev.get_product_id(),
    };
}

function rectObj(r) {
    return {x: r.x, y: r.y, width: r.width, height: r.height};
}

export class ProbeRunner {
    constructor(extension, indicator) {
        this._ext = extension;
        this._indicator = indicator;
        this._out = GLib.getenv('MURMUR_TEST_OUT');
        this._plan = (GLib.getenv('MURMUR_PROBE_PLAN') || DEFAULT_PLAN).split(',').map(s => s.trim()).filter(Boolean);
        this._client = new ClientChannel(this._out);
        this._summary = {plan: this._plan, steps: {}};
        this._filterId = 0;
        this._filterMode = 'observe';
        this._filterLog = [];
        this._learn = null;
        this._learned = {};
        this._pressAt = {};
        this._filterCounts = null;
        this._destroyed = false;

        // Virtual devices are created at enable() time so the Wayland seat advertises
        // pointer + keyboard capabilities before any client connects.
        const seat = Clutter.get_default_backend().get_default_seat();
        this._seat = seat;
        this._ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._ptr2 = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }

    // ------------------------------------------------------------------ bookkeeping
    _rec(step, data) {
        const rec = {step, t_us: nowUs(), ...data};
        appendLine(`${this._out}/probe.jsonl`, rec);
        this._summary.steps[step] = data;
        return rec;
    }

    async run() {
        const t0 = nowUs();
        try {
            if (Main.layoutManager._startingUp) {
                await new Promise(resolve => {
                    const id = Main.layoutManager.connect('startup-complete', () => {
                        Main.layoutManager.disconnect(id);
                        resolve();
                    });
                });
            }
            // The headless pointer starts at (0,0) = the hot corner. A virtual absolute motion
            // from there gets caught by the hot-corner barrier (x clamped to 0) and opens the
            // overview, which then steals focus. Warp it away first (warps bypass barriers).
            this._summary.initial_pointer = global.get_pointer().slice(0, 2);
            this._moveTo(800, 450);
            if (Main.overview.visible)
                Main.overview.hide();
            await sleep(200);
            GLib.file_set_contents(`${this._out}/probe-ready`, `${nowUs()}\n`);

            for (const step of this._plan) {
                if (this._destroyed)
                    break;
                const fn = this[`_step_${step}`];
                if (!fn) {
                    this._rec(step, {verdict: 'FAILED', error: 'unknown step'});
                    continue;
                }
                const s0 = nowUs();
                try {
                    // eslint-disable-next-line no-await-in-loop
                    const res = await fn.call(this);
                    this._rec(step, {...res, step_ms: Math.round((nowUs() - s0) / 1000)});
                } catch (e) {
                    this._rec(step, {verdict: 'FAILED', error: `${e}`, stack: `${e?.stack ?? ''}`});
                }
            }
        } finally {
            this._summary.total_ms = Math.round((nowUs() - t0) / 1000);
            this._summary.verdicts = Object.fromEntries(
                Object.entries(this._summary.steps).map(([k, v]) => [k, v?.verdict ?? 'n/a']));
            writeJson(`${this._out}/probe-summary.json`, this._summary);
            if (GLib.getenv('MURMUR_PROBE_KEEP_RUNNING') !== '1')
                GLib.file_set_contents(`${this._out}/DONE`, 'probe\n');
        }
    }

    destroy() {
        this._destroyed = true;
        this._removeFilter();
        this._ptr = this._ptr2 = this._kbd = null;
    }

    // ------------------------------------------------------------------ input helpers
    _installFilter() {
        if (this._filterId)
            return;
        this._filterId = Clutter.Event.add_filter(global.stage, (event, actor) => this._filter(event, actor));
    }

    _removeFilter() {
        if (this._filterId) {
            Clutter.Event.remove_filter(this._filterId);
            this._filterId = 0;
        }
    }

    _filter(event, actor) {
        const type = event.type();
        if (this._learn && type === Clutter.EventType.MOTION) {
            this._learned[this._learn] = event.get_source_device();
            return Clutter.EVENT_PROPAGATE;
        }
        if (this._filterCounts)
            this._filterCounts[type] = (this._filterCounts[type] ?? 0) + 1;
        if (type !== BTN.PRESS && type !== BTN.RELEASE)
            return Clutter.EVENT_PROPAGATE;

        const button = event.get_button();
        const src = event.get_source_device();
        const rec = {
            kind: type === BTN.PRESS ? 'press' : 'release',
            button,
            evdev_code: event.get_event_code(),
            event_time_us: event.get_time_us(),
            event_time_ms: event.get_time(),
            seen_us: nowUs(),
            flags: event.get_flags(),
            src: devInfo(src),
            src_is_ptr2: !!(this._learned.ptr2 && src === this._learned.ptr2),
            src_is_ptr1: !!(this._learned.ptr1 && src === this._learned.ptr1),
            actor: actor ? `${actor.constructor.name}${actor.name ? `#${actor.name}` : ''}` : null,
        };
        let decision = Clutter.EVENT_PROPAGATE;
        if (this._filterMode === 'stop' && (button === 8 || button === 9)) {
            decision = Clutter.EVENT_STOP;
        } else if (this._filterMode === 'reinject' && (button === 8 || button === 9)) {
            if (rec.src_is_ptr2) {
                decision = Clutter.EVENT_PROPAGATE; // our own re-injected click
            } else {
                decision = Clutter.EVENT_STOP; // "physical" side button: swallow + time it
                if (rec.kind === 'press') {
                    this._pressAt[button] = rec.seen_us;
                } else {
                    const held = rec.seen_us - (this._pressAt[button] ?? rec.seen_us);
                    rec.held_ms = held / 1000;
                    if (held < 250000) {
                        rec.action = 'reinject-click';
                        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                            const t = nowUs();
                            this._ptr2?.notify_button(t, button, PRESSED);
                            this._ptr2?.notify_button(t + 1, button, RELEASED);
                            this._filterLog.push({kind: 'reinjected', button, t_us: t});
                            return GLib.SOURCE_REMOVE;
                        });
                    } else {
                        rec.action = 'hold-detected (would start dictation)';
                    }
                }
            }
        }
        rec.decision = decision === Clutter.EVENT_STOP ? 'STOP' : 'PROPAGATE';
        this._filterLog.push(rec);
        return decision;
    }

    _moveTo(x, y, dev = this._ptr) {
        this._seat.warp_pointer(x, y);
        dev.notify_absolute_motion(nowUs(), x, y);
    }

    async _sanitize() {
        const before = {overview: Main.overview.visible, modal: Main.modalCount};
        if (Main.overview.visible) {
            Main.overview.hide();
            await waitFor(() => !Main.overview.visible && !Main.overview.animationInProgress, 2000);
        }
        Main.panel.menuManager?.activeMenu?.close();
        return before;
    }

    async _click(dev, button, holdMs) {
        const t = nowUs();
        dev.notify_button(t, button, PRESSED);
        await sleep(holdMs);
        dev.notify_button(nowUs(), button, RELEASED);
        return t;
    }

    _ctrlCombo(method, letter) {
        const t = nowUs();
        if (method === 'keyval') {
            const k = letter === 'v' ? Clutter.KEY_v : Clutter.KEY_c;
            this._kbd.notify_keyval(t, Clutter.KEY_Control_L, KEY_P);
            this._kbd.notify_keyval(t + 1, k, KEY_P);
            this._kbd.notify_keyval(t + 2, k, KEY_R);
            this._kbd.notify_keyval(t + 3, Clutter.KEY_Control_L, KEY_R);
        } else {
            const code = letter === 'v' ? EV_KEY_V : EV_KEY_C;
            this._kbd.notify_key(t, EV_KEY_LEFTCTRL, KEY_P);
            this._kbd.notify_key(t + 1, code, KEY_P);
            this._kbd.notify_key(t + 2, code, KEY_R);
            this._kbd.notify_key(t + 3, EV_KEY_LEFTCTRL, KEY_R);
        }
        return t;
    }

    _clientWindow() {
        return global.get_window_actors().map(a => a.meta_window)
            .find(w => w && (w.get_title() === CLIENT_TITLE || w.get_gtk_application_id() === 'dev.murmur.TestClient'));
    }

    async _focusClient() {
        await this._sanitize();
        const win = this._clientWindow();
        if (!win)
            throw new Error('client window not found');
        win.activate(global.get_current_time());
        await waitFor(() => global.display.get_focus_window() === win, 2000);
        await this._client.send({cmd: 'focus'});
        await sleep(50);
        return win;
    }

    async _pointerOnClient() {
        const win = await this._focusClient();
        const r = win.get_frame_rect();
        const x = r.x + Math.round(r.width / 2);
        const y = r.y + Math.round(r.height * 0.7);
        this._moveTo(x, y);
        await waitFor(() => {
            const [px, py] = global.get_pointer();
            return px === x && py === y;
        }, 1000);
        const [px, py] = global.get_pointer();
        const hit = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, px, py);
        let a = hit, inWindow = false;
        while (a) {
            if (a === win.get_compositor_private()) {
                inWindow = true;
                break;
            }
            a = a.get_parent();
        }
        return {win, target: {x, y}, pointer: {x: px, y: py}, hit_actor: hit ? hit.constructor.name : null,
            pointer_over_client_window: inWindow, frame_rect: rectObj(r)};
    }

    _shellState() {
        const [px, py, mods] = global.get_pointer();
        const hit = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, px, py);
        const chain = [];
        for (let a = hit; a && chain.length < 8; a = a.get_parent())
            chain.push(`${a.constructor.name}${a.name ? `#${a.name}` : ''}`);
        const fw = global.display.get_focus_window();
        return {
            pointer: [px, py], mods,
            hit_chain: chain,
            focus_window: fw ? fw.get_title() : null,
            overview_visible: Main.overview.visible,
            modal_count: Main.modalCount,
            action_mode: Main.actionMode,
            key_focus: global.stage.get_key_focus()?.constructor?.name ?? null,
        };
    }

    async _step_diag() {
        const log = [];
        const snap = label => log.push({label, t_ms: Math.round((nowUs() - t0) / 1000), ...this._shellState()});
        const t0 = nowUs();
        snap('start');
        const win = await this._focusClient();
        snap('after-focus');
        const r = win.get_frame_rect();
        const x = r.x + Math.round(r.width / 2), y = r.y + Math.round(r.height * 0.7);
        this._moveTo(x, y);
        for (let i = 0; i < 10; i++) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(15);
            snap(`after-abs-motion(${x},${y})+${(i + 1) * 15}ms`);
        }
        const c0 = nowUs();
        await this._click(this._ptr, 1, 30);
        await sleep(200);
        snap('after-click-button1');
        const c1 = nowUs();
        await this._click(this._ptr, 8, 30);
        await sleep(200);
        snap('after-click-button8');
        const c2 = nowUs();
        await this._click(this._ptr, 9, 30);
        await sleep(200);
        snap('after-click-button9');
        return {
            verdict: 'INFO',
            target: {x, y, frame_rect: rectObj(r)},
            log,
            client_after_b1: this._client.since(c0, e => e.ev === 'button' || e.ev === 'window_active').map(e => `${e.via ?? e.ev}:${e.kind ?? e.active}:${e.button ?? ''}`).slice(0, 8),
            client_after_b8: this._client.since(c1, e => e.ev === 'button' || e.ev === 'window_active').map(e => `${e.via ?? e.ev}:${e.kind ?? e.active}:${e.button ?? ''}`).slice(0, 8),
            client_after_b9: this._client.since(c2, e => e.ev === 'button' || e.ev === 'window_active').map(e => `${e.via ?? e.ev}:${e.kind ?? e.active}:${e.button ?? ''}`).slice(0, 8),
        };
    }

    _clientButtons(t0) {
        return this._client.since(t0, e => e.ev === 'button')
            .map(e => ({via: e.via, kind: e.kind, button: e.button, t_us: e.t_us, evtime_ms: e.evtime_ms, device: e.device?.name}));
    }

    // ------------------------------------------------------------------ steps
    // (g) environment / stylesheet / panel
    _step_info() {
        const ctx = St.ThemeContext.get_for_stage(global.stage);
        const theme = ctx.get_theme();
        const uri = f => f?.get_uri?.() ?? null;
        let headless = null;
        try {
            headless = global.backend.is_headless();
        } catch (e) {
            headless = `n/a (${e.message})`;
        }
        const nMon = global.display.get_n_monitors();
        const stSettings = St.Settings.get();
        return {
            verdict: Main.panel ? 'VERIFIED' : 'FAILED',
            shell_version: Config.PACKAGE_VERSION,
            session_mode: Main.sessionMode.currentMode,
            parent_mode: Main.sessionMode.parentMode ?? null,
            mode_stylesheet_name: Main.sessionMode.stylesheetName,
            mode_theme_resource: Main.sessionMode.themeResourceName ?? null,
            theme_stylesheet_path: Main.getThemeStylesheet()?.get_path() ?? null,
            style_variant: Main.getStyleVariant?.() ?? null,
            st_theme: {
                application_stylesheet: uri(theme?.application_stylesheet),
                theme_stylesheet: uri(theme?.theme_stylesheet),
                default_stylesheet: uri(theme?.default_stylesheet),
                custom_stylesheets: (theme?.get_custom_stylesheets?.() ?? []).map(uri),
            },
            font: ctx.get_font()?.to_string() ?? null,
            scale_factor: ctx.scale_factor,
            st_settings: {
                color_scheme: stSettings.color_scheme ?? null,
                accent_color: stSettings.accent_color ?? null,
                high_contrast: stSettings.high_contrast ?? null,
                enable_animations: stSettings.enable_animations ?? null,
                font_name: stSettings.font_name ?? null,
            },
            is_headless: headless,
            is_wayland_compositor: Meta.is_wayland_compositor?.() ?? null,
            panel_exists: !!Main.panel,
            panel_height: Main.panel?.height ?? null,
            panel_style_class: Main.panel?.get_style_class_name?.() ?? null,
            panel_boxes: Main.panel ? {
                left: Main.panel._leftBox.get_children().map(c => c.get_first_child()?.constructor?.name ?? c.constructor.name),
                center: Main.panel._centerBox.get_children().map(c => c.get_first_child()?.constructor?.name ?? c.constructor.name),
                right: Main.panel._rightBox.get_children().map(c => c.get_first_child()?.constructor?.name ?? c.constructor.name),
            } : null,
            status_area_roles: Object.keys(Main.panel?.statusArea ?? {}),
            monitors: Array.from({length: nMon}, (_, i) => ({
                geometry: rectObj(global.display.get_monitor_geometry(i)),
                scale: global.display.get_monitor_scale(i),
            })),
            stage_view_refresh_hz: global.stage.peek_stage_views().map(v => v.get_refresh_rate()),
            seat_devices: this._seat.list_devices().map(devInfo),
            env: Object.fromEntries(['MURMUR_TEST_OUT', 'XDG_SESSION_ID', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
                'GSETTINGS_BACKEND', 'XDG_CURRENT_DESKTOP', 'WAYLAND_DISPLAY', 'DISPLAY'].map(k => [k, GLib.getenv(k)])),
            overview_visible: Main.overview.visible,
            extensions: Main.extensionManager.getUuids().map(u => {
                const e = Main.extensionManager.lookup(u);
                return {uuid: u, state: e?.state, error: e?.error || undefined};
            }),
            animations_enabled: St.Settings.get().enable_animations,
        };
    }

    // indicator placement (prerequisite for screenshots/perf)
    _step_indicator() {
        const ind = this._indicator;
        const inLeft = Main.panel._leftBox.contains(ind);
        return {
            verdict: inLeft ? 'VERIFIED' : 'FAILED',
            in_left_box: inLeft,
            left_box_index: Main.panel._leftBox.get_children().indexOf(ind.get_parent()),
            allocation: (() => {
                const [x, y] = ind.get_transformed_position();
                const [w, h] = ind.get_transformed_size();
                return {x, y, w, h};
            })(),
            wave_size: ind.waveActor.get_size(),
        };
    }

    async _step_client() {
        const t0 = nowUs();
        const win = await waitFor(() => this._clientWindow(), 20000, 50);
        if (!win)
            return {verdict: 'FAILED', error: 'client window did not appear within 20 s', client_events: this._client.events().slice(0, 5)};
        const ready = await waitFor(() => this._client.events().find(e => e.ev === 'ready'), 5000);
        await this._focusClient();
        await sleep(150);
        const state = await this._client.send({cmd: 'state'});
        return {
            verdict: state?.active ? 'VERIFIED' : 'FAILED',
            window_ms: Math.round((nowUs() - t0) / 1000),
            title: win.get_title(),
            frame_rect: rectObj(win.get_frame_rect()),
            focus_is_client: global.display.get_focus_window() === win,
            client_ready: ready ?? null,
            client_state: state ?? null,
        };
    }

    // (a) Clutter.Event.add_filter vs buttons 8/9 from a virtual pointer over the GTK window
    async _step_filter() {
        const {win: _w, ...pos} = await this._pointerOnClient();
        const runs = {};
        for (const mode of ['no-filter', 'propagate', 'stop']) {
            if (mode === 'no-filter') {
                this._removeFilter();
            } else {
                this._installFilter();
                this._filterMode = mode;
            }
            this._filterLog = [];
            this._filterCounts = {};
            const stateBefore = this._shellState();
            const t0 = nowUs();
            const emitted = [];
            // a little motion over the window too, to see whether the filter gets MOTION there
            this._ptr.notify_relative_motion(nowUs(), 3, 0);
            this._ptr.notify_relative_motion(nowUs(), -3, 0);
            for (const b of [8, 9]) {
                // eslint-disable-next-line no-await-in-loop
                emitted.push({button: b, press_us: await this._click(this._ptr, b, 40)});
                // eslint-disable-next-line no-await-in-loop
                await sleep(60);
            }
            await sleep(400);
            const client = this._clientButtons(t0);
            const gesture = client.filter(e => e.via === 'gesture');
            const legacy = client.filter(e => e.via === 'legacy');
            const latencies = [];
            for (const em of emitted) {
                const c = legacy.find(e => e.button === em.button && e.kind === 'pressed');
                if (c)
                    latencies.push((c.t_us - em.press_us) / 1000);
            }
            runs[mode] = {
                filter_installed: !!this._filterId,
                filter_event_type_counts: Object.fromEntries(Object.entries(this._filterCounts)
                    .map(([k, v]) => [EVENT_NAMES[k] ?? k, v])),
                filter_saw: this._filterLog.map(r => ({kind: r.kind, button: r.button, evdev_code: r.evdev_code,
                    decision: r.decision, src: r.src, actor: r.actor})),
                client_gesture: gesture.map(e => `${e.kind}:${e.button}`),
                client_legacy: legacy.map(e => `${e.kind}:${e.button}`),
                client_device: legacy[0]?.device ?? null,
                press_to_client_ms: summarize(latencies),
                state_before: stateBefore,
            };
        }
        this._removeFilter();
        const sawAny = ['propagate', 'stop'].some(m => runs[m].filter_saw.length > 0);
        const stopBlocked = runs.stop.client_legacy.length === 0;
        const delivered = m => [8, 9].every(b => runs[m].client_legacy.includes(`pressed:${b}`) &&
            runs[m].client_legacy.includes(`released:${b}`));
        return {
            verdict: sawAny && stopBlocked ? 'VERIFIED' : 'FAILED (extension filter never sees pointer events over a Wayland window; STOP cannot suppress them)',
            filter_signature: 'Clutter.Event.add_filter(stage, (event, actor) => bool) -> id; Clutter.Event.remove_filter(id); EVENT_STOP=true, EVENT_PROPAGATE=false',
            why: 'mutter 50 events.c: its own filter (added first at display init; Clutter runs filters least-recently-added first) forwards pointer events over Wayland surfaces and returns CLUTTER_EVENT_STOP when no Clutter grab is active',
            filter_saw_any_button_over_window: sawAny,
            stop_blocked_client: stopBlocked,
            delivered_to_client: {no_filter: delivered('no-filter'), propagate: delivered('propagate'), stop: delivered('stop')},
            pointer: pos,
            runs,
        };
    }

    async _pointerOnPanel() {
        await this._sanitize();
        const panel = Main.panel;
        const [cx] = panel._centerBox.get_transformed_position();
        const [cw] = panel._centerBox.get_transformed_size();
        const [rx] = panel._rightBox.get_transformed_position();
        const x = Math.round((cx + cw + rx) / 2);
        const y = Math.round(panel.height / 2);
        this._moveTo(x, y);
        await waitFor(() => {
            const [px, py] = global.get_pointer();
            return px === x && py === y;
        }, 1000);
        await sleep(30);
        return this._shellState();
    }

    // (a') the same filter while the pointer is over shell UI (empty panel area)
    async _step_filterui() {
        const where = await this._pointerOnPanel();
        this._installFilter();
        const runs = {};
        for (const mode of ['propagate', 'stop']) {
            this._filterMode = mode;
            this._filterLog = [];
            this._filterCounts = {};
            for (const b of [8, 9]) {
                // eslint-disable-next-line no-await-in-loop
                await this._click(this._ptr, b, 40);
                // eslint-disable-next-line no-await-in-loop
                await sleep(60);
            }
            await sleep(200);
            runs[mode] = this._filterLog.map(r => `${r.kind}:${r.button}:${r.decision}@${r.actor}`);
        }
        this._removeFilter();
        const ok = ['propagate', 'stop'].every(m => [8, 9].every(b =>
            runs[m].some(s => s.startsWith(`press:${b}:`)) && runs[m].some(s => s.startsWith(`release:${b}:`))));
        return {verdict: ok ? 'VERIFIED' : 'FAILED', pointer_state: where, runs};
    }

    // (b) re-inject a quick click from a SECOND virtual pointer; filter must tell them apart.
    // Run over shell UI, the only place an extension filter sees pointer buttons (see filter).
    async _step_reinject() {
        const where = await this._pointerOnPanel();
        this._installFilter();
        // learn which ClutterInputDevice each virtual pointer produces (via a 1px motion)
        this._learned = {};
        for (const [key, dev] of [['ptr1', this._ptr], ['ptr2', this._ptr2]]) {
            this._learn = key;
            dev.notify_relative_motion(nowUs(), 1, 0);
            // eslint-disable-next-line no-await-in-loop
            await waitFor(() => this._learned[key], 1000);
            this._learn = null;
            dev.notify_relative_motion(nowUs(), -1, 0);
            // eslint-disable-next-line no-await-in-loop
            await sleep(50);
        }
        const d1 = this._learned.ptr1, d2 = this._learned.ptr2;
        const discrimination = {
            ptr1: devInfo(d1),
            ptr2: devInfo(d2),
            same_object: d1 === d2,
            same_name: d1?.get_device_name() === d2?.get_device_name(),
            seat_devices: this._seat.list_devices().map(devInfo),
        };
        this._filterMode = 'reinject';
        const fmt = r => ({kind: r.kind, button: r.button, decision: r.decision, src_is_ptr2: r.src_is_ptr2,
            action: r.action, held_ms: r.held_ms});

        // scenario 1: quick click on ptr1 (80 ms) -> swallowed, re-injected via ptr2 -> passes the filter
        this._filterLog = [];
        await this._click(this._ptr, 8, 80);
        await sleep(400);
        const quick = this._filterLog.map(fmt);

        // scenario 2: long hold on ptr1 (600 ms) -> swallowed, no re-injection
        this._filterLog = [];
        await this._click(this._ptr, 9, 600);
        await sleep(300);
        const hold = this._filterLog.map(fmt);
        this._filterMode = 'observe';
        this._removeFilter();

        const quickOk = quick.filter(r => r.kind === 'press' && r.decision === 'STOP' && !r.src_is_ptr2).length === 1 &&
            quick.filter(r => r.kind === 'reinjected').length === 1 &&
            quick.filter(r => r.src_is_ptr2 && r.decision === 'PROPAGATE').length === 2;
        const holdOk = hold.length === 2 && hold.every(r => r.decision === 'STOP') &&
            hold.some(r => (r.action ?? '').startsWith('hold'));
        return {
            verdict: quickOk && holdOk && !discrimination.same_object ? 'VERIFIED' : 'FAILED',
            how: 'compare event.get_source_device() with the ClutterInputDevice learned from a motion event of the re-injecting virtual device (JS wrapper identity); names are identical for all virtual pointers',
            pointer_state: where,
            discrimination,
            quick_click_swallowed_then_reinjected_once: quickOk,
            long_hold_swallowed_without_reinject: holdOk,
            quick,
            hold,
        };
    }

    // (a'') alternative trigger path: side buttons remapped to keys (mouse onboard profile or an
    // evdev remapper), caught by a mutter accelerator grab BEFORE Wayland delivery.
    async _step_accel() {
        const {win: _w, ...pos} = await this._pointerOnClient();
        const flags = Meta.KeyBindingFlags.TRIGGER_RELEASE | Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;
        const grabs = {};
        for (const accel of ['XF86Launch5', 'XF86Launch6']) {
            const action = global.display.grab_accelerator(accel, flags);
            grabs[accel] = action;
            if (action !== Meta.KeyBindingAction.NONE)
                Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.ALL);
        }
        const sigs = [];
        let pressAt = 0;
        const reinjectBelowUs = 250000;
        const id1 = global.display.connect('accelerator-activated', (_d, action) => {
            pressAt = nowUs();
            sigs.push({sig: 'activated', action, t_us: pressAt});
        });
        const id2 = global.display.connect('accelerator-deactivated', (_d, action) => {
            const t = nowUs();
            const held = t - pressAt;
            const rec = {sig: 'deactivated', action, t_us: t, held_ms: held / 1000};
            if (held < reinjectBelowUs) {
                rec.action_taken = 'quick tap -> re-inject Back (button 8) via virtual pointer';
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    const tt = nowUs();
                    this._ptr2.notify_button(tt, 8, PRESSED);
                    this._ptr2.notify_button(tt + 1, 8, RELEASED);
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                rec.action_taken = 'hold -> would stop dictation and transcribe';
            }
            sigs.push(rec);
        });
        const EV_KEY_F14 = 184; // -> keysym XF86Launch5 in the evdev/inet keymap
        const keyEvents = t0 => this._client.since(t0, e => e.ev === 'key_pressed' || e.ev === 'key_released')
            .map(e => `${e.ev}:${e.name}`);
        // hold 900 ms (past the 500 ms autorepeat delay)
        let t0 = nowUs();
        this._kbd.notify_key(t0, EV_KEY_F14, KEY_P);
        await sleep(900);
        this._kbd.notify_key(nowUs(), EV_KEY_F14, KEY_R);
        await sleep(250);
        const hold = {signals: sigs.filter(s => s.t_us >= t0), client_keys: keyEvents(t0),
            emit_to_activated_ms: sigs.find(s => s.t_us >= t0)?.t_us ? (sigs.find(s => s.t_us >= t0).t_us - t0) / 1000 : null};
        // quick tap 70 ms -> Back click re-injected to the window under the pointer
        t0 = nowUs();
        this._kbd.notify_key(t0, EV_KEY_F14, KEY_P);
        await sleep(70);
        this._kbd.notify_key(nowUs(), EV_KEY_F14, KEY_R);
        await sleep(300);
        const tap = {signals: sigs.filter(s => s.t_us >= t0), client_keys: keyEvents(t0),
            client_buttons: this._clientButtons(t0).filter(e => e.via === 'legacy').map(e => `${e.kind}:${e.button}`)};
        // control: same key WITHOUT a grab reaches the client
        global.display.disconnect(id1);
        global.display.disconnect(id2);
        for (const action of Object.values(grabs)) {
            if (action !== Meta.KeyBindingAction.NONE)
                global.display.ungrab_accelerator(action);
        }
        await sleep(50);
        t0 = nowUs();
        this._kbd.notify_key(t0, EV_KEY_F14, KEY_P);
        await sleep(40);
        this._kbd.notify_key(nowUs(), EV_KEY_F14, KEY_R);
        await sleep(200);
        const control = {client_keys: keyEvents(t0)};

        const holdOk = hold.signals.filter(s => s.sig === 'activated').length === 1 &&
            hold.signals.filter(s => s.sig === 'deactivated').length === 1 && hold.client_keys.length === 0;
        const tapOk = tap.client_keys.length === 0 && tap.client_buttons.join(',') === 'pressed:8,released:8';
        return {
            verdict: holdOk && tapOk ? 'VERIFIED' : 'FAILED',
            grab_flags: 'TRIGGER_RELEASE | IGNORE_AUTOREPEAT',
            grabs,
            pointer: pos,
            hold_900ms: hold,
            tap_70ms: tap,
            control_without_grab: control,
            hold_ok: holdOk,
            tap_ok: tapOk,
        };
    }

    // (c) paste: St.Clipboard CLIPBOARD + synthetic Ctrl+V (notify_keyval vs notify_key)
    async _step_paste() {
        await this._focusClient();
        const clip = St.Clipboard.get_default();
        const results = {};
        for (const method of ['keyval', 'key']) {
            const runs = [];
            for (let i = 0; i < 8; i++) {
                const text = i === 0 ? PASTE_TEXT : `${PASTE_TEXT} #${method}${i}`;
                const settleMs = i % 2 === 0 ? 30 : 0; // odd runs: emit immediately after set_text
                // eslint-disable-next-line no-await-in-loop
                await this._client.send({cmd: 'clear'});
                clip.set_text(St.ClipboardType.CLIPBOARD, text);
                if (settleMs)
                    // eslint-disable-next-line no-await-in-loop
                    await sleep(settleMs);
                const t0 = this._ctrlCombo(method, 'v');
                // eslint-disable-next-line no-await-in-loop
                const ev = await waitFor(() => this._client.since(t0, e => e.ev === 'entry_changed' && e.text.length > 0)[0], 2000);
                // eslint-disable-next-line no-await-in-loop
                await sleep(60); // let any duplicate insert show up
                const final = this._client.since(t0, e => e.ev === 'entry_changed').pop();
                runs.push({
                    settle_ms: settleMs,
                    exact: final?.text === text,
                    got: final?.text ?? null,
                    emit_to_text_ms: ev ? (ev.t_us - t0) / 1000 : null,
                });
            }
            const keys = this._client.events().filter(e => e.ev === 'key_pressed').slice(-4).map(e => e.name);
            results[method] = {
                all_exact: runs.every(r => r.exact),
                latency_ms: summarize(runs.map(r => r.emit_to_text_ms)),
                runs,
                last_client_keys: keys,
            };
        }
        return {
            verdict: results.keyval.all_exact && results.key.all_exact ? 'VERIFIED' : 'FAILED',
            text: PASTE_TEXT,
            ...results,
        };
    }

    // (c3) clipboard-preserving paste: own CLIPBOARD with a JS Meta.SelectionSource that records
    // when the target app requests the data, then restore the previous clipboard right away.
    async _step_pastesrc() {
        let TrackingSource;
        try {
            TrackingSource = getTrackingSource();
        } catch (e) {
            return {
                verdict: 'FAILED (GJS cannot implement Meta.SelectionSource in JS)',
                error: `${e}`,
                consequence: 'extension cannot learn when the target app fetched the paste payload; restore the previous clipboard after a fixed delay instead',
            };
        }
        await this._focusClient();
        const sel = global.display.get_selection();
        const clip = St.Clipboard.get_default();
        const runs = [];
        for (let i = 0; i < 6; i++) {
            const previous = `previous clipboard #${i} ✓`;
            clip.set_text(St.ClipboardType.CLIPBOARD, previous);
            // eslint-disable-next-line no-await-in-loop
            await this._client.send({cmd: 'clear'});
            const text = `${PASTE_TEXT} [src ${i}]`;
            const restoreMode = i % 2 === 0 ? 'on-read(idle)' : 'none';
            const src = new TrackingSource(text, restoreMode === 'none' ? null : () => {
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    clip.set_text(St.ClipboardType.CLIPBOARD, previous);
                    src.restoredAt = nowUs();
                    return GLib.SOURCE_REMOVE;
                });
            });
            sel.set_owner(Meta.SelectionType.SELECTION_CLIPBOARD, src);
            // eslint-disable-next-line no-await-in-loop
            await sleep(20);
            const t0 = this._ctrlCombo('keyval', 'v');
            // eslint-disable-next-line no-await-in-loop
            const ev = await waitFor(() => this._client.since(t0, e => e.ev === 'entry_changed' && e.text.length > 0)[0], 2000);
            // eslint-disable-next-line no-await-in-loop
            await sleep(80);
            // eslint-disable-next-line no-await-in-loop
            const clipAfter = await clipboardGetText(St.ClipboardType.CLIPBOARD);
            const final = this._client.since(t0, e => e.ev === 'entry_changed').pop();
            runs.push({
                restore: restoreMode,
                exact: final?.text === text,
                got: final?.text ?? null,
                reads: src.reads.map(r => ({mimetype: r.mimetype, after_emit_ms: (r.t_us - t0) / 1000})),
                emit_to_text_ms: ev ? (ev.t_us - t0) / 1000 : null,
                restored_after_emit_ms: src.restoredAt ? (src.restoredAt - t0) / 1000 : null,
                clipboard_after: clipAfter,
                clipboard_restored: restoreMode === 'none' ? null : clipAfter === previous,
            });
        }
        const ok = runs.every(r => r.exact && r.reads.length >= 1) &&
            runs.filter(r => r.restore !== 'none').every(r => r.clipboard_restored);
        return {
            verdict: ok ? 'VERIFIED' : 'FAILED',
            emit_to_read_request_ms: summarize(runs.map(r => r.reads[0]?.after_emit_ms)),
            emit_to_text_ms: summarize(runs.map(r => r.emit_to_text_ms)),
            runs,
        };
    }

    // (c4) clipboard restore race: restore the previous CLIPBOARD D ms after emitting Ctrl+V
    async _step_restore() {
        await this._focusClient();
        const clip = St.Clipboard.get_default();
        const runs = [];
        for (const d of [0, 2, 5, 10, 25, 50, 150]) {
            for (let rep = 0; rep < 3; rep++) {
                const previous = `previous-${d}-${rep}`;
                // eslint-disable-next-line no-await-in-loop
                await this._client.send({cmd: 'clear'});
                const text = `${PASTE_TEXT} [restore@${d}ms #${rep}]`;
                clip.set_text(St.ClipboardType.CLIPBOARD, text);
                // eslint-disable-next-line no-await-in-loop
                await sleep(20);
                const t0 = this._ctrlCombo('keyval', 'v');
                if (d === 0)
                    clip.set_text(St.ClipboardType.CLIPBOARD, previous);
                else
                    // eslint-disable-next-line no-await-in-loop
                    await sleep(d), clip.set_text(St.ClipboardType.CLIPBOARD, previous);
                // eslint-disable-next-line no-await-in-loop
                await waitFor(() => this._client.since(t0, e => e.ev === 'entry_changed' && e.text.length > 0)[0], 1000);
                // eslint-disable-next-line no-await-in-loop
                await sleep(60);
                const got = this._client.since(t0, e => e.ev === 'entry_changed').pop()?.text ?? null;
                runs.push({restore_after_ms: d, outcome: got === text ? 'new' : got === previous ? 'OLD' : `other:${got}`});
            }
        }
        const by = {};
        for (const r of runs)
            (by[r.restore_after_ms] ??= []).push(r.outcome);
        const safe = Object.entries(by).filter(([, v]) => v.every(o => o === 'new')).map(([k]) => Number(k));
        return {
            verdict: 'VERIFIED (measured)',
            outcomes_by_restore_delay_ms: by,
            smallest_safe_delay_ms_for_gtk4: safe.length ? Math.min(...safe) : null,
            note: 'GTK4 entry, headless; other toolkits (Electron, Firefox, Qt, terminals) may fetch later',
        };
    }

    // (c2) "Ctrl+C selection grab": client selects text, extension emits Ctrl+C, reads CLIPBOARD
    async _step_copy() {
        await this._focusClient();
        const clip = St.Clipboard.get_default();
        const sel = global.display.get_selection();
        const results = {};
        for (const method of ['keyval', 'key']) {
            const runs = [];
            for (let i = 0; i < 5; i++) {
                const text = `copy me ✓ ${method}-${i} — ünïcødé`;
                // eslint-disable-next-line no-await-in-loop
                await this._client.send({cmd: 'set_text', text});
                // eslint-disable-next-line no-await-in-loop
                const ack = await this._client.send({cmd: 'select', start: 0, end: -1});
                clip.set_text(St.ClipboardType.CLIPBOARD, 'sentinel-before-copy');
                // eslint-disable-next-line no-await-in-loop
                await sleep(30);
                let ownerT = null;
                const id = sel.connect('owner-changed', (_s, type) => {
                    if (type === Meta.SelectionType.SELECTION_CLIPBOARD && ownerT === null)
                        ownerT = nowUs();
                });
                const t0 = this._ctrlCombo(method, 'c');
                // eslint-disable-next-line no-await-in-loop
                await waitFor(() => ownerT, 2000, 1);
                sel.disconnect(id);
                const t1 = nowUs();
                // eslint-disable-next-line no-await-in-loop
                const got = await clipboardGetText(St.ClipboardType.CLIPBOARD);
                const t2 = nowUs();
                runs.push({
                    selected_by_client: ack?.selected ?? null,
                    exact: got === text,
                    got,
                    emit_to_owner_changed_ms: ownerT ? (ownerT - t0) / 1000 : null,
                    get_text_ms: (t2 - t1) / 1000,
                    emit_to_text_ms: (t2 - t0) / 1000,
                });
            }
            results[method] = {
                all_exact: runs.every(r => r.exact),
                emit_to_text_ms: summarize(runs.map(r => r.emit_to_text_ms)),
                emit_to_owner_changed_ms: summarize(runs.map(r => r.emit_to_owner_changed_ms)),
                runs,
            };
        }
        return {
            verdict: results.keyval.all_exact && results.key.all_exact ? 'VERIFIED' : 'FAILED',
            ...results,
        };
    }

    // (d) PRIMARY selection
    async _step_primary() {
        await this._focusClient();
        const clip = St.Clipboard.get_default();
        const sel = global.display.get_selection();
        const P = St.ClipboardType.PRIMARY;
        const out = {};

        // 1. extension-internal set/get
        const t1 = 'primary set by extension ✓ ünï';
        clip.set_text(P, t1);
        out.ext_roundtrip = (await clipboardGetText(P)) === t1;
        out.ext_mimetypes = clip.get_mimetypes(P);

        // 2. client reads PRIMARY that the extension set
        const ack = await this._client.send({cmd: 'read_primary'});
        out.client_reads_ext_primary = ack?.text === t1;
        out.client_read = ack?.text ?? ack?.error ?? null;

        // 3. client selects text programmatically -> extension reads PRIMARY
        const clipBefore = await clipboardGetText(St.ClipboardType.CLIPBOARD);
        const full = 'primary selection test ✓ — ünïcødé';
        await this._client.send({cmd: 'set_text', text: full});
        let ownerT = null;
        const id = sel.connect('owner-changed', (_s, type) => {
            if (type === Meta.SelectionType.SELECTION_PRIMARY && ownerT === null)
                ownerT = nowUs();
        });
        const t0 = nowUs();
        const sack = await this._client.send({cmd: 'select', start: 8, end: 17});
        await waitFor(() => ownerT, 1500, 1);
        sel.disconnect(id);
        const got = await clipboardGetText(P);
        out.selection = sack?.selected ?? null;
        out.ext_reads_client_selection = got === sack?.selected;
        out.ext_read = got;
        out.select_cmd_to_owner_changed_ms = ownerT ? (ownerT - t0) / 1000 : null;
        out.primary_mimetypes_from_client = clip.get_mimetypes(P);
        // 4. selection must NOT clobber CLIPBOARD
        out.clipboard_untouched_by_selection = (await clipboardGetText(St.ClipboardType.CLIPBOARD)) === clipBefore;

        // 5. full-text selection via select_region(0,-1)
        const sack2 = await this._client.send({cmd: 'select', start: 0, end: -1});
        await sleep(80);
        out.full_selection_read = (await clipboardGetText(P)) === sack2?.selected;

        out.verdict = out.ext_roundtrip && out.client_reads_ext_primary && out.ext_reads_client_selection &&
            out.full_selection_read ? 'VERIFIED' : 'FAILED';
        return out;
    }

    async _shoot(name, fn) {
        const path = `${this._out}/${name}`;
        const file = Gio.File.new_for_path(path);
        const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
        const t0 = nowUs();
        await fn(new Shell.Screenshot(), stream);
        stream.close(null);
        const ms = (nowUs() - t0) / 1000;
        let info = null;
        try {
            const [fmt, w, h] = GdkPixbuf.Pixbuf.get_file_info(path);
            info = {format: fmt?.get_name?.() ?? null, width: w, height: h};
        } catch (e) {
            info = {error: `${e}`};
        }
        const size = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
        return {path, bytes: size, ms: Math.round(ms * 10) / 10, ...info};
    }

    // (e) screenshots from inside the extension
    async _step_screenshot() {
        // wallpaper/theme assets load asynchronously; allow extra settle time for fidelity runs
        await sleep(Number(GLib.getenv('MURMUR_PROBE_SHOT_DELAY_MS') ?? '0'));
        this._indicator.startAnimation();
        await sleep(300);
        this._indicator.stopAnimation();
        await sleep(50);
        const mon = global.display.get_monitor_geometry(global.display.get_primary_monitor());
        const panelH = Main.panel.height;
        const [ix] = this._indicator.get_transformed_position();
        const [iw] = this._indicator.get_transformed_size();
        const shots = {};
        shots.panel = await this._shoot('panel.png',
            (s, st) => s.screenshot_area(mon.x, mon.y, mon.width, panelH, st));
        shots.indicator = await this._shoot('indicator.png',
            (s, st) => s.screenshot_area(Math.max(0, Math.floor(ix) - 12), mon.y, Math.ceil(iw) + 24, panelH, st));
        shots.fullscreen = await this._shoot('fullscreen.png', (s, st) => s.screenshot(false, st));
        const ok = Object.values(shots).every(s => s.bytes > 0 && s.width > 0);
        return {verdict: ok ? 'VERIFIED (files written; view PNGs to confirm content)' : 'FAILED', panel_height: panelH, shots};
    }

    // (f) St.DrawingArea repaint cost (Clutter.Timeline on the actor's frame clock)
    async _step_perf() {
        const hz = global.stage.peek_stage_views()[0]?.get_refresh_rate() ?? 60;
        let paints = 0;
        const paintId = global.stage.connect('after-paint', () => {
            paints++;
        });
        const secs = Number(GLib.getenv('MURMUR_PROBE_PERF_SECONDS') ?? '5');
        const phase = async (label, maxFps) => {
            this._indicator.resetStats();
            paints = 0;
            const c0 = cpuSample();
            if (maxFps !== null)
                this._indicator.startAnimation(maxFps);
            await sleep(secs * 1000);
            this._indicator.stopAnimation();
            const c1 = cpuSample();
            const st = this._indicator.stats;
            const ft = st.frameTimes;
            const intervals = [];
            for (let i = 1; i < ft.length; i++)
                intervals.push((ft[i] - ft[i - 1]) / 1000);
            const expectedMs = 1000 / (maxFps > 0 ? Math.min(maxFps, hz) : hz);
            const durSec = ft.length > 1 ? (ft[ft.length - 1] - ft[0]) / 1e6 : 0;
            return {
                label,
                cap_fps: maxFps,
                timeline_ticks: st.ticks ?? 0,
                waveform_updates: ft.length,
                update_fps: durSec ? Math.round((ft.length - 1) / durSec * 10) / 10 : 0,
                repaints: st.repaints,
                update_interval_ms: summarize(intervals),
                late_updates_gt_1_5x: intervals.filter(x => x > expectedMs * 1.5).length,
                repaint_handler_us: summarize(st.repaintUs),
                stage_paints: paints,
                cpu: cpuDelta(c0, c1),
            };
        };
        const idle = await phase('idle (no animation)', null);
        const uncapped = await phase('every frame-clock tick', 0);
        const capped = await phase('capped at 30 fps', 30);
        global.stage.disconnect(paintId);
        return {
            verdict: 'VERIFIED (measured)',
            refresh_hz: hz,
            seconds_per_phase: secs,
            renderer_note: 'headless mutter renders via GBM/EGL on the primary GPU (see shell.log "Created gbm renderer")',
            idle, uncapped, capped,
        };
    }
}
