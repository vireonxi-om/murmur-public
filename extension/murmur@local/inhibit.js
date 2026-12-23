// inhibit.js - keep the session from going idle (screen blank + lock) while Murmur records or
// waits for a result. Hands-free dictation has no keyboard/mouse input for minutes, so without
// this the idle timer locks the screen mid-sentence (the lock disables the extension and the
// result would be lost). org.gnome.SessionManager.Inhibit(app_id, toplevel_xid, reason,
// flags=8 IDLE) / Uninhibit(cookie); gnome-session drops the inhibitor if the Shell's bus
// connection goes away. Fire-and-forget: never blocks the compositor.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const INHIBIT_IDLE = 8;
const IFACE = 'org.gnome.SessionManager';

export class IdleInhibitor {
    constructor() {
        // Test seams (devtools/tests): a fake session manager on the private bus.
        this.busName = 'org.gnome.SessionManager';
        this.objectPath = '/org/gnome/SessionManager';
        this._wanted = false;
        this._cookie = 0;
        this._busy = false;
        this._destroyed = false;
        this._failedAt = 0;
    }

    /** @returns {boolean} an inhibitor is currently held */
    get active() {
        return this._cookie !== 0;
    }

    /** @param {boolean} wanted hold an idle inhibitor (true) or release it (false) */
    set(wanted) {
        if (wanted && !this._wanted)
            this._failedAt = 0; // a new recording: try again even if the last attempt failed
        this._wanted = !!wanted;
        this._sync();
    }

    _call(method, args, replyType, callback) {
        Gio.DBus.session.call(this.busName, this.objectPath, IFACE, method, args,
            replyType ? new GLib.VariantType(replyType) : null, Gio.DBusCallFlags.NO_AUTO_START,
            5000, null, (conn, res) => {
                let reply = null;
                let error = null;
                try {
                    reply = conn.call_finish(res);
                } catch (e) {
                    error = e;
                }
                callback?.(reply, error);
            });
    }

    _sync() {
        if (this._busy)
            return;
        if (this._wanted && !this._cookie && !this._destroyed && !this._failedAt) {
            this._busy = true;
            this._call('Inhibit', new GLib.Variant('(susu)', ['murmur', 0, 'Dictating', INHIBIT_IDLE]), '(u)',
                (reply, error) => {
                    this._busy = false;
                    if (error) {
                        this._failedAt = GLib.get_monotonic_time();
                        console.debug(`murmur: idle inhibit: ${error.message}`);
                        return;
                    }
                    const [cookie] = reply.deepUnpack();
                    this._cookie = cookie;
                    this._sync(); // released meanwhile (or destroyed): give it back now
                });
            return;
        }
        if ((!this._wanted || this._destroyed) && this._cookie) {
            const cookie = this._cookie;
            this._cookie = 0;
            this._busy = true;
            this._call('Uninhibit', new GLib.Variant('(u)', [cookie]), null, (_reply, error) => {
                this._busy = false;
                if (error)
                    console.debug(`murmur: idle uninhibit: ${error.message}`);
                if (!this._destroyed)
                    this._sync();
            });
        }
    }

    /** disable(): release the inhibitor (also one that is still being granted). */
    destroy() {
        this._destroyed = true;
        this._wanted = false;
        this._sync();
    }
}
