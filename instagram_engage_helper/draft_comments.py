#!/usr/bin/env python3
"""
Ace-voice comment drafter for Ace Engagement Copilot.

Reads Ace Character Bible v2.0.md + Ace Taste.md and calls Gemini (multimodal when
an image thumbnail is available) to generate 3 sharp, non-generic Instagram comment
options per pending post:
  1. fit_critique  - Specific observation on silhouette, drape, fabric, or craft
  2. banter        - Smooth, deadpan cultural wit in Ace's voice
  3. question      - Conversation-starting question to earn a reply

Usage:
  python3 draft_comments.py               # Draft for up to 10 undrafted pending posts
  python3 draft_comments.py --limit 25    # Draft for up to 25 posts
  python3 draft_comments.py --post-id ID  # Draft (or redraft) a specific post
"""

import argparse
import base64
import json
import os
import urllib.error
import urllib.request

from db import (
    ACE_TASTE_PATH,
    CHARACTER_BIBLE_PATH,
    get_conn,
    load_env,
    utc_now,
)


def read_persona_docs() -> str:
    parts = []
    for label, path in [("ACE CHARACTER BIBLE", CHARACTER_BIBLE_PATH), ("ACE TASTE", ACE_TASTE_PATH)]:
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                parts.append(f"=== {label} ===\n{f.read().strip()}")
    return "\n\n".join(parts)


def fetch_image_part(post: dict):
    """Best-effort fetch of a post's thumbnail or image URL for multimodal Gemini context."""
    url = ""
    if post.get("thumbnail_url"):
        url = post["thumbnail_url"]
    elif post.get("media_url") and post.get("media_type") in ("IMAGE", "CAROUSEL_ALBUM"):
        url = post["media_url"]
    if not url:
        return None
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "AceEngageCopilot/1.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            ctype = resp.headers.get("Content-Type", "image/jpeg").split(";")[0].strip()
            if not ctype.startswith("image/"):
                return None
            raw = resp.read(3 * 1024 * 1024)  # 3 MB cap
            if not raw:
                return None
            return {
                "inline_data": {
                    "mime_type": ctype,
                    "data": base64.b64encode(raw).decode("ascii"),
                }
            }
    except Exception:
        return None


def draft_for_post(conn, env: dict, post: dict, force: bool = False) -> dict:
    api_key = env.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        return {
            "post_id": post["id"],
            "ok": False,
            "error": "GEMINI_API_KEY not set. Add GEMINI_API_KEY to instagram_engage_helper/.env to enable AI drafts.",
        }

    if not force:
        existing = conn.execute("SELECT COUNT(*) FROM drafts WHERE post_id = ?", (post["id"],)).fetchone()[0]
        if existing > 0:
            return {"post_id": post["id"], "ok": True, "skipped": True}

    persona = read_persona_docs()
    model = env.get("GEMINI_MODEL", "gemini-2.5-flash")

    rel_desc = {
        "follower": "a follower / community member who engages with @doctoraceboogie",
        "non_follower": "a creator or brand Ace does not follow yet (cold outreach / peer respect)",
        "hashtag": f"a public post discovered via {post.get('source_ref', 'a niche hashtag')} (non-follower)",
        "manual": "a post manually selected by Ace",
    }.get(post.get("source_type", "manual"), "an Instagram post")

    system_prompt = (
        "You are drafting Instagram comments as Ace (@doctoraceboogie). Follow Ace's persona and taste strictly.\n\n"
        f"{persona}\n\n"
        "COMMENT RULES:\n"
        "- Sound like a real, observant human tastemaker leaving a comment on IG — NEVER like a bot or hype-commenter.\n"
        "- Strictly FORBIDDEN: generic filler like 'Fire!', 'Love this!', 'Great post!', 'So clean!', excessive emojis, or hashtags.\n"
        "- Max 1-2 short, punchy sentences per option (under 180 characters preferred).\n"
        "- Reference something SPECIFIC from the caption or image (a silhouette, hem break, fabric weight, garment detail, cultural reference, or statement).\n"
        "- If the caption is non-English or vague and no image is attached, keep it natural, respectful, and focused on whatever concrete detail is present.\n"
        "- Return ONLY a valid JSON array of exactly 3 objects with keys: 'angle' and 'text'.\n"
        "  Allowed angle values: 'fit_critique', 'banter', 'question'."
    )

    user_text = (
        f"Draft 3 Instagram comment options for this post by {rel_desc}.\n"
        f"Author: @{post.get('author_username') or 'unknown'}\n"
        f"Source: {post.get('source_ref')}\n"
        f"Media Type: {post.get('media_type')}\n"
        f"Caption:\n{(post.get('caption') or '(no caption)')[:1200]}\n"
    )

    parts = [{"text": user_text}]
    img_part = fetch_image_part(post)
    if img_part:
        parts.append(img_part)

    payload = {
        "system_instruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {
            "temperature": 0.85,
            "responseMimeType": "application/json",
        },
    }

    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")[:300]
        return {"post_id": post["id"], "ok": False, "error": f"Gemini HTTP {e.code}: {err_body}"}
    except Exception as e:
        return {"post_id": post["id"], "ok": False, "error": str(e)}

    try:
        raw_text = data["candidates"][0]["content"]["parts"][0]["text"]
        items = json.loads(raw_text)
        if not isinstance(items, list):
            raise ValueError("Expected JSON list")
    except Exception as e:
        return {"post_id": post["id"], "ok": False, "error": f"Parse error: {e}"}

    conn.execute("DELETE FROM drafts WHERE post_id = ?", (post["id"],))
    now = utc_now()
    saved = []
    for item in items[:3]:
        angle = str(item.get("angle", "banter")).strip().lower()
        text = str(item.get("text", "")).strip()
        if not text:
            continue
        conn.execute(
            "INSERT INTO drafts (post_id, angle, text, model, created_at) VALUES (?, ?, ?, ?, ?)",
            (post["id"], angle, text, model, now),
        )
        saved.append({"angle": angle, "text": text})
    conn.commit()
    return {"post_id": post["id"], "ok": True, "drafts": saved}


def draft_pending(conn, env: dict, limit: int = 10) -> dict:
    if not env.get("GEMINI_API_KEY", "").strip():
        return {
            "ok": False,
            "drafted": 0,
            "error": "GEMINI_API_KEY not set. Add GEMINI_API_KEY to instagram_engage_helper/.env to enable AI drafts.",
        }

    rows = conn.execute(
        """
        SELECT p.*
        FROM posts p
        LEFT JOIN drafts d ON d.post_id = p.id
        WHERE p.status = 'pending' AND d.id IS NULL
        ORDER BY p.timestamp DESC, p.fetched_at DESC
        LIMIT ?
        """,
        (limit,),
    ).fetchall()

    results = []
    ok_count = 0
    for r in rows:
        res = draft_for_post(conn, env, dict(r), force=False)
        results.append(res)
        if res.get("ok"):
            ok_count += 1
    return {"ok": True, "drafted": ok_count, "results": results}


def main():
    parser = argparse.ArgumentParser(description="Generate Ace-voice comment drafts via Gemini.")
    parser.add_argument("--limit", type=int, default=10, help="Max pending posts to draft (default 10)")
    parser.add_argument("--post-id", help="Draft or re-draft a specific post ID")
    args = parser.parse_args()

    conn = get_conn()
    env = load_env()

    if args.post_id:
        row = conn.execute("SELECT * FROM posts WHERE id = ?", (args.post_id,)).fetchone()
        if not row:
            print(f"Post not found: {args.post_id}")
            return
        print(json.dumps(draft_for_post(conn, env, dict(row), force=True), indent=2))
    else:
        print(json.dumps(draft_pending(conn, env, limit=args.limit), indent=2))


if __name__ == "__main__":
    main()
