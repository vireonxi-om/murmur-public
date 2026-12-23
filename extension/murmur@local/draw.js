// Murmur — drawing + motion helpers for the top-bar capsule (ext-ui track).
//
// Pure cairo / PangoCairo plus a little maths, no GNOME Shell imports, so the same code runs
// inside the extension (St.DrawingArea 'repaint' handlers) and in standalone gjs scripts.
// Derived from research/design-spec-draw.js (geometry, palette, glyphs) and restructured for the
// layered capsule in indicator.js:
//
//   glow   (cairo, full strength)  repainted when the capsule width changes; intensity = actor opacity
//   tint   (cairo)                 neutral glass / accent / iridescent fills + armed progress fill
//   rim    (cairo)                 sheen, 1-px rim, hairline border, keyboard-focus ring
//   shimmer(cairo)                 processing light band (only while processing)
//   bars   (7 St.Widget)           live waveform: scale_y / translation_x / opacity only (GPU)
//   glyphs (small cairo actors)    sparkle, check, doc.on.doc, warning, timer, badge: drawn once,
//                                  animated with scale / translation / opacity (GPU)
//
// Units are logical px. St.DrawingArea applies the resource scale as a cairo device scale; `s`
// (physical px per logical px) is only used to snap edges and to draw 1-physical-px hairlines.

import Cairo from 'gi://cairo';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';

// ---------------------------------------------------------------- geometry --
export const GEOM = {
    glowPad: 3,          // horizontal room either side of the capsule for the outer glow
    padX: 8,             // inner horizontal padding of an expanded capsule
    idleW: 28,           // capsule width at rest (glass only visible on hover/open/armed/...)
    barW: 2,             // bar thickness
    barPitch: 4,         // bar centre-to-centre distance (2 px gap)
    barMin: 3,           // silent bar = 2 x 3 px pill ("dot")
    barMax: 12,          // loudest bar
    slots: 7,            // bar slots; the idle glyph uses the middle five
    // Resting glyph: all EVEN heights so every bar sits on the capsule's integer centre line and
    // is pixel-crisp at 1x (5/8/12/8/5 would put the odd bars on half pixels).
    idleHeights: [3, 4, 8, 12, 8, 4, 3],
    idlePresence: [0, 1, 1, 1, 1, 1, 0],
    weights: [0.42, 0.66, 0.88, 1.0, 0.88, 0.66, 0.42],   // centre-weighted envelope
    rippleMs: 42,        // live waveform: each slot away from the centre sees the level this much later
    sparkle: 13,         // command-mode glyph box (logical)
    sparkleGap: 5,
    timerGap: 6,
    timerFont: 11,       // Inter Semi Bold, tabular figures
    glyphBox: 16,        // size of the small glyph actors (check / copy / warning / sparkle)
};

export function capsuleHeightFor(panelHeight) {
    // GNOME's own screen-recording capsule sits 3 px inside the bar: 28 px panel -> 22 px capsule.
    return Math.max(18, Math.min(26, Math.round(panelHeight - 6)));
}

export function barsGroupWidth(n = GEOM.slots) {
    return n * GEOM.barW + (n - 1) * (GEOM.barPitch - GEOM.barW);   // 7 -> 26 px, 5 -> 18 px
}

// kind: 'idle' | 'dictation' | 'command' | 'handsfree' | 'handsfree-command'
export function widthFor(kind, timerW = 24) {
    const {padX, sparkle, sparkleGap, timerGap, idleW} = GEOM;
    const bars = barsGroupWidth();
    switch (kind) {
    case 'dictation': return padX + bars + padX;                                          // 42
    case 'command': return padX + sparkle + sparkleGap + bars + padX;                     // 60
    case 'handsfree': return padX + bars + timerGap + timerW + padX;                      // 72 at "0:12"
    case 'handsfree-command': return padX + sparkle + sparkleGap + bars + timerGap + timerW + padX;
    default: return idleW;                                                                // 28
    }
}

// Content layout inside a capsule of width W starting at x0 (logical px). Mirrors the reference
// renderer: [sparkle][gap][bars][gap][timer], centred as one group.
//   presence[i] 0..1 (slot visibility), sparkle 0..1, timerW (px, 0 = none), timerA 0..1
// Returns {sparkleCx, barCx[], barsSpan, timerX}.
export function layoutContent(x0, W, presence, sparkle, timerW, timerA) {
    const {barW, barPitch} = GEOM;
    let barsSpan = 0;
    for (const p of presence)
        barsSpan += p * barPitch;
    barsSpan = Math.max(0, barsSpan - (barPitch - barW));
    // the sparkle-to-bars gap goes away with the bars (answer state: sparkle alone, centred)
    const gapFrac = Math.min(1, barsSpan / (2 * barPitch));
    const sparkleSpan = sparkle * (GEOM.sparkle + GEOM.sparkleGap * gapFrac);
    const timerSpan = timerW > 0 ? timerA * (GEOM.timerGap + timerW) : 0;
    const content = sparkleSpan + barsSpan + timerSpan;
    let cx = x0 + (W - content) / 2;
    const sparkleCx = cx + GEOM.sparkle / 2 * sparkle;
    cx += sparkleSpan;
    const barCx = [];
    let bx = cx;
    for (const p of presence) {
        barCx.push(bx + (p * barPitch) / 2 - (barPitch - barW) / 2);
        bx += p * barPitch;
    }
    return {sparkleCx, barCx, barsLeft: cx, barsSpan, timerX: cx + barsSpan + GEOM.timerGap * timerA};
}

// ------------------------------------------------------------------ colour --
export const hex = (h, a = 1) => {
    const v = h.replace('#', '');
    return [parseInt(v.slice(0, 2), 16) / 255, parseInt(v.slice(2, 4), 16) / 255,
        parseInt(v.slice(4, 6), 16) / 255, a];
};
export const withA = (c, a) => [c[0], c[1], c[2], a];
export const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
export const css = (c, a = c[3] ?? 1) =>
    `rgba(${Math.round(c[0] * 255)}, ${Math.round(c[1] * 255)}, ${Math.round(c[2] * 255)}, ${+a.toFixed(3)})`;

// Apple "unified" system colours (HIG Color > Specifications, 2025-06 update):
// [default dark, default light, increased-contrast dark, increased-contrast light].
// GNOME accent names map onto them; slate -> systemGray.
export const APPLE = {
    blue: ['#0091FF', '#0088FF', '#5CB8FF', '#1E6EF4'],
    teal: ['#00D2E0', '#00C3D0', '#3BDDEC', '#008198'],
    green: ['#30D158', '#34C759', '#4AD968', '#008932'],
    yellow: ['#FFD600', '#FFCC00', '#FEDF43', '#A16A00'],
    orange: ['#FF9230', '#FF8D28', '#FFA056', '#C55300'],
    red: ['#FF4245', '#FF383C', '#FF6165', '#E9152D'],
    pink: ['#FF375F', '#FF2D55', '#FF8AC4', '#E7124D'],
    purple: ['#DB34F2', '#CB30E0', '#EA8DFF', '#B02FC2'],
    slate: ['#8E8E93', '#8E8E93', '#AEAEB2', '#6C6C70'],
    brown: ['#B78A66', '#AC7F5E', '#DBA679', '#956D51'],
};

// Command-mode "intelligence" spectrum (blue -> purple -> pink -> coral, after Apple
// Intelligence's glow; not an Apple spec). Chosen so white content keeps >= 3.75:1 on every stop
// over the dark bar WITHOUT a black dimming layer (the pastel #FFBA71 of the community palette
// needed 12 % black and turned tan/muddy on the real panel). Light/IC variants are darker.
const IRIS = {
    dark: ['#6E86FF', '#A86BFF', '#F25DB5', '#FF7A59'],
    light: ['#5E6BF0', '#9A4FE0', '#E8475A', '#E8892B'],
};
export const IRIS_PERIOD = 88;     // px per spectrum cycle (fixed, so width changes never stretch it)

function relLum([r, g, b]) {
    const f = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function contrast(a, b) {
    const [l1, l2] = [relLum(a), relLum(b)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
}
export const over = (fg, bg) => fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3]));

// ink: the panel's foreground colour (read from the button's theme node: it already includes the
// user theme and dash2dock-lite's forced panel colour). accent: GNOME accent name.
export function makePalette({ink = [1, 1, 1, 1], accent = 'blue', highContrast = false} = {}) {
    const darkBar = relLum(ink) > 0.5;                        // light ink => dark bar
    const col = APPLE[accent] ?? APPLE.blue;
    const pick = c => hex(c[(highContrast ? 2 : 0) + (darkBar ? 0 : 1)]);
    const barBg = darkBar ? hex('#1E1E21') : hex('#ECECEF');  // effective bar colour, for contrast maths
    const white = hex('#FFFFFF'), black = hex('#1D1D1F');
    const accentC = pick(col);
    const accentAlpha = highContrast ? 1.0 : darkBar ? 0.80 : 0.92;
    const accentEff = over(withA(accentC, accentAlpha), barBg);
    const onAccent = contrast(white, accentEff) >= 3 ? white : black;
    const irisStops = (darkBar && !highContrast ? IRIS.dark : IRIS.light).map(h => hex(h));
    const irisAlpha = highContrast ? 1.0 : darkBar ? 0.78 : 0.92;
    // HIG (Materials): over bright content add a dark dimming layer. Pick the smallest dimming
    // that keeps white content >= 3.2:1 on every stop.
    let irisDim = 0;
    const irisEff = (c, d) => over([0, 0, 0, d], over(withA(c, irisAlpha), barBg)).concat(1);
    while (irisDim < 0.6 && Math.min(...irisStops.map(c => contrast(white, irisEff(c, irisDim)))) < 3.2)
        irisDim += 0.02;
    // Warning glyph: the light-bar default orange is only ~2:1, use the IC variant there.
    const amber = hex(darkBar ? APPLE.orange[highContrast ? 2 : 0] : APPLE.orange[3]);
    return {
        darkBar, highContrast, ink: withA(ink, 1), barBg, accentName: accent,
        hoverAlpha: darkBar ? 0.12 : 0.08,       // idle hover capsule
        openAlpha: darkBar ? 0.20 : 0.14,        // menu open / pressed
        glassAlpha: darkBar ? 0.14 : 0.07,       // neutral glass (armed, success, error)
        neutral: darkBar ? white : hex('#000000'),
        accent: accentC, accentAlpha, onAccent,
        armAlpha: highContrast ? 0.75 : darkBar ? 0.46 : 0.55,   // armed progress fill
        iris: irisStops, irisAlpha, irisDim, onIris: white,
        sheenTop: highContrast ? 0 : darkBar ? 0.16 : 0.30,     // white sheen at the top edge
        shadeBottom: highContrast ? 0 : darkBar ? 0.08 : 0.04,  // black shade at the bottom edge
        rimTop: darkBar ? 0.34 : 0.65,           // 1 px inner rim, top
        rimBottom: darkBar ? 0.06 : 0.10,
        border: darkBar ? withA(white, highContrast ? 0.55 : 0.12) : hex('#000000', highContrast ? 0.6 : 0.10),
        glowScale: highContrast ? 0 : 1,         // IC: no glow
        amber,
        punch: hex('#1D1D1F', 0.92),             // glyph cut-outs (warning "!")
        dimAlpha: 0.35,                          // Apple's disabled opacity
        shimmerAlpha: darkBar ? 0.22 : 0.35,
        focus: hex('#0091FF'),
    };
}

// periodic 4-colour spectrum, u in [0,1)
export function irisAt(pal, u) {
    const n = pal.iris.length;
    const x = ((u % 1) + 1) % 1 * n;
    const i = Math.floor(x);
    const t = x - i;
    const e = t * t * (3 - 2 * t);    // smoothstep between stops
    return mix(pal.iris[i], pal.iris[(i + 1) % n], e);
}

// ------------------------------------------------------------------ shapes --
export function capsulePath(cr, x, y, w, h) {
    const r = h / 2;
    w = Math.max(w, h);
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    cr.arc(x + r, y + r, r, Math.PI / 2, 3 * Math.PI / 2);
    cr.closePath();
}

export function roundRect(cr, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

// Four-point star with concave sides (SF Symbols "sparkle" family look).
export function starPath(cr, cx, cy, R, k = 0.16) {
    const tips = [[0, -R], [R, 0], [0, R], [-R, 0]];
    cr.moveTo(cx + tips[0][0], cy + tips[0][1]);
    for (let i = 0; i < 4; i++) {
        const a = tips[i], b = tips[(i + 1) % 4];
        const q = [(a[0] + b[0]) * k, (a[1] + b[1]) * k];          // control near the centre
        const c1 = [a[0] + 2 / 3 * (q[0] - a[0]), a[1] + 2 / 3 * (q[1] - a[1])];
        const c2 = [b[0] + 2 / 3 * (q[0] - b[0]), b[1] + 2 / 3 * (q[1] - b[1])];
        cr.curveTo(cx + c1[0], cy + c1[1], cx + c2[0], cy + c2[1], cx + b[0], cy + b[1]);
    }
    cr.closePath();
}

export const setC = (cr, c, a = 1) => cr.setSourceRGBA(c[0], c[1], c[2], (c[3] ?? 1) * a);

// --------------------------------------------------------- capsule layers --
// Every layer function takes the same "frame" object:
//   f = {x0, y0, W, H, s}   capsule rect in the layer's coordinates (logical px), resource scale
// plus the model fields it needs.

// 1. glow: three inflated capsules outside the capsule, at FULL strength (the layer's actor
// opacity carries the live intensity, so voice-driven glow never repaints).
export function drawGlow(cr, f, pal, {iris = false, irisPhase = 0} = {}) {
    const {x0, y0, W, H} = f;
    cr.save();
    cr.setFillRule(Cairo.FillRule.EVEN_ODD);
    capsulePath(cr, x0 - 4, y0 - 4, W + 8, H + 8);
    capsulePath(cr, x0, y0, W, H);
    cr.clip();
    cr.setFillRule(Cairo.FillRule.WINDING);
    for (const [k, a] of [[3, 0.07], [2, 0.13], [1, 0.22]]) {
        capsulePath(cr, x0 - k, y0 - k, W + 2 * k, H + 2 * k);
        if (iris) {
            const g = new Cairo.LinearGradient(x0, 0, x0 + W, 0);
            for (let i = 0; i <= 6; i++) {
                const c = irisAt(pal, irisPhase + (i / 6 * W) / IRIS_PERIOD);
                g.addColorStopRGBA(i / 6, c[0], c[1], c[2], Math.min(1, a * 1.3));
            }
            cr.setSource(g);
        } else {
            setC(cr, pal.accent, a);
        }
        cr.fill();
    }
    cr.restore();
}

// 2. tint: neutral glass, accent tint, iridescent tint, armed progress fill (cross-fade freely).
//   m = {fillNeutral, fillAccent, fillIris, irisPhase, armFill (0..1 of width), armAlpha, armIris}
export function drawTint(cr, f, pal, m) {
    const {x0, y0, W, H} = f;
    if (m.fillNeutral > 0.001) {
        capsulePath(cr, x0, y0, W, H);
        setC(cr, pal.neutral, m.fillNeutral);
        cr.fill();
    }
    if (m.armAlpha > 0.001 && m.armFill > 0.001) {
        // "keep holding" fill: grows left -> right with a soft 7 px leading edge
        cr.save();
        capsulePath(cr, x0, y0, W, H);
        cr.clip();
        const edge = 7;
        const xr = x0 + m.armFill * (W + edge);
        const g = new Cairo.LinearGradient(xr - edge, 0, xr, 0);
        const c = m.armIris ? null : pal.accent;
        if (m.armIris) {
            // iridescent fill: spectrum along the capsule, alpha fades at the leading edge
            const gi = new Cairo.LinearGradient(x0, 0, x0 + W, 0);
            for (let i = 0; i <= 6; i++) {
                const ci = irisAt(pal, (m.irisPhase ?? 0) + (i / 6 * W) / IRIS_PERIOD);
                gi.addColorStopRGBA(i / 6, ci[0], ci[1], ci[2], m.armAlpha);
            }
            cr.rectangle(x0, y0, Math.max(0, xr - edge - x0), H);
            cr.setSource(gi);
            cr.fill();
            const ce = irisAt(pal, (m.irisPhase ?? 0) + Math.max(0, xr - edge - x0) / IRIS_PERIOD);
            g.addColorStopRGBA(0, ce[0], ce[1], ce[2], m.armAlpha);
            g.addColorStopRGBA(1, ce[0], ce[1], ce[2], 0);
        } else {
            cr.rectangle(x0, y0, Math.max(0, xr - edge - x0), H);
            setC(cr, c, m.armAlpha);
            cr.fill();
            g.addColorStopRGBA(0, c[0], c[1], c[2], m.armAlpha);
            g.addColorStopRGBA(1, c[0], c[1], c[2], 0);
        }
        cr.rectangle(xr - edge, y0, edge, H);
        cr.setSource(g);
        cr.fill();
        cr.restore();
    }
    if (m.fillAccent > 0.001) {
        capsulePath(cr, x0, y0, W, H);
        setC(cr, pal.accent, m.fillAccent);
        cr.fill();
    }
    if (m.fillIris > 0.001) {
        const g = new Cairo.LinearGradient(x0, 0, x0 + W, 0);
        for (let i = 0; i <= 8; i++) {
            const u = i / 8;
            const c = irisAt(pal, m.irisPhase + (u * W) / IRIS_PERIOD);
            g.addColorStopRGBA(u, c[0], c[1], c[2], m.fillIris);
        }
        capsulePath(cr, x0, y0, W, H);
        cr.setSource(g);
        cr.fill();
        if (pal.irisDim > 0) {   // dimming layer keeps white content legible
            capsulePath(cr, x0, y0, W, H);
            cr.setSourceRGBA(0, 0, 0, pal.irisDim * Math.min(1, m.fillIris / pal.irisAlpha));
            cr.fill();
        }
    }
}

// 3. rim: Liquid Glass edge (sheen, inner rim, outer hairline) + keyboard focus ring.
//   m = {vis (0..1 how much glass is visible), tinted (0..1), focus (0..1)}
export function drawRim(cr, f, pal, m) {
    const {x0, y0, W, H, s} = f;
    const vis = m.vis;
    if (vis > 0.001) {
        if (pal.sheenTop > 0 || pal.shadeBottom > 0) {
            const sheen = new Cairo.LinearGradient(0, y0, 0, y0 + H);
            sheen.addColorStopRGBA(0, 1, 1, 1, pal.sheenTop * vis * (0.6 + 0.4 * m.tinted));
            sheen.addColorStopRGBA(0.5, 1, 1, 1, 0);
            sheen.addColorStopRGBA(0.5, 0, 0, 0, 0);
            sheen.addColorStopRGBA(1, 0, 0, 0, pal.shadeBottom * vis);
            capsulePath(cr, x0, y0, W, H);
            cr.setSource(sheen);
            cr.fill();
        }
        const rim = new Cairo.LinearGradient(0, y0, 0, y0 + H);
        rim.addColorStopRGBA(0, 1, 1, 1, pal.rimTop * vis);
        rim.addColorStopRGBA(0.55, 1, 1, 1, pal.rimBottom * vis);
        rim.addColorStopRGBA(1, 1, 1, 1, pal.rimBottom * vis);
        cr.setLineWidth(1 / s);                   // one physical-pixel hairline
        capsulePath(cr, x0 + 0.5 / s, y0 + 0.5 / s, W - 1 / s, H - 1 / s);
        cr.setSource(rim);
        cr.stroke();

        capsulePath(cr, x0 - 0.5 / s, y0 - 0.5 / s, W + 1 / s, H + 1 / s);
        setC(cr, pal.border, vis);
        cr.stroke();
    }
    if (m.focus > 0.001) {                        // 2 px accent ring, 1 px outside the capsule
        cr.setLineWidth(2);
        capsulePath(cr, x0 - 2, y0 - 2, W + 4, H + 4);
        setC(cr, pal.focus, m.focus);
        cr.stroke();
    }
}

// 4. shimmer (processing): a soft light band that travels left -> right, clipped to the capsule.
export function drawShimmer(cr, f, pal, pos, strength) {
    const {x0, y0, W, H} = f;
    if (strength <= 0.001 || pos < 0)
        return;
    const band = Math.max(8, 0.32 * W);
    const sx = x0 - band + pos * (W + 2 * band);
    cr.save();
    capsulePath(cr, x0, y0, W, H);
    cr.clip();
    const g = new Cairo.LinearGradient(sx - band, 0, sx + band, 0);
    const a = pal.shimmerAlpha * strength;
    g.addColorStopRGBA(0, 1, 1, 1, 0);
    g.addColorStopRGBA(0.5, 1, 1, 1, a);
    g.addColorStopRGBA(1, 1, 1, 1, 0);
    cr.setSource(g);
    cr.paint();
    cr.restore();
}
export function shimmerCentre(f, pos) {
    const band = Math.max(8, 0.32 * f.W);
    return {x: f.x0 - band + pos * (f.W + 2 * band), band};
}

// ------------------------------------------------------------------ glyphs --
// All glyph functions draw centred on (cx, cy).

export function drawSparkle(cr, cx, cy, color, scale = 1) {
    cr.save();
    cr.translate(cx, cy);
    cr.scale(scale, scale);
    starPath(cr, -1.2, 1.1, 5.3);
    starPath(cr, 4.1, -4.0, 2.3, 0.2);
    setC(cr, color);
    cr.fill();
    cr.restore();
}

// checkmark drawn on with a dash: progress 0..1
export function drawCheck(cr, cx, cy, color, progress = 1) {
    if (progress <= 0.001)
        return;
    const S = 12, ox = cx - S / 2, oy = cy - S / 2;
    const pts = [[0.14, 0.54], [0.40, 0.80], [0.88, 0.20]].map(([u, v]) => [ox + u * S, oy + v * S]);
    const L = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]) +
        Math.hypot(pts[2][0] - pts[1][0], pts[2][1] - pts[1][1]);
    cr.save();
    cr.setLineWidth(2.0);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    if (progress < 0.999)
        cr.setDash([Math.max(0.01, L * progress), L + 1], 0);
    cr.moveTo(...pts[0]);
    cr.lineTo(...pts[1]);
    cr.lineTo(...pts[2]);
    setC(cr, color);
    cr.stroke();
    cr.restore();
}

// "doc.on.doc": copied to the clipboard. Pixel-aligned for a crisp 1.5 px stroke at 1x.
export function drawClipboard(cr, cx, cy, color) {
    const w = 8, h = 9.5, ox = Math.round(cx - 5.25), oy = Math.round(cy - 6);
    cr.save();
    cr.setLineWidth(1.5);
    setC(cr, color);
    cr.save();                                     // back sheet, hidden behind the front one
    cr.setFillRule(Cairo.FillRule.EVEN_ODD);
    cr.rectangle(ox - 4, oy - 4, w + 12, h + 12);
    roundRect(cr, ox - 1.5, oy + 1, w + 3, h + 3, 3);
    cr.clip();
    roundRect(cr, ox + 2.5 + 0.75, oy + 0.75, w - 1.5, h - 1.5, 2);
    cr.stroke();
    cr.restore();
    roundRect(cr, ox + 0.75, oy + 2.5 + 0.75, w - 1.5, h - 1.5, 2);
    cr.stroke();
    cr.restore();
}

// exclamationmark.triangle.fill
export function drawWarning(cr, cx, cy, pal, scale = 1) {
    cr.save();
    cr.translate(cx, cy);
    cr.scale(scale, scale);
    cr.moveTo(0, -5.6);
    cr.lineTo(6.1, 4.9);
    cr.lineTo(-6.1, 4.9);
    cr.closePath();
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.setLineWidth(2.2);
    setC(cr, pal.amber);
    cr.fillPreserve();
    cr.stroke();
    roundRect(cr, -1, -2.6, 2, 4.4, 1);
    cr.arc(0, 3.4, 1.05, 0, 2 * Math.PI);
    setC(cr, pal.punch);
    cr.fill();
    cr.restore();
}

// unread-error badge: amber dot
export function drawBadge(cr, cx, cy, pal) {
    cr.arc(cx, cy, 2.6, 0, 2 * Math.PI);
    setC(cr, pal.amber);
    cr.fill();
}

// Resting waveform glyph as crisp cairo pills (menu rows, header icon). heights: 5 numbers.
export function drawWaveGlyph(cr, cx, cy, color, heights = [4, 8, 12, 8, 4], barW = 2, pitch = 4) {
    const n = heights.length;
    const span = n * pitch - (pitch - barW);
    let x = Math.round(cx - span / 2);
    setC(cr, color);
    for (const h of heights) {
        const top = Math.round(cy - h / 2);
        roundRect(cr, x, top, barW, h, barW / 2);
        x += pitch;
    }
    cr.fill();
}

// --------------------------------------------------------------- text ------
let _timerDesc = null;
export function timerFontDesc() {
    if (!_timerDesc) {
        _timerDesc = new Pango.FontDescription();
        _timerDesc.set_family('Inter');
        _timerDesc.set_weight(Pango.Weight.SEMIBOLD);
        _timerDesc.set_absolute_size(GEOM.timerFont * Pango.SCALE);
    }
    return _timerDesc;
}

export function timerLayout(cr, text) {
    const layout = PangoCairo.create_layout(cr);
    layout.set_font_description(timerFontDesc());
    const attrs = new Pango.AttrList();
    attrs.insert(Pango.attr_font_features_new('tnum'));
    layout.set_attributes(attrs);
    layout.set_text(text, -1);
    return layout;
}

// Draw text as filled outlines: the user's session uses subpixel ("rgba") font AA, which on a
// translucent cairo texture shows colour fringes. Paths always get grayscale AA.
export function fillLayout(cr, layout, x, y, color) {
    cr.moveTo(x, y);
    PangoCairo.layout_path(cr, layout);
    setC(cr, color);
    cr.fill();
}

export function formatElapsed(us) {
    const sec = Math.max(0, Math.floor(us / 1e6));
    const m = Math.floor(sec / 60), s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ motion --
// SwiftUI-style spring: `response` = undamped period (s), `damping` = ratio (1 = critically
// damped, no overshoot). Semi-implicit Euler, 4 ms sub-steps; settles when |dx| < eps.
export class Spring {
    constructor(value, response = 0.32, damping = 0.82, eps = 0.01) {
        this.value = value;
        this.target = value;
        this.velocity = 0;
        this.eps = eps;
        this.setParams(response, damping);
    }

    setParams(response, damping) {
        const w = 2 * Math.PI / response;
        this.k = w * w;
        this.c = 2 * damping * w;
    }

    step(dt) {
        if (this.value === this.target && this.velocity === 0)
            return false;
        for (let left = dt; left > 0; left -= 0.004) {
            const h = Math.min(0.004, left);
            const a = -this.k * (this.value - this.target) - this.c * this.velocity;
            this.velocity += a * h;
            this.value += this.velocity * h;
        }
        if (Math.abs(this.value - this.target) < this.eps && Math.abs(this.velocity) < this.eps * 5) {
            this.value = this.target;
            this.velocity = 0;
            return false;           // settled
        }
        return true;                // still moving
    }
}

// Easing curves (t in 0..1)
export const Ease = {
    linear: t => t,
    outQuad: t => 1 - (1 - t) * (1 - t),
    inQuad: t => t * t,
    inOutQuad: t => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2),
    outCubic: t => 1 - (1 - t) ** 3,
    inCubic: t => t * t * t,
    outQuint: t => 1 - (1 - t) ** 5,
};

// Adaptive level follower in the daemon's 0..1 perceptual domain (dB-mapped RMS/peak), so quiet
// and loud voices both use the full bar range: floor follows the noise (falls fast, rises slowly),
// ceiling follows speech peaks (rises instantly, decays slowly).
export class LevelFollower {
    constructor() {
        this.reset();
    }

    reset() {
        this.floor = 0.12;
        this.ceil = 0.62;
        this.level = 0;
    }

    push(v, dt) {
        if (!Number.isFinite(v))
            v = 0;
        v = Math.max(0, Math.min(1, v));
        if (v < this.floor)
            this.floor += (v - this.floor) * (1 - Math.exp(-dt / 0.08));
        else
            this.floor = Math.min(0.55, this.floor + 0.035 * dt);
        this.ceil = v > this.ceil ? v : this.ceil - 0.09 * dt;
        this.ceil = Math.max(this.ceil, this.floor + 0.28);
        const x = (v - this.floor - 0.03) / (this.ceil - this.floor - 0.03);
        this.level = Math.max(0, Math.min(1, x)) ** 0.85;
        return this.level;
    }
}

// Live waveform. One perceptual level drives all bars, but each slot reads it from a short
// history: the centre bar sees "now", every slot further out sees it GEOM.rippleMs later, so a
// syllable rises in the middle and ripples outward (symmetric, no lateral drift, no stepping).
// Per-bar "life" (two slow sines, deterministic seed) keeps bars from moving in lockstep;
// fast attack (30 ms), slower release (110 ms). Output heights in px (barMin..barMax).
export class Waveform {
    constructor(n = GEOM.slots, seed = 0x5eed) {
        this.y = new Float64Array(n);
        let r = seed;
        const rnd = () => ((r = (r * 1664525 + 1013904223) >>> 0) / 4294967296);
        this.f = Array.from({length: n}, () => 1.7 + 1.6 * rnd());
        this.g = Array.from({length: n}, () => 4.6 + 2.6 * rnd());
        this.ph = Array.from({length: n}, () => 6.283 * rnd());
        this.out = new Float64Array(n);
        this.histT = new Float64Array(64);
        this.histV = new Float64Array(64);
        this.histN = 0;
        this.histI = 0;
    }

    // start from the given heights (px) so entering the live state never jumps
    seed(heights) {
        const {barMin, barMax} = GEOM;
        for (let i = 0; i < this.y.length; i++)
            this.y[i] = Math.max(0, Math.min(1, ((heights[i] ?? barMin) - barMin) / (barMax - barMin)));
        this.histN = 0;
    }

    _push(t, v) {
        this.histT[this.histI] = t;
        this.histV[this.histI] = v;
        this.histI = (this.histI + 1) % this.histT.length;
        this.histN = Math.min(this.histN + 1, this.histT.length);
    }

    // level at time t (linear interpolation in the history; clamps to the oldest sample)
    _at(t) {
        const N = this.histT.length;
        let newer = -1;
        for (let k = 1; k <= this.histN; k++) {
            const i = (this.histI - k + N) % N;
            if (this.histT[i] <= t) {
                if (newer < 0)
                    return this.histV[i];
                const dt = this.histT[newer] - this.histT[i];
                const u = dt > 0 ? (t - this.histT[i]) / dt : 1;
                return this.histV[i] + (this.histV[newer] - this.histV[i]) * u;
            }
            newer = i;
        }
        return newer >= 0 ? this.histV[newer] : 0;
    }

    // level: 0..1, t: seconds, dt: frame delta, reduceMotion: bool (no life, no ripple)
    step(level, t, dt, reduceMotion = false) {
        const {barMin, barMax, weights, rippleMs} = GEOM;
        const n = this.y.length, mid = (n - 1) / 2;
        this._push(t, level);
        for (let i = 0; i < n; i++) {
            const lv = reduceMotion ? level : this._at(t - Math.abs(i - mid) * rippleMs / 1000);
            const life = reduceMotion ? 0
                : 0.6 * Math.sin(6.283 * this.f[i] * t + this.ph[i]) + 0.4 * Math.sin(6.283 * this.g[i] * t + 2 * this.ph[i]);
            const target = Math.max(0, Math.min(1, 0.94 * lv * weights[i] * (1 + 0.26 * life)));
            const tau = target > this.y[i] ? 0.030 : (reduceMotion ? 0.200 : 0.110);
            this.y[i] += (target - this.y[i]) * (1 - Math.exp(-dt / tau));
            this.out[i] = barMin + (barMax - barMin) * this.y[i];
        }
        return this.out;
    }
}
