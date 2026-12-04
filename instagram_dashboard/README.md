# Instagram Reel Experiments Dashboard

Pulls your account's Insights from the Instagram API and shows them in a local dashboard built for A/B testing Reels. Shares are the #1 distribution signal, then saves, then completion. Everything runs on your Mac and needs only Python 3, which you already have through Anaconda.

## Everyday use

```bash
cd ~/Documents/ai_social_seller/instagram_dashboard
python3 serve.py
```

This opens **http://localhost:8765** in your browser. Leave the Terminal window open while you use it, and press **Ctrl+C** to stop. Through the dashboard you can:

- add metadata to posts (Reel length, hook, audio, experiment…)
- create and edit experiments
- change settings (time zone, posting windows, pick lists)
- click **Refresh data** to fetch the latest numbers right away

Opening `dashboard.html` directly also works, but it's **view only**, because a web page opened as a file can't save anything.

**Preview with demo data:** `python3 serve.py --demo` shows made-up numbers covering every feature. Demo data lives in `data_demo/` and never mixes with your real data.

## The five tabs

| Tab | What it's for |
|---|---|
| **Overview** | Median shares, saves, completion and skip rate per post, compared with the previous period. Trend charts and top/bottom 5 Reels |
| **Early signals** | Each Reel's first 48 hours: did it hit **75% completion by hour 4**, velocity curves against your typical Reel, and whether the 75% rule actually predicts reach on *your* account |
| **Experiments** | Your A/B tests: results per variant, a dot plot, a verdict that's honest about small samples, and fairness checks |
| **Timing** | A day × time heatmap (3-hour or 1-hour blocks) with your target windows outlined (weekdays 12–3 PM and 6–9 PM), plus inside vs outside window comparisons and suggested slots |
| **Posts & metadata** | Every post with its numbers. Click a row to add metadata, or select rows to assign them to an experiment. CSV download |

## How the numbers are worked out

| Signal | How | Where it comes from |
|---|---|---|
| **#1 Shares rate** | shares ÷ reach × 1,000 | Instagram API |
| **#2 Saves rate** | saves ÷ reach × 1,000 | Instagram API |
| **#3 Est. completion** | average watch time ÷ Reel length, capped at 100% | API watch time + **the Reel length you enter** |
| Skip rate (first 3 s) | Meta's share of initial views skipped within 3 seconds | Instagram API (`reels_skip_rate`) |
| Hour-4 numbers and velocity | running totals at hour 4, divided by 4 for "per hour" | Readings taken every 15 min (below) |

The Instagram API has no true completion rate, no video length and no hour-by-hour data, which is why you enter the length and why the script takes its own readings. Meta also says insights can lag by up to 48 hours and that views and skip rate are estimates. So treat early numbers as comparisons between your Reels, not exact values.

## Running experiments

1. **Experiments tab → New experiment.** Pick a template, such as *Visual hook test*, which ranks variants by skip rate, then completion, then shares. Name your variants (A, B…) and add custom fields if the test needs extra data, e.g. "Hook speed (s)".
2. **Post your Reels**, keeping everything except the tested variable the same.
3. **Posts tab:** tick the posts, choose the experiment and variant, and click **Assign**. Or set it in each post's metadata panel.
4. **Add Reel length** to each Reel. Completion can't be calculated without it.
5. Read the result in the experiment's detail view. A verdict appears once each variant has the minimum number of posts (3 by default). The fairness checks warn you if variants were posted at different times or had different lengths.

The verdict uses resampling: "B came out ahead in 85% of 2,000 resamples" means B is probably better, but more posts would make it clearer. With a handful of posts per variant, treat results as leads rather than proof.

## Automatic updates

```bash
bash install_schedule.sh
```

This sets up two jobs:
- a **full fetch every day at 7:12 AM**, which runs when the Mac wakes if it was asleep
- **early-signal readings every 15 minutes**, which only call Instagram when a Reel is under 48 hours old

Check them with `bash install_schedule.sh --status`, and turn them off with `bash install_schedule.sh --remove`. Readings only happen while the Mac is awake and online. Gaps show as gaps on the charts.

**If a job fails with "Operation not permitted":** macOS restricts background jobs from reading the Documents folder. Either give `/bin/bash` Full Disk Access (*System Settings → Privacy & Security → Full Disk Access*, click +, press Cmd+Shift+G, type `/bin/bash`), or move this folder out of Documents and run `install_schedule.sh` again from the new location. Logs are in `logs/`.

## Files

| File | What it does |
|---|---|
| `serve.py` | Runs the dashboard with editing (localhost only) |
| `dashboard.html` | The dashboard page |
| `fetch_insights.py` | Talks to the Instagram API. `--snapshot` takes the 15-minute readings, `--setup` saves your token, `--demo` writes demo data |
| `install_schedule.sh`, `run.sh`, `run_snapshot.sh` | The automatic jobs |
| `data/metadata.json` | What you enter per post |
| `data/experiments.json` | Your experiments |
| `data/settings.json` | Time zone, completion target, posting windows, pick lists |
| `data/snapshots.json` | The 15-minute readings |
| `.env` | Your access token. Keep it private |

Back up `metadata.json` and `experiments.json` now and then. They're the only data you can't re-fetch from Instagram.

## Setup (already done for your account)

You're using **API setup with Unified login**. For reference, if you ever need a new token:

1. In the Meta developer dashboard, go to *Use cases → Manage messaging & content on Instagram → Customize → API setup with Unified login*.
2. The configuration needs `instagram_basic` and `instagram_manage_insights`.
3. Under *Generate access tokens*, click **Generate token**, choose your business portfolio and Instagram account, and copy the token. Meta shows it only once.
4. Save it with `python3 fetch_insights.py --setup`. Paste the token and press Enter to keep the other values.

What we learned setting this up:
- Unified login needs the app to be owned by a **different business portfolio** from the one holding the Instagram account.
- Meta doesn't give the followers vs non-followers views split with Unified login.
- `--setup` asks for the App ID and secret. They're optional, but they let the script explain token problems in detail.
- **API setup with Instagram login** also works with this script and needs no business portfolio. The script detects the token type by itself.
