// Murmur probe extension (GNOME Shell 50, ESM). Meant ONLY for the isolated headless harness
// (devtools/headless-shell.sh). It adds a sample indicator to the LEFT panel box and, when
// MURMUR_TEST_OUT is set, runs the experiments in probe.js and writes results there.
import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ProbeIndicator} from './indicator.js';
import {ProbeRunner} from './probe.js';

export default class MurmurProbeExtension extends Extension {
    enable() {
        this._indicator = new ProbeIndicator();
        // index 1 = right after the Activities button
        Main.panel.addToStatusArea('murmur-probe', this._indicator, 1, 'left');

        if (GLib.getenv('MURMUR_TEST_OUT')) {
            this._runner = new ProbeRunner(this, this._indicator);
            this._runner.run().catch(e => logError(e, 'murmur-probe'));
        }
    }

    disable() {
        this._runner?.destroy();
        this._runner = null;
        this._indicator?.destroy();
        this._indicator = null;
    }
}
