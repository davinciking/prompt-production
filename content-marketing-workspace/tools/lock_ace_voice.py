#!/usr/bin/env python3
"""
lock_ace_voice.py — One-command canonical voice lock for Ace (@doctoraceboogie).

Takes one or more Google Flow (`Omni 1.2 Flash`) raw video clips (.mp4) or a directory of clips,
extracts each clip's audio, converts the voice to Ace's canonical reference voice
using local Seed-VC (44kHz F0-conditioned BigVGAN model, preserving exact lip-sync
timing 1:1), normalizes loudness, and remuxes into `*_ace_locked.mp4` (or an
explicit `--out` path).

Usage:
  # Lock a single clip
  python3 content-marketing-workspace/tools/lock_ace_voice.py \
      content-marketing-workspace/renders/my-post/clip_01_raw.mp4

  # Lock all clip_*_raw.mp4 (or clip_*.mp4) in a render folder
  python3 content-marketing-workspace/tools/lock_ace_voice.py \
      content-marketing-workspace/renders/my-post/

  # Override reference voice or diffusion steps
  python3 content-marketing-workspace/tools/lock_ace_voice.py clip_01.mp4 \
      --ref content-marketing-workspace/assets/ace-voice/ace-canonical-voice-ref.wav \
      --diffusion-steps 35
"""

import argparse
import glob
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

WORKSPACE_DIR = Path(__file__).resolve().parent.parent
SEED_VC_DIR = WORKSPACE_DIR / "tools" / "seed-vc"
SEED_VC_PYTHON = SEED_VC_DIR / ".venv" / "bin" / "python"
DEFAULT_VOICE_REF = WORKSPACE_DIR / "assets" / "ace-voice" / "ace-canonical-voice-ref.wav"


def run_cmd(cmd, cwd=None, env=None):
    print(f"[lock_ace_voice] $ {' '.join(str(c) for c in cmd)}")
    subprocess.run(cmd, cwd=cwd, env=env, check=True)


def find_seed_vc_44k_checkpoint():
    """Locate the locally cached 44kHz F0 Seed-VC checkpoint & config."""
    ckpt_root = SEED_VC_DIR / "checkpoints" / "models--Plachta--Seed-VC" / "snapshots"
    if ckpt_root.exists():
        for snap in sorted(ckpt_root.iterdir()):
            pth = snap / "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth"
            yml = snap / "config_dit_mel_seed_uvit_whisper_base_f0_44k.yml"
            if pth.exists() and yml.exists():
                return str(pth), str(yml)
    return None, None


def lock_single_video(
    input_mp4: Path,
    output_mp4: Path,
    voice_ref: Path,
    diffusion_steps: int,
    cfg_rate: float,
    auto_f0_adjust: bool,
    semi_tone_shift: int,
    offline: bool,
):
    if not SEED_VC_PYTHON.exists():
        raise FileNotFoundError(f"Seed-VC venv python not found at {SEED_VC_PYTHON}")
    if not voice_ref.exists():
        raise FileNotFoundError(f"Canonical voice reference not found at {voice_ref}")

    ckpt_path, cfg_path = find_seed_vc_44k_checkpoint()

    with tempfile.TemporaryDirectory(prefix="ace_vc_") as tmp:
        tmp_dir = Path(tmp)
        src_wav = tmp_dir / f"{input_mp4.stem}_src.wav"
        vc_out_dir = tmp_dir / "vc_out"
        vc_out_dir.mkdir(parents=True, exist_ok=True)
        norm_wav = tmp_dir / f"{input_mp4.stem}_ace_norm.wav"

        # 1. Extract 44.1kHz mono WAV from the raw Google Flow (Omni 1.2 Flash) clip
        run_cmd([
            "ffmpeg", "-y", "-i", str(input_mp4),
            "-vn", "-ar", "44100", "-ac", "1", "-c:a", "pcm_s16le",
            str(src_wav), "-loglevel", "error"
        ])

        # 2. Run Seed-VC (44kHz F0-conditioned model) preserving 1:1 lip-sync timing
        env = os.environ.copy()
        env["HF_HUB_CACHE"] = str(SEED_VC_DIR / "checkpoints" / "hf_cache")
        env["MPLCONFIGDIR"] = str(tmp_dir / "mpl")
        if offline:
            env["HF_HUB_OFFLINE"] = "1"
            env["TRANSFORMERS_OFFLINE"] = "1"

        vc_cmd = [
            str(SEED_VC_PYTHON), "inference.py",
            "--source", str(src_wav),
            "--target", str(voice_ref),
            "--output", str(vc_out_dir),
            "--diffusion-steps", str(diffusion_steps),
            "--length-adjust", "1.0",
            "--inference-cfg-rate", str(cfg_rate),
            "--f0-condition", "True",
            "--auto-f0-adjust", "True" if auto_f0_adjust else "False",
            "--semi-tone-shift", str(semi_tone_shift),
            "--fp16", "True",
        ]
        if ckpt_path and cfg_path:
            vc_cmd.extend(["--checkpoint", ckpt_path, "--config", cfg_path])

        run_cmd(vc_cmd, cwd=str(SEED_VC_DIR), env=env)

        converted_files = sorted(vc_out_dir.glob("*.wav"))
        if not converted_files:
            raise RuntimeError(f"Seed-VC produced no output WAV in {vc_out_dir}")
        vc_wav = converted_files[0]

        # 3. Light broadcast loudness normalization (-14 LUFS) + clean speech EQ
        run_cmd([
            "ffmpeg", "-y", "-i", str(vc_wav),
            "-af", "highpass=f=75,loudnorm=I=-14:TP=-1.5:LRA=9",
            "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le",
            str(norm_wav), "-loglevel", "error"
        ])

        # 4. Mux converted Ace voice back onto original video stream (lossless video copy)
        output_mp4.parent.mkdir(parents=True, exist_ok=True)
        run_cmd([
            "ffmpeg", "-y",
            "-i", str(input_mp4),
            "-i", str(norm_wav),
            "-map", "0:v:0", "-map", "1:a:0",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
            "-shortest",
            str(output_mp4), "-loglevel", "error"
        ])

    print(f"[lock_ace_voice] ✅ Locked voice -> {output_mp4}")


def collect_targets(paths):
    targets = []
    for raw in paths:
        p = Path(raw).resolve()
        if p.is_dir():
            raw_clips = sorted(p.glob("*_raw.mp4"))
            if raw_clips:
                targets.extend(raw_clips)
            else:
                targets.extend(
                    c for c in sorted(p.glob("*.mp4"))
                    if not c.stem.endswith("_ace_locked") and "MASTER" not in c.stem
                )
        elif p.is_file():
            targets.append(p)
        else:
            for m in sorted(glob.glob(raw)):
                targets.append(Path(m).resolve())
    return targets


def default_output_path(input_mp4: Path) -> Path:
    stem = input_mp4.stem
    if stem.endswith("_raw"):
        stem = stem[:-4]
    return input_mp4.parent / f"{stem}_ace_locked.mp4"


def main():
    parser = argparse.ArgumentParser(description="Lock Ace's canonical voice onto Google Flow (Omni 1.2 Flash) video clips via Seed-VC.")
    parser.add_argument("inputs", nargs="+", help="One or more .mp4 files or a render directory.")
    parser.add_argument("--ref", type=Path, default=DEFAULT_VOICE_REF, help="Canonical Ace voice WAV/MP3 reference.")
    parser.add_argument("--out", type=Path, default=None, help="Explicit output path (single-file mode only).")
    parser.add_argument("--diffusion-steps", type=int, default=25, help="Seed-VC diffusion steps (25=fast studio default, 35-50=max polish).")
    parser.add_argument("--cfg-rate", type=float, default=0.7, help="Inference CFG rate (default 0.7).")
    parser.add_argument("--auto-f0-adjust", action="store_true", default=True, help="Auto-match source pitch register to Ace's canonical voice (default: on).")
    parser.add_argument("--no-auto-f0-adjust", dest="auto_f0_adjust", action="store_false", help="Disable auto F0 adjustment.")
    parser.add_argument("--semi-tone-shift", type=int, default=0, help="Optional manual pitch shift in semitones.")
    parser.add_argument("--online", action="store_true", help="Allow HuggingFace Hub network lookups if checkpoints are not cached.")
    args = parser.parse_args()

    targets = collect_targets(args.inputs)
    if not targets:
        print("No input .mp4 files found.", file=sys.stderr)
        sys.exit(1)

    if args.out and len(targets) > 1:
        print("--out can only be used with a single input file.", file=sys.stderr)
        sys.exit(1)

    for mp4 in targets:
        out_path = args.out.resolve() if args.out else default_output_path(mp4)
        lock_single_video(
            input_mp4=mp4,
            output_mp4=out_path,
            voice_ref=args.ref.resolve(),
            diffusion_steps=args.diffusion_steps,
            cfg_rate=args.cfg_rate,
            auto_f0_adjust=args.auto_f0_adjust,
            semi_tone_shift=args.semi_tone_shift,
            offline=not args.online,
        )


if __name__ == "__main__":
    main()
