# Ace Engagement Copilot (Clipboard + Deep-Link Helper)

A 100% Meta ToS-compliant, human-in-the-loop engagement helper for `@doctoraceboogie`.
It discovers recent posts from **followers and non-followers** using Meta's official **Unified Instagram API** (`graph.facebook.com`), optionally drafts 3 Ace-voiced comments via Gemini, and gives you a **1-click `Copy & Open Post`** button so you manually paste and post in Instagram with zero bot risk.

## What Uses the Unified IG API
1. **Auto-Seed Active Followers (`/{ig_user_id}/media` + `/{media_id}/comments`):** Automatically pulls usernames of people who commented on `@doctoraceboogie`'s posts.
2. **Followers & Non-Follower Creators (`business_discovery.username(...)`):** Fetches recent feed posts, carousels, and Reels for any **public Business or Creator** account.
3. **Non-Follower Niche Discovery (`ig_hashtag_search` → `/top_media` & `/recent_media`):** Finds fresh public posts/Reels for niche hashtags (up to 30 unique tags per 7-day rolling window).

> **API Boundaries:** Meta's API does not return other users' Stories or posts from private/personal accounts. Those handles appear in the **Stories & Profiles Quick-Check** bar at the top of the UI for 1-tap manual viewing.

## Quick Start

```bash
cd instagram_engage_helper

# 1. Auto-seed commenters + starter hashtags and fetch posts
python3 fetch_targets.py --autoseed --fetch

# 2. (Optional) Generate Ace-voice drafts if GEMINI_API_KEY is set in .env
python3 draft_comments.py

# 3. Launch the local Clipboard + Deep-Link UI (works on Mac + iPhone on same Wi-Fi)
./run.sh
```

Then open `http://localhost:8090` (or the printed LAN URL on your iPhone).

## Optional: Enable AI Comment Drafts
Copy `.env.example` to `.env` and add your `GEMINI_API_KEY`:
```bash
cp .env.example .env
```
`IG_ACCESS_TOKEN` is automatically inherited from `../instagram_dashboard/.env`, so you don't need to duplicate it.

## Optional: Import Your Official Follower List
1. In Instagram: **Accounts Center → Your information and permissions → Download your information → Followers and following (JSON)**.
2. Run:
   ```bash
   python3 fetch_targets.py --import-followers /path/to/followers_1.json --fetch
   ```
