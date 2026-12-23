// duck.js - mute every app that is playing sound while Murmur listens, and unmute exactly
// those apps the moment listening stops.
//
// Uses GNOME Shell's own mixer connection (status/volume.js getMixerControl(): one shared
// PulseAudio/PipeWire-pulse client, so no extra connection). Per-app streams ("sink inputs")
// are muted, not the speakers: Murmur's own start/stop cues (event-sound streams) still play,
// and streams the user had already muted are left alone. Mute and unmute are single
// asynchronous PulseAudio requests (confirmed ~1-6 ms), never blocking the compositor.
//
// WirePlumber remembers every app's mute state (node.stream.restore-props, keyed by
// application.name) and re-applies it when the app plays again. Two consequences, both handled:
//  * If an app's stream ENDS while Murmur has it muted (a tab closed mid-dictation), WirePlumber
//    keeps "muted" for that app and its next stream would start silent. Such apps go into a
//    repair list (persisted in GSettings 'muted-apps', which also covers a Shell crash while
//    listening): the next time the app starts a stream muted, Murmur unmutes it once.
//  * A stream that appears while listening may get WirePlumber's saved "unmuted" state applied
//    just after Murmur muted it: a stream Murmur muted that turns unmuted within REASSERT_MS
//    while still listening is muted again.
import GLib from 'gi://GLib';

const REASSERT_MS = 1500; // re-mute a just-muted stream that WirePlumber's restore unmuted
const REPAIR_WATCH_MS = 3000; // after a repair-listed app's stream appears, watch it this long

/**
 * On a live Gvc.MixerStream the GObject property 'is-event-stream' shadows the method of the
 * same name (s.is_event_stream is a boolean, VERIFIED on GNOME 50): accept both forms.
 *
 * @param {object} stream Gvc.MixerStream
 * @returns {boolean}
 */
function isEventStream(stream) {
    const v = stream.is_event_stream;
    return typeof v === 'function' ? !!v.call(stream) : !!v;
}

export class AudioDucker {
    /**
     * @param {() => object} getControl returns the Gvc.MixerControl to use (extension.js passes
     *   status/volume.js getMixerControl; tests pass a fake or a filtered real control)
     * @param {object|null} settings Gio.Settings with the 'muted-apps' (as) key, or null
     */
    constructor(getControl, settings = null) {
        this._getControl = getControl;
        this._settings = settings;
        this._control = null;
        this._ducked = false;
        this._muted = new Map(); // stream id -> {name, stream, mutedUs, notifyId}
        this._repair = new Set(this._loadRepair()); // app names WirePlumber may have saved as muted
        this._addedId = 0;
        this._removedId = 0;
        this._watches = new Map(); // stream id -> {stream, notifyId, timer} (repair watches)
        this._destroyed = false;
    }

    /** True while other apps are muted for listening. */
    get active() {
        return this._ducked;
    }

    /** Number of app streams Murmur muted right now (diagnostics / tests). */
    get mutedCount() {
        return this._muted.size;
    }

    /** App names waiting for a repair unmute (diagnostics / tests). */
    get repairList() {
        return [...this._repair];
    }

    /** Connect to the mixer and repair apps left muted by a previous run (call once). */
    start() {
        try {
            this._ensureSignals();
            if (this._repair.size) {
                for (const stream of this._control.get_sink_inputs())
                    this._checkRepair(stream);
            }
        } catch (e) {
            console.warn(`murmur: audio ducking: ${e.message}`);
        }
    }

    /**
     * @param {boolean} on true = listening: mute every playing app; false = unmute them
     */
    set(on) {
        try {
            if (on)
                this._duck();
            else
                this._restore();
        } catch (e) {
            console.warn(`murmur: audio ducking: ${e.message}`);
        }
    }

    _ensureSignals() {
        if (this._control)
            return;
        const control = this._getControl();
        this._control = control;
        this._addedId = control.connect('stream-added', (_c, id) => {
            try {
                const stream = control.lookup_stream_id(id);
                if (this._ducked)
                    this._muteStream(stream);
                else
                    this._checkRepair(stream);
            } catch (e) {
                console.warn(`murmur: audio ducking: ${e.message}`);
            }
        });
        this._removedId = control.connect('stream-removed', (_c, id) => {
            const m = this._muted.get(id);
            if (m) {
                // Ended while muted: WirePlumber saved "muted" for this app.
                this._disconnect(m.stream, m.notifyId);
                this._muted.delete(id);
                if (m.name)
                    this._repair.add(m.name);
                this._saveRepair();
            }
            this._dropWatch(id);
        });
    }

    _duck() {
        if (this._ducked)
            return;
        this._ensureSignals();
        this._ducked = true;
        for (const stream of this._control.get_sink_inputs())
            this._muteStream(stream);
        this._saveRepair();
    }

    _isAppStream(stream) {
        return !!stream && typeof stream.change_is_muted === 'function' &&
            this._control.get_sink_inputs().includes(stream) && !isEventStream(stream);
    }

    _muteStream(stream) {
        // Only app playback streams: not the speakers, not event sounds (Murmur's own cues,
        // notifications), and never a stream the user had muted already.
        if (!this._isAppStream(stream) || stream.get_is_muted())
            return;
        const id = stream.get_id();
        if (this._muted.has(id) || !stream.change_is_muted(true))
            return;
        const entry = {name: stream.get_name() || '', stream, mutedUs: GLib.get_monotonic_time(), notifyId: 0};
        entry.notifyId = stream.connect('notify::is-muted', () => {
            // WirePlumber's saved state landed after our mute: assert it once more.
            if (this._ducked && !stream.get_is_muted() &&
                GLib.get_monotonic_time() - entry.mutedUs < REASSERT_MS * 1000)
                stream.change_is_muted(true);
        });
        this._muted.set(id, entry);
    }

    _restore() {
        if (!this._ducked)
            return;
        this._ducked = false;
        const control = this._control;
        for (const [id, m] of this._muted) {
            this._disconnect(m.stream, m.notifyId);
            const stream = control?.lookup_stream_id(id);
            // still there and still muted (the user didn't unmute it themselves meanwhile)
            if (stream && stream.get_is_muted())
                stream.change_is_muted(false);
            else if (!stream && m.name)
                this._repair.add(m.name);
        }
        this._muted.clear();
        this._saveRepair();
    }

    /** A stream of an app on the repair list appeared: unmute it if WirePlumber starts it muted. */
    _checkRepair(stream) {
        if (!this._repair.size || !this._isAppStream(stream))
            return;
        const name = stream.get_name() || '';
        if (!this._repair.has(name))
            return;
        const id = stream.get_id();
        const fix = () => {
            if (this._ducked || !stream.get_is_muted())
                return false;
            stream.change_is_muted(false);
            this._repair.delete(name);
            this._saveRepair();
            return true;
        };
        if (fix()) {
            this._dropWatch(id);
            return;
        }
        // WirePlumber may apply the saved mute a moment later: watch this stream briefly.
        if (this._watches.has(id))
            return;
        const watch = {stream, notifyId: 0, timer: 0};
        watch.notifyId = stream.connect('notify::is-muted', () => {
            if (fix())
                this._dropWatch(id);
        });
        watch.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPAIR_WATCH_MS, () => {
            watch.timer = 0;
            // It played unmuted all along: the saved state is fine again.
            if (!stream.get_is_muted() && this._repair.delete(name))
                this._saveRepair();
            this._dropWatch(id);
            return GLib.SOURCE_REMOVE;
        });
        this._watches.set(id, watch);
    }

    _dropWatch(id) {
        const w = this._watches.get(id);
        if (!w)
            return;
        this._watches.delete(id);
        this._disconnect(w.stream, w.notifyId);
        if (w.timer)
            GLib.source_remove(w.timer);
    }

    _disconnect(obj, handlerId) {
        if (!handlerId)
            return;
        try {
            obj.disconnect(handlerId);
        } catch {
            // the stream object is already gone
        }
    }

    /** Persist the names that may be left muted: those muted right now + the repair list. */
    _saveRepair() {
        if (!this._settings || this._destroyed)
            return;
        const names = new Set(this._repair);
        for (const m of this._muted.values()) {
            if (m.name)
                names.add(m.name);
        }
        const list = [...names].sort();
        try {
            const old = this._settings.get_strv('muted-apps');
            if (old.length !== list.length || old.some((v, i) => v !== list[i]))
                this._settings.set_strv('muted-apps', list);
        } catch (e) {
            console.debug(`murmur: muted-apps: ${e.message}`);
        }
    }

    _loadRepair() {
        try {
            return this._settings?.get_strv('muted-apps') ?? [];
        } catch {
            return [];
        }
    }

    destroy() {
        this.set(false);
        for (const id of [...this._watches.keys()])
            this._dropWatch(id);
        if (this._control) {
            if (this._addedId)
                this._control.disconnect(this._addedId);
            if (this._removedId)
                this._control.disconnect(this._removedId);
        }
        this._addedId = this._removedId = 0;
        this._destroyed = true;
        this._control = null;
    }
}
