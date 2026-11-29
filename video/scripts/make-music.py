#!/usr/bin/env python3
"""A light background track for the promo, synthesized here, so there is nothing to license or credit.

    python3 scripts/make-music.py --seconds 56.5 --out out/music.wav

100 BPM in C major, one chord a bar (Cmaj9, Am9, Fmaj7, G6sus): soft pads from the start, a plucked arpeggio from bar
3, bass and a soft pulse from bar 5, a lighter last bar, faded in and out. Deterministic: the same arguments give the
same file. Mixed for a background bed; scripts/render-scenes.mjs levels it with loudnorm when it adds it to a video.
"""
import argparse
import wave

import numpy as np
from scipy.signal import butter, lfilter

SR = 48000
BPM = 100
BEAT = 60 / BPM
BAR = 4 * BEAT

# MIDI notes per chord: pad voicing, arpeggio notes, bass root
CHORDS = [
    ([60, 64, 67, 71, 74], [72, 76, 79, 83, 86, 83, 79, 76], 36),  # Cmaj9
    ([57, 64, 67, 71, 72], [69, 72, 76, 79, 83, 79, 76, 72], 33),  # Am9
    ([53, 60, 64, 65, 69], [65, 69, 72, 76, 77, 76, 72, 69], 29),  # Fmaj7
    ([55, 62, 64, 67, 72], [67, 72, 74, 76, 79, 76, 74, 72], 31),  # G6sus
]


def hz(n):
    return 440.0 * 2 ** ((n - 69) / 12)


def env(n, attack, release):
    e = np.ones(n)
    a, r = min(int(attack * SR), n), min(int(release * SR), n)
    if a:
        e[:a] = np.linspace(0, 1, a) ** 2
    if r:
        e[-r:] *= np.linspace(1, 0, r) ** 2
    return e


def add(buf, start, sig, pan=0.0):
    i = int(start * SR)
    if i >= buf.shape[1]:
        return
    sig = sig[: buf.shape[1] - i]
    l, r = np.sqrt(0.5 * (1 - pan)), np.sqrt(0.5 * (1 + pan))
    buf[0, i:i + len(sig)] += sig * l
    buf[1, i:i + len(sig)] += sig * r


def pad(note, dur):
    t = np.arange(int(dur * SR)) / SR
    f = hz(note)
    s = sum(np.sin(2 * np.pi * f * d * t + ph) for d, ph in ((1.0, 0), (1.0029, 1.3), (0.9971, 2.1)))
    s += 0.18 * np.sin(2 * np.pi * 2 * f * t)
    return s / 3.2 * env(len(t), 0.9, 1.1)


def pluck(note, dur=0.9):
    t = np.arange(int(dur * SR)) / SR
    f = hz(note)
    s = np.sin(2 * np.pi * f * t) + 0.25 * np.sin(2 * np.pi * 2 * f * t) * np.exp(-t * 9) + 0.08 * np.sin(2 * np.pi * 3 * f * t) * np.exp(-t * 14)
    return s * np.exp(-t * 4.2) * env(len(t), 0.004, 0.05)


def bass(note, dur):
    t = np.arange(int(dur * SR)) / SR
    f = hz(note)
    return (np.sin(2 * np.pi * f * t) + 0.3 * np.sin(2 * np.pi * 2 * f * t)) * env(len(t), 0.03, 0.25) * np.exp(-t * 0.6)


def pulse():
    t = np.arange(int(0.28 * SR)) / SR
    f = 52 + 70 * np.exp(-t * 30)
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 14)


def shaker(rng):
    n = int(0.09 * SR)
    b, a = butter(2, 6000 / (SR / 2), 'highpass')
    return lfilter(b, a, rng.standard_normal(n)) * np.exp(-np.arange(n) / SR * 45)


def reverb(x, mix=0.22):
    out = np.zeros_like(x)
    for d, g in ((0.0297, 0.77), (0.0371, 0.75), (0.0411, 0.73), (0.0437, 0.71)):
        k = int(d * SR)
        a = np.zeros(k + 1); a[0] = 1; a[-1] = -g
        out += lfilter([1], a, x)
    b, a = butter(1, 5000 / (SR / 2))
    return (1 - mix) * x + mix * lfilter(b, a, out) / 4


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seconds', type=float, required=True)
    ap.add_argument('--out', required=True)
    o = ap.parse_args()
    rng = np.random.default_rng(7)
    n = int(o.seconds * SR)
    pads, arps, low = np.zeros((2, n)), np.zeros((2, n)), np.zeros((2, n))
    bars = int(np.ceil(o.seconds / BAR))
    for b in range(bars):
        t0 = b * BAR
        voicing, arp, root = CHORDS[b % 4]
        last = b == bars - 1
        for k, note in enumerate(voicing):
            add(pads, t0, pad(note, BAR + 1.0), pan=(k - 2) * 0.25)
        if b >= 2 and not last:
            for s in range(8):
                add(arps, t0 + s * BEAT / 2, pluck(arp[s]), pan=0.45 if s % 2 else -0.45)
        if b >= 4 and not last:
            for beat in (0, 2):
                add(low, t0 + beat * BEAT, bass(root, BEAT * 1.8))
                add(low, t0 + beat * BEAT, 0.35 * pulse())
            for s in range(8):
                if s % 2:
                    add(low, t0 + s * BEAT / 2, 0.05 * shaker(rng), pan=0.3)
    mix = 0.30 * pads + 0.22 * arps + 0.18 * low
    mix = np.vstack([reverb(mix[0]), reverb(mix[1])])
    mix *= env(n, 1.2, 3.0)
    mix /= np.max(np.abs(mix)) / 0.8
    pcm = (mix.T * 32767).astype('<i2')
    with wave.open(o.out, 'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())
    print(f'wrote {o.out}: {o.seconds:.1f} s, {bars} bars at {BPM} BPM')


if __name__ == '__main__':
    main()
