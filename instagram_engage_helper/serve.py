#!/usr/bin/env python3
"""
Local HTTP server for Ace Engagement Copilot (Clipboard + Deep-Link Helper).
Binds to 0.0.0.0:8090 by default so you can open it on both Mac and iPhone (same Wi-Fi).

Usage:
  python3 serve.py
  python3 serve.py --port 8090 --host 127.0.0.1
"""

import argparse
import datetime as dt
import json
import os
import socket
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from db import HERE, get_conn, load_env, utc_now
from draft_comments import draft_for_post, draft_pending
from fetch_targets import (
    add_account,
    add_hashtag,
    add_manual_post,
    clean_tag,
    clean_username,
    fetch_account_posts,
    fetch_all,
    fetch_hashtag_posts,
)

INDEX_PATH = os.path.join(HERE, "index.html")


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def build_state(conn, env: dict) -> dict:
    posts_rows = conn.execute(
        """
        SELECT * FROM posts
        ORDER BY
          CASE status WHEN 'pending' THEN 0 WHEN 'done' THEN 1 ELSE 2 END,
          timestamp DESC,
          fetched_at DESC
        LIMIT 250
        """
    ).fetchall()

    drafts_rows = conn.execute("SELECT * FROM drafts ORDER BY id ASC").fetchall()
    drafts_by_post = {}
    for d in drafts_rows:
        drafts_by_post.setdefault(d["post_id"], []).append(dict(d))

    posts = []
    for r in posts_rows:
        p = dict(r)
        p["drafts"] = drafts_by_post.get(p["id"], [])
        posts.append(p)

    accounts = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM accounts ORDER BY relationship ASC, added_at DESC"
        ).fetchall()
    ]
    hashtags = [
        dict(r)
        for r in conn.execute("SELECT * FROM hashtags ORDER BY added_at ASC").fetchall()
    ]

    today_prefix = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
    pending_count = conn.execute("SELECT COUNT(*) FROM posts WHERE status = 'pending'").fetchone()[0]
    done_total = conn.execute("SELECT COUNT(*) FROM posts WHERE status = 'done'").fetchone()[0]
    done_today = conn.execute(
        "SELECT COUNT(*) FROM posts WHERE status = 'done' AND acted_at LIKE ?",
        (today_prefix + "%",),
    ).fetchone()[0]

    return {
        "posts": posts,
        "accounts": accounts,
        "hashtags": hashtags,
        "stats": {
            "pending": pending_count,
            "done_today": done_today,
            "done_total": done_total,
        },
        "config": {
            "ig_username": env.get("IG_USERNAME", "doctoraceboogie"),
            "has_ig_token": bool(env.get("IG_ACCESS_TOKEN")),
            "has_gemini_key": bool(env.get("GEMINI_API_KEY")),
            "gemini_model": env.get("GEMINI_MODEL", "gemini-2.5-flash"),
        },
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        # Compact access log
        print(f"[{dt.datetime.now().strftime('%H:%M:%S')}] {fmt % args}")

    def send_json(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in ("/", "/index.html"):
            with open(INDEX_PATH, "rb") as f:
                body = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/api/state":
            conn = get_conn()
            try:
                self.send_json(200, build_state(conn, load_env()))
            finally:
                conn.close()
            return

        self.send_json(404, {"error": "Not found"})

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        conn = get_conn()
        env = load_env()
        try:
            body = self.read_json()

            if parsed.path == "/api/fetch":
                summary = fetch_all(conn, env, run_autoseed=True)
                self.send_json(200, {"ok": True, "summary": summary, "state": build_state(conn, env)})
                return

            if parsed.path == "/api/draft":
                post_id = body.get("post_id")
                if post_id:
                    row = conn.execute("SELECT * FROM posts WHERE id = ?", (post_id,)).fetchone()
                    if not row:
                        self.send_json(404, {"ok": False, "error": "Post not found"})
                        return
                    res = draft_for_post(conn, env, dict(row), force=True)
                else:
                    limit = int(body.get("limit", 10))
                    res = draft_pending(conn, env, limit=limit)
                self.send_json(200, {"result": res, "state": build_state(conn, env)})
                return

            if parsed.path == "/api/accounts":
                username = clean_username(body.get("username", ""))
                rel = body.get("relationship", "non_follower")
                if rel not in ("follower", "non_follower"):
                    rel = "non_follower"
                note = str(body.get("note", "")).strip()
                if not username:
                    self.send_json(400, {"ok": False, "error": "Username required"})
                    return
                add_account(conn, username, relationship=rel, source="manual", note=note)
                fetch_res = fetch_account_posts(conn, env, username, rel, limit=5)
                self.send_json(200, {"ok": True, "fetch": fetch_res, "state": build_state(conn, env)})
                return

            if parsed.path == "/api/hashtags":
                tag = clean_tag(body.get("tag", ""))
                if not tag:
                    self.send_json(400, {"ok": False, "error": "Hashtag required"})
                    return
                add_hashtag(conn, tag)
                fetch_res = fetch_hashtag_posts(conn, env, tag, limit_per_edge=4)
                self.send_json(200, {"ok": True, "fetch": fetch_res, "state": build_state(conn, env)})
                return

            if parsed.path == "/api/manual-post":
                url = str(body.get("permalink", "")).strip()
                if not url.startswith("http"):
                    self.send_json(400, {"ok": False, "error": "Valid Instagram URL required"})
                    return
                author = str(body.get("author_username", "")).strip()
                caption = str(body.get("caption", "")).strip()
                pid = add_manual_post(conn, url, author_username=author, caption=caption)
                draft_res = None
                if env.get("GEMINI_API_KEY"):
                    row = conn.execute("SELECT * FROM posts WHERE id = ?", (pid,)).fetchone()
                    if row:
                        draft_res = draft_for_post(conn, env, dict(row), force=True)
                self.send_json(200, {"ok": True, "post_id": pid, "draft": draft_res, "state": build_state(conn, env)})
                return

            if parsed.path.startswith("/api/posts/") and parsed.path.endswith("/status"):
                post_id = urllib.parse.unquote(parsed.path[len("/api/posts/"):-len("/status")])
                status = body.get("status", "done")
                if status not in ("pending", "done", "skipped"):
                    self.send_json(400, {"ok": False, "error": "Invalid status"})
                    return
                posted_comment = str(body.get("posted_comment", "")).strip()
                conn.execute(
                    "UPDATE posts SET status = ?, posted_comment = ?, acted_at = ? WHERE id = ?",
                    (status, posted_comment, utc_now(), post_id),
                )
                conn.commit()
                self.send_json(200, {"ok": True, "state": build_state(conn, env)})
                return

            self.send_json(404, {"error": "Not found"})
        except Exception as e:
            self.send_json(500, {"ok": False, "error": str(e)})
        finally:
            conn.close()

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        conn = get_conn()
        env = load_env()
        try:
            if parsed.path.startswith("/api/accounts/"):
                username = clean_username(urllib.parse.unquote(parsed.path[len("/api/accounts/"):]))
                conn.execute("DELETE FROM accounts WHERE username = ?", (username,))
                conn.commit()
                self.send_json(200, {"ok": True, "state": build_state(conn, env)})
                return

            if parsed.path.startswith("/api/hashtags/"):
                tag = clean_tag(urllib.parse.unquote(parsed.path[len("/api/hashtags/"):]))
                conn.execute("DELETE FROM hashtags WHERE tag = ?", (tag,))
                conn.commit()
                self.send_json(200, {"ok": True, "state": build_state(conn, env)})
                return

            self.send_json(404, {"error": "Not found"})
        finally:
            conn.close()


def main():
    parser = argparse.ArgumentParser(description="Run Ace Engagement Copilot web UI.")
    parser.add_argument("--host", default="0.0.0.0", help="Bind host (default 0.0.0.0 for Mac + iPhone)")
    parser.add_argument("--port", type=int, default=8090, help="Port (default 8090)")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    lan_ip = get_lan_ip()
    print(f"Ace Engagement Copilot running:")
    print(f"  Mac:    http://localhost:{args.port}")
    if args.host == "0.0.0.0":
        print(f"  iPhone: http://{lan_ip}:{args.port}  (same Wi-Fi)")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
