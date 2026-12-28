// Murmur — top-bar capsule + menu (ext-ui track). GNOME Shell 50, ESM.
//
// Contract: docs/DAEMON-INTERNALS.md §E (Indicator API). Visual spec: research/design-spec.md.
//
// Rendering (all colours are JS tokens: the user's dash2dock-lite forces `color: white` on
// every panel descendant, so nothing in the panel relies on CSS colour):
//   MurmurIndicator (PanelMenu.Button, menu alignment 0)
//   └─ MurmurCapsule (St.Widget, width = ceil(capsule width) + 2 * glowPad, follows a spring)
//      ├─ glow    St.DrawingArea  repainted only when the width changes; live intensity = opacity
//      ├─ tint    St.DrawingArea  glass / accent / iridescent fills, armed progress fill
//      │                          (repainted on state changes; iris drift is capped at 30 Hz)
//      ├─ rim     St.DrawingArea  sheen, rim, hairline, focus ring (state changes only)
//      ├─ shimmer St.DrawingArea  processing light band (only while processing)
//      ├─ 7 bars  St.Widget       the waveform: translation_x / scale_y / opacity only (GPU)
//      └─ glyphs  St.DrawingArea  sparkle, check, doc.on.doc, warning, timer, badge: drawn
//                                 once, animated with scale / translation / opacity
// One Clutter.Timeline bound to the capsule drives every spring and the live waveform at
// <= 60 fps (the user's display runs at 180 Hz); it stops as soon as nothing moves. No
// actor.ease() anywhere (it would disable fullscreen unredirect for the whole transition).

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

import {
    GEOM, Ease, Spring, LevelFollower, Waveform, makePalette, capsuleHeightFor, widthFor,
    layoutContent, mix, css, drawGlow, drawTint, drawRim, drawShimmer, shimmerCentre,
    drawSparkle, drawCheck, drawClipboard, drawWarning, drawBadge, drawWaveGlyph, timerLayout,
    timerFontDesc, fillLayout, formatElapsed, roundRect, setC,
} from './draw.js';

const STATES = ['idle', 'armed', 'listening', 'locked', 'processing', 'success', 'copied', 'empty',
    'error', 'offline', 'answer', 'hint'];
// result states: shown for HOLD_MS, then back to the base state (idle / offline) by themselves
const RESULT_STATES = ['success', 'copied', 'empty', 'error', 'answer', 'hint'];
const LIVE = new Set(['listening', 'locked']);

// SwiftUI-style springs [response s, damping ratio] (design-spec §7.1)
const EXPAND = [0.30, 0.78];
const SETTLE = [0.35, 1.0];
const POP = [0.32, 0.62];
const BARS = [0.25, 0.90];

// how long result states stay before returning to idle / offline by themselves (ms)
const HOLD_MS = {success: 1030, copied: 1200, empty: 700, error: 4000, answer: 1500, hint: 1800};
const FRAME_GAP_US = 14500;          // <= 60 fps on 60/120/180 Hz clocks (180 Hz: every 3rd frame)
const FRAME_GAP_REDUCED_US = 31000;  // <= 30 fps for the live waveform with Reduce Animation
const IRIS_GAP_US = 32000;           // iris drift repaints <= 30 Hz
const NO_INPUT_MS = 800;             // listening without any Level signal -> "no input" look
const STILL_WORKING_MS = 3000;
const HANDSFREE_CAP_S = 15 * 60;
const TIMER_PAD = 4;                 // px either side of the timer text inside its box
const AUTH_ERROR_GRACE_MS = 3000;    // auth 'error' this long before it badges (daemon startup)

const HISTORY_FILE = () => GLib.build_filenamev([GLib.get_user_data_dir(), 'murmur', 'history.jsonl']);
const REMAP_FILE = '70-murmur-g203.hwdb';

// ------------------------------------------------------------- animator ----
// One animated scalar: a timed curve or a spring, optional start delay.
class Anim {
    constructor(value = 0, eps = 0.002) {
        this.value = value;
        this.target = value;
        this._mode = 0;          // 0 idle, 1 tween, 2 spring
        this._delay = 0;
        this._eps = eps;
        this._spring = null;
    }

    get active() {
        return this._mode !== 0;
    }

    jump(v) {
        this.value = this.target = v;
        this._mode = 0;
        this._delay = 0;
        if (this._spring) {
            this._spring.value = this._spring.target = v;
            this._spring.velocity = 0;
        }
    }

    tween(to, ms, ease = Ease.outCubic, delayMs = 0) {
        if (this._mode === 0 && this.value === to)
            return;
        if (ms <= 0 && delayMs <= 0) {
            this.jump(to);
            return;
        }
        if (this._spring)
            this._spring.velocity = 0;
        this.target = to;
        this._dur = Math.max(0.001, ms / 1000);
        this._ease = ease;
        this._t = 0;
        this._from = this.value;
        this._delay = delayMs / 1000;
        this._mode = 1;
    }

    spring(to, [response, damping], delayMs = 0) {
        if (this._mode === 0 && this.value === to)
            return;
        if (!this._spring)
            this._spring = new Spring(this.value, response, damping, this._eps);
        else if (this._mode !== 2)
            this._spring.velocity = 0;      // keep momentum only when re-targeting a spring
        this._spring.setParams(response, damping);
        this._spring.value = this.value;
        this._spring.target = to;
        this.target = to;
        this._delay = delayMs / 1000;
        this._mode = 2;
    }

    step(dt) {
        if (this._mode === 0)
            return false;
        if (this._delay > 0) {
            this._delay -= dt;
            if (this._delay > 0)
                return true;
            dt = -this._delay;
            this._delay = 0;
            this._from = this.value;
            if (this._spring)
                this._spring.value = this.value;
        }
        if (this._mode === 1) {
            this._t += dt;
            const u = Math.min(1, this._t / this._dur);
            this.value = this._from + (this.target - this._from) * this._ease(u);
            if (u >= 1) {
                this.value = this.target;
                this._mode = 0;
                return false;
            }
            return true;
        }
        const moving = this._spring.step(dt);
        this.value = this._spring.value;
        if (!moving)
            this._mode = 0;
        return moving;
    }
}

// ------------------------------------------------------------- capsule -----
// Plain container: preferred width follows the animated capsule width, children are allocated
// once (full-area layers, fixed-size bars/glyphs at x = 0) and positioned with translations.
const MurmurCapsule = GObject.registerClass(
class MurmurCapsule extends St.Widget {
    _init() {
        super._init({
            style_class: 'murmur-capsule',
            y_expand: true,
            reactive: false,
        });
        this.widthPx = GEOM.idleW;     // integer, ceil(animated width)
        this.timerBoxW = 0;
        this.barCy = 14;
        this.glyphCy = 14;
        this.areaH = 28;
        this.layers = [];
        this.bars = [];
        this.glyphs = [];
        this.timer = null;
        this.hint = null;
        this.hintBoxW = 0;
        this.badge = null;
    }

    vfunc_get_preferred_width(_forHeight) {
        const w = this.widthPx + 2 * GEOM.glowPad;
        return [w, w];
    }

    vfunc_get_preferred_height(_forWidth) {
        return [18, 28];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const w = box.get_width(), h = box.get_height();
        if (h !== this.areaH) {
            this.areaH = h;
            this.onAreaChanged?.();       // re-snap bars/glyphs after the first real allocation
        }
        const full = new Clutter.ActorBox({x1: 0, y1: 0, x2: w, y2: h});
        for (const l of this.layers)
            l.allocate(full);
        const by = Math.round(h / 2 - GEOM.barMax / 2);
        this.barCy = by + GEOM.barMax / 2;
        for (const b of this.bars)
            b.allocate(new Clutter.ActorBox({x1: 0, y1: by, x2: GEOM.barW, y2: by + GEOM.barMax}));
        const g = GEOM.glyphBox;
        const gy = Math.round(h / 2 - g / 2);
        this.glyphCy = gy + g / 2;
        for (const a of this.glyphs)
            a.allocate(new Clutter.ActorBox({x1: 0, y1: gy, x2: g, y2: gy + g}));
        if (this.timer) {
            const ty = Math.round(h / 2 - 8);
            this.timer.allocate(new Clutter.ActorBox({x1: 0, y1: ty, x2: Math.max(1, this.timerBoxW), y2: ty + 16}));
        }
        if (this.hint) {
            const ty = Math.round(h / 2 - 8);
            this.hint.allocate(new Clutter.ActorBox({x1: 0, y1: ty, x2: Math.max(1, this.hintBoxW), y2: ty + 16}));
        }
        if (this.badge)
            this.badge.allocate(new Clutter.ActorBox({x1: 0, y1: 0, x2: 10, y2: 10}));
    }
});

// --------------------------------------------------------- segmented -------
// Compact macOS-style segmented control for menu rows (keyboard: Left/Right inside the group).
const MurmurSegmented = GObject.registerClass(
class MurmurSegmented extends St.BoxLayout {
    _init(name, options, onPick) {
        super._init({
            style_class: 'murmur-segmented',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_role: Atk.Role.PANEL,
            accessible_name: name,
        });
        this._buttons = [];
        for (const [value, label, a11y] of options) {
            const b = new St.Button({
                style_class: 'murmur-segment',
                label,
                can_focus: true,
                accessible_role: Atk.Role.RADIO_BUTTON,
                accessible_name: `${name}: ${a11y ?? label}`,
                y_align: Clutter.ActorAlign.CENTER,
            });
            b.connect('clicked', () => onPick(value));
            b.connect('key-press-event', (actor, event) => this._onKey(actor, event));
            this.add_child(b);
            this._buttons.push([value, b]);
        }
    }

    setValue(v) {
        for (const [value, b] of this._buttons) {
            const on = value === v;
            b.checked = on;
            if (on)
                b.add_accessible_state(Atk.StateType.CHECKED);
            else
                b.remove_accessible_state(Atk.StateType.CHECKED);
        }
    }

    _onKey(actor, event) {
        const sym = event.get_key_symbol();
        if (sym !== Clutter.KEY_Left && sym !== Clutter.KEY_Right)
            return Clutter.EVENT_PROPAGATE;
        const i = this._buttons.findIndex(([, b]) => b === actor);
        const j = Math.max(0, Math.min(this._buttons.length - 1, i + (sym === Clutter.KEY_Left ? -1 : 1)));
        this._buttons[j][1].grab_key_focus();
        return Clutter.EVENT_STOP;
    }
});

function label(text, styleClass, params = {}) {
    return new St.Label({text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER, ...params});
}

function ageText(ts, nowMs) {
    let ms;
    if (typeof ts === 'number')
        ms = ts > 1e12 ? ts : ts * 1000;
    else if (typeof ts === 'string')
        ms = Date.parse(ts);
    if (!Number.isFinite(ms))
        return '';
    const d = Math.max(0, nowMs - ms) / 1000;
    if (d < 45)
        return 'now';
    if (d < 3600)
        return `${Math.max(1, Math.round(d / 60))}m`;
    const then = new Date(ms), now = new Date(nowMs);
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ms >= midnight)
        return `${Math.floor(d / 3600)}h`;
    if (ms >= midnight - 86400e3)
        return 'Yesterday';
    if (ms >= midnight - 6 * 86400e3)
        return then.toLocaleDateString('en-GB', {weekday: 'short'});
    return then.toLocaleDateString('en-GB', {day: 'numeric', month: 'short'});
}

function prettyModel(name) {
    return String(name ?? '').replace(/-Streaming$/i, '');
}

// ------------------------------------------------------------- indicator ---
export const MurmurIndicator = GObject.registerClass({
    Signals: {
        'history-activated': {param_types: [GObject.TYPE_STRING]},
        'start-service': {},
    },
}, class MurmurIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'Murmur', false);
        this.add_style_class_name('murmur-indicator');

        this._extension = extension;
        this._settings = null;
        try {
            this._settings = extension?.getSettings?.() ?? null;
        } catch (e) {
            logError(e, 'Murmur indicator: no settings');
        }
        this._sources = new Set();
        this._destroyed = false;

        // ---- model
        this._state = 'idle';
        this._mode = 'dictate';
        this._opts = {};
        this._online = true;
        this._badgeOn = false;
        this._lastError = null;          // {message, us}: shown in the menu until it was seen
        this._showLastError = false;     // the menu is open and shows _lastError
        this._authBadSinceUs = 0;
        this._notice = null;             // hands-free notice in place of the timer ("Esc again…")
        this._hintText = '';
        this._hintW = 0;
        this._paused = this._getBool('paused', false);
        this._status = {};
        this._history = [];
        this._remapOk = true;
        this._partial = '';
        this._hover = false;
        this._open = false;
        this._noInput = false;
        this._levelRaw = 0;
        this._levelSeen = false;
        this._voice = 0;
        this._irisPhase = 0.15;
        this._irisSpeed = 0;
        this._shimmerT0 = 0;
        this._warnT0 = 0;
        this._breathT0 = 0;
        this._stateSinceUs = GLib.get_monotonic_time();
        this._timerText = '';
        this._timerW = 0;
        this._startedUs = 0;
        this._armRate = 1000 / 700;
        this._follower = new LevelFollower();
        this._wave = new Waveform();
        this._liveH = new Float64Array(GEOM.slots);

        this._w = new Anim(GEOM.idleW, 0.01);
        this._neutral = new Anim(0);
        this._accent = new Anim(0);
        this._iris = new Anim(0);
        this._arm = new Anim(0);
        this._armA = new Anim(0);
        this._glow = new Anim(0);
        this._glowI = new Anim(0);
        this._barsA = new Anim(1);
        this._onTint = new Anim(0);
        this._shimmerS = new Anim(0);
        this._sparkle = new Anim(0);
        this._check = new Anim(0);
        this._clip = new Anim(0);
        this._warn = new Anim(0);
        this._timerA = new Anim(0);
        this._hintA = new Anim(0);
        this._badge = new Anim(0);
        this._dim = new Anim(this._paused ? 1 : 0);
        this._focus = new Anim(0);
        this._pres = GEOM.idlePresence.map(v => new Anim(v));
        this._hts = GEOM.idleHeights.map(v => new Anim(v, 0.01));
        this._anims = [this._w, this._neutral, this._accent, this._iris, this._arm, this._armA,
            this._glow, this._glowI, this._barsA, this._onTint, this._shimmerS, this._sparkle,
            this._check, this._clip, this._warn, this._timerA, this._hintA, this._badge, this._dim, this._focus,
            ...this._pres, ...this._hts];

        this._stSettings = St.Settings.get();
        this._reduceMotion = !this._stSettings.enable_animations;
        this._slowDown = Math.max(0.1, this._stSettings.slow_down_factor || 1);
        this._pal = makePalette({accent: this._accentName(), highContrast: this._stSettings.high_contrast});

        this._buildCapsule();
        this._buildMenu();
        this._connectSignals();
        this.connect('destroy', () => this._cleanup());
        this._syncAccessible();
        this._apply(GLib.get_monotonic_time(), false);
    }

    // ================================================================ API ====
    setState(state, opts = {}) {
        if (this._destroyed)
            return;
        if (!STATES.includes(state)) {
            log(`Murmur indicator: unknown state ${state}`);
            return;
        }
        try {
            this._setState(state, opts ?? {});
        } catch (e) {
            logError(e, 'Murmur indicator: setState');
        }
    }

    setLevel(rms, peak) {
        if (this._destroyed || !LIVE.has(this._state))
            return;
        const r = Number(rms), p = Number(peak);
        this._levelRaw = 0.6 * (Number.isFinite(r) ? r : 0) + 0.4 * (Number.isFinite(p) ? p : 0);
        if (!this._levelSeen) {
            this._levelSeen = true;
            if (this._noInput) {
                this._noInput = false;
                this._applyLiveTargets(false);
                this._syncHeader();
            }
        }
    }

    setPartial(text) {
        if (this._destroyed)
            return;
        this._partial = String(text ?? '').replace(/\s+/g, ' ').trim();
        if (this.menu.isOpen)
            this._syncHeader();
    }

    setStatus(status) {
        if (this._destroyed)
            return;
        this._status = {...(status ?? {})};
        const authBad = !!this._status.auth && this._status.auth !== 'ok';
        if (!authBad) {
            this._authBadSinceUs = 0;
            this._clearSource('_attnId');
        } else if (!this._authBadSinceUs) {
            this._authBadSinceUs = GLib.get_monotonic_time();
            this._addSource('_attnId', AUTH_ERROR_GRACE_MS + 50, () => this._syncBadge());
        }
        this._syncHeader();
        this._syncInfo();
        this._syncAlerts();
        this._syncBadge();
        this._syncAccessible();
    }

    setHistory(items) {
        if (this._destroyed)
            return;
        this._history = Array.isArray(items) ? items.slice(0, 5) : [];
        this._syncHistory();
        this._syncHeader();
    }

    setRemapInstalled(ok) {
        if (this._destroyed)
            return;
        this._remapOk = !!ok;
        this._syncAlerts();
        this._syncHeader();
        this._syncBadge();
        this._syncAccessible();
    }

    /** The capsule actor, for anchoring the answer bubble under it. */
    get anchorActor() {
        return this._capsule ?? this;
    }

    destroy() {
        // flag first so nothing re-kicks the timeline while the menu/container tear down;
        // the actual cleanup runs from the 'destroy' signal (also when destroyed from C,
        // e.g. by the panel destroying the container)
        this._destroyed = true;
        super.destroy();
    }

    _cleanup() {
        this._destroyed = true;
        this._timeline?.stop();
        this._timeline = null;
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        this._stSettings?.disconnectObject(this);
        this._settings?.disconnectObject(this);
        this._settings = null;
        this._extension = null;
    }

    // ======================================================== construction ==
    _buildCapsule() {
        const c = this._capsule = new MurmurCapsule();
        const area = repaint => {
            const a = new St.DrawingArea({reactive: false});
            a.connect('repaint', d => {
                try {
                    const cr = d.get_context();
                    repaint(cr, d);
                    cr.$dispose();
                } catch (e) {
                    logError(e, 'Murmur indicator: repaint');
                }
            });
            return a;
        };
        this._glowArea = area((cr, d) => this._paintGlow(cr, d));
        this._tintArea = area((cr, d) => this._paintTint(cr, d));
        this._rimArea = area((cr, d) => this._paintRim(cr, d));
        this._shimmerArea = area((cr, d) => this._paintShimmer(cr, d));
        this._shimmerArea.visible = false;
        this._glowArea.opacity = 0;
        c.layers = [this._glowArea, this._tintArea, this._rimArea, this._shimmerArea];
        for (const l of c.layers)
            c.add_child(l);

        this._barActors = [];
        for (let i = 0; i < GEOM.slots; i++) {
            const b = new St.Widget({style_class: 'murmur-bar'});
            b.set_pivot_point(0.5, 0.5);
            c.add_child(b);
            this._barActors.push(b);
        }
        c.bars = this._barActors;
        this._barCache = this._barActors.map(() => ({x: NaN, y: NaN, s: NaN, o: -1}));

        const glyph = draw => {
            const a = area((cr, d) => draw(cr, d));
            a.set_pivot_point(0.5, 0.5);
            a.visible = false;
            c.add_child(a);
            return a;
        };
        const g2 = GEOM.glyphBox / 2;
        this._sparkleActor = glyph(cr => drawSparkle(cr, g2, g2, this._pal.onIris));
        this._checkActor = glyph(cr => drawCheck(cr, g2, g2, this._pal.ink, Math.min(1, this._check.value)));
        this._clipActor = glyph(cr => drawClipboard(cr, g2, g2, this._pal.ink));
        this._warnActor = glyph(cr => drawWarning(cr, g2, g2, this._pal));
        c.glyphs = [this._sparkleActor, this._checkActor, this._clipActor, this._warnActor];

        this._timerActor = area((cr, d) => this._paintTimer(cr, d));
        this._timerActor.visible = false;
        c.add_child(this._timerActor);
        c.timer = this._timerActor;

        this._hintActor = area((cr, d) => this._paintHint(cr, d));
        this._hintActor.visible = false;
        c.add_child(this._hintActor);
        c.hint = this._hintActor;

        this._badgeActor = area(cr => drawBadge(cr, this._badgeLocal[0], this._badgeLocal[1], this._pal));
        this._badgeActor.set_pivot_point(0.5, 0.5);
        this._badgeActor.visible = false;
        this._badgeLocal = [5, 5];
        c.add_child(this._badgeActor);
        c.badge = this._badgeActor;

        this.add_child(c);
        this._painted = {};
        this._applyBarStyle(true);
        // never touch layout from inside an allocation: defer the re-apply
        c.onAreaChanged = () => this._addSource('_geomId', 1, () => this._kick(true));
    }

    _connectSignals() {
        this._stSettings.connectObject(
            'notify::enable-animations', () => {
                this._reduceMotion = !this._stSettings.enable_animations;
            },
            'notify::slow-down-factor', () => {
                this._slowDown = Math.max(0.1, this._stSettings.slow_down_factor || 1);
            },
            'notify::accent-color', () => this._rebuildPalette(),
            'notify::high-contrast', () => this._rebuildPalette(),
            this);
        this._settings?.connectObject('changed', (_s, key) => this._onSettingChanged(key), this);
        this.connect('style-changed', () => this._rebuildPalette());
        this.connect('notify::hover', () => {
            this._hover = this.hover;
            this._syncNeutral(120);
            this._kick();
        });
        this.connect('key-focus-in', () => {
            this._focus.tween(1, 120, Ease.outQuad);
            this._kick();
        });
        this.connect('key-focus-out', () => {
            this._focus.tween(0, 120, Ease.outQuad);
            this._kick();
        });
        this.menu.connect('open-state-changed', (_m, open) => {
            this._open = open;
            if (open) {
                this._syncMenuVariant();
                if (this._badgeOn) {
                    // the menu now shows what went wrong: the unread badge goes, the message
                    // stays in the header while the menu is open
                    this._badgeOn = false;
                    this._showLastError = !!this._lastError;
                    if (!this._attention())
                        this._badge.tween(0, 160, Ease.inQuad);
                }
                this._syncAll();
            } else if (this._showLastError) {
                this._showLastError = false;
                this._lastError = null;
                this._syncHeader();
            }
            this._syncAccessible();
            this._syncNeutral(80);
            this._kick();
        });
    }

    _buildMenu() {
        const menu = this.menu;
        menu.actor.add_style_class_name('murmur-menu');
        menu.box.add_style_class_name('murmur-menu-content');

        // ---- header: mini capsule, title + latency chip, status, detail
        const header = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'murmur-header'});
        this._headerIcon = new St.DrawingArea({style_class: 'murmur-header-icon', width: 32, height: 24, y_align: Clutter.ActorAlign.CENTER});
        this._headerIcon.connect('repaint', a => {
            try {
                const cr = a.get_context();
                this._paintHeaderIcon(cr, a);
                cr.$dispose();
            } catch (e) {
                logError(e, 'Murmur indicator: header icon');
            }
        });
        header.add_child(this._headerIcon);
        const titles = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'murmur-titles'});
        const titleRow = new St.BoxLayout({x_expand: true});
        titleRow.add_child(label('Murmur', 'murmur-title', {x_expand: true}));
        this._chip = label('', 'murmur-chip', {visible: false});
        titleRow.add_child(this._chip);
        titles.add_child(titleRow);
        this._statusLabel = label('', 'murmur-status');
        this._statusLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        titles.add_child(this._statusLabel);
        this._detailLabel = label('', 'murmur-detail');
        this._detailLabel.clutter_text.ellipsize = Pango.EllipsizeMode.START;
        titles.add_child(this._detailLabel);
        header.add_child(titles);
        menu.addMenuItem(header);

        // ---- alerts (remap / sign-in / mic), hidden unless needed
        this._alerts = new PopupMenu.PopupMenuSection();
        this._remapRow = this._alertRow('Side-button remap not installed', 'Click to copy the install command (needs sudo)',
            () => this._copyRemapCommand());
        this._authRow = this._alertRow('Azure sign-in expired', 'Run az login, then try again',
            () => this._copyText(this._status?.region === 'Harbor' ? '~/.local/share/murmur/venv/bin/murmurd doctor' : 'az login'));
        this._alerts.addMenuItem(this._remapRow);
        this._alerts.addMenuItem(this._authRow);
        menu.addMenuItem(this._alerts);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // ---- recent transcripts
        const section = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'murmur-section-item'});
        section.add_child(label('Recent', 'murmur-section'));
        menu.addMenuItem(section);
        this._recentRows = [];
        for (let i = 0; i < 5; i++) {
            const row = new PopupMenu.PopupBaseMenuItem({style_class: 'murmur-recent'});
            const glyph = new St.DrawingArea({width: 22, height: 16, y_align: Clutter.ActorAlign.CENTER, style_class: 'murmur-row-glyph'});
            glyph.connect('repaint', a => {
                try {
                    const cr = a.get_context();
                    this._paintRowGlyph(cr, a, row._murmurMode);
                    cr.$dispose();
                } catch (e) {
                    logError(e, 'Murmur indicator: row glyph');
                }
            });
            const text = label('', 'murmur-row-text', {x_expand: true});
            text.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const age = label('', 'murmur-trailing');
            row.add_child(glyph);
            row.add_child(text);
            row.add_child(age);
            row._murmurGlyph = glyph;
            row._murmurText = text;
            row._murmurAge = age;
            row.label_actor = text;
            row.connect('activate', () => {
                if (row._murmurValue)
                    this.emit('history-activated', row._murmurValue);
            });
            row.visible = false;
            menu.addMenuItem(row);
            this._recentRows.push(row);
        }
        this._emptyRow = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'murmur-empty-item'});
        this._emptyRow.add_child(label('No dictations yet — hold the rear side button and speak', 'murmur-note', {x_expand: true}));
        menu.addMenuItem(this._emptyRow);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // ---- settings (GSettings, read/written directly; ext-core listens to changes)
        this._cleanItem = this._switchWithDetail('Skip fillers', 'Omit “um”, “uh” and sound labels',
            this._getBool('clean-dictation', true));
        this._cleanItem.connect('toggled', (_i, on) => this._setBool('clean-dictation', on));
        menu.addMenuItem(this._cleanItem);
        this._polishSeg = this._segmentRow('AI polish', [
            ['smart', 'Smart', 'Smart: skip the AI for short, clean phrases'],
            ['always', 'Always'],
            ['off', 'Off', 'Off: clean up only, no AI'],
        ], v => this._setString('polish-mode', v));
        this._accuracyItem = this._switchWithDetail('Accuracy mode', 'Allow extra time for cleanup',
            this._getBool('accuracy-mode', false));
        this._accuracyItem.connect('toggled', (_i, on) => this._setBool('accuracy-mode', on));
        menu.addMenuItem(this._accuracyItem);
        this._holdSeg = this._segmentRow('Hold for', [
            [600, '0.6 s', '0.6 seconds'], [800, '0.8 s', '0.8 seconds'],
            [1000, '1 s', '1 second'], [1200, '1.2 s', '1.2 seconds'],
        ], v => this._setInt('hold-threshold-ms', v));
        this._soundsItem = new PopupMenu.PopupSwitchMenuItem('Sounds', this._getBool('sounds', true));
        this._soundsItem.connect('toggled', (_i, on) => this._setBool('sounds', on));
        menu.addMenuItem(this._soundsItem);
        if (this._hasKey('mute-audio')) {
            this._muteItem = new PopupMenu.PopupSwitchMenuItem('Mute audio while listening', this._getBool('mute-audio', true));
            this._muteItem.connect('toggled', (_i, on) => this._setBool('mute-audio', on));
            menu.addMenuItem(this._muteItem);
        }
        this._pauseItem = new PopupMenu.PopupSwitchMenuItem('Pause Murmur', this._paused);
        this._pauseItem.connect('toggled', (_i, on) => this._setBool('paused', on));
        menu.addMenuItem(this._pauseItem);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // ---- microphone + models (from setStatus)
        this._micRow = this._infoRow('Microphone');
        this._modelRow = this._infoRow('Models');

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // ---- actions
        this._startItem = menu.addAction('Start Murmur Service', () => this.emit('start-service'));
        this._startItem.visible = false;
        menu.addAction('Open History…', () => this._openHistory());
        menu.addAction('Copy Diagnostics', () => this._copyText(this._diagnostics(), true));

        this._syncAll();
    }

    // design-spec §8.1: use the light menu tokens when the shell's own menus are light
    _syncMenuVariant() {
        let light = false;
        try {
            const box = Main.panel.statusArea.dateMenu?.menu?.box;
            if (box?.get_stage()) {
                const c = box.get_theme_node().get_background_color();
                const lum = (0.2126 * c.red + 0.7152 * c.green + 0.0722 * c.blue) / 255;
                light = c.alpha > 128 && lum > 0.6;
            }
        } catch {
            light = false;
        }
        if (light)
            this.menu.actor.add_style_class_name('murmur-light');
        else
            this.menu.actor.remove_style_class_name('murmur-light');
    }

    _alertRow(title, subtitle, onActivate) {
        const row = new PopupMenu.PopupBaseMenuItem({style_class: 'murmur-alert'});
        const icon = new St.DrawingArea({width: 22, height: 18, y_align: Clutter.ActorAlign.CENTER});
        icon.connect('repaint', a => {
            try {
                const cr = a.get_context();
                drawWarning(cr, 11, 9, this._pal, 0.82);
                cr.$dispose();
            } catch (e) {
                logError(e, 'Murmur indicator: alert icon');
            }
        });
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        row._murmurTitle = label(title, 'murmur-alert-title');
        row._murmurSub = label(subtitle, 'murmur-alert-detail');
        row._murmurSub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(row._murmurTitle);
        box.add_child(row._murmurSub);
        row.add_child(icon);
        row.add_child(box);
        row.label_actor = row._murmurTitle;
        row.connect('activate', () => onActivate());
        row.visible = false;
        return row;
    }

    _segmentRow(title, options, onPick) {
        const row = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'murmur-setting'});
        row.add_child(label(title, 'murmur-row-text', {x_expand: true}));
        const seg = new MurmurSegmented(title, options, onPick);
        row.add_child(seg);
        this.menu.addMenuItem(row);
        return seg;
    }

    // A switch row with a secondary line under its title.
    _switchWithDetail(title, detail, on) {
        const item = new PopupMenu.PopupSwitchMenuItem(title, on, {style_class: 'murmur-switch-item'});
        const titles = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'murmur-switch-titles',
        });
        item.label.y_expand = false;
        item.replace_child(item.label, titles);
        titles.add_child(item.label);
        item._murmurDetail = label(detail, 'murmur-switch-detail');
        titles.add_child(item._murmurDetail);
        return item;
    }

    _infoRow(title) {
        const row = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'murmur-info'});
        row.add_child(label(title, 'murmur-info-label'));
        const value = label('—', 'murmur-value', {x_expand: true, x_align: Clutter.ActorAlign.END});
        value.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(value);
        row._murmurValue = value;
        this.menu.addMenuItem(row);
        return row;
    }

    // =========================================================== settings ===
    _hasKey(key) {
        try {
            return !!this._settings?.settings_schema?.has_key(key);
        } catch {
            return false;
        }
    }

    _getBool(key, def) {
        return this._hasKey(key) ? this._settings.get_boolean(key) : def;
    }

    _getInt(key, def) {
        return this._hasKey(key) ? this._settings.get_int(key) : def;
    }

    _getString(key, def) {
        return this._hasKey(key) ? this._settings.get_string(key) : def;
    }

    _setBool(key, v) {
        if (this._hasKey(key) && this._settings.get_boolean(key) !== v)
            this._settings.set_boolean(key, v);
    }

    _setInt(key, v) {
        if (this._hasKey(key) && this._settings.get_int(key) !== v)
            this._settings.set_int(key, v);
    }

    _setString(key, v) {
        if (this._hasKey(key) && this._settings.get_string(key) !== v)
            this._settings.set_string(key, v);
    }

    _onSettingChanged(key) {
        if (this._destroyed)
            return;
        switch (key) {
        case 'paused':
            this._paused = this._getBool('paused', false);
            this._pauseItem.setToggleState(this._paused);
            if (this._state === 'idle') {
                this._dim.tween(this._paused ? 1 : 0, 300, Ease.inOutQuad);
                this._kick();
            }
            this._syncHeader();
            this._syncAccessible();
            break;
        case 'sounds':
            this._soundsItem.setToggleState(this._getBool('sounds', true));
            break;
        case 'mute-audio':
            this._muteItem?.setToggleState(this._getBool('mute-audio', true));
            break;
        case 'clean-dictation':
            this._cleanItem.setToggleState(this._getBool('clean-dictation', true));
            break;
        case 'polish-mode':
            this._polishSeg.setValue(this._getString('polish-mode', 'smart'));
            break;
        case 'accuracy-mode':
            this._accuracyItem.setToggleState(this._getBool('accuracy-mode', false));
            this._syncInfo();
            break;
        case 'hold-threshold-ms':
        case 'arm-delay-ms':
            this._holdSeg.setValue(this._getInt('hold-threshold-ms', 1000));
            break;
        }
    }

    // ============================================================ palette ===
    _accentName() {
        const v = this._stSettings?.accent_color;
        for (const [k, n] of Object.entries(St.SystemAccentColor ?? {})) {
            if (n === v && typeof n === 'number')
                return k.toLowerCase();
        }
        return 'blue';
    }

    _rebuildPalette() {
        if (this._destroyed)
            return;
        let ink = [1, 1, 1, 1];
        try {
            const c = this.get_theme_node().get_foreground_color();
            ink = [c.red / 255, c.green / 255, c.blue / 255, 1];
        } catch {
            // not styled yet
        }
        const pal = makePalette({ink, accent: this._accentName(), highContrast: this._stSettings.high_contrast});
        const sig = JSON.stringify([pal.ink, pal.accentName, pal.highContrast]);
        if (sig === this._palSig)
            return;
        this._palSig = sig;
        this._pal = pal;
        this._painted = {};
        this._applyBarStyle(true);
        for (const a of [this._sparkleActor, this._checkActor, this._clipActor, this._warnActor, this._badgeActor, this._timerActor, this._headerIcon])
            a?.queue_repaint();
        this._kick();
    }

    _applyBarStyle(force = false) {
        const t = this._onTint.value;
        const q = Math.round(t * 4) / 4;    // quantised: no style churn during cross-fades
        // which glass the bars sit on: decided by the destination tint, so dictation -> command
        // (or back) swaps the content colour even while the "on tint" fade stays at 1
        const irisWins = this._iris.target > this._accent.target ||
            (this._iris.target === this._accent.target && this._iris.value > this._accent.value);
        const key = `${q}|${irisWins}`;
        if (!force && key === this._barStyleKey)
            return;
        this._barStyleKey = key;
        const onTint = irisWins ? this._pal.onIris : this._pal.onAccent;
        const c = mix(this._pal.ink, onTint, q);
        const style = `background-color: ${css(c, 1)}; border-radius: 1px;`;
        if (style === this._barStyle)
            return;
        this._barStyle = style;
        for (const b of this._barActors)
            b.set_style(style);
    }

    // ======================================================= state machine ==
    _setState(state, opts) {
        const prev = this._state;
        const mode = opts.mode === 'command' ? 'command' : opts.mode === 'dictate' ? 'dictate' : this._mode;
        const now = GLib.get_monotonic_time();

        if ((state === 'idle' || state === 'offline') && !opts._auto && HOLD_MS[prev]) {
            // A base-state change while a result (success/copied/empty/error/...) is on screen,
            // e.g. the daemon left the bus right after reporting an error: keep the result
            // visible; its auto-return lands on the new base state.
            this._online = state === 'idle';
            this._syncHeader();
            this._syncAccessible();
            this._syncActions();
            return;
        }

        if (state === prev && mode === this._mode && !opts._auto && opts.label === this._opts?.label) {
            // same state: refresh parameters only (e.g. armed progress at 30 Hz, timer start,
            // message); header/a11y only when the message changed
            const msgChanged = opts.message !== undefined && opts.message !== this._opts?.message;
            this._opts = {...this._opts, ...opts};
            if (state === 'armed')
                this._updateArm(opts.progress);
            if (state === 'locked' && opts.startedUs && opts.startedUs !== this._startedUs)
                this._startTimer(opts.startedUs);
            if (state === 'locked' && opts.notice)
                this._showNotice(opts.notice, opts.noticeMs);
            if (state === 'error' && opts.badge !== false && opts.message !== undefined) {
                // another failure while the triangle is still up: it is the one to remember
                this._badgeOn = true;
                this._lastError = {message: opts.message || 'Something went wrong', us: now};
            }
            if (HOLD_MS[state])
                this._scheduleReturn(HOLD_MS[state]);
            if (msgChanged || opts.notice) {
                this._syncHeader();
                this._syncAccessible();
            }
            this._kick();
            return;
        }

        this._clearSource('_returnId');
        this._clearSource('_timerId');
        this._clearSource('_noInputId');
        this._clearSource('_stillId');
        this._clearSource('_noticeId');
        this._notice = null;
        this._state = state;
        this._mode = mode;
        this._opts = opts;
        this._stateSinceUs = now;
        if (state === 'idle')
            this._online = true;
        else if (state === 'offline')
            this._online = false;
        if (state === 'success') {
            this._badgeOn = false;
            this._lastError = null;
        }

        const rm = this._reduceMotion;
        const kind = mode === 'command' ? 'command' : 'dictation';
        const P = this._pal;
        const tw = (a, v, ms, e = Ease.outCubic, d = 0) => a.tween(v, rm ? Math.min(ms, 100) : ms, e, rm ? 0 : d);
        const sp = (a, v, spec, d = 0) => (rm ? a.jump(v) : a.spring(v, spec, d));
        // Live recovery keeps the copied state for the menu and accessibility.
        // Show the paste shortcut in the capsule so the user can act immediately.
        const visual = state === 'copied' && opts.label ? 'hint' : state;
        if (visual !== 'hint')
            tw(this._hintA, 0, 80, Ease.inQuad);

        switch (visual) {
        case 'idle':
        case 'offline': {
            const offline = state === 'offline';
            const fromGlyph = ['success', 'copied', 'error', 'answer', 'hint'].includes(prev);
            sp(this._w, GEOM.idleW, SETTLE);
            tw(this._accent, 0, 200, Ease.inQuad);
            tw(this._iris, 0, 200, Ease.inQuad);
            tw(this._armA, 0, 140, Ease.outQuad);
            tw(this._glow, 0, 200, Ease.outQuad);
            tw(this._glowI, 0, 200, Ease.outQuad);
            tw(this._shimmerS, 0, 100);
            tw(this._sparkle, 0, 120, Ease.inQuad);
            tw(this._timerA, 0, 120, Ease.inQuad);
            tw(this._check, 0, prev === 'success' ? 160 : 100, Ease.inQuad);
            tw(this._clip, 0, prev === 'copied' ? 160 : 100, Ease.inQuad);
            tw(this._warn, 0, prev === 'error' ? 300 : 120, Ease.inOutQuad);
            tw(this._onTint, 0, 160);
            const rest = offline ? Array(GEOM.slots).fill(GEOM.barMin) : GEOM.idleHeights;
            for (let i = 0; i < GEOM.slots; i++) {
                const d = fromGlyph ? 120 + 18 * Math.abs(i - 3) : 0;
                sp(this._pres[i], GEOM.idlePresence[i], BARS, d);
                sp(this._hts[i], rest[i], SETTLE, fromGlyph ? d : 0);
            }
            tw(this._barsA, 1, fromGlyph ? 160 : 140, Ease.outQuad, fromGlyph ? 120 : 0);
            tw(this._dim, offline || this._paused ? 1 : 0, offline ? 400 : 300, Ease.inOutQuad);
            if (this._badgeWanted() && !offline)
                sp(this._badge, 1, POP, prev === 'error' ? 300 : 0);
            else
                tw(this._badge, 0, 120);
            this._syncNeutral(prev === 'success' || prev === 'copied' ? 220 : prev === 'error' ? 300 : 140);
            this._irisSpeed = 0;
            break;
        }
        case 'armed': {
            const iris = mode === 'command';
            sp(this._w, GEOM.idleW, SETTLE);
            this._armIris = iris;
            this._arm.jump(Math.max(0, Math.min(1, Number(opts.progress) || 0)));
            this._armRate = 1000 / Math.max(50, this._getInt('hold-threshold-ms', 1000) - this._getInt('arm-delay-ms', 300));
            tw(this._armA, P.armAlpha, 140, Ease.outCubic);
            tw(this._accent, 0, 120);
            tw(this._iris, 0, 120);
            tw(this._check, 0, 80);
            tw(this._clip, 0, 80);
            tw(this._warn, 0, 80);
            tw(this._sparkle, 0, 80);
            tw(this._timerA, 0, 80);
            tw(this._shimmerS, 0, 80);
            tw(this._badge, 0, 100);
            tw(this._dim, 0, 140);
            tw(this._barsA, 1, 120);
            tw(this._onTint, 0, 100);
            for (let i = 0; i < GEOM.slots; i++) {
                sp(this._pres[i], GEOM.idlePresence[i], BARS);
                sp(this._hts[i], GEOM.idleHeights[i], SETTLE);
            }
            this._glow.jump(iris ? 0 : this._glow.value);
            this._glowI.jump(iris ? this._glowI.value : 0);
            this._irisPhase = 0.1;
            this._irisSpeed = 0;
            this._syncNeutral(140);
            break;
        }
        case 'listening':
        case 'locked': {
            const iris = mode === 'command';
            this._levelSeen = prev === 'listening' || prev === 'locked' ? this._levelSeen : false;
            if (!LIVE.has(prev)) {
                this._follower.reset();
                this._wave.seed(this._hts.map(a => a.value));
                this._levelRaw = 0;
                this._voice = 0;
            }
            this._noInput = false;
            if (state === 'locked') {
                this._startTimer(opts.startedUs || now);
                sp(this._w, this._lockedWidth(), EXPAND);
                tw(this._timerA, 1, 160, Ease.outCubic, 80);
            } else {
                this._clearSource('_timerId');
                sp(this._w, widthFor(kind), EXPAND);
                tw(this._timerA, 0, 120, Ease.inQuad);
            }
            tw(this._accent, iris ? 0 : P.accentAlpha, 140, Ease.outCubic);
            tw(this._iris, iris ? P.irisAlpha : 0, 140, Ease.outCubic);
            tw(this._armA, 0, 200, Ease.inQuad, 60);
            for (let i = 0; i < GEOM.slots; i++)
                sp(this._pres[i], 1, BARS, i === 0 || i === GEOM.slots - 1 ? 20 : 0);
            tw(this._barsA, 1, 120);
            tw(this._onTint, 1, 140);
            tw(this._shimmerS, 0, 100);
            tw(this._check, 0, 80);
            tw(this._clip, 0, 80);
            tw(this._warn, 0, 80);
            tw(this._badge, 0, 100);
            tw(this._dim, 0, 140);
            if (iris) {
                if (this._sparkle.value < 0.05)
                    this._sparkle.jump(0);
                sp(this._sparkle, 1, POP);
            } else {
                tw(this._sparkle, 0, 100);
            }
            this._irisSpeed = iris && !rm ? 0.25 : 0;
            this._syncNeutral(140);
            if (state === 'listening' && !LIVE.has(prev))
                this._addSource('_noInputId', NO_INPUT_MS, () => {
                    if (LIVE.has(this._state) && !this._levelSeen) {
                        this._noInput = true;
                        this._applyLiveTargets(true);
                        this._syncHeader();
                        this._kick();
                    }
                });
            break;
        }
        case 'processing': {
            const iris = mode === 'command';
            this._clearSource('_timerId');
            sp(this._w, widthFor(kind), SETTLE);
            tw(this._accent, iris ? 0 : P.accentAlpha, 160);
            tw(this._iris, iris ? P.irisAlpha : 0, 160);
            tw(this._armA, 0, 120);
            tw(this._timerA, 0, 120, Ease.inQuad);
            for (let i = 0; i < GEOM.slots; i++) {
                sp(this._pres[i], 1, BARS);
                this._hts[i].jump(LIVE.has(prev) ? this._liveH[i] : this._hts[i].value);
                sp(this._hts[i], GEOM.barMin, SETTLE);
            }
            tw(this._barsA, 0.55, 120);
            tw(this._onTint, 1, 120);
            tw(this._glow, iris ? 0 : 0.2, 250, Ease.outQuad);
            tw(this._glowI, iris ? 0.2 : 0, 250, Ease.outQuad);
            tw(this._check, 0, 80);
            tw(this._clip, 0, 80);
            tw(this._warn, 0, 80);
            tw(this._dim, 0, 120);
            if (iris)
                sp(this._sparkle, 1, POP);
            else
                tw(this._sparkle, 0, 100);
            if (rm) {
                this._shimmerS.jump(0);
            } else {
                this._shimmerT0 = now + 120000;
                tw(this._shimmerS, 1, 200, Ease.outQuad, 120);
            }
            this._breathT0 = now;
            this._irisSpeed = iris && !rm ? 0.6 : 0;
            this._syncNeutral(140);
            this._addSource('_stillId', STILL_WORKING_MS, () => this._syncHeader());
            break;
        }
        case 'success':
        case 'copied':
        case 'empty':
        case 'error':
        case 'answer': {
            const glyphState = state !== 'empty';
            sp(this._w, GEOM.idleW, SETTLE);
            tw(this._shimmerS, 0, 100);
            tw(this._accent, 0, state === 'error' ? 160 : 200, Ease.inQuad);
            tw(this._iris, 0, state === 'error' ? 160 : 200, Ease.inQuad);
            tw(this._armA, 0, 120);
            tw(this._glow, 0, 200, Ease.outQuad);
            tw(this._glowI, 0, 200, Ease.outQuad);
            tw(this._sparkle, 0, 120, Ease.inQuad);
            tw(this._timerA, 0, 100, Ease.inQuad);
            tw(this._badge, 0, 100);
            tw(this._dim, 0, 120);
            if (glyphState) {
                // content converges to the centre and fades; the glyph takes over
                for (let i = 0; i < GEOM.slots; i++)
                    sp(this._pres[i], 0, SETTLE);
                tw(this._barsA, 0, state === 'error' ? 120 : 140, Ease.inCubic);
            } else {
                // empty: straight back to the resting glyph, no glyph, no sound
                for (let i = 0; i < GEOM.slots; i++) {
                    sp(this._pres[i], GEOM.idlePresence[i], BARS);
                    sp(this._hts[i], GEOM.idleHeights[i], SETTLE);
                }
                tw(this._barsA, 1, 160);
                tw(this._onTint, 0, 160);
            }
            tw(this._check, 0, 80);
            tw(this._clip, 0, 80);
            tw(this._warn, 0, 80);
            if (state === 'success') {
                if (rm)
                    tw(this._check, 1, 100);
                else
                    tw(this._check, 1, 260, Ease.outQuint, 120);
            } else if (state === 'copied') {
                this._clip.jump(0);
                if (rm)
                    tw(this._clip, 1, 100);
                else
                    this._clip.spring(1, POP, 60);
            } else if (state === 'error') {
                this._warn.jump(0);
                this._warnT0 = now;
                if (rm)
                    tw(this._warn, 1, 100);
                else
                    this._warn.spring(1, POP);
                // a deliberate refusal (secure field, daemon offline) flashes but leaves no
                // unread badge; a real failure is kept for the menu until it was seen
                if (opts.badge !== false) {
                    this._badgeOn = true;
                    this._lastError = {message: opts.message || 'Something went wrong', us: now};
                }
            } else if (state === 'answer') {
                // the command answered: its sparkle stays, centred, while the bubble shows it
                if (this._sparkle.value < 0.05)
                    this._sparkle.jump(0);
                sp(this._sparkle, 1, POP, 60);
            }
            this._irisSpeed = 0;
            this._syncNeutral(state === 'error' ? 160 : 200);
            this._scheduleReturn(HOLD_MS[state]);
            break;
        }
        case 'hint': {
            // a short visible hint in the capsule ("Select text first"): the capsule widens
            // to a label, no glyph, then returns to rest
            this._hintText = String(opts.label || opts.message || '');
            this._measureHint();
            this._hintActor.queue_repaint();
            sp(this._w, Math.ceil(2 * GEOM.padX + this._hintW), EXPAND);
            tw(this._shimmerS, 0, 100);
            tw(this._accent, 0, 160, Ease.inQuad);
            tw(this._iris, 0, 160, Ease.inQuad);
            tw(this._armA, 0, 120);
            tw(this._glow, 0, 200, Ease.outQuad);
            tw(this._glowI, 0, 200, Ease.outQuad);
            tw(this._sparkle, 0, 120, Ease.inQuad);
            tw(this._timerA, 0, 100, Ease.inQuad);
            tw(this._badge, 0, 100);
            tw(this._dim, 0, 120);
            tw(this._check, 0, 80);
            tw(this._clip, 0, 80);
            tw(this._warn, 0, 80);
            for (let i = 0; i < GEOM.slots; i++)
                sp(this._pres[i], 0, SETTLE);
            tw(this._barsA, 0, 120, Ease.inCubic);
            if (this._hintA.value < 0.05)
                this._hintA.jump(0);
            tw(this._hintA, 1, 160, Ease.outCubic, rm ? 0 : 110);
            this._irisSpeed = 0;
            this._syncNeutral(160);
            this._scheduleReturn(HOLD_MS.hint);
            break;
        }
        }

        this._syncHeader();
        this._syncAccessible();
        this._syncActions();
        this._kick(true);
    }

    _applyLiveTargets(noInput) {
        const P = this._pal;
        const iris = this._mode === 'command';
        if (noInput) {
            this._accent.tween(iris ? 0 : P.accentAlpha * 0.55, 200);
            this._iris.tween(iris ? P.irisAlpha * 0.55 : 0, 200);
            this._barsA.tween(0.5, 200);
        } else {
            this._accent.tween(iris ? 0 : P.accentAlpha, 140);
            this._iris.tween(iris ? P.irisAlpha : 0, 140);
            this._barsA.tween(1, 140);
        }
        this._kick();
    }

    _updateArm(progress) {
        const p = Math.max(0, Math.min(1, Number(progress)));
        if (!Number.isFinite(p))
            return;
        if (Math.abs(p - this._arm.value) > 0.08)
            this._arm.jump(p);
        else
            this._arm.jump(this._arm.value + (p - this._arm.value) * 0.5);
    }

    _scheduleReturn(ms) {
        this._clearSource('_returnId');
        this._addSource('_returnId', ms, () => {
            if (RESULT_STATES.includes(this._state))
                this._setState(this._online ? 'idle' : 'offline', {_auto: true});
        });
    }

    _syncNeutral(ms) {
        const P = this._pal;
        let v;
        switch (this._state) {
        case 'armed':
        case 'success':
        case 'copied':
        case 'error':
        case 'answer':
        case 'hint':
            v = P.glassAlpha;
            break;
        case 'listening':
        case 'locked':
        case 'processing':
            v = 0;
            break;
        default:
            v = this._open ? P.openAlpha : this._hover ? P.hoverAlpha : 0;
        }
        if (this._open && v < P.openAlpha && !LIVE.has(this._state) && this._state !== 'processing')
            v = P.openAlpha;
        this._neutral.tween(v, this._reduceMotion ? Math.min(ms, 100) : ms, Ease.outQuad);
    }

    // hands-free timer: text + width, updated on whole seconds
    _startTimer(startedUs) {
        this._startedUs = startedUs;
        this._clearSource('_timerId');
        this._timerTick();
    }

    _timerTick() {
        this._clearSource('_timerId');
        if (this._state !== 'locked')
            return;
        const el = GLib.get_monotonic_time() - this._startedUs;
        // a notice ("Esc again to discard") takes the timer's place, in the amber pill
        const text = this._notice ?? formatElapsed(Math.min(el, HANDSFREE_CAP_S * 1e6));
        const amber = !!this._notice || el >= (HANDSFREE_CAP_S - 60) * 1e6;
        if (text !== this._timerText || amber !== this._timerAmber) {
            this._timerText = text;
            this._timerAmber = amber;
            this._measureTimer();
            this._timerActor.queue_repaint();
            const w = this._lockedWidth();
            if (w !== this._w.target)
                (this._reduceMotion ? this._w.jump(w) : this._w.spring(w, EXPAND));
            this._kick();
        }
        const next = 1000 - Math.floor((el / 1000) % 1000) + 5;
        this._addSource('_timerId', next, () => this._timerTick());
    }

    _showNotice(text, ms = 2000) {
        this._notice = String(text);
        this._addSource('_noticeId', Math.max(100, Number(ms) || 2000), () => {
            this._notice = null;
            this._timerTick();
            this._syncHeader();
            this._syncAccessible();
        });
        this._timerTick();
    }

    _measureHint() {
        const layout = this._hintActor.create_pango_layout(this._hintText || ' ');
        layout.set_font_description(timerFontDesc());
        const [, logical] = layout.get_pixel_extents();
        this._hintW = Math.max(1, Math.ceil(logical.width));
    }

    _measureTimer() {
        const layout = this._timerActor.create_pango_layout(this._timerText || '0:00');
        layout.set_font_description(timerFontDesc());
        const attrs = new Pango.AttrList();
        attrs.insert(Pango.attr_font_features_new('tnum'));
        layout.set_attributes(attrs);
        const [, logical] = layout.get_pixel_extents();
        this._timerW = Math.max(1, Math.ceil(logical.width));
    }

    _lockedWidth() {
        const tw = this._timerW || 24;
        return Math.ceil(widthFor(this._mode === 'command' ? 'handsfree-command' : 'handsfree', tw));
    }

    _isLive() {
        return LIVE.has(this._state);
    }

    // ============================================================ frames ====
    _kick(immediate = false) {
        if (this._destroyed)
            return;
        if (!this._timeline) {
            this._timeline = Clutter.Timeline.new_for_actor(this._capsule, 1000);
            this._timeline.set_repeat_count(-1);
            this._timeline.connect('new-frame', () => this._onFrame());
        }
        if (!this._timeline.is_playing()) {
            this._lastUs = GLib.get_monotonic_time() - 16667;
            this._timeline.start();
            immediate = true;
        }
        if (immediate)
            this._onFrame(true);
    }

    _stopTicking() {
        this._timeline?.stop();
    }

    _onFrame(force = false) {
        if (this._destroyed)
            return;
        try {
            const now = GLib.get_monotonic_time();
            const live = this._isLive();
            const gap = live && this._reduceMotion ? FRAME_GAP_REDUCED_US : FRAME_GAP_US;
            if (!force && now - this._lastUs < gap)
                return;
            const dt = Math.min(0.05, Math.max(0, (now - this._lastUs) / 1e6)) / this._slowDown;
            this._lastUs = now;
            this.frameCount = (this.frameCount ?? 0) + 1;

            let moving = false;
            for (const a of this._anims) {
                if (a.step(dt))
                    moving = true;
            }
            let continuous = false;

            if (this._state === 'armed') {
                if (this._arm.value < 1) {
                    this._arm.jump(Math.min(1, this._arm.value + this._armRate * dt));
                    continuous = true;
                }
                const g = 0.6 * this._arm.value;
                if (this._armIris)
                    this._glowI.jump(g);
                else
                    this._glow.jump(g);
            }
            if (live) {
                const level = this._noInput ? 0 : this._follower.push(this._levelRaw, dt);
                const h = this._wave.step(level, now / 1e6, dt, this._reduceMotion);
                for (let i = 0; i < GEOM.slots; i++) {
                    this._liveH[i] = this._noInput ? GEOM.barMin : h[i];
                    this._hts[i].jump(this._liveH[i]);
                }
                const tau = 0.12;
                this._voice += (level - this._voice) * (1 - Math.exp(-dt / tau));
                const g = this._noInput ? 0 : this._reduceMotion ? 0.35 : 0.35 + 0.5 * this._voice;
                if (this._mode === 'command') {
                    this._glowI.jump(g);
                    this._glow.jump(0);
                } else {
                    this._glow.jump(g);
                    this._glowI.jump(0);
                }
                continuous = true;
            }
            if (this._irisSpeed > 0 && this._iris.value > 0.001) {
                this._irisPhase = (this._irisPhase + this._irisSpeed * dt) % 1;
                continuous = true;
            }
            if (this._shimmerS.value > 0.001 || (this._state === 'processing' && this._shimmerS.target > 0))
                continuous = true;
            if (this._state === 'processing' && this._mode === 'command' && !this._reduceMotion)
                continuous = true;
            if (this._state === 'error' && !this._reduceMotion && now - this._warnT0 < 400000)
                continuous = true;

            this._applyBarStyle();
            this._apply(now, live);
            if (!moving && !continuous && !force)
                this._stopTicking();
        } catch (e) {
            logError(e, 'Murmur indicator: frame');
            this._stopTicking();
        }
    }

    // push the model to the actors; repaint cairo layers only when their inputs changed
    _apply(now, live) {
        const P = this._pal;
        const c = this._capsule;
        const W = this._w.value;
        const ceilW = Math.max(GEOM.idleW, Math.ceil(W - 1e-3));
        // St.DrawingArea repaints synchronously, and again when its canvas is resized: on frames
        // where the 1-px width step resizes the layers, let the resize do the repaint
        const resized = ceilW !== c.widthPx;
        if (resized) {
            c.widthPx = ceilW;
            c.queue_relayout();
        }
        const repaint = a => {
            if (!resized)
                a.queue_repaint();
        };
        const s = c.get_resource_scale?.() || 1;
        const areaH = c.areaH || 28;
        const H = capsuleHeightFor(areaH);
        const f = {x0: GEOM.glowPad, y0: (areaH - H) / 2, W, H, s};
        this._frameGeom = f;

        // ---- layers
        const tintSig = [W, this._neutral.value, this._accent.value, this._iris.value,
            this._arm.value, this._armA.value, this._armIris ? 1 : 0, areaH];
        let irisMoved = false;
        if ((this._iris.value > 0.001 || (this._armIris && this._armA.value > 0.001)) && this._irisPhase !== this._painted.irisPhase) {
            if (!this._painted.irisUs || now - this._painted.irisUs >= IRIS_GAP_US)
                irisMoved = true;
        }
        if (irisMoved || !sameSig(tintSig, this._painted.tint)) {
            this._painted.tint = tintSig;
            this._painted.irisPhase = this._irisPhase;
            this._painted.irisUs = now;
            repaint(this._tintArea);
        }
        const vis = Math.min(1, this._neutral.value / P.glassAlpha + this._accent.value / P.accentAlpha +
            this._iris.value / P.irisAlpha);
        const tinted = Math.min(1, this._accent.value / P.accentAlpha + this._iris.value / P.irisAlpha);
        const rimSig = [W, vis, tinted, this._focus.value, areaH];
        if (!sameSig(rimSig, this._painted.rim)) {
            this._painted.rim = rimSig;
            this._rimVals = {vis, tinted, focus: this._focus.value};
            repaint(this._rimArea);
        }
        const glowTotal = (this._glow.value + this._glowI.value) * P.glowScale;
        const glowIris = this._glowI.value > this._glow.value;
        const glowOpacity = Math.round(Math.min(1, glowTotal) * 255);
        if (glowOpacity > 0) {
            const glowSig = [W, glowIris ? 1 : 0, areaH];
            if (!sameSig(glowSig, this._painted.glow)) {
                this._painted.glow = glowSig;
                this._glowIris = glowIris;
                repaint(this._glowArea);
            }
        }
        if (this._glowArea.opacity !== glowOpacity)
            this._glowArea.opacity = glowOpacity;

        const shimmerOn = this._shimmerS.value > 0.001 && now >= this._shimmerT0;
        let shimmerPos = -1;
        if (shimmerOn) {
            shimmerPos = (((now - this._shimmerT0) / 1e6) / 1.1) % 1;
            this._shimmerPos = shimmerPos;
            repaint(this._shimmerArea);
        }
        if (this._shimmerArea.visible !== shimmerOn)
            this._shimmerArea.visible = shimmerOn;

        // ---- content layout
        const pres = this._pres.map(a => a.value);
        const sparkle = Math.max(0, this._sparkle.value);
        const layout = layoutContent(f.x0, W, pres, Math.min(1, sparkle), this._timerW, this._timerA.value);
        const settledX = !this._w.active && !this._pres.some(a => a.active);
        const settledY = !live && !this._hts.some(a => a.active);
        const snapX = v => (settledX ? Math.round(v * s) / s : v);
        const dimA = 1 - (1 - P.dimAlpha) * this._dim.value;
        const barCy = c.barCy;
        let shimmerX = 0, shimmerBand = 1;
        if (shimmerOn) {
            const sc = shimmerCentre(f, shimmerPos);
            shimmerX = sc.x;
            shimmerBand = sc.band;
        }
        for (let i = 0; i < GEOM.slots; i++) {
            const b = this._barActors[i];
            const cache = this._barCache[i];
            const p = pres[i];
            let h = Math.max(GEOM.barW, this._hts[i].value * Math.min(1, Math.max(0, p) * 1.25));
            let ty = 0;
            if (settledY) {
                h = Math.max(1, Math.round(h * s)) / s;
                const top = barCy - h / 2;
                ty = Math.round(top * s) / s - top;
            }
            const x = snapX(layout.barCx[i] - GEOM.barW / 2);
            let a = this._barsA.value * Math.min(1, Math.max(0, p)) * dimA;
            if (shimmerOn) {
                const d = (layout.barCx[i] - shimmerX) / (shimmerBand * 0.75);
                a = Math.min(1, a + (1 - a) * this._shimmerS.value * Math.exp(-d * d));
            }
            const o = Math.round(Math.max(0, Math.min(1, a)) * 255);
            if (o !== cache.o) {
                cache.o = o;
                b.opacity = o;
                b.visible = o > 0;
            }
            if (o === 0)
                continue;
            // sub-pixel tolerances: a settling bar (e.g. decaying into a speech pause) stops
            // queueing redraws once the change is invisible (< 1/50 px)
            if (!(Math.abs(x - cache.x) < 0.01)) {
                cache.x = x;
                b.translation_x = x;
            }
            if (!(Math.abs(ty - cache.y) < 0.01)) {
                cache.y = ty;
                b.translation_y = ty;
            }
            const sy = h / GEOM.barMax;
            if (!(Math.abs(sy - cache.s) * GEOM.barMax < 0.02) || (settledY && sy !== cache.s)) {
                cache.s = sy;
                b.scale_y = sy;
            }
        }

        // ---- glyphs
        const g2 = GEOM.glyphBox / 2;
        const gcx = f.x0 + W / 2;
        const glyphX = cx => snapX(cx - g2);
        // sparkle (command): pop from 0.6, breathes while processing
        let breath = 0;
        if (this._state === 'processing' && this._mode === 'command' && !this._reduceMotion)
            breath = Math.sin(2 * Math.PI * ((now - this._breathT0) / 1e6) / 1.6);
        this._placeGlyph(this._sparkleActor, sparkle, glyphX(layout.sparkleCx), 0.6 + 0.4 * sparkle + 0.05 * breath,
            Math.min(1, sparkle) * (0.93 + 0.07 * breath));
        // check (draw-on: repaint while the dash grows)
        const chk = this._check.value;
        if (chk > 0.001 && Math.abs(chk - (this._painted.check ?? -1)) > 0.002) {
            this._painted.check = chk;
            this._checkActor.queue_repaint();
        }
        this._placeGlyph(this._checkActor, chk, glyphX(gcx), 1, chk > 0.001 ? 1 : 0);
        const clip = this._clip.value;
        this._placeGlyph(this._clipActor, clip, glyphX(gcx), 0.7 + 0.3 * clip, Math.min(1, clip));
        const warn = this._warn.value;
        let shake = 0;
        if (this._state === 'error' && !this._reduceMotion) {
            const t = (now - this._warnT0) / 1e6;
            if (t < 0.36)
                shake = 1.6 * Math.sin(2 * Math.PI * 7 * t) * Math.exp(-t / 0.12);
        }
        this._placeGlyph(this._warnActor, warn, glyphX(gcx) + shake, 0.7 + 0.3 * warn, Math.min(1, warn));
        // timer
        const ta = this._timerA.value;
        if (ta > 0.001) {
            const boxW = Math.ceil(this._timerW) + 2 * TIMER_PAD;
            if (c.timerBoxW !== boxW) {
                c.timerBoxW = boxW;
                c.queue_relayout();
                this._timerActor.queue_repaint();
            }
            this._timerActor.translation_x = snapX(layout.timerX - TIMER_PAD);
            this._timerActor.opacity = Math.round(Math.min(1, ta) * 255);
        }
        if (this._timerActor.visible !== ta > 0.001)
            this._timerActor.visible = ta > 0.001;
        // hint label (need_selection), centred
        const ha = this._hintA.value;
        if (ha > 0.001) {
            const boxW = Math.ceil(this._hintW) + 2 * TIMER_PAD;
            if (c.hintBoxW !== boxW) {
                c.hintBoxW = boxW;
                c.queue_relayout();
                this._hintActor.queue_repaint();
            }
            this._hintActor.translation_x = snapX(gcx - boxW / 2);
            this._hintActor.opacity = Math.round(Math.min(1, ha) * 255);
        }
        if (this._hintActor.visible !== ha > 0.001)
            this._hintActor.visible = ha > 0.001;
        // unread-error badge, top right of the resting glyph
        const bv = this._badge.value;
        if (bv > 0.001) {
            const bx = f.x0 + GEOM.idleW / 2 + (5 * GEOM.barPitch - (GEOM.barPitch - GEOM.barW)) / 2 + 0.5;
            const by = f.y0 + 4.2;
            const ox = Math.floor(bx) - 5, oy = Math.floor(by) - 5;
            const local = [bx - ox, by - oy];
            if (local[0] !== this._badgeLocal[0] || local[1] !== this._badgeLocal[1]) {
                this._badgeLocal = local;
                this._badgeActor.queue_repaint();
            }
            this._badgeActor.translation_x = ox;
            this._badgeActor.translation_y = oy;
            this._badgeActor.set_pivot_point(local[0] / 10, local[1] / 10);
            this._badgeActor.set_scale(bv, bv);
            this._badgeActor.opacity = Math.round(Math.min(1, bv) * 255);
        }
        if (this._badgeActor.visible !== bv > 0.001)
            this._badgeActor.visible = bv > 0.001;

        if (this.menu.isOpen && this._headerIconSig !== this._headerSig())
            this._headerIcon.queue_repaint();
    }

    // only touch actor properties that changed (each set queues a redraw)
    _placeGlyph(actor, v, x, scale, alpha) {
        const vis = v > 0.001 && alpha > 0.001;
        if (actor.visible !== vis)
            actor.visible = vis;
        if (!vis)
            return;
        if (actor._mx !== x) {
            actor._mx = x;
            actor.translation_x = x;
        }
        if (actor._ms !== scale) {
            actor._ms = scale;
            actor.set_scale(scale, scale);
        }
        const o = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
        if (actor._mo !== o) {
            actor._mo = o;
            actor.opacity = o;
        }
    }

    // =========================================================== painting ===
    _layerFrame(d) {
        const [w, h] = d.get_surface_size();
        const f = this._frameGeom ?? {x0: GEOM.glowPad, W: this._w.value};
        const H = capsuleHeightFor(h);
        return {x0: GEOM.glowPad, y0: (h - H) / 2, W: Math.min(f.W, w - 2 * GEOM.glowPad + 1), H, s: d.get_resource_scale?.() || 1};
    }

    _paintGlow(cr, d) {
        drawGlow(cr, this._layerFrame(d), this._pal, {iris: this._glowIris, irisPhase: this._irisPhase});
    }

    _paintTint(cr, d) {
        drawTint(cr, this._layerFrame(d), this._pal, {
            fillNeutral: this._neutral.value,
            fillAccent: this._accent.value,
            fillIris: this._iris.value,
            irisPhase: this._irisPhase,
            armFill: this._arm.value,
            armAlpha: this._armA.value,
            armIris: this._armIris,
        });
    }

    _paintRim(cr, d) {
        drawRim(cr, this._layerFrame(d), this._pal, this._rimVals ?? {vis: 0, tinted: 0, focus: 0});
    }

    _paintShimmer(cr, d) {
        drawShimmer(cr, this._layerFrame(d), this._pal, this._shimmerPos ?? -1, this._shimmerS.value);
    }

    // timer box = text + TIMER_PAD each side; last minute of the hands-free cap: amber pill with
    // near-black digits (amber text on the blue tint would be ~2:1)
    _paintTimer(cr, d) {
        if (!this._timerText)
            return;
        const [w, h] = d.get_surface_size();
        const layout = timerLayout(cr, this._timerText);
        const [, logical] = layout.get_pixel_extents();
        const ty = Math.round((h - logical.height) / 2);
        let fg = this._iris.target > this._accent.target ? this._pal.onIris : this._pal.onAccent;
        if (this._timerAmber) {
            roundRect(cr, 0.5, ty + 0.5, w - 1, logical.height, logical.height / 2);
            setC(cr, this._pal.amber);
            cr.fill();
            fg = [0.114, 0.114, 0.122, 1];
        }
        fillLayout(cr, layout, TIMER_PAD, ty, [fg[0], fg[1], fg[2], 0.97]);
    }

    _paintHint(cr, d) {
        if (!this._hintText)
            return;
        const [, h] = d.get_surface_size();
        const layout = timerLayout(cr, this._hintText);
        const [, logical] = layout.get_pixel_extents();
        const ty = Math.round((h - logical.height) / 2);
        const ink = this._pal.ink;
        fillLayout(cr, layout, TIMER_PAD, ty, [ink[0], ink[1], ink[2], 0.97]);
    }

    _headerSig() {
        return `${this._state}|${this._mode}|${this._noInput}|${this._paused}|${this._palSig}`;
    }

    _paintHeaderIcon(cr, a) {
        this._headerIconSig = this._headerSig();
        const [w, h] = a.get_surface_size();
        const P = this._pal;
        const H = 22, W = 30, x0 = (w - W) / 2, y0 = (h - H) / 2;
        const cx = x0 + W / 2, cy = y0 + H / 2;
        const st = this._state, cmd = this._mode === 'command';
        const live = ['listening', 'locked', 'processing'].includes(st);
        const f = {x0, y0, W, H, s: a.get_resource_scale?.() || 1};
        const tinted = live || (st === 'armed');
        if (tinted && cmd)
            drawTint(cr, f, P, {fillNeutral: 0, fillAccent: 0, fillIris: P.irisAlpha, irisPhase: 0.15, armFill: 0, armAlpha: 0});
        else if (tinted)
            drawTint(cr, f, P, {fillNeutral: 0, fillAccent: P.accentAlpha, fillIris: 0, armFill: 0, armAlpha: 0});
        else
            drawTint(cr, f, P, {fillNeutral: 0.10, fillAccent: 0, fillIris: 0, armFill: 0, armAlpha: 0});
        drawRim(cr, f, P, {vis: 1, tinted: tinted ? 1 : 0, focus: 0});
        const white = [1, 1, 1, 1];
        const ink = tinted ? white : [0.925, 0.929, 0.949, 1];
        switch (st) {
        case 'success':
            drawCheck(cr, cx, cy, ink, 1);
            break;
        case 'copied':
            drawClipboard(cr, cx, cy, ink);
            break;
        case 'error':
        case 'hint':
            drawWarning(cr, cx, cy, P, 0.85);
            break;
        case 'answer':
            drawSparkle(cr, cx, cy, ink, 0.95);
            break;
        case 'offline':
            drawWaveGlyph(cr, cx, cy, withAlpha(ink, 0.35), [3, 3, 3, 3, 3]);
            break;
        default:
            if (cmd && tinted)
                drawSparkle(cr, cx, cy, ink, 0.95);
            else
                drawWaveGlyph(cr, cx, cy, this._paused ? withAlpha(ink, 0.4) : ink);
        }
    }

    _paintRowGlyph(cr, a, mode) {
        const [w, h] = a.get_surface_size();
        const sec = [0.647, 0.663, 0.718, 1];     // #a5a9b7 secondary label
        if (mode === 'command' || mode === 'write')
            drawSparkle(cr, w / 2, h / 2, sec, 0.82);
        else
            drawWaveGlyph(cr, w / 2, h / 2, sec, [3, 6, 10, 6, 3]);
    }

    // ============================================================== menu ====
    _syncAll() {
        this._cleanItem?.setToggleState(this._getBool('clean-dictation', true));
        this._polishSeg?.setValue(this._getString('polish-mode', 'smart'));
        this._accuracyItem?.setToggleState(this._getBool('accuracy-mode', false));
        this._holdSeg?.setValue(this._getInt('hold-threshold-ms', 1000));
        this._soundsItem?.setToggleState(this._getBool('sounds', true));
        this._muteItem?.setToggleState(this._getBool('mute-audio', true));
        this._pauseItem?.setToggleState(this._getBool('paused', false));
        this._syncHeader();
        this._syncHistory();
        this._syncInfo();
        this._syncAlerts();
        this._syncActions();
    }

    // ------------------------------------------------- badge / attention ----
    /** A setup problem the capsule shows at rest (amber badge) until it is fixed. */
    _attention() {
        if (!this._remapOk)
            return 'Side buttons need a one-time setup';
        const s = this._status ?? {};
        if (s.auth === 'expired')
            return 'Azure sign-in expired';
        if (s.auth && s.auth !== 'ok' && this._authBadSinceUs &&
            GLib.get_monotonic_time() - this._authBadSinceUs >= AUTH_ERROR_GRACE_MS * 1000)
            return s.region === 'Harbor' ? 'Check Harbor token' : 'Azure sign-in failed';
        return null;
    }

    _badgeWanted() {
        return this._badgeOn || !!this._attention();
    }

    /** Re-evaluate the resting badge (status / remap changes while idle). */
    _syncBadge() {
        if (this._destroyed || this._state !== 'idle')
            return;
        const want = this._badgeWanted();
        if (want && this._badge.target < 1) {
            if (this._reduceMotion)
                this._badge.jump(1);
            else
                this._badge.spring(1, POP);
            this._kick();
        } else if (!want && this._badge.target > 0) {
            this._badge.tween(0, 120);
            this._kick();
        }
    }

    _syncActions() {
        if (this._startItem)
            this._startItem.visible = !this._online;
    }

    _errorAge() {
        const s = Math.max(0, (GLib.get_monotonic_time() - (this._lastError?.us ?? 0)) / 1e6);
        if (s < 45)
            return 'just now';
        if (s < 3600)
            return `${Math.max(1, Math.round(s / 60))} min ago`;
        return `${Math.round(s / 3600)} h ago`;
    }

    _statusLine() {
        const st = this._state, cmd = this._mode === 'command', o = this._opts ?? {};
        const s = this._status ?? {};
        const msg = typeof o.message === 'string' && o.message ? o.message : null;
        switch (st) {
        case 'armed':
            return [cmd ? 'Keep holding for a command…' : 'Keep holding to dictate…', false];
        case 'listening':
            if (this._noInput)
                return [`No sound from ${s.mic || 'the microphone'}`, true];
            return [cmd ? 'Listening for a command…' : 'Listening…', false];
        case 'locked':
            if (this._notice)
                return [this._notice, true];
            return [cmd ? 'Hands-free command — click a side button to finish' : 'Hands-free — press Enter or click a side button to finish', false];
        case 'processing':
            return [cmd ? 'Working on it…' : 'Transcribing…', false];
        case 'success':
            return [msg ?? 'Inserted', false];
        case 'copied':
            return [msg ?? 'Copied — press Ctrl+V to paste', false];
        case 'empty':
            return [msg ?? 'Didn’t catch anything', false];
        case 'error':
            return [msg ?? 'Something went wrong', true];
        case 'answer':
            return [msg ? `Answer: ${msg}` : 'Answer shown under the capsule', false];
        case 'hint':
            return [msg ?? 'Select the text to change first', true];
        case 'offline':
            return ['Murmur service isn’t running', true];
        }
        if (this._lastError && (this._badgeOn || this._showLastError))
            return [this._lastError.message, true];
        if (this._paused)
            return ['Paused — side buttons just paste and copy', false];
        if (s.auth && s.auth !== 'ok')
            return [s.region === 'Harbor' ? 'Check Harbor token' : s.auth === 'expired' ? 'Azure sign-in expired' : 'Azure sign-in failed', true];
        if (!this._remapOk)
            return ['Side buttons need the remap (see below)', true];
        if (s.ready === false)
            return ['Not ready — check the microphone', true];
        return ['Ready — hold the rear button to dictate', false];
    }

    _detailLine() {
        const st = this._state, s = this._status ?? {};
        if (LIVE.has(st) && this._partial)
            return this._partial;
        if (LIVE.has(st) || st === 'armed')
            return s.mic ? `Microphone: ${s.mic}` : '';
        if (st === 'processing') {
            const since = (GLib.get_monotonic_time() - this._stateSinceUs) / 1000;
            return since >= STILL_WORKING_MS - 50 ? 'Still working…' : '';
        }
        if (st === 'error')
            return s.auth && s.auth !== 'ok' ? s.auth_message || '' : '';
        if (st === 'answer')
            return 'Copy or insert it from the card under the capsule';
        if (st === 'copied')
            return 'Click the rear button or press Ctrl+V to paste';
        if (st === 'hint')
            return 'Then hold the front button again';
        if (st === 'offline') {
            if (this._lastError && (this._badgeOn || this._showLastError))
                return `${this._lastError.message} · ${this._errorAge()}`;
            return 'systemctl --user start murmurd';
        }
        if (this._lastError && (this._badgeOn || this._showLastError))
            return `Last dictation · ${this._errorAge()}`;
        if (s.auth && s.auth !== 'ok')
            return s.auth_message || 'Run az login, then try again';
        if (this._paused)
            return 'Turn off “Pause Murmur” to dictate again';
        return 'Hold the front button for an AI command';
    }

    _syncHeader() {
        if (!this._statusLabel)
            return;
        const [text, warn] = this._statusLine();
        this._statusLabel.text = text;
        if (warn)
            this._statusLabel.add_style_class_name('murmur-status-warn');
        else
            this._statusLabel.remove_style_class_name('murmur-status-warn');
        const detail = this._detailLine();
        this._detailLabel.text = detail;
        this._detailLabel.visible = detail !== '';
        // last release -> text latency; hidden while the service is down (it would be stale)
        const ms = Number(this._status?.last_total_ms) || Number(this._history?.[0]?.total_ms) || 0;
        this._chip.text = ms > 0 ? `${Math.round(ms)} ms` : '';
        this._chip.visible = ms > 0 && this._online;
        if (this.menu.isOpen)
            this._headerIcon.queue_repaint();
    }

    _syncHistory() {
        if (!this._recentRows)
            return;
        const now = Date.now();
        const items = this._history ?? [];
        for (let i = 0; i < this._recentRows.length; i++) {
            const row = this._recentRows[i];
            const it = items[i];
            const text = it ? String(it.text ?? '').replace(/\s+/g, ' ').trim() : '';
            if (!it || !text) {
                row.visible = false;
                row._murmurValue = null;
                continue;
            }
            row._murmurValue = String(it.text);
            row._murmurText.text = text;
            row._murmurAge.text = ageText(it.ts, now);
            if (row._murmurMode !== it.mode) {
                row._murmurMode = it.mode;
                row._murmurGlyph.queue_repaint();
            }
            row.accessible_name = `Recent ${it.mode === 'dictate' ? 'dictation' : 'command'}, ${row._murmurAge.text}: ${text}`;
            row.visible = true;
        }
        this._emptyRow.visible = !items.some(it => String(it?.text ?? '').trim());
    }

    _syncInfo() {
        if (!this._micRow)
            return;
        const s = this._status ?? {};
        this._micRow._murmurValue.text = s.mic || '—';
        // the polish model actually used: accuracy mode switches it per session (Arm quality);
        // a daemon that reports its accurate model (status llm_accurate_model) is believed
        const llm = this._getBool('accuracy-mode', false) ? s.llm_accurate_model || s.llm_model : s.llm_model;
        const harbor = s.region === 'Harbor';
        this._cleanItem.visible = s.live_typing === true && s.clean_dictation === true;
        const polishRow = this._polishSeg?.get_parent();
        if (polishRow)
            polishRow.visible = !harbor;
        if (this._accuracyItem)
            this._accuracyItem.visible = !harbor;
        const models = harbor ? `${prettyModel(s.stt_model)} · Commands: ${prettyModel(llm)}` :
            [prettyModel(s.stt_model), prettyModel(llm)].filter(Boolean).join(' · ');
        this._modelRow._murmurValue.text = models || '—';
    }

    _syncAlerts() {
        if (!this._remapRow)
            return;
        this._remapRow.visible = !this._remapOk;
        const s = this._status ?? {};
        const authBad = !!s.auth && s.auth !== 'ok';
        this._authRow.visible = authBad;
        if (authBad && s.region === 'Harbor') {
            this._authRow._murmurTitle.text = 'Check Harbor token';
            this._authRow._murmurSub.text = s.auth_message || 'Check harbor/chatgpt.token';
        } else if (authBad) {
            this._authRow._murmurTitle.text = s.auth === 'expired' ? 'Azure sign-in expired' : 'Azure sign-in failed';
            this._authRow._murmurSub.text = `${s.auth_message || 'Run az login, then try again'} · click to copy “az login”`;
        }
    }

    _syncAccessible() {
        const st = this._state, cmd = this._mode === 'command';
        let name;
        switch (st) {
        case 'armed': name = 'Murmur, keep holding to start'; break;
        case 'listening': name = cmd ? 'Murmur, listening for a command' : 'Murmur, listening for dictation'; break;
        case 'locked':
            name = cmd ? 'Murmur, hands-free command' : 'Murmur, hands-free dictation';
            if (this._notice)
                name += `. ${this._notice}`;
            break;
        case 'processing': name = cmd ? 'Murmur, working on the command' : 'Murmur, transcribing'; break;
        case 'success': name = 'Murmur, text inserted'; break;
        case 'copied': name = 'Murmur, text copied to the clipboard'; break;
        case 'empty': name = 'Murmur, didn’t catch anything'; break;
        case 'error': name = `Murmur, error: ${this._opts?.message || 'something went wrong'}`; break;
        case 'answer': name = `Murmur, answer: ${String(this._opts?.message ?? '').slice(0, 300)}`; break;
        case 'hint': name = `Murmur, ${this._opts?.message || 'select the text to change first'}`; break;
        case 'offline': name = 'Murmur, service not running'; break;
        default:
            name = this._paused ? 'Murmur, paused'
                : 'Murmur, ready. Hold the rear side button to dictate, or the front side button for a command';
        }
        if (st === 'idle' || st === 'offline') {
            if (this._lastError && (this._badgeOn || this._showLastError))
                name += `. Last error: ${this._lastError.message}`;
            const attention = this._attention();
            if (attention)
                name += `. ${attention}, open the menu for details`;
        }
        if (this.accessible_name !== name)
            this.accessible_name = name;
    }

    // ============================================================ actions ===
    _copyText(text, flash = true) {
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        if (flash && (this._state === 'idle' || this._state === 'offline'))
            this._setState('copied', {message: 'Copied to the clipboard'});
    }

    _copyRemapCommand() {
        const candidates = [];
        if (this._extension?.path)
            candidates.push(`${this._extension.path}/${REMAP_FILE}`, `${this._extension.path}/packaging/${REMAP_FILE}`);
        candidates.push(GLib.build_filenamev([GLib.get_user_data_dir(), 'murmur', REMAP_FILE]),
            GLib.build_filenamev([GLib.get_home_dir(), 'SETUPS', 'murmur', 'packaging', REMAP_FILE]));
        const file = candidates.find(p => GLib.file_test(p, GLib.FileTest.EXISTS)) ?? `packaging/${REMAP_FILE}`;
        const q = GLib.shell_quote(file);
        this._copyText(`sudo install -m 644 ${q} /etc/udev/hwdb.d/ && sudo systemd-hwdb update && ` +
            'sudo udevadm trigger --action=change --subsystem-match=input');
    }

    _openHistory() {
        const path = HISTORY_FILE();
        const dir = GLib.path_get_dirname(path);
        const target = GLib.file_test(path, GLib.FileTest.EXISTS) ? path
            : GLib.file_test(dir, GLib.FileTest.IS_DIR) ? dir : null;
        if (!target) {
            log('Murmur indicator: no history file yet');
            return;
        }
        try {
            const ctx = global.create_app_launch_context(0, -1);
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(target).get_uri(), ctx);
        } catch (e) {
            logError(e, 'Murmur indicator: open history');
        }
    }

    _diagnostics() {
        const s = this._status ?? {};
        const yn = v => (v === undefined ? 'unknown' : v ? 'yes' : 'no');
        const keys = ['polish-mode', 'accuracy-mode', 'hold-threshold-ms', 'arm-delay-ms', 'sounds', 'mute-audio', 'paused',
            'restore-clipboard', 'dictate-key', 'command-key'];
        const settings = keys.filter(k => this._hasKey(k)).map(k => {
            try {
                return `${k}=${this._settings.get_value(k).print(false)}`;
            } catch {
                return `${k}=?`;
            }
        }).join(' ');
        const panelH = Main.panel?.height ?? '?';
        return [
            `Murmur diagnostics — ${GLib.DateTime.new_now_local().format('%Y-%m-%d %H:%M:%S')}`,
            `GNOME Shell ${Config.PACKAGE_VERSION} · indicator state ${this._state}/${this._mode} · daemon ${this._online ? 'online' : 'offline'}${s.version ? ` (v${s.version})` : ''}`,
            `ready ${yn(s.ready)} · auth ${s.auth ?? 'unknown'}${s.auth_message ? ` (${s.auth_message})` : ''} · warm ${yn(s.warm)} · region ${s.region ?? 'unknown'}`,
            `microphone ${s.mic ?? 'unknown'}`,
            `stt ${s.stt_model ?? 'unknown'} · llm ${s.llm_model ?? 'unknown'} · last ${s.last_total_ms ?? '—'} ms`,
            `side-button remap ${this._remapOk ? 'installed' : 'NOT installed'}`,
            `settings ${settings || '(schema unavailable)'}`,
            `history entries shown ${this._history.length} · accent ${this._pal.accentName} · animations ${this._reduceMotion ? 'reduced' : 'on'} · high contrast ${this._pal.highContrast ? 'on' : 'off'} · panel ${panelH} px · scale ${this._capsule.get_resource_scale?.() ?? 1}`,
        ].join('\n');
    }

    // ============================================================ sources ===
    _addSource(field, ms, fn) {
        this._clearSource(field);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, Math.round(ms)), () => {
            this._sources.delete(id);
            if (this[field] === id)
                this[field] = 0;
            if (!this._destroyed) {
                try {
                    fn();
                } catch (e) {
                    logError(e, 'Murmur indicator: timer');
                }
            }
            return GLib.SOURCE_REMOVE;
        });
        this[field] = id;
        this._sources.add(id);
    }

    _clearSource(field) {
        const id = this[field];
        if (id) {
            GLib.source_remove(id);
            this._sources.delete(id);
        }
        this[field] = 0;
    }
});

function sameSig(a, b) {
    if (!b || a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (Math.abs(a[i] - b[i]) > 1e-4)
            return false;
    }
    return true;
}

function withAlpha(c, a) {
    return [c[0], c[1], c[2], a];
}

