// Tests for extension/murmur@local/duck.js.
//   GI_TYPELIB_PATH=/usr/lib/gnome-shell LD_LIBRARY_PATH=/usr/lib/gnome-shell gjs -m devtools/tests/duck-test.js [--live]
//  1) logic, against a fake mixer control (always)
//  2) --live: the REAL PipeWire mixer through Gvc, restricted to silent test streams this script
//     plays itself (pw-play), so nothing the user is playing is ever touched.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gvc from 'gi://Gvc?version=1.0';
import {AudioDucker} from '../../extension/murmur@local/duck.js';

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
    if (ok) pass++; else fail++;
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  ${extra}` : ''}`);
};
const loop = GLib.MainLoop.new(null, false);
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return GLib.SOURCE_REMOVE; }));
const wait = (ms, cond) => new Promise(resolve => {
    const t0 = GLib.get_monotonic_time();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
        let ok = false;
        try { ok = !!cond(); } catch { ok = false; }
        if (ok || GLib.get_monotonic_time() - t0 > ms * 1000) { resolve(ok); return GLib.SOURCE_REMOVE; }
        return GLib.SOURCE_CONTINUE;
    });
});

// ---------------------------------------------------------------- fake mixer
class FakeStream {
    constructor(id, name, {event = false, muted = false} = {}) {
        Object.assign(this, {id, name, event, muted, calls: 0, handlers: new Map(), next: 1});
    }
    get_id() { return this.id; }
    get_name() { return this.name; }
    get is_event_stream() { return this.event; } // like live Gvc: a property shadowing the method
    get_is_muted() { return this.muted; }
    change_is_muted(m) { this.calls++; this.setMuted(m); return true; }
    setMuted(m) { if (this.muted === m) return; this.muted = m; for (const fn of [...this.handlers.values()]) fn(); }
    connect(_sig, fn) { const h = this.next++; this.handlers.set(h, fn); return h; }
    disconnect(h) { this.handlers.delete(h); }
}
class FakeControl {
    constructor(streams) { this.streams = streams; this.handlers = new Map(); this.next = 1; }
    get_sink_inputs() { return [...this.streams]; }
    lookup_stream_id(id) { return this.streams.find(s => s.id === id) ?? null; }
    connect(sig, fn) { const h = this.next++; this.handlers.set(h, {sig, fn}); return h; }
    disconnect(h) { this.handlers.delete(h); }
    emit(sig, id) { for (const {sig: s, fn} of [...this.handlers.values()]) if (s === sig) fn(this, id); }
    add(s) { this.streams.push(s); this.emit('stream-added', s.id); }
    remove(s) { this.streams = this.streams.filter(x => x !== s); this.emit('stream-removed', s.id); }
}
class FakeSettings {
    constructor(list = []) { this.list = list; this.writes = 0; }
    get_strv() { return [...this.list]; }
    set_strv(_k, v) { this.list = [...v]; this.writes++; }
}

async function logic() {
    const music = new FakeStream(1, 'Spotify'), video = new FakeStream(2, 'Google Chrome'),
        cue = new FakeStream(3, 'GNOME Shell', {event: true}), usersMuted = new FakeStream(4, 'Discord', {muted: true});
    const ctl = new FakeControl([music, video, cue, usersMuted]);
    const settings = new FakeSettings();
    const d = new AudioDucker(() => ctl, settings);
    d.start();
    d.set(true);
    check('playing apps muted', music.muted && video.muted && d.mutedCount === 2);
    check('event sounds (Murmur cues, notifications) untouched', !cue.muted && cue.calls === 0);
    check('an app the user muted is left alone', usersMuted.muted && usersMuted.calls === 0);
    check('apps being muted are persisted (crash safety)', settings.list.join() === 'Google Chrome,Spotify');
    d.set(true);
    check('duck twice = no extra requests', music.calls === 1);
    const late = new FakeStream(5, 'Firefox');
    ctl.add(late);
    check('app that starts playing while listening is muted too', late.muted);
    late.setMuted(false); // WirePlumber applies its saved "unmuted" state just after
    check("WirePlumber's late restore is overridden (re-muted)", late.muted && late.calls === 2);
    video.setMuted(false); // the user unmuted Chrome by hand meanwhile? (after REASSERT window)
    ctl.remove(music); // Spotify's stream ended while muted
    check('stream ended while muted -> app on the repair list', d.repairList.includes('Spotify'));
    d.set(false);
    check('restore: muted apps play again', !late.muted && !video.muted);
    check('restore: user-muted app stays muted', usersMuted.muted);
    check('restore: signal handlers on streams removed', late.handlers.size === 0 && video.handlers.size === 0);
    check('persisted list = only apps that may be stuck', settings.list.join() === 'Spotify');
    const after = new FakeStream(6, 'Totem');
    ctl.add(after);
    check('not listening: new apps are not muted', !after.muted);
    // WirePlumber starts Spotify's next stream muted (its saved state): Murmur repairs it
    const spotify2 = new FakeStream(7, 'Spotify', {muted: true});
    ctl.add(spotify2);
    check('repair: app left muted by WirePlumber is unmuted when it plays again', !spotify2.muted);
    check('repair: list cleared and persisted', d.repairList.length === 0 && settings.list.length === 0);
    // WirePlumber applies the saved mute a moment AFTER the stream appears
    const d2settings = new FakeSettings(['VLC']);
    const ctl2 = new FakeControl([]);
    const d2 = new AudioDucker(() => ctl2, d2settings);
    d2.start();
    const vlc = new FakeStream(8, 'VLC');
    ctl2.add(vlc);
    vlc.setMuted(true);
    check('repair after a Shell restart (persisted list), late mute', !vlc.muted && d2settings.list.length === 0);
    // a user-muted stream of an app NOT on the list is never touched
    const other = new FakeStream(9, 'Rhythmbox', {muted: true});
    ctl2.add(other);
    check('repair never touches other muted apps', other.muted && other.calls === 0);
    d2.destroy();
    check('destroy: mixer signals disconnected', ctl2.handlers.size === 0);
    d.set(false);
    check('restore twice is harmless', !late.muted);
    const broken = new AudioDucker(() => { throw new Error('no mixer (expected in this test)'); });
    broken.start(); broken.set(true); broken.set(false);
    check('no mixer available: never throws', true);
    d.destroy();
}

// ---------------------------------------------------------------- live (opt-in)
async function live() {
    const wav = GLib.build_filenamev([GLib.get_tmp_dir(), 'murmur-duck-silence.wav']);
    const rate = 8000, n = rate * 30, buf = new Uint8Array(44 + n * 2), dv = new DataView(buf.buffer);
    const w = (o, str) => [...str].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 2, true);
    GLib.file_set_contents(wav, buf);
    const procs = [];
    const play = () => { const p = Gio.Subprocess.new(['pw-play', wav], Gio.SubprocessFlags.NONE); procs.push(p); return p; };
    const ctl = new Gvc.MixerControl({name: 'Murmur duck test'});
    ctl.open();
    try {
        await wait(3000, () => ctl.get_state() === Gvc.MixerControlState.READY);
        await sleep(300);
        check('live: mixer READY', ctl.get_state() === Gvc.MixerControlState.READY);
        // Gvc names pw-play streams 'pw-cat'; ours = pw-cat streams that did not exist before.
        const before = new Set(ctl.get_sink_inputs().map(x => x.get_id()));
        const mine = x => !!x && x.get_name() === 'pw-cat' && !before.has(x.get_id());
        const filtered = { // the ducker never sees the user's own streams (Chrome, Spotify, ...)
            get_sink_inputs: () => ctl.get_sink_inputs().filter(mine),
            lookup_stream_id: id => { const s = ctl.lookup_stream_id(id); return mine(s) ? s : null; },
            connect: (sig, fn) => ctl.connect(sig, fn),
            disconnect: h => ctl.disconnect(h),
        };
        const settings = new FakeSettings();
        const d = new AudioDucker(() => filtered, settings);
        d.start();
        const pa = play();
        await wait(3000, () => ctl.get_sink_inputs().some(mine));
        await sleep(400); // let WirePlumber finish setting the stream up
        const sa = ctl.get_sink_inputs().find(mine);
        check('live: test stream visible', !!sa);
        if (!sa) return;
        let t0 = GLib.get_monotonic_time();
        d.set(true);
        const mutedOk = await wait(1000, () => sa.get_is_muted());
        check('live: muted', mutedOk, `(${((GLib.get_monotonic_time() - t0) / 1000).toFixed(1)} ms to confirmed)`);
        const pb = play();
        const lateOk = await wait(3000, () => ctl.get_sink_inputs().filter(mine).length === 2 &&
            ctl.get_sink_inputs().filter(mine).every(s => s.get_is_muted()));
        await sleep(700); // across WirePlumber's restore window
        check('live: app started while listening gets (and stays) muted', lateOk && ctl.get_sink_inputs().filter(mine).every(s => s.get_is_muted()));
        // B ends while muted -> WirePlumber may now remember "pw-cat muted"
        pb.force_exit();
        await wait(3000, () => ctl.get_sink_inputs().filter(mine).length === 1);
        check('live: stream ended while muted -> repair list', d.repairList.includes('pw-cat'));
        if (ARGV.includes('--debug'))
            print(`debug: muted=${[...d._muted.keys()]} sa=${sa.get_id()} saMuted=${sa.get_is_muted()} inputs=${filtered.get_sink_inputs().map(x => `${x.get_id()}:${x.get_is_muted()}`)} lookupA=${!!filtered.lookup_stream_id(sa.get_id())}`);
        t0 = GLib.get_monotonic_time();
        d.set(false);
        if (ARGV.includes('--debug')) { await sleep(50); print(`debug: after restore saMuted=${sa.get_is_muted()}`); }
        const unOk = await wait(1000, () => !sa.get_is_muted());
        check('live: unmuted', unOk, `(${((GLib.get_monotonic_time() - t0) / 1000).toFixed(1)} ms to confirmed)`);
        // the same app plays again: whatever WirePlumber restores, it must end up audible
        const pc = play();
        await wait(3000, () => ctl.get_sink_inputs().filter(mine).length === 2);
        const sc = ctl.get_sink_inputs().filter(mine).find(s => s !== sa);
        const startedMuted = sc?.get_is_muted();
        await sleep(1500);
        check('live: app plays again audible (no stuck mute)', !!sc && !sc.get_is_muted(),
            `(WirePlumber started it ${startedMuted ? 'MUTED -> repaired' : 'unmuted'})`);
        check('live: repair list empty afterwards', d.repairList.length === 0 || !startedMuted);
        d.destroy();
        pa.force_exit(); pc.force_exit();
    } finally {
        // safety net: never leave a test stream muted or running
        for (const s of ctl.get_sink_inputs()) {
            if (s.get_name() === 'pw-cat' && s.get_is_muted())
                s.change_is_muted(false);
        }
        await sleep(200);
        for (const p of procs) { try { p.force_exit(); } catch {} }
        GLib.unlink(wav);
    }
}

(async () => {
    try {
        await logic();
        if (ARGV.includes('--live'))
            await live();
    } catch (e) {
        fail++;
        print(`FAIL  exception: ${e.message}\n${e.stack}`);
    } finally {
        print(`\n${pass} passed, ${fail} failed`);
        loop.quit();
    }
})();
loop.run();
if (fail) imports.system.exit(1);
