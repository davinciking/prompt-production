# Dashboard v2: A/B Experiments & Distribution Signals (plan for review)

This is the planned layout and data design. **Nothing is built yet.** Reply with changes or an OK.

---

## 1. Signal hierarchy (used everywhere)

All rankings, experiment verdicts and timing recommendations use this order:

| Rank | Signal | Formula | Source |
|---|---|---|---|
| 1 | **Shares rate** | shares ÷ reach × 1,000 | API: `shares`, `reach` |
| 2 | **Saves rate** | saved ÷ reach × 1,000 | API: `saved`, `reach` |
| 3 | **Watch completion (est.)** | avg watch time ÷ Reel length | API: `ig_reels_avg_watch_time` + **Reel length you enter** |
| Supporting | Skip rate (first 3 s) | as reported | API: `reels_skip_rate` |
| Supporting | Engagement velocity | change in views / shares / saves per hour | Built from snapshots (see §6) |

Rates are per 1,000 accounts reached, so a Reel with big reach doesn't win just by being big.

---

## 2. Page layout

One page with a top bar and five tabs.

**Top bar (always visible):** account name, last updated, data-lag warning, date range (7/14/30/90/All), format filter (Reels / Feed / All), experiment filter.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ @doctoraceboogie · updated 3:05 PM          [7d][14d][30d][90d][All] [Reels▾] │
│ [ Overview ] [ Early signals ] [ Experiments ] [ Timing ] [ Posts & metadata ]│
└──────────────────────────────────────────────────────────────────────────────┘
```

### Tab 1 · Overview
- **KPI row (in hierarchy order):** Shares/1K reach → Saves/1K reach → Est. completion → Skip rate (3 s) → Reach (with non-follower %) → Followers gained. Each shows the change vs the previous period.
- **Signal trend:** one small chart per signal, one dot per Reel in posting order, with a rolling median line. Separate charts, never two axes on one chart.
- **Top 5 / bottom 5 Reels** by shares rate, with thumbnail, hook type and a link.

### Tab 2 · Early signals (first 48 hours of each Reel)
- **"Hour-4 check" cards** for every Reel posted in the last 48 h:
  - est. completion at hour 4 vs the **75% target** (✅ hit / ⚠️ close / ❌ below)
  - shares, saves and views at hour 4, plus velocity (per hour)
  - a "compared with your typical Reel" badge (percentile vs your past Reels at the same hour)
- **Velocity curves:** cumulative views, shares and saves (one chart each) by hours since posting. The current Reel is drawn as a line over a shaded band showing your typical Reel (25th–75th percentile at each hour).
- **Track record:** for past Reels, did hitting 75% by hour 4 actually predict a high 7-day reach? A simple hit-vs-miss comparison, so the 75% rule gets tested on *your* account rather than assumed.

### Tab 3 · Experiments
- **Experiment list:** name, variable tested, variants, status (planning / running / done), posts per variant, current leader.
- **Experiment detail** (click one):
  - Hypothesis, the variable being changed, what is held constant.
  - **Results table per variant:** posts (n), median shares/1K, saves/1K, est. completion, skip rate, hour-4 completion, hour-4 velocity, plus any **custom metrics** for that experiment.
  - **Dot plot:** each post as a dot per variant on the primary metric, so you can see the spread rather than just averages.
  - **Verdict line:** e.g. "B ahead on shares rate, in 82% of resamples. Needs ~4 more posts per variant to be confident." Shown only once each variant has ≥ 3 posts. Below that it says "not enough data".
- **Experiment templates** to start from:
  - **Visual hook test:** primary = skip rate (3 s), then est. completion, then shares rate. Metadata asks for a hook description and a hook category for each variant.
  - **Posting time test:** primary = shares rate, then hour-4 velocity.
  - **Audio / caption / CTA / length tests:** primary = shares rate.
  - **Custom:** pick a primary metric from any API, computed or manual metric.

### Tab 4 · Timing
- **Heatmap: weekday × 1-hour slot** of median shares rate, toggleable to hour-4 velocity or est. completion. Each cell shows how many posts it's based on, and cells with fewer than 2 posts are greyed out.
- **Hypothesis windows outlined:** weekdays 12–3 PM and 6–9 PM (see open question 1), so you can see whether they actually outperform.
- **"Windows vs outside windows" comparison:** median of each signal for posts inside vs outside the target windows.
- **Next suggested slots:** the best-performing open slots this week that have enough data, plus under-tested slots worth trying.
- Times shown in your time zone (Pacific). See open question 2.

### Tab 5 · Posts & metadata
- **Table of every post:** thumbnail, date/time, format, API metrics, computed signals, experiment + variant, and a **"metadata complete" indicator** (e.g. 4/6 fields).
- **Click a row → side panel form** to add or edit metadata. It saves instantly to a local file, so there's no CSV editing.
- **Bulk assign:** select several posts → assign to an experiment/variant.
- **Download CSV** of everything (API + metadata).

---

## 3. Metadata you enter (can't come from the API)

The form fields. All are optional except **Reel length**, which completion needs.

| Field | Type | Why |
|---|---|---|
| Reel length (seconds) | number | Needed for est. completion |
| Experiment + variant | pick list | A/B grouping |
| Content pillar | pick list (editable) | Performance by pillar |
| Visual hook: category | pick list (e.g. close-up product, outfit transition, text-on-screen, motion snap, face-to-camera) | Hook experiments |
| Visual hook: description | short text | What actually happens in the first 3 s |
| Text hook (on-screen words) | short text | |
| Audio | text + trending/original toggle | |
| CTA used | pick list | |
| Outfit / product / drop | text | Streetwear-specific grouping |
| Persona consistency (1–5) | number | AI persona quality |
| Production cost / minutes | numbers | Cost per result |
| Notes | text | |
| **Custom fields per experiment** | number / text / pick list | Anything an experiment needs, defined when you create it |

Existing `content_log.csv` data will be imported automatically.

---

## 4. What comes from the Instagram API (Unified login)

Unified login uses `graph.facebook.com` with your Instagram account ID, and needs `instagram_basic` + `instagram_manage_insights` (your token has both).

**Per Reel**, from `/{media-id}/insights`:
`views`, `reach`, `likes`, `comments`, `shares`, `saved`, `reposts`, `total_interactions`, `ig_reels_avg_watch_time`, `ig_reels_video_view_total_time`, `reels_skip_rate`.

**Per post:** `timestamp`, `media_product_type`, `permalink`, `caption`, thumbnail.

**Account level:** same as today (views, reach, follower changes, demographics).

### What the API does *not* provide, and how the dashboard handles it

| Not in the API | Handled by |
|---|---|
| True completion rate | **Estimated** = avg watch time ÷ Reel length. Replays can push this over 100%, so it's capped at 100% and labelled "est." |
| Reel length | You enter it in the metadata form |
| Hourly / time-series data per post | Snapshots every 15 min for Reels under 48 h old (§6) |
| Retention curve / per-second drop-off | Not available. Skip rate (first 3 s) is the only early-retention number |
| "Views in first 3 s" count | Not available. Skip rate covers it as a percentage |

**Caveats shown on the dashboard:** Meta says insights can lag by up to 48 hours, and `views`, `reels_skip_rate` and `total_interactions` are marked "in development / estimated". Hour-4 numbers may therefore undercount. The dashboard will show each snapshot's actual time and flag Reels whose numbers were still changing late.

---

## 5. A/B testing approach

- **Assignment:** you tag each post with an experiment and variant in the form.
- **Fairness checks shown next to results:** posting-time mix per variant, follower count at posting, and metadata differences other than the tested variable. A ⚠️ appears if variants weren't posted under similar conditions.
- **Statistics:** medians plus a resampling estimate ("B beats A in X% of resamples"). With small numbers of posts, this gives an honest "likely / unclear" rather than a false "significant".
- **Optional:** Instagram's native **Trial Reels** show a Reel to non-followers first, which suits hook tests. They can be tagged as a variant like any other post.

---

## 6. Data collection changes

| Job | Schedule | What it does |
|---|---|---|
| Daily fetch (exists) | 7:12 AM | Account metrics, all posts, demographics |
| **New: early-signal snapshots** | every 15 min | For Reels under 48 h old only: `views`, `reach`, `shares`, `saved`, `likes`, `comments`, `ig_reels_avg_watch_time`, `reels_skip_rate`, stored with the exact time |

- The 15-minute job uses ~1 API call per new Reel per run, well within Meta's limits.
- Snapshots only happen while your Mac is awake and online. Gaps are shown on the charts rather than filled in.

**Metadata editing needs a small local server.** A web page opened as a file can't save to disk, so you'll run `python3 serve.py` and open `http://localhost:8765`. It uses only built-in Python and only listens on your own Mac. Metadata is saved to `data/metadata.json` and `data/experiments.json`. The dashboard can still be opened as a file for read-only viewing.

---

## 7. Open questions

1. **Peak windows:** you wrote "12–3 PM and 6–3 on weekdays". I've assumed **6–9 PM**. Is that right?
2. **Whose time zone?** Your audience's time zone matters more than yours. Should windows be in Pacific time, or another zone (e.g. Eastern, if most followers are on the East Coast)?
3. **Snapshot frequency:** is 15 minutes OK, or would you prefer 30 (lighter on battery)?
4. **Hook categories:** are the starter list in §3 right for your content? Add or rename any.
5. **Existing data:** should Reels posted before snapshots begin show in Early signals as "no early data", or be hidden?
