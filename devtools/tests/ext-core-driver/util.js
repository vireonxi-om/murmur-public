// Helpers for the ext-core test driver (TEST ONLY).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

export const nowUs = () => GLib.get_monotonic_time();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, ms), () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

export async function waitFor(pred, timeoutMs, stepMs = 5) {
    const deadline = nowUs() + timeoutMs * 1000;
    for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const v = await pred();
        if (v)
            return v;
        if (nowUs() > deadline)
            return null;
        // eslint-disable-next-line no-await-in-loop
        await sleep(stepMs);
    }
}

export function appendLine(path, obj) {
    const stream = Gio.File.new_for_path(path).append_to(Gio.FileCreateFlags.NONE, null);
    stream.write_all(encoder.encode(`${JSON.stringify(obj)}\n`), null);
    stream.close(null);
}

export function readText(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return decoder.decode(bytes);
    } catch {
        return null;
    }
}

export function readJsonLines(path) {
    const text = readText(path);
    if (!text)
        return [];
    const out = [];
    for (const line of text.split('\n')) {
        if (!line.trim())
            continue;
        try {
            out.push(JSON.parse(line));
        } catch {
            out.push({bad_line: line});
        }
    }
    return out;
}

export function clipboardGet() {
    return new Promise(resolve => St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD,
        (_c, text) => resolve(text)));
}

export function clipboardSet(text) {
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
}

export function summarize(values) {
    const v = values.filter(x => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length)
        return {n: 0};
    const q = p => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))];
    const r = x => Math.round(x * 100) / 100;
    return {n: v.length, min: r(v[0]), p50: r(q(0.5)), p95: r(q(0.95)), max: r(v[v.length - 1])};
}

/** File command channel to a test client (testclient.py or ext-core-client.py). */
export class ClientChannel {
    constructor(outDir, name = null) {
        this.name = name ?? 'testclient';
        this.logPath = name ? `${outDir}/client-${name}.jsonl` : `${outDir}/client.jsonl`;
        this.cmdPath = name ? `${outDir}/client-${name}-cmd.jsonl` : `${outDir}/client-cmd.jsonl`;
        this._id = 0;
    }

    events() {
        return readJsonLines(this.logPath);
    }

    since(tUs, pred = () => true) {
        return this.events().filter(e => e.t_us >= tUs && pred(e));
    }

    keys(tUs, kind = 'key_pressed') {
        return this.since(tUs, e => e.ev === kind);
    }

    async send(cmd, timeoutMs = 3000) {
        const id = ++this._id;
        appendLine(this.cmdPath, {...cmd, id});
        return waitFor(() => this.events().find(e => e.ev === 'ack' && e.id === id), timeoutMs);
    }

    async text() {
        return (await this.send({cmd: 'state'}))?.text ?? null;
    }
}

/** Private-bus control of devtools/fake-daemon.py. */
export function fakeControl(method, args = null) {
    return new Promise((resolve, reject) => Gio.DBus.session.call('io.murmur.FakeControl',
        '/io/murmur/FakeControl', 'io.murmur.FakeControl', method, args, null,
        Gio.DBusCallFlags.NONE, 3000, null, (conn, res) => {
            try {
                resolve(conn.call_finish(res).recursiveUnpack());
            } catch (e) {
                reject(e);
            }
        }));
}

export function fakeConfigure(cfg) {
    return fakeControl('Configure', new GLib.Variant('(s)', [JSON.stringify(cfg)]));
}

export function nameHasOwner(name) {
    return new Promise(resolve => Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
        'org.freedesktop.DBus', 'NameHasOwner', new GLib.Variant('(s)', [name]), null,
        Gio.DBusCallFlags.NONE, 2000, null, (conn, res) => {
            try {
                resolve(conn.call_finish(res).deepUnpack()[0]);
            } catch {
                resolve(false);
            }
        }));
}
