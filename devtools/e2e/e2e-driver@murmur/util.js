// Helpers for the E2E driver (TEST ONLY). Adapted from devtools/tests/ext-core-driver/util.js.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

export const nowUs = () => GLib.get_monotonic_time();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), () => {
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

/** Tail-reading JSONL reader: only parses what was appended since the last call. */
export class JsonlTail {
    constructor(path) {
        this.path = path;
        this.offset = 0;
        this.items = [];
    }

    all() {
        try {
            const file = Gio.File.new_for_path(this.path);
            const stream = file.read(null);
            if (this.offset)
                stream.seek(this.offset, GLib.SeekType.SET, null);
            const chunks = [];
            for (;;) {
                const b = stream.read_bytes(65536, null);
                if (!b.get_size())
                    break;
                chunks.push(b.toArray());
            }
            stream.close(null);
            const total = chunks.reduce((n, c) => n + c.length, 0);
            if (total) {
                const buf = new Uint8Array(total);
                let o = 0;
                for (const c of chunks) {
                    buf.set(c, o);
                    o += c.length;
                }
                const nl = buf.lastIndexOf(10);
                if (nl >= 0) {
                    const text = decoder.decode(buf.subarray(0, nl + 1));
                    this.offset += nl + 1;
                    for (const line of text.split('\n')) {
                        if (!line.trim())
                            continue;
                        try {
                            this.items.push(JSON.parse(line));
                        } catch {
                            this.items.push({bad_line: line});
                        }
                    }
                }
            }
        } catch {
            // not created yet
        }
        return this.items;
    }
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
    const r = x => Math.round(x * 10) / 10;
    return {n: v.length, min: r(v[0]), p50: r(q(0.5)), p90: r(q(0.9)), max: r(v[v.length - 1]),
        mean: r(v.reduce((a, b) => a + b, 0) / v.length)};
}

/** File command channel to a test client (testclient.py, ext-core-client.py) or the supervisor. */
export class Channel {
    constructor(logPath, cmdPath, name) {
        this.name = name;
        this.logPath = logPath;
        this.cmdPath = cmdPath;
        this._tail = new JsonlTail(logPath);
        this._id = 0;
    }

    static client(outDir, name = null) {
        return name
            ? new Channel(`${outDir}/client-${name}.jsonl`, `${outDir}/client-${name}-cmd.jsonl`, name)
            : new Channel(`${outDir}/client.jsonl`, `${outDir}/client-cmd.jsonl`, 'testclient');
    }

    events() {
        return this._tail.all();
    }

    since(tUs, pred = () => true) {
        return this.events().filter(e => e.t_us >= tUs && pred(e));
    }

    async send(cmd, timeoutMs = 3000) {
        const id = ++this._id;
        appendLine(this.cmdPath, {...cmd, id});
        return waitFor(() => this.events().find(e => e.ev === 'ack' && e.id === id), timeoutMs);
    }
}

/** /proc/<pid>/stat utime+stime in ms (all threads); null if gone. */
export function procCpuMs(pid) {
    const stat = readText(`/proc/${pid}/stat`);
    if (!stat)
        return null;
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (Number(fields[11]) + Number(fields[12])) * 10;
}

/** gnome-shell (this process): utime+stime of all threads + main-thread run time. */
export function cpuSample(daemonPid = 0) {
    const sched = (readText('/proc/self/schedstat') ?? '0').trim().split(/\s+/);
    return {t_us: nowUs(), cpu_ms: procCpuMs('self'), main_thread_ns: Number(sched[0]),
        daemon_cpu_ms: daemonPid ? procCpuMs(daemonPid) : null};
}

export function cpuDelta(a, b) {
    const wallMs = (b.t_us - a.t_us) / 1000;
    const pct = x => Math.round(x / wallMs * 1000) / 10;
    return {
        wall_ms: Math.round(wallMs),
        shell_cpu_pct: pct(b.cpu_ms - a.cpu_ms),
        shell_main_thread_pct: pct((b.main_thread_ns - a.main_thread_ns) / 1e6),
        daemon_cpu_pct: a.daemon_cpu_ms !== null && b.daemon_cpu_ms !== null ? pct(b.daemon_cpu_ms - a.daemon_cpu_ms) : null,
    };
}

export function nameOwner(name) {
    return new Promise(resolve => Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
        'org.freedesktop.DBus', 'GetNameOwner', new GLib.Variant('(s)', [name]), null,
        Gio.DBusCallFlags.NONE, 2000, null, (conn, res) => {
            try {
                resolve(conn.call_finish(res).deepUnpack()[0]);
            } catch {
                resolve(null);
            }
        }));
}

/** a{sv} GLib.Variant -> {key: type string} */
export function vardictTypes(dict) {
    const out = {};
    if (!dict)
        return out;
    for (let i = 0; i < dict.n_children(); i++) {
        const entry = dict.get_child_value(i);
        const key = entry.get_child_value(0).get_string()[0];
        out[key] = entry.get_child_value(1).get_variant().get_type_string();
    }
    return out;
}

/** Terminal-safe text, exactly like extension/murmur@local/inject.js terminalSafe(). */
export function terminalSafe(text) {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/^\n+|\n+$/g, '')
        .replace(/[ \t]*\n+[ \t]*/g, ' ')
        .replace(/\t/g, ' ')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}
