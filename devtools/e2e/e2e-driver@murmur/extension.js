// TEST ONLY: runs the E2E plan once per shell process (devtools/e2e/run-e2e.sh). Like the
// ext-core driver, the runner is independent of enable()/disable().
import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Runner} from './runner.js';

export default class E2eDriver extends Extension {
    enable() {
        if (!GLib.getenv('MURMUR_TEST_OUT') || !GLib.getenv('MURMUR_E2E_ROOT') || globalThis.__murmurE2eRunner)
            return;
        globalThis.__murmurE2eRunner = new Runner();
        globalThis.__murmurE2eRunner.run().catch(e => logError(e, 'e2e-driver'));
    }

    disable() {
        // Intentionally empty: the harness tears the whole shell down.
    }
}
