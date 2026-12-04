# Ace Instagram Auto-Comment Bot (Vercel + Gemini + Unified Instagram API)

A lightweight Vercel serverless webhook service that listens for live Instagram comments on **`@doctoraceboogie`** (`17841468148073270`), routes them through **Gemini (`gemini-3.5-flash-lite`)** using Ace's Character Bible & Taste rules, and automatically replies via the **Meta Unified Login Graph API**.

## What it does
1. **Receives Meta Webhooks (`POST /api/webhook`)**: Verifies `X-Hub-Signature-256`, returns `200 OK` immediately, and processes in the background with Vercel `waitUntil()`.
2. **Prevents loops & duplicates**: Ignores `@doctoraceboogie`'s own replies and deduplicates comment IDs in Upstash Redis (7-day TTL).
3. **Reads post context**: Fetches the parent post's caption (and parent comment if nested) from `graph.facebook.com/v21.0`.
4. **Classifies & responds via Gemini**:
   - `reply` → Automatically posts a 1–2 sentence reply in Ace's voice (`POST /{comment_id}/replies`).
   - `skip_spam` → Silently skips bots, promo spam, and scam comments.
   - `flag_human` → Skips replying and saves business/sponsorship/legal/sensitive comments to Redis (`GET /api/flagged`) + optional Slack/Discord alert.

---

## Step 1: Test Locally (Optional)

```bash
cd instagram_comment_bot
npm install
npm test
```

To test Ace's Gemini replies against 5 realistic sample comments (or your own):

```bash
GEMINI_API_KEY="your-key" npm run simulate
GEMINI_API_KEY="your-key" npm run simulate -- "What trousers are those?"
```

---

## Step 2: Deploy to Vercel

1. Push this repo to GitHub (or run `npx vercel` inside `instagram_comment_bot/`).
2. In Vercel, create a new project with **Root Directory** set to `instagram_comment_bot`.
3. Add **Upstash Redis** (free tier) from **Vercel → Storage / Marketplace → Upstash Redis** and link it to the project (this auto-populates `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`).
4. Add the following **Environment Variables** in Vercel → Settings → Environment Variables:

| Variable | Value |
| :--- | :--- |
| `IG_ACCESS_TOKEN` | Your Meta Unified Login token (must include `instagram_basic` + `instagram_manage_comments`) |
| `IG_USER_ID` | `17841468148073270` |
| `IG_USERNAME` | `doctoraceboogie` |
| `META_VERIFY_TOKEN` | Any random secret string you generate (e.g. `openssl rand -hex 24`) |
| `META_APP_SECRET` | Meta Developer Dashboard → App Settings → Basic → **App Secret** |
| `GEMINI_API_KEY` | From [Google AI Studio](https://aistudio.google.com/apikey) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` |
| `ADMIN_API_KEY` | Random secret string to protect `/api/flagged` |
| `DRY_RUN` | `false` (tip: set `true` for your first test comment, then flip to `false`) |
| `NOTIFY_WEBHOOK_URL` | *(Optional)* Slack or Discord incoming webhook URL for flagged comments |

5. Deploy, then verify `https://<your-app>.vercel.app/api/health` shows `ok: true` and all required keys `true`.

---

## Step 3: Configure Meta Developer Dashboard (Unified Login + Webhooks)

1. Go to **Meta Developer Dashboard → Use cases → Manage messaging & content on Instagram → Customize**.
2. **Add comment permission**:
   - Under **API setup with Unified login**, edit permissions and make sure **`instagram_manage_comments`** is enabled alongside `instagram_basic` (and `instagram_manage_insights` if sharing the token with `instagram_dashboard/`).
   - Generate a new token for `@doctoraceboogie` and paste it into Vercel's `IG_ACCESS_TOKEN`.
3. **Configure Webhooks**:
   - Under **Configure webhooks**, click **Edit**:
     - **Callback URL**: `https://<your-app>.vercel.app/api/webhook`
     - **Verify Token**: exact value of your `META_VERIFY_TOKEN`
   - Click **Verify and save** (Meta calls `GET /api/webhook`).
   - Subscribe to the **`comments`** field.

---

## Reviewing Flagged Comments

Business inquiries, sponsorship requests, legal notices, and sensitive comments are never auto-replied to—they're saved in your review queue:

```bash
# List flagged comments
curl -H "x-admin-key: $ADMIN_API_KEY" \
  "https://<your-app>.vercel.app/api/flagged"

# Mark a comment resolved / remove from queue
curl -X DELETE -H "x-admin-key: $ADMIN_API_KEY" \
  "https://<your-app>.vercel.app/api/flagged?commentId=<COMMENT_ID>"
```
