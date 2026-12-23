// ext-core-daemon-test.js - unit test of extension/murmur@local/daemon.js under plain gjs,
// against devtools/fake-daemon.py on a PRIVATE bus. Run via ext-core-daemon-test.sh.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {DaemonClient, toVardict, fromVardict} from '../../extension/murmur@local/daemon.js';

const LOG = GLib.getenv('FAKE_LOG');

const loop = new GLib.MainLoop(null, false);
const results = [];
const nowUs = () => GLib.get_monotonic_time();
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => (r(), GLib.SOURCE_REMOVE)));
async function waitFor(pred, ms, step = 5) {
    const end = nowUs() + ms * 1000;
    for (;;) {
        const v = pred();
        if (v)
            return v;
        if (nowUs() > end)
            return null;
        await sleep(step);
    }
}
function check(name, ok, detail = {}) {
    results.push({name, ok: !!ok, ...detail});
    print(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`);
}
function control(method, args = null) {
    return new Promise((resolve, reject) => Gio.DBus.session.call('io.murmur.FakeControl',
        '/io/murmur/FakeControl', 'io.murmur.FakeControl', method, args, null,
        Gio.DBusCallFlags.NONE, 3000, null, (c, res) => {
            try {
                resolve(c.call_finish(res).recursiveUnpack());
            } catch (e) {
                reject(e);
            }
        }));
}
function fakeLog() {
    try {
        const [, bytes] = GLib.file_get_contents(LOG);
        return new TextDecoder().decode(bytes).split('\n').filter(Boolean).map(l => JSON.parse(l));
    } catch {
        return [];
    }
}
const calls = (method, sid) => fakeLog().filter(r => r.ev === 'call' && r.method === method &&
    (!sid || r.args.session === sid));

const ev = {online: 0, offline: [], live: [], level: 0, partial: [], result: [], error: [], status: []};
const client = new DaemonClient({
    online: () => ev.online++,
    offline: was => ev.offline.push(was),
    live: sid => ev.live.push({sid, t: nowUs()}),
    level: (sid, rms, peak) => {
        ev.level++;
        ev.lastLevel = {sid, rms, peak};
    },
    partial: (sid, text) => ev.partial.push({sid, text}),
    result: (sid, text, meta) => ev.result.push({sid, text, meta, t: nowUs()}),
    error: (sid, code, message) => ev.error.push({sid, code, message}),
    status: st => ev.status.push(st),
});

async function main() {
    // vardict helpers
    const vd = toVardict({a: 's', b: true, n: 5, f: 1.5, z: null});
    check('toVardict types', vd.a.get_type_string() === 's' && vd.b.get_type_string() === 'b' &&
        vd.n.get_type_string() === 'u' && vd.f.get_type_string() === 'd' && !('z' in vd));
    check('fromVardict', JSON.stringify(fromVardict(vd)) === '{"a":"s","b":true,"n":5,"f":1.5}');

    await waitFor(() => fakeLog().some(r => r.ev === 'ready'), 5000);
    client.enable();
    await waitFor(() => ev.offline.length, 2000);
    check('offline at start (name not owned)', ev.offline.length === 1 && ev.offline[0] === false && !client.online,
        {offline: ev.offline});
    check('call while offline resolves false', (await client.arm('x-0', 'dictate', {})) === false);
    // UX-8: start() is the one call allowed to D-Bus-activate the daemon; with no activatable
    // service (empty services dir) it fails cleanly, with the daemon on the bus it is a Ping
    const tStart = nowUs();
    check('start() without an activatable service resolves false', (await client.start()) === false,
        {ms: (nowUs() - tStart) / 1000});

    let t0 = nowUs();
    await control('AcquireName');
    await waitFor(() => client.online, 2000);
    check('online after name appears', client.online && ev.online === 1, {ms: (nowUs() - t0) / 1000});

    const st = await client.getStatus();
    check('GetStatus', st.ready === true && st.version.startsWith('fake'), {status: st});

    // Arm -> Live/Level; Begin -> Partial; Finish -> Result
    const sid = `${nowUs()}-1`;
    const ctx = {app_id: 'org.example.App.desktop', wm_class: 'Example', title: 'Tïtle ✓', is_terminal: false, polish: 'smart'};
    t0 = nowUs();
    const okArm = await client.arm(sid, 'dictate', ctx);
    const armRtt = (nowUs() - t0) / 1000;
    const armCall = calls('Arm', sid)[0];
    check('Arm delivered with context', okArm && armCall && armCall.args.mode === 'dictate' &&
        JSON.stringify(armCall.args.context) === JSON.stringify(ctx),
    {rtt_ms: armRtt, emit_to_daemon_ms: armCall ? (armCall.t_us - t0) / 1000 : null, context: armCall?.args.context});
    await waitFor(() => ev.live.find(l => l.sid === sid), 1000);
    check('Live signal', ev.live.some(l => l.sid === sid), {after_arm_ms: ev.live[0] ? (ev.live[0].t - t0) / 1000 : null});
    await sleep(200);
    check('Level signals ~40 Hz', ev.level >= 5 && ev.lastLevel.sid === sid &&
        ev.lastLevel.rms >= 0 && ev.lastLevel.peak <= 1, {levels_in_200ms: ev.level});
    await client.begin(sid);
    await waitFor(() => ev.partial.length, 1000);
    check('Begin + Partial', calls('Begin', sid).length === 1 && ev.partial[0]?.text === 'hello from');
    const text = 'Héllo wörld ✓ — 🎤\nSecond line';
    await control('Configure', new GLib.Variant('(s)', [JSON.stringify({queue: [{text, kind: 'insert'}], result_delay_ms: 50})]));
    t0 = nowUs();
    await client.finish(sid, {hands_free: false});
    await waitFor(() => ev.result.find(r => r.sid === sid), 2000);
    const res = ev.result.find(r => r.sid === sid);
    check('Finish -> Result (exact unicode text, meta unpacked)', res && res.text === text &&
        res.meta.kind === 'insert' && typeof res.meta.total_ms === 'number' && res.meta.mode === 'dictate',
    {finish_to_result_ms: res ? (res.t - t0) / 1000 : null, meta: res?.meta});
    const fin = calls('Finish', sid)[0];
    check('Finish extra a{sv}', fin && fin.args.extra.hands_free === false, {extra: fin?.args.extra});
    await client.pasted(sid, true, 12.4);
    const pasted = calls('Pasted', sid)[0];
    check('Pasted(ok, ms:u)', pasted && pasted.args.ok === true && pasted.args.paste_ms === 12);
    const hist = await client.getHistory(5);
    check('GetHistory JSON', Array.isArray(hist) && hist[0]?.text === text, {n: hist.length});

    // Error path
    const sid2 = `${nowUs()}-2`;
    await client.arm(sid2, 'command', {});
    await client.begin(sid2);
    await control('Configure', new GLib.Variant('(s)', [JSON.stringify({queue: [{error: ['network', "Can't reach Azure"]}]})]));
    await client.finish(sid2, {selection: 'some text', hands_free: true});
    await waitFor(() => ev.error.find(e => e.sid === sid2), 2000);
    const err = ev.error.find(e => e.sid === sid2);
    check('Error signal', err && err.code === 'network' && err.message === "Can't reach Azure");
    const fin2 = calls('Finish', sid2)[0];
    check('Finish selection + hands_free', fin2?.args.extra.selection === 'some text' && fin2?.args.extra.hands_free === true);

    // Cancel -> nothing emitted
    const sid3 = `${nowUs()}-3`;
    await client.arm(sid3, 'dictate', {});
    await client.cancel(sid3);
    await sleep(400);
    check('Cancel -> no Result/Error', !ev.result.some(r => r.sid === sid3) && !ev.error.some(e => e.sid === sid3) &&
        calls('Cancel', sid3).length === 1);

    // StatusChanged
    await control('EmitStatus');
    await waitFor(() => ev.status.length, 1000);
    check('StatusChanged unpacked', ev.status[0]?.ready === true);

    // vanish / re-appear
    t0 = nowUs();
    await control('ReleaseName');
    await waitFor(() => !client.online, 2000);
    check('offline when name vanishes', !client.online && ev.offline.at(-1) === true, {ms: (nowUs() - t0) / 1000});
    const levelsBefore = ev.level;
    await sleep(150);
    check('no signals after vanish', ev.level === levelsBefore);
    check('calls fail fast offline', (await client.begin('nope')) === false);
    await control('AcquireName');
    await waitFor(() => client.online, 2000);
    check('online again', client.online && ev.online === 2);
    check('Ping', (await client.ping()).startsWith('fake'));
    check('start() with the daemon on the bus resolves true', (await client.start()) === true &&
        calls('Ping').length >= 2);

    // disable: no more callbacks, idempotent
    const sid4 = `${nowUs()}-4`;
    await client.arm(sid4, 'dictate', {});
    client.disable();
    client.disable();
    const n = ev.level;
    await sleep(200);
    check('disable stops signal delivery', ev.level === n && !client.online);
}

main().catch(e => {
    check('exception', false, {error: `${e}`, stack: e.stack});
}).finally(() => {
    const failed = results.filter(r => !r.ok).length;
    print(`SUMMARY ${results.length - failed}/${results.length} passed`);
    GLib.file_set_contents(GLib.getenv('RESULT_FILE'), JSON.stringify(results, null, 2));
    loop.quit();
    System.exit(failed ? 1 : 0);
});
// runAsync() (not run()) so promise continuations keep running inside the loop.
await loop.runAsync();
