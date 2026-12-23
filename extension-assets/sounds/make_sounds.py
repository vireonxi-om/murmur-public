#!/usr/bin/env python3
"""Synthesize Murmur's three UI sounds (start / stop / error).

Design brief (see research/design-spec.md, section "Sounds"):
  * soft, glassy, Apple-like; no leading silence, clean tails
  * every file <= 120 ms, mono, 48 kHz, 16-bit PCM
  * peak normalised to -18 dBFS (0.1259 linear)

    start : rising two-tone "glass tick"  D6 -> G6 (perfect fourth up)
    stop  : the mirror image, falling      G6 -> D6
    error : low "thud", 150 -> 95 Hz pitch drop + soft knock transient

Run:  ./.venv/bin/python make_sounds.py [outdir]
Only numpy and the standard library are used.  Deterministic (fixed seed).
"""
import sys
import wave
from pathlib import Path

import numpy as np

SR = 48_000                        # PipeWire's native rate: no resampling on playback
PEAK_DBFS = -18.0
PEAK = 10 ** (PEAK_DBFS / 20)      # 0.12589


def t_axis(ms):
    return np.arange(int(round(SR * ms / 1000))) / SR


def half_cos_attack(n_attack, n_total):
    env = np.ones(n_total)
    n = min(n_attack, n_total)
    env[:n] = 0.5 - 0.5 * np.cos(np.pi * np.arange(n) / n)
    return env


def fade_out(x, ms):
    n = int(SR * ms / 1000)
    x[-n:] *= 0.5 + 0.5 * np.cos(np.pi * np.arange(n) / n)   # 1 -> 0, ends exactly at 0
    return x


def glass_note(freq, start_ms, total_ms, tau_ms, gain_db=0.0, h2_db=-16.0, glass_db=-22.0):
    """One 'glass tick': sine + octave partial + inharmonic bell partial (x2.76).

    The inharmonic partial decays 2.5x faster than the fundamental, which gives
    the short glassy 'tink' at the onset and a pure sine tail.
    """
    out = np.zeros(int(round(SR * total_ms / 1000)))
    i0 = int(round(SR * start_ms / 1000))
    t = np.arange(len(out) - i0) / SR
    env = np.exp(-t / (tau_ms / 1000)) * half_cos_attack(int(SR * 0.0025), len(t))
    env_fast = np.exp(-t / (tau_ms / 2500)) * half_cos_attack(int(SR * 0.0015), len(t))
    tone = (np.sin(2 * np.pi * freq * t) * env
            + 10 ** (h2_db / 20) * np.sin(2 * np.pi * 2.0 * freq * t + 0.3) * env
            + 10 ** (glass_db / 20) * np.sin(2 * np.pi * 2.76 * freq * t + 1.1) * env_fast)
    out[i0:] = tone * 10 ** (gain_db / 20)
    return out


def normalise(x, peak=PEAK):
    return x * (peak / np.max(np.abs(x)))


def one_pole_lowpass(x, fc):
    a = np.exp(-2 * np.pi * fc / SR)
    y = np.empty_like(x)
    acc = 0.0
    for i, v in enumerate(x):
        acc = (1 - a) * v + a * acc
        y[i] = acc
    return y


def one_pole_highpass(x, fc):
    return x - one_pole_lowpass(x, fc)


def make_start():
    total = 110
    d6, g6 = 1174.66, 1567.98
    x = (glass_note(d6, 0, total, tau_ms=18, gain_db=-2.0)
         + glass_note(g6, 42, total, tau_ms=26, gain_db=0.0))
    return normalise(fade_out(x, 8))


def make_stop():
    total = 105
    d6, g6 = 1174.66, 1567.98
    x = (glass_note(g6, 0, total, tau_ms=16, gain_db=-1.0, h2_db=-18.0)
         + glass_note(d6, 40, total, tau_ms=30, gain_db=0.0, h2_db=-18.0, glass_db=-26.0))
    return normalise(fade_out(x, 8))


def make_error():
    total = 120
    t = t_axis(total)
    f0, f1, glide = 150.0, 95.0, 0.070
    # exponential pitch drop over 70 ms, then hold
    f = np.where(t < glide, f0 * (f1 / f0) ** (t / glide), f1)
    phase = 2 * np.pi * np.cumsum(f) / SR
    env = np.exp(-t / 0.032) * half_cos_attack(int(SR * 0.0015), len(t))
    body = (np.sin(phase)
            + 10 ** (-8 / 20) * np.sin(2 * phase + 0.4)      # 2nd harmonic: audible on small speakers
            + 10 ** (-16 / 20) * np.sin(3 * phase + 0.9)) * env
    rng = np.random.default_rng(7)
    n_knock = int(SR * 0.004)
    knock = np.zeros_like(t)
    knock[:n_knock] = rng.standard_normal(n_knock) * np.hanning(n_knock * 2)[n_knock:]
    knock = one_pole_lowpass(knock, 1200.0)
    knock *= 10 ** (-14 / 20) / max(1e-9, np.max(np.abs(knock))) * np.max(np.abs(body))
    x = one_pole_highpass(body + knock, 40.0)      # remove any DC from the glide
    return normalise(fade_out(x, 10))


def write_wav(path, x):
    pcm = np.clip(np.round(x * 32767), -32768, 32767).astype('<i2')
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def describe(name, x):
    peak = 20 * np.log10(np.max(np.abs(x)))
    rms = 20 * np.log10(np.sqrt(np.mean(x ** 2)))
    spec = np.abs(np.fft.rfft(x * np.hanning(len(x)), n=1 << 15))
    freqs = np.fft.rfftfreq(1 << 15, 1 / SR)
    centroid = float(np.sum(freqs * spec) / np.sum(spec))
    first = int(np.argmax(np.abs(x) > 10 ** (-60 / 20)))
    return (f'{name:5s} {len(x) / SR * 1000:6.1f} ms  peak {peak:6.2f} dBFS  rms {rms:6.2f} dBFS  '
            f'centroid {centroid:6.0f} Hz  onset(-60 dBFS) {first / SR * 1000:4.2f} ms  '
            f'last sample {x[-1]:+.5f}')


def main():
    outdir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent
    outdir.mkdir(parents=True, exist_ok=True)
    for name, fn in (('start', make_start), ('stop', make_stop), ('error', make_error)):
        x = fn()
        write_wav(outdir / f'{name}.wav', x)
        print(describe(name, x))


if __name__ == '__main__':
    main()
