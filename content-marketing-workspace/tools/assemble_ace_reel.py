#!/usr/bin/env python3
"""
assemble_ace_reel.py — Stitches 6 voice-locked clips (`clip_01_ace_locked.mp4` ..
`clip_06_ace_locked.mp4`), mixes Ace's dusty 66 BPM boom-bap instrumental bed at
-20 dB underneath his locked voice, renders crisp Instagram safe-zone pill +
bold headline PNG overlays (matching Ace's established visual standard), and
writes both clean and captioned 1080x1920 master MP4s.
"""

import argparse
import json
import subprocess
import tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont


def run_cmd(cmd):
    print(f"[assemble_ace_reel] $ {' '.join(str(c) for c in cmd)}")
    subprocess.run(cmd, check=True)


def load_font(candidates, size):
    for path, index in candidates:
        p = Path(path)
        if p.exists():
            try:
                return ImageFont.truetype(str(p), size=size, index=index)
            except Exception:
                continue
    return ImageFont.load_default()


def render_caption_overlay(out_png: Path, sub_badge: str, headline_lines: list[str], y_anchor: int = 195, width=1080, height=1920):
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    badge_font = load_font([
        ("/System/Library/Fonts/Menlo.ttc", 1),
        ("/System/Library/Fonts/Avenir Next.ttc", 0),
        ("/System/Library/Fonts/HelveticaNeue.ttc", 1),
    ], size=27)

    headline_candidates = [
        ("/System/Library/Fonts/Avenir Next.ttc", 0),   # Avenir Next Bold
        ("/System/Library/Fonts/HelveticaNeue.ttc", 1), # Helvetica Neue Bold
        ("/System/Library/Fonts/Helvetica.ttc", 1),
    ]

    # Auto-fit headline font size so every line keeps >= 75px IG horizontal safe-zone margin
    max_text_w = width - 150
    hl_size = 52
    headline_font = load_font(headline_candidates, size=hl_size)
    while hl_size > 34:
        headline_font = load_font(headline_candidates, size=hl_size)
        widest = max(
            (draw.textbbox((0, 0), ln.upper().strip(), font=headline_font)[2]
             - draw.textbbox((0, 0), ln.upper().strip(), font=headline_font)[0])
            for ln in headline_lines
        )
        if widest <= max_text_w:
            break
        hl_size -= 2

    # 1. Safe-Zone Pill Badge (matching ryoko-rain-ace-MASTER-captioned-1080x1920.mp4)
    badge_text = sub_badge.upper().strip()
    bbox = draw.textbbox((0, 0), badge_text, font=badge_font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    pad_x, pad_y = 28, 12
    pill_w = tw + pad_x * 2
    pill_h = th + pad_y * 2
    pill_x = (width - pill_w) // 2
    pill_y = y_anchor

    # Subtle drop shadow behind pill
    shadow_layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    sdraw = ImageDraw.Draw(shadow_layer)
    sdraw.rounded_rectangle(
        [pill_x, pill_y + 4, pill_x + pill_w, pill_y + pill_h + 4],
        radius=12,
        fill=(0, 0, 0, 120),
    )
    shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=8))
    img = Image.alpha_composite(img, shadow_layer)
    draw = ImageDraw.Draw(img)

    # Obsidian translucent pill with crisp subtle architectural border
    draw.rounded_rectangle(
        [pill_x, pill_y, pill_x + pill_w, pill_y + pill_h],
        radius=12,
        fill=(14, 15, 18, 210),
        outline=(240, 238, 232, 130),
        width=2,
    )
    draw.text(
        (pill_x + pad_x - bbox[0], pill_y + pad_y - bbox[1]),
        badge_text,
        font=badge_font,
        fill=(245, 243, 238, 255),
    )

    # 2. Bold Uppercase Safe-Zone Headline (centered directly below pill)
    curr_y = pill_y + pill_h + 26
    for raw_line in headline_lines:
        line = raw_line.upper().strip()
        lb = draw.textbbox((0, 0), line, font=headline_font)
        lw, lh = lb[2] - lb[0], lb[3] - lb[1]
        lx = (width - lw) // 2

        # Soft Gaussian drop shadow for punchy legibility over light or dark studio areas
        t_shadow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        ts_draw = ImageDraw.Draw(t_shadow)
        ts_draw.text(
            (lx - lb[0], curr_y - lb[1] + 5),
            line,
            font=headline_font,
            fill=(0, 0, 0, 210),
            stroke_width=6,
            stroke_fill=(0, 0, 0, 210),
        )
        t_shadow = t_shadow.filter(ImageFilter.GaussianBlur(radius=6))
        img = Image.alpha_composite(img, t_shadow)
        draw = ImageDraw.Draw(img)

        draw.text(
            (lx - lb[0], curr_y - lb[1]),
            line,
            font=headline_font,
            fill=(255, 255, 255, 255),
            stroke_width=4,
            stroke_fill=(12, 12, 14, 245),
        )
        curr_y += lh + 18

    out_png.parent.mkdir(parents=True, exist_ok=True)
    img.save(str(out_png), "PNG")


def main():
    parser = argparse.ArgumentParser(description="Stitch Ace voice-locked clips, layer boom-bap bed, and burn safe-zone captions.")
    parser.add_argument("render_dir", type=Path, help="Render directory containing shots.json and clip_01..06_ace_locked.mp4")
    parser.add_argument("--music", type=Path, required=True, help="Boom-bap instrumental WAV/MP3 path")
    parser.add_argument("--music-db", type=float, default=-20.0, help="Music bed level in dB relative to voice (default -20 dB)")
    args = parser.parse_args()

    render_dir = args.render_dir.resolve()
    shots_json = render_dir / "shots.json"
    if not shots_json.exists():
        raise FileNotFoundError(f"Missing {shots_json}")

    meta = json.loads(shots_json.read_text())
    slug = meta["slug"]
    shots = meta["shots"]

    clean_master = render_dir / f"{slug}-ace-MASTER-clean-1080x1920.mp4"
    captioned_master = render_dir / f"{slug}-ace-MASTER-captioned-1080x1920.mp4"

    with tempfile.TemporaryDirectory(prefix="ace_assemble_") as tmp:
        tmp_dir = Path(tmp)
        concat_list = tmp_dir / "concat.txt"
        stitched_voice_only = tmp_dir / "stitched_voice_only.mp4"
        caption_clips_list = tmp_dir / "concat_captioned.txt"

        # Verify all locked clips exist
        locked_paths = []
        for s in shots:
            p = render_dir / s["locked_clip_file"]
            if not p.exists():
                raise FileNotFoundError(f"Missing voice-locked clip: {p}")
            locked_paths.append(p)

        # 1. Normalize video stream parameters & stitch cleanly (re-encode at visually lossless CRF 16 so concat seams are zero-glitch)
        concat_lines = [f"file '{p}'\n" for p in locked_paths]
        concat_list.write_text("".join(concat_lines))
        run_cmd([
            "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat_list),
            "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p", "-r", "24",
            "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2",
            str(stitched_voice_only), "-loglevel", "error"
        ])

        # 2. Mix boom-bap instrumental bed at -20 dB underneath Ace's locked voice -> CLEAN MASTER
        # Normalize music bed to -14 LUFS first, then attenuate by music_db (-20 dB => -34 LUFS bed under -14 LUFS voice)
        total_dur = sum(float(s.get("duration_sec", 8.0)) for s in shots) + 0.5
        audio_filter = (
            f"[1:a]aloop=loop=-1:size=2e9,atrim=0:{total_dur:.2f},loudnorm=I=-14:TP=-1.5:LRA=9,"
            f"volume={args.music_db}dB[bgm];"
            f"[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,"
            f"alimiter=limit=0.95[aout]"
        )
        run_cmd([
            "ffmpeg", "-y",
            "-i", str(stitched_voice_only),
            "-i", str(args.music.resolve()),
            "-filter_complex", audio_filter,
            "-map", "0:v:0", "-map", "[aout]",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
            str(clean_master), "-loglevel", "error"
        ])
        print(f"[assemble_ace_reel] ✅ Clean master -> {clean_master}")

        # 3. Render per-shot transparent PNG safe-zone caption overlays & burn onto clean master
        overlays_dir = render_dir / "caption_overlays"
        overlays_dir.mkdir(exist_ok=True)
        overlay_pngs = []
        for s in shots:
            png_path = overlays_dir / f"caption_shot_{s['id']:02d}.png"
            render_caption_overlay(
                out_png=png_path,
                sub_badge=s["sub_badge"],
                headline_lines=s["headline_lines"],
                y_anchor=int(s.get("caption_y", 195)),
            )
            overlay_pngs.append((s, png_path))

        # Apply timed overlays directly on clean_master in one clean single-pass filtergraph
        cmd = ["ffmpeg", "-y", "-i", str(clean_master)]
        for _, png_path in overlay_pngs:
            cmd.extend(["-i", str(png_path)])

        fc_parts = []
        prev_label = "0:v"
        t_cursor = 0.0
        for idx, (s, _) in enumerate(overlay_pngs, start=1):
            t_start = t_cursor
            t_end = t_cursor + float(s.get("duration_sec", 8.0))
            out_label = f"v{idx}"
            fc_parts.append(
                f"[{prev_label}][{idx}:v]overlay=0:0:enable='between(t,{t_start:.3f},{t_end:.3f})'[{out_label}]"
            )
            prev_label = out_label
            t_cursor = t_end

        cmd.extend([
            "-filter_complex", ";".join(fc_parts),
            "-map", f"[{prev_label}]", "-map", "0:a:0",
            "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p",
            "-c:a", "copy", "-movflags", "+faststart",
            str(captioned_master), "-loglevel", "error"
        ])
        run_cmd(cmd)
        print(f"[assemble_ace_reel] ✅ Captioned master -> {captioned_master}")


if __name__ == "__main__":
    main()
