// daemon.js - non-blocking session-bus client for murmurd (io.murmur.Daemon1).
//
// Contract: docs/INTERFACES.md section 1. Rules followed here (VERIFIED pitfalls):
//  * The proxy is only ever created with newAsync() (a synchronous init would block the
//    compositor while the daemon answers) and with DO_NOT_AUTO_START: the extension never
//    starts the daemon on its own; systemd / D-Bus activation does. The one exception is
//    start(), behind the menu's explicit "Start Murmur Service" row.
//  * Online/offline comes from Gio.bus_watch_name(); every call is fire-and-forget.
//  * No Shell imports: this module also runs under plain gjs (devtools/tests).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

export const BUS_NAME = 'io.murmur.Daemon';
export const OBJECT_PATH = '/io/murmur/Daemon';

// Authoritative introspection XML (docs/INTERFACES.md section 1).
export const INTERFACE_XML = `<node>
  <interface name="io.murmur.Daemon1">
    <method name="Arm">
      <arg name="session" type="s" direction="in"/>
      <arg name="mode" type="s" direction="in"/>
      <arg name="context" type="a{sv}" direction="in"/>
    </method>
    <method name="Begin">
      <arg name="session" type="s" direction="in"/>
    </method>
    <method name="Finish">
      <arg name="session" type="s" direction="in"/>
      <arg name="extra" type="a{sv}" direction="in"/>
    </method>
    <method name="Cancel">
      <arg name="session" type="s" direction="in"/>
    </method>
    <method name="Pasted">
      <arg name="session" type="s" direction="in"/>
      <arg name="ok" type="b" direction="in"/>
      <arg name="paste_ms" type="u" direction="in"/>
    </method>
    <method name="GetStatus">
      <arg name="status" type="a{sv}" direction="out"/>
    </method>
    <method name="GetHistory">
      <arg name="limit" type="u" direction="in"/>
      <arg name="json" type="s" direction="out"/>
    </method>
    <method name="Ping">
      <arg name="version" type="s" direction="out"/>
    </method>
    <signal name="Live">
      <arg name="session" type="s"/>
    </signal>
    <signal name="Level">
      <arg name="session" type="s"/>
      <arg name="rms" type="d"/>
      <arg name="peak" type="d"/>
    </signal>
    <signal name="Partial">
      <arg name="session" type="s"/>
      <arg name="text" type="s"/>
    </signal>
    <signal name="Result">
      <arg name="session" type="s"/>
      <arg name="text" type="s"/>
      <arg name="meta" type="a{sv}"/>
    </signal>
    <signal name="Error">
      <arg name="session" type="s"/>
      <arg name="code" type="s"/>
      <arg name="message" type="s"/>
    </signal>
    <signal name="StatusChanged">
      <arg name="status" type="a{sv}"/>
    </signal>
  </interface>
</node>`;

const PROXY_FLAGS = Gio.DBusProxyFlags.DO_NOT_AUTO_START | Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES;
const U32_MAX = 0xffffffff;

let _proxyWrapper = null;
function proxyWrapper() {
    // Built on first use (not at module scope): it parses the XML into a GDBusInterfaceInfo.
    _proxyWrapper ??= Gio.DBusProxy.makeProxyWrapper(INTERFACE_XML);
    return _proxyWrapper;
}

function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

/**
 * Plain JS object -> a{sv} dictionary (GLib.Variant values). null/undefined entries are left
 * out. Booleans -> b, non-negative integers -> u, other numbers -> d, everything else -> s.
 *
 * @param {object} obj values
 * @returns {Record<string, GLib.Variant>}
 */
export function toVardict(obj = {}) {
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
        if (value === undefined || value === null)
            continue;
        if (value instanceof GLib.Variant)
            out[key] = value;
        else if (typeof value === 'boolean')
            out[key] = new GLib.Variant('b', value);
        else if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= U32_MAX)
            out[key] = new GLib.Variant('u', value);
        else if (typeof value === 'number')
            out[key] = new GLib.Variant('d', value);
        else
            out[key] = new GLib.Variant('s', String(value));
    }
    return out;
}

/**
 * a{sv} as delivered by GJS (deepUnpack keeps the inner variants) -> plain JS object.
 *
 * @param {object|GLib.Variant} dict the dictionary
 * @returns {object}
 */
export function fromVardict(dict) {
    if (dict instanceof GLib.Variant)
        return dict.recursiveUnpack();
    const out = {};
    for (const [key, value] of Object.entries(dict ?? {}))
        out[key] = value instanceof GLib.Variant ? value.recursiveUnpack() : value;
    return out;
}

export class DaemonClient {
    /**
     * @param {object} callbacks all optional
     * @param {() => void} callbacks.online the proxy is ready (daemon on the bus)
     * @param {(wasOnline: boolean) => void} callbacks.offline the name has no owner
     * @param {(sid: string) => void} callbacks.live first audio for a session
     * @param {(sid: string, rms: number, peak: number) => void} callbacks.level mic level
     * @param {(sid: string, text: string) => void} callbacks.partial live transcript
     * @param {(sid: string, text: string, meta: object) => void} callbacks.result final text
     * @param {(sid: string, code: string, message: string) => void} callbacks.error failure
     * @param {(status: object) => void} callbacks.status StatusChanged
     */
    constructor(callbacks = {}) {
        this._cb = callbacks;
        this._proxy = null;
        this._signalIds = [];
        this._watchId = 0;
        this._generation = 0;
        this._cancellable = null;
    }

    /** True once the proxy for the current name owner is ready. */
    get online() {
        return this._proxy !== null;
    }

    enable() {
        if (this._watchId)
            return;
        this._cancellable = new Gio.Cancellable();
        // 'appeared' fires right away (from the main loop) when the name already has an owner,
        // 'vanished' when it has none; flags NONE = never auto-start the daemon.
        this._watchId = Gio.bus_watch_name(Gio.BusType.SESSION, BUS_NAME,
            Gio.BusNameWatcherFlags.NONE,
            () => this._onAppeared(),
            () => this._onVanished());
    }

    disable() {
        this._generation++;
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        this._cancellable?.cancel();
        this._cancellable = null;
        this._drop();
        this._cb = {};
    }

    async _onAppeared() {
        const generation = ++this._generation;
        this._drop(); // a new owner replaces the old one
        let proxy;
        try {
            proxy = await proxyWrapper().newAsync(Gio.DBus.session, BUS_NAME, OBJECT_PATH,
                this._cancellable, PROXY_FLAGS);
        } catch (e) {
            if (!isCancelled(e))
                console.warn(`murmur: cannot create the daemon proxy: ${e.message}`);
            return;
        }
        if (generation !== this._generation) {
            // Vanished, re-appeared or disabled while the proxy was initialising.
            this._quiet(proxy);
            return;
        }
        this._proxy = proxy;
        const on = (name, handler) => {
            this._signalIds.push(proxy.connectSignal(name, (_proxy, _sender, args) => {
                try {
                    handler(...args);
                } catch (e) {
                    logError(e, `murmur: ${name} handler`);
                }
            }));
        };
        on('Live', sid => this._cb.live?.(sid));
        on('Level', (sid, rms, peak) => this._cb.level?.(sid, rms, peak));
        on('Partial', (sid, text) => this._cb.partial?.(sid, text));
        on('Result', (sid, text, meta) => this._cb.result?.(sid, text, fromVardict(meta)));
        on('Error', (sid, code, message) => this._cb.error?.(sid, code, message));
        on('StatusChanged', status => this._cb.status?.(fromVardict(status)));
        this._cb.online?.();
    }

    _onVanished() {
        this._generation++;
        const wasOnline = this._proxy !== null;
        this._drop();
        this._cb.offline?.(wasOnline);
    }

    _drop() {
        const proxy = this._proxy;
        if (!proxy)
            return;
        this._proxy = null;
        for (const id of this._signalIds)
            proxy.disconnectSignal(id);
        this._signalIds = [];
        this._quiet(proxy);
    }

    _quiet(proxy) {
        // GJS connects one 'g-signal' handler per proxy (Gio.js _addDBusConvenience) that
        // re-emits D-Bus signals as JS signals. Disconnect it so a dropped proxy is inert
        // right away instead of whenever it is garbage-collected.
        try {
            const id = GObject.signal_handler_find(proxy, {signalId: 'g-signal'});
            if (id)
                proxy.disconnect(id);
        } catch (e) {
            console.debug(`murmur: proxy cleanup: ${e.message}`);
        }
    }

    _call(method, args) {
        const proxy = this._proxy;
        if (!proxy)
            return Promise.reject(new Error('Murmur daemon offline'));
        // Trailing flags + cancellable are understood by GJS's proxy invoker.
        return proxy[`${method}Async`](...args, Gio.DBusCallFlags.NO_AUTO_START, this._cancellable);
    }

    /**
     * Fire-and-forget call. Never throws; resolves to true when the daemon answered OK.
     *
     * @param {string} method D-Bus method
     * @param {Array} args in-arguments
     * @returns {Promise<boolean>}
     */
    _fire(method, args) {
        return this._call(method, args).then(() => true, e => {
            if (!isCancelled(e))
                console.warn(`murmur: ${method} failed: ${e.message}`);
            return false;
        });
    }

    arm(sid, mode, context) {
        return this._fire('Arm', [sid, mode, toVardict(context)]);
    }

    begin(sid) {
        return this._fire('Begin', [sid]);
    }

    finish(sid, extra) {
        return this._fire('Finish', [sid, toVardict(extra)]);
    }

    cancel(sid) {
        return this._fire('Cancel', [sid]);
    }

    pasted(sid, ok, pasteMs) {
        const ms = Math.min(U32_MAX, Math.max(0, Math.round(pasteMs || 0)));
        return this._fire('Pasted', [sid, !!ok, ms]);
    }

    /** @returns {Promise<object>} GetStatus() as a plain object */
    async getStatus() {
        const [status] = await this._call('GetStatus', []);
        return fromVardict(status);
    }

    /**
     * @param {number} limit newest entries
     * @returns {Promise<Array>} parsed GetHistory() JSON (newest first)
     */
    async getHistory(limit) {
        const [json] = await this._call('GetHistory', [limit]);
        const items = JSON.parse(json || '[]');
        return Array.isArray(items) ? items : [];
    }

    /** @returns {Promise<string>} daemon version */
    async ping() {
        const [version] = await this._call('Ping', []);
        return version;
    }

    /**
     * The user asked to start the service ("Start Murmur Service"): one Ping that MAY
     * D-Bus-activate io.murmur.Daemon (SystemdService=murmurd.service). The name watcher
     * reports the daemon once it is up.
     *
     * @returns {Promise<boolean>} the daemon answered
     */
    start() {
        const cancellable = this._cancellable;
        if (!cancellable)
            return Promise.resolve(false);
        return new Promise(resolve => {
            Gio.DBus.session.call(BUS_NAME, OBJECT_PATH, 'io.murmur.Daemon1', 'Ping', null,
                new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 30000, cancellable, (conn, res) => {
                    try {
                        conn.call_finish(res);
                        resolve(true);
                    } catch (e) {
                        if (!isCancelled(e))
                            console.warn(`murmur: starting the daemon failed: ${e.message}`);
                        resolve(false);
                    }
                });
        });
    }
}
