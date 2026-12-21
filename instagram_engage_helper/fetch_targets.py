#!/usr/bin/env python3
"""
Unified Instagram API discovery engine for Ace Engagement Copilot.

Uses ONLY Meta's official Unified Instagram API (graph.facebook.com):
  1. Auto-seed active followers from commenters on @doctoraceboogie's own posts
  2. Business Discovery API for public Business/Creator accounts (followers & non-followers)
  3. Hashtag Search API (ig_hashtag_search -> /top_media & /recent_media) for non-followers
  4. Optional official Instagram data export JSON import (followers_1.json)

Usage:
  python3 fetch_targets.py --autoseed          # Seed commenters + starter niche hashtags
  python3 fetch_targets.py --fetch             # Pull recent posts from all accounts & hashtags
  python3 fetch_targets.py --autoseed --fetch  # Both in one shot
  python3 fetch_targets.py --add-account <user> --type <follower|non_follower>
  python3 fetch_targets.py --add-hashtag <tag>
  python3 fetch_targets.py --import-followers /path/to/followers_1.json
"""

import argparse
import hashlib
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

from db import get_conn, load_env, utc_now

DEFAULT_HASHTAGS = [
    "menswear",
    "streetwear",
    "selvedgedenim",
    "workwear",
    "fitcheck",
]


def ig_get(env: dict, path: str, params: dict) -> tuple[int, dict]:
    token = env.get("IG_ACCESS_TOKEN")
    if not token:
        raise RuntimeError(
            "IG_ACCESS_TOKEN not found. Add it to instagram_engage_helper/.env or instagram_dashboard/.env."
        )
    host = env["IG_API_HOST"].rstrip("/")
    ver = env["IG_API_VERSION"].strip("/")
    q = dict(params)
    q["access_token"] = token
    url = f"{host}/{ver}/{path.lstrip('/')}?{urllib.parse.urlencode(q)}"
    req = urllib.request.Request(url, headers={"User-Agent": "AceEngageCopilot/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw)
        except Exception:
            data = {"error": {"message": raw}}
        return e.code, data


def clean_username(handle: str) -> str:
    return handle.strip().lstrip("@").lower()


def clean_tag(tag: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_]", "", tag.strip().lstrip("#")).lower()


def add_account(conn, username: str, relationship: str = "follower", source: str = "manual", note: str = "") -> bool:
    u = clean_username(username)
    if not u:
        return False
    cur = conn.execute("SELECT username FROM accounts WHERE username = ?", (u,))
    if cur.fetchone():
        if note:
            conn.execute(
                "UPDATE accounts SET note = CASE WHEN note = '' THEN ? ELSE note END WHERE username = ?",
                (note, u),
            )
            conn.commit()
        return False
    conn.execute(
        """
        INSERT INTO accounts (username, relationship, source, note, added_at)
        VALUES (?, ?, ?, ?, ?)
        """,
        (u, relationship, source, note, utc_now()),
    )
    conn.commit()
    return True


def add_hashtag(conn, tag: str) -> bool:
    t = clean_tag(tag)
    if not t:
        return False
    cur = conn.execute("SELECT tag FROM hashtags WHERE tag = ?", (t,))
    if cur.fetchone():
        conn.execute("UPDATE hashtags SET enabled = 1 WHERE tag = ?", (t,))
        conn.commit()
        return False
    conn.execute(
        "INSERT INTO hashtags (tag, enabled, added_at) VALUES (?, 1, ?)",
        (t, utc_now()),
    )
    conn.commit()
    return True


def autoseed(conn, env: dict) -> dict:
    """Seed commenters from Ace's own posts + starter niche hashtags."""
    uid = env["IG_USER_ID"]
    own_username = clean_username(env.get("IG_USERNAME", "doctoraceboogie"))
    added_accounts = []
    added_hashtags = []
    errors = []

    code, media_resp = ig_get(env, f"{uid}/media", {"fields": "id,permalink,comments_count", "limit": 25})
    if code != 200:
        msg = media_resp.get("error", {}).get("message", str(media_resp))
        errors.append(f"Could not read own media: {msg}")
    else:
        for item in media_resp.get("data", []):
            mid = item.get("id")
            if not mid:
                continue
            c_code, c_resp = ig_get(
                env,
                f"{mid}/comments",
                {"fields": "id,username,text,timestamp", "limit": 50},
            )
            if c_code != 200:
                continue
            for c in c_resp.get("data", []):
                u = clean_username(c.get("username", ""))
                if not u or u == own_username:
                    continue
                snippet = (c.get("text") or "").strip().replace("\n", " ")[:100]
                if add_account(
                    conn,
                    u,
                    relationship="follower",
                    source="auto_commenter",
                    note=f'Commented: "{snippet}"' if snippet else "Commented on Ace post",
                ):
                    added_accounts.append(u)

    # Seed starter hashtags only if table is empty
    existing_tags = conn.execute("SELECT COUNT(*) FROM hashtags").fetchone()[0]
    if existing_tags == 0:
        for t in DEFAULT_HASHTAGS:
            if add_hashtag(conn, t):
                added_hashtags.append(t)

    return {
        "added_accounts": added_accounts,
        "added_hashtags": added_hashtags,
        "errors": errors,
    }


def import_followers_json(conn, json_path: str, limit: int = 50) -> dict:
    """Import usernames from Meta's official Accounts Center followers_1.json export."""
    with open(json_path, encoding="utf-8") as f:
        data = json.load(f)

    items = data if isinstance(data, list) else data.get("relationships_followers", [])
    added = []
    for entry in items:
        if len(added) >= limit:
            break
        sld = entry.get("string_list_data") or []
        if not sld:
            continue
        handle = sld[0].get("value", "")
        if handle and add_account(conn, handle, relationship="follower", source="import", note="Imported from IG export"):
            added.append(clean_username(handle))
    return {"added_accounts": added, "total_in_file": len(items)}


def upsert_post(conn, post: dict) -> bool:
    """Insert post if not already tracked; update engagement counts if still pending."""
    cur = conn.execute("SELECT id, status FROM posts WHERE id = ?", (post["id"],))
    row = cur.fetchone()
    if row:
        if row["status"] == "pending":
            conn.execute(
                """
                UPDATE posts
                SET like_count = COALESCE(?, like_count),
                    comments_count = COALESCE(?, comments_count),
                    media_url = CASE WHEN ? != '' THEN ? ELSE media_url END,
                    thumbnail_url = CASE WHEN ? != '' THEN ? ELSE thumbnail_url END
                WHERE id = ?
                """,
                (
                    post.get("like_count"),
                    post.get("comments_count"),
                    post.get("media_url", ""),
                    post.get("media_url", ""),
                    post.get("thumbnail_url", ""),
                    post.get("thumbnail_url", ""),
                    post["id"],
                ),
            )
            conn.commit()
        return False

    conn.execute(
        """
        INSERT INTO posts (
            id, source_type, source_ref, author_username, media_type,
            caption, permalink, media_url, thumbnail_url, timestamp,
            like_count, comments_count, status, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        """,
        (
            post["id"],
            post["source_type"],
            post["source_ref"],
            post.get("author_username", ""),
            post.get("media_type", "UNKNOWN"),
            post.get("caption", ""),
            post["permalink"],
            post.get("media_url", ""),
            post.get("thumbnail_url", ""),
            post.get("timestamp", ""),
            post.get("like_count"),
            post.get("comments_count"),
            utc_now(),
        ),
    )
    conn.commit()
    return True


def fetch_account_posts(conn, env: dict, username: str, relationship: str, limit: int = 5) -> dict:
    """Fetch recent posts for a single public Business/Creator account via business_discovery."""
    uid = env["IG_USER_ID"]
    fields = (
        f"business_discovery.username({username})"
        f"{{username,followers_count,media.limit({limit})"
        f"{{id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count}}}}"
    )
    code, resp = ig_get(env, uid, {"fields": fields})
    now = utc_now()

    if code != 200:
        err = resp.get("error", {})
        subcode = err.get("error_subcode")
        msg = err.get("message", "Unknown API error")
        # Subcode 2207013 or "Invalid user id" / "Cannot find user" means personal/private account
        is_personal = subcode in (2207013, 33) or "Invalid user" in msg or "business_discovery" in msg
        conn.execute(
            """
            UPDATE accounts
            SET is_business_creator = ?, last_fetched_at = ?, last_error = ?
            WHERE username = ?
            """,
            (0 if is_personal else None, now, "Personal/private account (use Quick-Check link)" if is_personal else msg[:200], username),
        )
        conn.commit()
        return {"username": username, "new_posts": 0, "is_business_creator": False, "error": msg}

    bd = resp.get("business_discovery") or {}
    followers_count = bd.get("followers_count")
    media_items = (bd.get("media") or {}).get("data") or []
    new_count = 0

    for m in media_items:
        permalink = m.get("permalink")
        if not permalink:
            continue
        inserted = upsert_post(
            conn,
            {
                "id": m["id"],
                "source_type": relationship,
                "source_ref": username,
                "author_username": username,
                "media_type": m.get("media_type", "UNKNOWN"),
                "caption": m.get("caption") or "",
                "permalink": permalink,
                "media_url": m.get("media_url") or "",
                "thumbnail_url": m.get("thumbnail_url") or "",
                "timestamp": m.get("timestamp") or "",
                "like_count": m.get("like_count"),
                "comments_count": m.get("comments_count"),
            },
        )
        if inserted:
            new_count += 1

    conn.execute(
        """
        UPDATE accounts
        SET is_business_creator = 1, followers_count = ?, last_fetched_at = ?, last_error = ''
        WHERE username = ?
        """,
        (followers_count, now, username),
    )
    conn.commit()
    return {"username": username, "new_posts": new_count, "is_business_creator": True, "error": ""}


def fetch_hashtag_posts(conn, env: dict, tag: str, limit_per_edge: int = 4) -> dict:
    """Fetch top and recent media for a hashtag via ig_hashtag_search."""
    uid = env["IG_USER_ID"]
    row = conn.execute("SELECT hashtag_id FROM hashtags WHERE tag = ?", (tag,)).fetchone()
    hashtag_id = row["hashtag_id"] if row and row["hashtag_id"] else None

    if not hashtag_id:
        code, resp = ig_get(env, "ig_hashtag_search", {"user_id": uid, "q": tag})
        if code != 200 or not resp.get("data"):
            msg = resp.get("error", {}).get("message", f"No hashtag ID returned for #{tag}")
            return {"tag": tag, "new_posts": 0, "error": msg}
        hashtag_id = resp["data"][0]["id"]
        conn.execute("UPDATE hashtags SET hashtag_id = ? WHERE tag = ?", (hashtag_id, tag))
        conn.commit()

    new_count = 0
    errors = []
    for edge in ("top_media", "recent_media"):
        code, resp = ig_get(
            env,
            f"{hashtag_id}/{edge}",
            {
                "user_id": uid,
                "fields": "id,caption,media_type,media_url,permalink,timestamp,like_count,comments_count",
                "limit": limit_per_edge,
            },
        )
        if code != 200:
            errors.append(resp.get("error", {}).get("message", str(resp)))
            continue
        for m in resp.get("data", []):
            permalink = m.get("permalink")
            caption = (m.get("caption") or "").strip()
            if not permalink:
                continue
            inserted = upsert_post(
                conn,
                {
                    "id": m["id"],
                    "source_type": "hashtag",
                    "source_ref": f"#{tag}",
                    "author_username": "",
                    "media_type": m.get("media_type", "UNKNOWN"),
                    "caption": caption,
                    "permalink": permalink,
                    "media_url": m.get("media_url") or "",
                    "thumbnail_url": "",
                    "timestamp": m.get("timestamp") or "",
                    "like_count": m.get("like_count"),
                    "comments_count": m.get("comments_count"),
                },
            )
            if inserted:
                new_count += 1

    conn.execute("UPDATE hashtags SET last_fetched_at = ? WHERE tag = ?", (utc_now(), tag))
    conn.commit()
    return {"tag": tag, "new_posts": new_count, "error": "; ".join(errors)}


def add_manual_post(conn, permalink: str, author_username: str = "", caption: str = "", source_type: str = "manual") -> str:
    url = permalink.strip()
    pid = "manual:" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:16]
    upsert_post(
        conn,
        {
            "id": pid,
            "source_type": source_type,
            "source_ref": clean_username(author_username) or "manual",
            "author_username": clean_username(author_username),
            "media_type": "REEL" if "/reel/" in url else "POST",
            "caption": caption.strip(),
            "permalink": url,
            "timestamp": utc_now(),
        },
    )
    return pid


def fetch_all(conn, env: dict, run_autoseed: bool = True, per_account: int = 5, per_hashtag_edge: int = 4) -> dict:
    summary = {"autoseed": None, "accounts": [], "hashtags": [], "total_new_posts": 0}
    if run_autoseed:
        summary["autoseed"] = autoseed(conn, env)

    accounts = conn.execute("SELECT username, relationship FROM accounts ORDER BY added_at DESC").fetchall()
    for acc in accounts:
        res = fetch_account_posts(conn, env, acc["username"], acc["relationship"], limit=per_account)
        summary["accounts"].append(res)
        summary["total_new_posts"] += res["new_posts"]

    hashtags = conn.execute("SELECT tag FROM hashtags WHERE enabled = 1 ORDER BY added_at ASC").fetchall()
    for h in hashtags:
        res = fetch_hashtag_posts(conn, env, h["tag"], limit_per_edge=per_hashtag_edge)
        summary["hashtags"].append(res)
        summary["total_new_posts"] += res["new_posts"]

    return summary


def main():
    parser = argparse.ArgumentParser(description="Fetch target posts via Unified Instagram API.")
    parser.add_argument("--autoseed", action="store_true", help="Auto-seed commenters from Ace's posts + starter hashtags")
    parser.add_argument("--fetch", action="store_true", help="Fetch recent posts for all watched accounts and hashtags")
    parser.add_argument("--add-account", help="Add a handle to the watchlist")
    parser.add_argument("--type", choices=["follower", "non_follower"], default="non_follower", help="Relationship type for --add-account")
    parser.add_argument("--add-hashtag", help="Add a hashtag (without #) for non-follower discovery")
    parser.add_argument("--import-followers", help="Path to Meta's official followers_1.json export")
    parser.add_argument("--limit", type=int, default=5, help="Posts per account (default 5)")
    args = parser.parse_args()

    conn = get_conn()
    env = load_env()

    if args.add_account:
        added = add_account(conn, args.add_account, relationship=args.type, source="manual")
        print(f"{'Added' if added else 'Already watching'} @{clean_username(args.add_account)} ({args.type})")

    if args.add_hashtag:
        added = add_hashtag(conn, args.add_hashtag)
        print(f"{'Added' if added else 'Enabled'} #{clean_tag(args.add_hashtag)}")

    if args.import_followers:
        res = import_followers_json(conn, args.import_followers)
        print(f"Imported {len(res['added_accounts'])} followers (out of {res['total_in_file']} in file).")

    if args.autoseed and not args.fetch:
        res = autoseed(conn, env)
        print(json.dumps(res, indent=2))
    elif args.fetch:
        res = fetch_all(conn, env, run_autoseed=args.autoseed, per_account=args.limit)
        print(json.dumps(res, indent=2))
    elif not any([args.add_account, args.add_hashtag, args.import_followers]):
        parser.print_help()


if __name__ == "__main__":
    main()
