// TEST ONLY: runs the ext-core test plan once per shell process. The runner is deliberately
// independent of enable()/disable(): GNOME Shell "rebases" extensions enabled after one that is
// disabled (disable + re-enable), and the plan disables murmur@local on purpose.
import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Runner} from './runner.js';

export default class ExtCoreDriver extends Extension {
    enable() {
        if (!GLib.getenv('MURMUR_TEST_OUT') || globalThis.__murmurExtCoreRunner)
            return;
        globalThis.__murmurExtCoreRunner = new Runner();
        globalThis.__murmurExtCoreRunner.run().catch(e => logError(e, 'ext-core-driver'));
    }

    disable() {
        // Intentionally empty (see above); the harness tears the whole shell down.
    }
}
