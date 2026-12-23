// Small helpers shared by the Murmur probe (GNOME Shell 50, ESM).
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';

/** CLOCK_MONOTONIC in microseconds (same clock as Python time.monotonic_ns()//1000). */
export const nowUs = () => GLib.get_monotonic_time();

export function sleep(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

/** Poll pred() until it returns a truthy value or timeoutMs elapses (returns null). */
export async function waitFor(pred, timeoutMs, stepMs = 5) {
    const deadline = nowUs() + timeoutMs * 1000;
    for (;;) {
        const v = pred();
        if (v)
            return v;
        if (nowUs() > deadline)
            return null;
        // eslint-disable-next-line no-await-in-loop
        await sleep(stepMs);
    }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function appendLine(path, obj) {
    const stream = Gio.File.new_for_path(path).append_to(Gio.FileCreateFlags.NONE, null);
    stream.write_all(encoder.encode(`${JSON.stringify(obj)}\n`), null);
    stream.close(null);
}

export function writeJson(path, obj) {
    GLib.file_set_contents(path, JSON.stringify(obj, null, 2));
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

export function summarize(values) {
    const v = values.filter(x => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length)
        return {n: 0};
    const q = p => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))];
    const round = x => Math.round(x * 1000) / 1000;
    return {
        n: v.length,
        min: round(v[0]),
        p50: round(q(0.5)),
        p95: round(q(0.95)),
        max: round(v[v.length - 1]),
        mean: round(v.reduce((a, b) => a + b, 0) / v.length),
    };
}

/** St.Clipboard.get_text as a promise. */
export function clipboardGetText(type) {
    return new Promise(resolve => {
        St.Clipboard.get_default().get_text(type, (_clip, text) => resolve(text));
    });
}

/** /proc/self/stat utime+stime (all threads) in ms, and /proc/self/schedstat main-thread ns. */
export function cpuSample() {
    const stat = readText('/proc/self/stat') ?? '';
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    // fields[0] is state (field 3); utime = field 14 -> idx 11, stime = field 15 -> idx 12
    const ticks = Number(fields[11]) + Number(fields[12]);
    const sched = (readText('/proc/self/schedstat') ?? '0').trim().split(/\s+/);
    return {t_us: nowUs(), cpu_ms: ticks * 10, main_thread_ns: Number(sched[0])};
}

export function cpuDelta(a, b) {
    const wallMs = (b.t_us - a.t_us) / 1000;
    return {
        wall_ms: Math.round(wallMs),
        process_cpu_pct: Math.round(((b.cpu_ms - a.cpu_ms) / wallMs) * 1000) / 10,
        main_thread_cpu_pct: Math.round(((b.main_thread_ns - a.main_thread_ns) / 1e6 / wallMs) * 1000) / 10,
    };
}

/** Line-oriented command channel to devtools/testclient.py (file based, no D-Bus needed). */
export class ClientChannel {
    constructor(outDir) {
        this.cmdPath = `${outDir}/client-cmd.jsonl`;
        this.logPath = `${outDir}/client.jsonl`;
        this._id = 0;
    }

    events() {
        return readJsonLines(this.logPath);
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
