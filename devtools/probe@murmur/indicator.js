// Sample Murmur indicator for the LEFT panel box: a pill with a recording dot, mic icon,
// a 44x18 St.DrawingArea waveform and a timer label. Used for screenshots + repaint perf.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Cairo from 'cairo';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const BARS = 9;
const WAVE_W = 44;
const WAVE_H = 18;

export const ProbeIndicator = GObject.registerClass(
class MurmurProbeIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Murmur Probe', true);
        this.name = 'murmur-probe-indicator';

        this._pill = new St.BoxLayout({
            style: 'background-color: rgba(255,255,255,0.16); border-radius: 999px;' +
                   'padding: 2px 10px; spacing: 6px; border: 1px solid rgba(255,255,255,0.22);',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dot = new St.Widget({
            style: 'background-color: #ff453a; border-radius: 4px;',
            width: 8, height: 8,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._icon = new St.Icon({
            icon_name: 'audio-input-microphone-symbolic',
            style: 'icon-size: 14px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._wave = new St.DrawingArea({
            width: WAVE_W, height: WAVE_H,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({
            text: '0:03',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 11px; font-feature-settings: "tnum";',
        });
        for (const w of [this._dot, this._icon, this._wave, this._label])
            this._pill.add_child(w);
        this.add_child(this._pill);

        this._levels = Array.from({length: BARS}, (_, i) => 0.25 + 0.5 * Math.abs(Math.sin(i)));
        this._phase = 0;
        this.resetStats();
        this._wave.connect('repaint', area => this._repaint(area));
        this.connect('destroy', () => this.stopAnimation());
    }

    get waveActor() {
        return this._wave;
    }

    resetStats() {
        this.stats = {repaints: 0, repaintUs: [], frameTimes: []};
    }

    _advance() {
        this._phase += 0.22;
        for (let i = 0; i < BARS; i++) {
            const env = 0.55 + 0.45 * Math.sin(this._phase * 0.37);
            this._levels[i] = Math.max(0.12, Math.min(1,
                env * Math.abs(Math.sin(this._phase + i * 0.75) * Math.cos(this._phase * 0.5 + i * 0.31))));
        }
    }

    _repaint(area) {
        const t0 = GLib.get_monotonic_time();
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        let r = 1, g = 1, b = 1, a = 0.95;
        try {
            const fg = area.get_theme_node().get_foreground_color();
            [r, g, b, a] = [fg.red / 255, fg.green / 255, fg.blue / 255, fg.alpha / 255];
        } catch {}
        cr.setSourceRGBA(r, g, b, a);
        cr.setLineCap(Cairo.LineCap.ROUND);
        const gap = 2;
        const bw = (w - gap * (BARS - 1)) / BARS;
        cr.setLineWidth(bw);
        for (let i = 0; i < BARS; i++) {
            const cx = i * (bw + gap) + bw / 2;
            const half = Math.max(0, (this._levels[i] * h - bw) / 2);
            cr.moveTo(cx, h / 2 - half);
            cr.lineTo(cx, h / 2 + half);
        }
        cr.stroke();
        cr.$dispose();
        this.stats.repaints++;
        this.stats.repaintUs.push(GLib.get_monotonic_time() - t0);
    }

    /**
     * Drive the waveform from a Clutter.Timeline bound to the actor's frame clock (ticks at the
     * monitor refresh rate). maxFps > 0 skips ticks so the actor repaints at most maxFps.
     */
    startAnimation(maxFps = 0) {
        this.stopAnimation();
        const minGapUs = maxFps > 0 ? 1e6 / maxFps - 2000 : 0;
        let last = 0;
        this._timeline = new Clutter.Timeline({actor: this._wave, duration: 1000, repeat_count: -1});
        this._timeline.connect('new-frame', () => {
            const now = GLib.get_monotonic_time();
            this.stats.ticks = (this.stats.ticks ?? 0) + 1;
            if (minGapUs && now - last < minGapUs)
                return;
            last = now;
            this.stats.frameTimes.push(now);
            this._advance();
            this._wave.queue_repaint();
        });
        this._timeline.start();
    }

    stopAnimation() {
        if (this._timeline) {
            this._timeline.stop();
            this._timeline = null;
        }
    }
});
