// ext-core-indicator-stub.js - TEST-ONLY stand-in for extension/murmur@local/indicator.js
// (built by the ext-ui track against docs/DAEMON-INTERNALS.md section E). The ext-core test
// runner copies it into a STAGING copy of the extension as indicator.js only when the real
// one does not exist yet. Never put this file inside extension/murmur@local/.
//
// Same API and signal as the contract; it shows the state as a short label and records every
// call in `this.calls` (+ $MURMUR_TEST_OUT/indicator-stub.jsonl when set).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const TRANSIENT = new Set(['success', 'copied', 'empty', 'error', 'answer', 'hint']);
const TRANSIENT_MS = {success: 650, copied: 1200, empty: 900, error: 4000, answer: 1500, hint: 1800};
const encoder = new TextEncoder();

export const MurmurIndicator = GObject.registerClass({
    Signals: {
        'history-activated': {param_types: [GObject.TYPE_STRING]},
        'start-service': {},
    },
}, class MurmurIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'Murmur', false);
        this._extension = extension;
        this.calls = [];
        this._state = 'idle';
        this._offline = false;
        this._timer = 0;
        this._levels = 0;
        const out = GLib.getenv('MURMUR_TEST_OUT');
        this._logPath = out ? `${out}/indicator-stub.jsonl` : null;
        this._label = new St.Label({text: 'Murmur', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._label);
    }

    _record(method, args) {
        const rec = {t_us: GLib.get_monotonic_time(), method, args};
        this.calls.push(rec);
        if (!this._logPath)
            return;
        try {
            const stream = Gio.File.new_for_path(this._logPath).append_to(Gio.FileCreateFlags.NONE, null);
            stream.write_all(encoder.encode(`${JSON.stringify(rec)}\n`), null);
            stream.close(null);
        } catch {}
    }

    setState(state, opts = {}) {
        this._record('setState', [state, opts]);
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (state === 'offline')
            this._offline = true;
        else if (state === 'idle')
            this._offline = false;
        this._state = state;
        this._label.text = `M·${state}${opts.progress !== undefined ? ` ${Math.round(opts.progress * 100)}%` : ''}`;
        if (TRANSIENT.has(state)) {
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TRANSIENT_MS[state], () => {
                this._timer = 0;
                this._state = this._offline ? 'offline' : 'idle';
                this._label.text = `M·${this._state}`;
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    setLevel(rms, peak) {
        this._levels++;
        if (this._levels % 20 === 1)
            this._record('setLevel', [rms, peak, this._levels]);
    }

    setPartial(text) {
        this._record('setPartial', [text]);
    }

    setStatus(status) {
        this._record('setStatus', [status]);
    }

    setHistory(items) {
        this._record('setHistory', [items]);
    }

    setRemapInstalled(ok) {
        this._record('setRemapInstalled', [ok]);
    }

    /** Anchor for the answer bubble (real indicator: the capsule). */
    get anchorActor() {
        return this;
    }

    destroy() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        super.destroy();
    }
});
