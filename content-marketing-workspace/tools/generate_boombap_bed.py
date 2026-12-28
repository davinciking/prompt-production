#!/usr/bin/env python3
"""
generate_boombap_bed.py — Generates Ace's signature dusty 66 BPM Atlanta-meets-LA
boom-bap instrumental bed (muted Rhodes electric piano chords, warm sub-bass,
swung dusty boom-bap drums, subtle vinyl warmth) as a 44.1kHz stereo WAV.
"""

import argparse
from pathlib import Path
import numpy as np
from scipy.signal import butter, filtfilt
import soundfile as sf


def lowpass(sig, cutoff, sr, order=3):
    b, a = butter(order, cutoff / (0.5 * sr), btype="low")
    return filtfilt(b, a, sig)


def highpass(sig, cutoff, sr, order=2):
    b, a = butter(order, cutoff / (0.5 * sr), btype="high")
    return filtfilt(b, a, sig)


def bandpass(sig, lo, hi, sr, order=2):
    b, a = butter(order, [lo / (0.5 * sr), hi / (0.5 * sr)], btype="band")
    return filtfilt(b, a, sig)


def midi_to_hz(m):
    return 440.0 * (2.0 ** ((m - 69.0) / 12.0))


def synth_rhodes_note(freq, dur_s, sr, amp=0.14):
    n = int(dur_s * sr)
    t = np.arange(n) / sr
    # Warm tine + fundamental + soft 2nd/3rd harmonics
    attack = np.minimum(1.0, t / 0.015)
    body_env = attack * np.exp(-t * 1.15)
    tine_env = attack * np.exp(-t * 9.5)
    sig = (
        1.00 * np.sin(2 * np.pi * freq * t) * body_env
        + 0.28 * np.sin(2 * np.pi * freq * 2.0 * t) * np.exp(-t * 2.2) * attack
        + 0.12 * np.sin(2 * np.pi * freq * 3.0 * t) * tine_env
        + 0.06 * np.sin(2 * np.pi * freq * 7.0 * t) * np.exp(-t * 16.0) * attack
    )
    # Gentle vintage tremolo
    trem = 1.0 - 0.08 * np.sin(2 * np.pi * 3.3 * t)
    return sig * trem * amp


def synth_kick(sr):
    dur = 0.42
    n = int(dur * sr)
    t = np.arange(n) / sr
    # Classic punchy warm boom-bap pitch drop (145Hz -> 46Hz)
    freq = 46.0 + 99.0 * np.exp(-t * 28.0)
    phase = 2 * np.pi * np.cumsum(freq) / sr
    env = np.exp(-t * 7.5) * np.minimum(1.0, t / 0.003)
    click = np.random.default_rng(11).normal(0, 1, n) * np.exp(-t * 90.0) * 0.18
    sig = np.sin(phase) * env * 0.9 + lowpass(click, 1800, sr)
    return np.tanh(sig * 1.35) * 0.72


def synth_snare(sr, seed=21):
    dur = 0.26
    n = int(dur * sr)
    t = np.arange(n) / sr
    rng = np.random.default_rng(seed)
    body = np.sin(2 * np.pi * (178.0 + 45.0 * np.exp(-t * 40.0)) * t) * np.exp(-t * 18.0) * 0.48
    noise = rng.normal(0, 1, n)
    snappy = bandpass(noise, 700, 4800, sr) * np.exp(-t * 14.5) * 0.55
    sig = body + snappy
    return np.tanh(lowpass(sig, 5800, sr) * 1.15) * 0.50


def synth_hat(sr, open_hat=False, seed=31):
    dur = 0.22 if open_hat else 0.065
    n = int(dur * sr)
    t = np.arange(n) / sr
    rng = np.random.default_rng(seed)
    noise = rng.normal(0, 1, n)
    metal = bandpass(noise, 5500, 11500, sr)
    decay = 11.0 if open_hat else 58.0
    env = np.minimum(1.0, t / 0.002) * np.exp(-t * decay)
    return metal * env * (0.14 if open_hat else 0.11)


def generate_bed(duration_s=48.0, bpm=66.0, sr=44100):
    total_samples = int(duration_s * sr)
    left = np.zeros(total_samples, dtype=np.float64)
    right = np.zeros(total_samples, dtype=np.float64)

    beat_s = 60.0 / bpm
    bar_s = beat_s * 4.0
    step16_s = beat_s / 4.0

    # Moody Atlanta-meets-LA minor 9th Rhodes chord progression (4-bar loop)
    # Fm9 -> DbMaj9 -> Bbm9 -> C7alt(b9)
    chords = [
        [53, 56, 60, 63, 67],  # Fm9
        [49, 53, 56, 60, 63],  # DbMaj9
        [46, 49, 53, 56, 60],  # Bbm9
        [48, 52, 55, 58, 61],  # C7b9
    ]
    bass_roots = [41, 37, 34, 36]  # F2, Db2, Bb1, C2

    num_bars = int(np.ceil(duration_s / bar_s)) + 1

    # 1. Rhodes chords + warm sub bass
    rhodes_l = np.zeros(total_samples, dtype=np.float64)
    rhodes_r = np.zeros(total_samples, dtype=np.float64)
    bass = np.zeros(total_samples, dtype=np.float64)

    for bar in range(num_bars):
        ci = bar % len(chords)
        bar_start = bar * bar_s

        # Main chord hit on beat 1, soft ghost push on beat 3.5
        hits = [(0.0, bar_s * 0.92, 0.12), (beat_s * 2.5, beat_s * 1.45, 0.075)]
        for offset, dur, amp in hits:
            for idx, m in enumerate(chords[ci]):
                # Slight human chord strum (8ms per note)
                start_i = int((bar_start + offset + idx * 0.008) * sr)
                if start_i >= total_samples:
                    continue
                note = synth_rhodes_note(midi_to_hz(m), dur, sr, amp=amp)
                end_i = min(total_samples, start_i + len(note))
                seg = note[: end_i - start_i]
                pan = 0.35 + 0.30 * (idx / max(1, len(chords[ci]) - 1))
                rhodes_l[start_i:end_i] += seg * (1.0 - pan * 0.35)
                rhodes_r[start_i:end_i] += seg * (0.65 + pan * 0.35)

        # Warm rounded sub-bass notes following pocket
        root_hz = midi_to_hz(bass_roots[ci])
        bass_hits = [(0.0, beat_s * 1.85), (beat_s * 2.25, beat_s * 1.55)]
        for offset, dur in bass_hits:
            start_i = int((bar_start + offset) * sr)
            if start_i >= total_samples:
                continue
            n_b = int(dur * sr)
            tb = np.arange(n_b) / sr
            env = np.minimum(1.0, tb / 0.025) * np.exp(-tb * 0.85)
            b_sig = (np.sin(2 * np.pi * root_hz * tb) * 0.85 + np.sin(2 * np.pi * root_hz * 2 * tb) * 0.22) * env * 0.28
            end_i = min(total_samples, start_i + n_b)
            bass[start_i:end_i] += b_sig[: end_i - start_i]

    # Warm vintage low-pass on Rhodes so vocal frequencies (2k-5kHz) stay wide open
    rhodes_l = lowpass(highpass(rhodes_l, 120, sr), 2100, sr)
    rhodes_r = lowpass(highpass(rhodes_r, 120, sr), 2100, sr)
    bass = lowpass(bass, 220, sr)

    # 2. Dusty 66 BPM boom-bap drum pocket with Dilla-style swing
    kick = synth_kick(sr)
    snare = synth_snare(sr)
    hat_closed = synth_hat(sr, open_hat=False)
    hat_open = synth_hat(sr, open_hat=True)

    drums_l = np.zeros(total_samples, dtype=np.float64)
    drums_r = np.zeros(total_samples, dtype=np.float64)
    rng = np.random.default_rng(66)

    # Kick pattern on 16th steps (0..15)
    kick_steps = {0: 1.0, 6: 0.72, 10: 0.92}
    snare_steps = {4: 1.0, 12: 0.96}

    for bar in range(num_bars):
        bar_start = bar * bar_s
        for step in range(16):
            # Swung off-beat 16ths (+22ms late pocket)
            swing = 0.022 if (step % 2 == 1) else 0.0
            jitter = rng.uniform(-0.004, 0.004)
            t_pos = max(0.0, bar_start + step * step16_s + swing + jitter)
            idx = int(t_pos * sr)
            if idx >= total_samples:
                continue

            if step in kick_steps:
                v = kick_steps[step] * rng.uniform(0.92, 1.04)
                e = min(total_samples, idx + len(kick))
                drums_l[idx:e] += kick[: e - idx] * v
                drums_r[idx:e] += kick[: e - idx] * v

            if step in snare_steps:
                v = snare_steps[step] * rng.uniform(0.92, 1.03)
                e = min(total_samples, idx + len(snare))
                drums_l[idx:e] += snare[: e - idx] * v * 0.96
                drums_r[idx:e] += snare[: e - idx] * v * 1.04

            # Crisp 8th-note swung hi-hats + occasional ghost 16th
            if step % 2 == 0 or step in (7, 15):
                is_open = (step == 14 and bar % 2 == 1)
                h = hat_open if is_open else hat_closed
                v = (0.85 if step % 4 == 0 else 0.55) * rng.uniform(0.85, 1.1)
                e = min(total_samples, idx + len(h))
                drums_l[idx:e] += h[: e - idx] * v * 1.08
                drums_r[idx:e] += h[: e - idx] * v * 0.92

    # 3. Subtle dusty vinyl texture
    vinyl = rng.normal(0, 0.0022, total_samples)
    pops = (rng.random(total_samples) < 0.00018).astype(np.float64) * rng.uniform(-0.045, 0.045, total_samples)
    vinyl = bandpass(vinyl + pops, 450, 5500, sr)

    left = rhodes_l + bass + drums_l + vinyl
    right = rhodes_r + bass + drums_r + vinyl

    # Soft analog bus saturation & peak normalization
    stereo = np.stack([left, right], axis=1)
    stereo = np.tanh(stereo * 0.95)
    peak = np.max(np.abs(stereo)) + 1e-9
    stereo = stereo / peak * 0.88

    # Smooth fade-in (1.0s) and fade-out (2.4s)
    fi = int(1.0 * sr)
    fo = int(2.4 * sr)
    stereo[:fi] *= np.linspace(0.0, 1.0, fi)[:, None]
    stereo[-fo:] *= np.linspace(1.0, 0.0, fo)[:, None]
    return stereo.astype(np.float32)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--duration", type=float, default=48.0)
    parser.add_argument("--bpm", type=float, default=66.0)
    args = parser.parse_args()

    args.out.parent.mkdir(parents=True, exist_ok=True)
    audio = generate_bed(duration_s=args.duration, bpm=args.bpm, sr=44100)
    sf.write(str(args.out), audio, 44100, subtype="PCM_16")
    print(f"[generate_boombap_bed] ✅ Wrote {args.duration:.1f}s @ {args.bpm:.0f} BPM -> {args.out}")


if __name__ == "__main__":
    main()
