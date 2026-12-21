#!/usr/bin/env python3
"""
Shared SQLite database and configuration loader for Ace Engagement Copilot.
Uses only Python's standard library.
"""

import datetime as dt
import os
import sqlite3

HERE = os.path.dirname(os.path.abspath(__file__))
WORKSPACE_ROOT = os.path.dirname(HERE)
DATA_DIR = os.path.join(HERE, "data")
DB_PATH = os.path.join(DATA_DIR, "engage.db")

ENV_PATHS = [
    os.path.join(HERE, ".env"),
    os.path.join(WORKSPACE_ROOT, "instagram_dashboard", ".env"),
    os.path.join(WORKSPACE_ROOT, "instagram_comment_bot", ".env"),
]

CHARACTER_BIBLE_PATH = os.path.join(
    WORKSPACE_ROOT, "content-marketing-workspace", "Ace Character Bible v2.0.md"
)
ACE_TASTE_PATH = os.path.join(
    WORKSPACE_ROOT, "content-marketing-workspace", "Ace Taste.md"
)

DEFAULT_IG_USER_ID = "17841468148073270"
DEFAULT_IG_USERNAME = "doctoraceboogie"
DEFAULT_API_VERSION = "v26.0"
DEFAULT_API_HOST = "https://graph.facebook.com"
DEFAULT_GEMINI_MODEL = "gemini-2.5-flash"


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def load_env() -> dict:
    """Load config from local .env, falling back to instagram_dashboard/.env and process env."""
    env = {}
    # Load in reverse priority order so earlier paths override later ones
    for path in reversed(ENV_PATHS):
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                val = v.strip().strip('"').strip("'")
                if val:
                    env[k.strip()] = val

    for key in (
        "IG_ACCESS_TOKEN",
        "IG_USER_ID",
        "IG_USERNAME",
        "IG_API_VERSION",
        "IG_API_HOST",
        "GEMINI_API_KEY",
        "GEMINI_MODEL",
    ):
        if os.environ.get(key):
            env[key] = os.environ[key]

    env.setdefault("IG_USER_ID", DEFAULT_IG_USER_ID)
    env.setdefault("IG_USERNAME", DEFAULT_IG_USERNAME)
    env.setdefault("IG_API_VERSION", DEFAULT_API_VERSION)
    env.setdefault("IG_API_HOST", DEFAULT_API_HOST)
    env.setdefault("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
    return env


def get_conn() -> sqlite3.Connection:
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    init_db(conn)
    return conn


def init_db(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS accounts (
            username TEXT PRIMARY KEY,
            relationship TEXT NOT NULL DEFAULT 'follower', -- follower | non_follower
            source TEXT NOT NULL DEFAULT 'manual',         -- auto_commenter | manual | import
            is_business_creator INTEGER,                   -- 1=yes, 0=personal/private, NULL=unknown
            followers_count INTEGER,
            note TEXT DEFAULT '',
            added_at TEXT NOT NULL,
            last_fetched_at TEXT,
            last_error TEXT DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS hashtags (
            tag TEXT PRIMARY KEY,                          -- lowercase without '#'
            hashtag_id TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            added_at TEXT NOT NULL,
            last_fetched_at TEXT
        );

        CREATE TABLE IF NOT EXISTS posts (
            id TEXT PRIMARY KEY,
            source_type TEXT NOT NULL,                     -- follower | non_follower | hashtag | manual
            source_ref TEXT NOT NULL,                      -- username or #tag or manual
            author_username TEXT DEFAULT '',
            media_type TEXT DEFAULT 'UNKNOWN',
            caption TEXT DEFAULT '',
            permalink TEXT NOT NULL,
            media_url TEXT DEFAULT '',
            thumbnail_url TEXT DEFAULT '',
            timestamp TEXT DEFAULT '',
            like_count INTEGER,
            comments_count INTEGER,
            status TEXT NOT NULL DEFAULT 'pending',        -- pending | done | skipped
            posted_comment TEXT DEFAULT '',
            acted_at TEXT,
            fetched_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS drafts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            angle TEXT NOT NULL,                           -- fit_critique | banter | question
            text TEXT NOT NULL,
            model TEXT DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_posts_status ON posts(status);
        CREATE INDEX IF NOT EXISTS idx_posts_source_type ON posts(source_type);
        CREATE INDEX IF NOT EXISTS idx_drafts_post_id ON drafts(post_id);
        """
    )
    conn.commit()
