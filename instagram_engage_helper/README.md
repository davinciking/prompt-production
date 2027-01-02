# Ace Engagement Copilot (Vercel + Upstash Redis)

A 100% Meta ToS-compliant, cloud-synced **Clipboard + Deep-Link Helper** for `@doctoraceboogie`, hosted on **Vercel** with **Upstash Redis** so your watchlist, AI comment drafts, and `Done` log stay synced across your Mac, iPhone, and any other machine.

## How Discovery Works (Unified Instagram API)
1. **Auto-Seed Active Followers (`/{ig_user_id}/media` + `/{media_id}/comments`):** Automatically seeds commenters from `@doctoraceboogie`'s posts.
2. **Followers & Non-Follower Creators (`business_discovery.username(...)`):** Fetches recent feed posts, carousels, and Reels for any public **Business or Creator** account.
3. **Non-Follower Niche Discovery (`ig_hashtag_search` → `/top_media` & `/recent_media`):** Surfaces fresh public posts & Reels for niche hashtags (`#menswear`, `#streetwear`, `#selvedgedenim`, `#workwear`, `#fitcheck`, etc. — up to 30 unique tags per 7-day rolling window).
4. **Quick Paste URL:** Paste any Instagram post/Reel URL directly in the UI.

> **Stories & Personal Accounts:** Meta's API does not return other users' Stories or personal/private accounts. Those handles automatically appear in the **Stories & Profiles Quick-Check** bar at the top of the UI for 1-tap opening in Instagram.

## Post Grading & Machine Learning Architecture
See **[GRADING_README.md](./GRADING_README.md)** for a full walkthrough of V1 (Rubric Grader) vs. V2 (Embeddings + k-NN + Dynamic Few-Shot RAG), ML concept refreshers, and profile storage isolation.

---

## Deploy to Vercel (3 Steps)

### 1. Import Project in Vercel
1. In the Vercel Dashboard, click **Add New → Project** and select this Git repo (`outreach_comment_bot` branch, or merge to `main`).
2. Set **Root Directory** to `instagram_engage_helper`.

### 2. Attach Upstash Redis (1-Click)
1. In your new Vercel project, open **Storage → Browse Marketplace → Upstash Redis → Create** (free tier is plenty).
2. Connect it to the project — Vercel automatically injects `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_*`).

### 3. Add Environment Variables & Deploy
In **Project Settings → Environment Variables**, add:

| Variable | Required | Value |
| :--- | :---: | :--- |
| `IG_ACCESS_TOKEN` | Yes | Your Unified IG API system-user token (same as `instagram_dashboard` / `instagram_comment_bot`) |
| `IG_USER_ID` | Yes | `17841468148073270` |
| `IG_USERNAME` | Yes | `doctoraceboogie` |
| `IG_API_VERSION` | Yes | `v26.0` |
| `ADMIN_API_KEY` | Recommended | Any private passphrase you choose (entered once per device in the UI) |
| `GEMINI_API_KEY` | Optional | Google AI Studio key to enable 1-click Ace-voice comment drafts |
| `GEMINI_MODEL` | Optional | `gemini-3.5-flash-lite` (default) |

Click **Deploy**, open your Vercel URL on Mac or iPhone (tip: tap **Share → Add to Home Screen** on iPhone so it acts like a native app!), enter your `ADMIN_API_KEY`, and tap **Refresh Feed**.

---

## Local Verification
```bash
cd instagram_engage_helper
npm install
npm run typecheck
npm test
```
