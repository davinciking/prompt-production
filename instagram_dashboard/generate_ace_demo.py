#!/usr/bin/env python3
"""Generate realistic, Ace-specific (@doctoraceboogie) demo data in instagram_dashboard/data_demo/.

Creates 42 streetwear/menswear Reels with rich topic metadata (pillar, clothing_type,
event_type, event_location, featured_person) and post-style metadata (hook_category,
text_hook, cta, audio, length_s), plus 3 A/B experiments designed to test BOTH:
  - Statistically SIGNIFICANT winners (n >= 5 / >= 95% bootstrap confidence)
  - INCONCLUSIVE and INSUFFICIENT_DATA guardrails (underpowered variants)
"""

import csv
import datetime as dt
import json
import os
import random

import fetch_insights as fi

HERE = os.path.dirname(os.path.abspath(__file__))
DEMO_DIR = os.path.join(HERE, "data_demo")


def write_json(name, obj):
    os.makedirs(DEMO_DIR, exist_ok=True)
    with open(os.path.join(DEMO_DIR, name), "w") as f:
        json.dump(obj, f, indent=2)


def main():
    rng = random.Random(2026)
    os.makedirs(DEMO_DIR, exist_ok=True)
    now = dt.datetime(2026, 11, 20, 17, 0, 0, tzinfo=dt.timezone.utc)

    profile = {
        "id": "17841468148073270",
        "username": "doctoraceboogie",
        "name": "Ace (Demo)",
        "biography": "📍 LA Arts District\n♠️ Clout is rented; quality is owned.",
        "followers_count": 4620,
        "follows_count": 42,
        "media_count": 42,
    }

    settings = {
        "timezone": "America/Los_Angeles",
        "completion_target": 0.75,
        "check_hour": 4,
        "windows": [
            {"label": "Lunch", "days": [0, 1, 2, 3, 4], "start": 12, "end": 15},
            {"label": "Evening", "days": [0, 1, 2, 3, 4], "start": 18, "end": 21},
        ],
        "hook_categories": [
            "Toothpick shift + bold take",
            "85mm textile macro",
            "Split-screen comparison",
            "Text-on-screen hook",
            "Wardrobe swap transition",
        ],
        "pillars": [
            "Hidden Brand Lore",
            "Buy This, Not That",
            "Fit Formulas",
            "Trend Radar",
        ],
        "ctas": [
            "Save the blueprint",
            "Debate in comments",
            "Follow @doctoraceboogie",
            "None",
        ],
    }

    experiments = [
        {
            "id": "exp_topic_nba_vs_runway",
            "name": "NBA Tunnel Athletes vs Runway Fashion Week Topics",
            "template": "topic",
            "status": "running",
            "variable": "Topic source (event_type)",
            "hypothesis": "NBA tunnel athlete fit breakdowns earn a higher shares rate than Paris/NY runway breakdowns.",
            "constant": "45-50s length, studio voiceover, evening window",
            "variants": ["A", "B"],
            "variant_labels": {"A": "NBA Tunnel Athletes", "B": "Runway / Fashion Week"},
            "primary": "shares_rate",
            "secondary": ["saves_rate", "reach"],
            "min_per_variant": 3,
            "custom_fields": [],
            "created": (now - dt.timedelta(days=28)).isoformat(),
        },
        {
            "id": "exp_hook_toothpick_vs_text",
            "name": "Toothpick Shift + Bold Take vs Plain Text-on-Screen Hook",
            "template": "hook",
            "status": "running",
            "variable": "Visual hook (first 3s)",
            "hypothesis": "Opening with Ace's toothpick-shift tell and deadpan contrarian take lowers 3s skip rate vs plain text-on-screen.",
            "constant": "Same pillar mix, 45s target length, LA warehouse setting",
            "variants": ["A", "B"],
            "variant_labels": {"A": "Toothpick shift + bold take", "B": "Text-on-screen hook"},
            "primary": "skip_rate",
            "secondary": ["completion", "early_completion", "shares_rate"],
            "min_per_variant": 3,
            "custom_fields": [],
            "created": (now - dt.timedelta(days=24)).isoformat(),
        },
        {
            "id": "exp_cta_save_vs_debate",
            "name": "Save the Blueprint CTA vs Debate Question CTA",
            "template": "cta",
            "status": "running",
            "variable": "Closing CTA style",
            "hypothesis": "Explicitly telling Holders to save the proportion blueprint lifts saves_rate vs an open debate CTA.",
            "constant": "45-50s length, Fit Formulas pillar",
            "variants": ["A", "B"],
            "variant_labels": {"A": "Save the blueprint", "B": "Debate in comments"},
            "primary": "saves_rate",
            "secondary": ["shares_rate"],
            "min_per_variant": 3,
            "custom_fields": [],
            "created": (now - dt.timedelta(days=10)).isoformat(),
        },
    ]

    pillars = settings["pillars"]
    clothing_types = ["Footwear", "Outerwear", "Selvedge Denim", "Tailoring / Trousers"]
    event_types = ["NBA Tunnel", "Runway / Fashion Week", "Tokyo Archive / Retail", "Streetwear Drop"]
    event_locations = ["NBA Arena Tunnel", "Tokyo", "Los Angeles", "New York", "Paris"]
    featured_people = [
        "Devin Booker",
        "Shai Gilgeous-Alexander",
        "Anthony Edwards",
        "Kendrick Lamar",
        "Toshikiyo Hirata",
    ]
    hooks = settings["hook_categories"]
    text_hooks = [
        "Clout is rented; quality is owned",
        "95% of modern drops fail",
        "Stop paying the logo tax",
        "Heavyweight spec breakdown",
    ]
    ctas = settings["ctas"]
    audios = [
        "Deadpan studio voiceover + vinyl crackle",
        "LA warehouse room tone + bass",
        "Trending hip-hop instrumental",
    ]

    media = []
    metadata = {}
    snapshots = {}

    for i in range(42):
        pid = f"ace_demo_{i+1:02d}"
        ts = now - dt.timedelta(days=42 - i, hours=rng.choice([1, 2, 5, 6]))

        # Assign structured topic & style metadata with intentional experiment slots
        pillar = pillars[i % len(pillars)]
        clothing = clothing_types[i % len(clothing_types)]
        event_type = event_types[i % len(event_types)]
        # Keep Paris sparse (n=3) so it triggers INSUFFICIENT_DATA
        if i in (3, 15, 27):
            location = "Paris"
        else:
            location = ["NBA Arena Tunnel", "Tokyo", "Los Angeles", "New York"][i % 4]
        person = featured_people[i % len(featured_people)]
        hook = hooks[i % len(hooks)]
        text_hook = text_hooks[i % len(text_hooks)]
        cta = ctas[i % len(ctas)]
        audio = audios[i % len(audios)]
        length_s = rng.choice([42, 45, 48, 52]) if i % 4 != 0 else rng.choice([18, 24, 30])

        exp_id = None
        variant = None

        # Experiment 1: NBA Tunnel (A, n=6) vs Runway (B, n=6) — SIGNIFICANT winner A
        if 4 <= i < 16:
            exp_id = "exp_topic_nba_vs_runway"
            if i % 2 == 0:
                variant = "A"
                event_type = "NBA Tunnel"
                location = "NBA Arena Tunnel"
                clothing = "Footwear" if i % 4 == 0 else "Outerwear"
                person = rng.choice(["Devin Booker", "Shai Gilgeous-Alexander", "Anthony Edwards"])
            else:
                variant = "B"
                event_type = "Runway / Fashion Week"
                location = "New York" if i != 15 else "Paris"
                clothing = "Tailoring / Trousers"

        # Experiment 2: Toothpick shift (A, n=6) vs Text-on-screen (B, n=6) — SIGNIFICANT winner A
        elif 18 <= i < 30:
            exp_id = "exp_hook_toothpick_vs_text"
            if i % 2 == 0:
                variant = "A"
                hook = "Toothpick shift + bold take"
            else:
                variant = "B"
                hook = "Text-on-screen hook"

        # Experiment 3: Save CTA (A, n=4) vs Debate CTA (B, n=2) — INSUFFICIENT_DATA (B < 3)
        elif i in (32, 33, 34, 35, 36, 37):
            exp_id = "exp_cta_save_vs_debate"
            if i in (32, 33, 34, 35):
                variant = "A"
                cta = "Save the blueprint"
            else:
                variant = "B"
                cta = "Debate in comments"

        # Base metrics
        reach = rng.randint(4200, 7800)
        shares_per_1k = rng.uniform(9.0, 13.5)
        saves_per_1k = rng.uniform(13.0, 18.0)
        skip_rate = rng.uniform(28.0, 34.0)
        completion = rng.uniform(0.60, 0.70)

        # Strong statistically significant TOPIC signals:
        # 1) Footwear + NBA Tunnel strongly lift shares & reach
        if clothing == "Footwear":
            shares_per_1k += rng.uniform(6.5, 9.5)
            reach = int(reach * rng.uniform(1.30, 1.55))
        if event_type == "NBA Tunnel":
            shares_per_1k += rng.uniform(5.5, 8.5)
            reach = int(reach * rng.uniform(1.20, 1.40))
        # 2) Tokyo location + Selvedge Denim strongly lift saves
        if location == "Tokyo":
            saves_per_1k += rng.uniform(10.0, 14.5)
        if clothing == "Selvedge Denim":
            saves_per_1k += rng.uniform(6.0, 9.5)

        # Strong statistically significant POST-STYLE / HOOK signals:
        # 1) Toothpick shift + bold take dramatically reduces 3s skip rate & lifts completion
        if hook == "Toothpick shift + bold take":
            skip_rate -= rng.uniform(8.5, 11.5)
            completion += rng.uniform(0.11, 0.16)
        elif hook == "Text-on-screen hook":
            skip_rate += rng.uniform(6.5, 9.5)
            completion -= rng.uniform(0.08, 0.12)

        # 2) Deadpan studio voiceover + vinyl crackle strongly lifts completion & early completion
        if audio == "Deadpan studio voiceover + vinyl crackle":
            completion += rng.uniform(0.10, 0.14)

        # 3) No CTA hurts saves significantly
        if cta == "None":
            saves_per_1k -= rng.uniform(5.5, 7.5)

        # Inject 1 realistic VIRAL OUTLIER (i == 9 -> ace_demo_10) with prompt_ref link
        is_viral_outlier = (i == 9)
        # Inject 1 realistic SEVERE UNDERPERFORMER (i == 38 -> ace_demo_39)
        is_flop_outlier = (i == 38)

        if is_viral_outlier:
            pillar = "Hidden Brand Lore"
            clothing = "Footwear"
            event_type = "NBA Tunnel"
            location = "NBA Arena Tunnel"
            person = "Devin Booker"
            hook = "Toothpick shift + bold take"
            text_hook = "Clout is rented; quality is owned"
            cta = "Save the blueprint"
            audio = "Deadpan studio voiceover + vinyl crackle"
            length_s = 34
            reach = 34800
            shares_per_1k = 42.5
            saves_per_1k = 38.2
            skip_rate = 14.2
            completion = 0.91
        elif is_flop_outlier:
            pillar = "Trend Radar"
            clothing = "Tailoring / Trousers"
            event_type = "Runway / Fashion Week"
            location = "New York"
            hook = "Text-on-screen hook"
            text_hook = "Heavyweight spec breakdown"
            cta = "None"
            audio = "Trending hip-hop instrumental"
            length_s = 58
            reach = 1850
            shares_per_1k = 4.1
            saves_per_1k = 4.6
            skip_rate = 49.5
            completion = 0.36

        completion = max(0.32, min(0.96, completion))
        skip_rate = round(max(12.0, min(55.0, skip_rate)), 1)
        shares = max(1, int(round(reach * shares_per_1k / 1000.0)))
        saved = max(1, int(round(reach * saves_per_1k / 1000.0)))
        views = int(reach * rng.uniform(1.25, 1.55))
        likes = int(reach * rng.uniform(0.045, 0.085))
        comments = max(2, int(shares * rng.uniform(0.25, 0.55)))
        avg_watch_ms = int(round(length_s * completion * 1000))

        media.append({
            "id": pid,
            "shortcode": f"ACE{i+1:02d}",
            "permalink": f"https://www.instagram.com/reel/ACE{i+1:02d}/",
            "timestamp": ts.strftime("%Y-%m-%dT%H:%M:%S+0000"),
            "media_type": "VIDEO",
            "media_product_type": "REELS",
            "caption": f"[{pillar}] {clothing} breakdown ({event_type} / {location}) featuring {person} — @doctoraceboogie",
            "insights": {
                "views": views,
                "reach": reach,
                "likes": likes,
                "comments": comments,
                "shares": shares,
                "saved": saved,
                "reposts": max(0, shares // 5),
                "total_interactions": likes + comments + shares + saved,
                "ig_reels_avg_watch_time": avg_watch_ms,
                "ig_reels_video_view_total_time": avg_watch_ms * views,
                "reels_skip_rate": skip_rate,
            },
            "insights_at": now.isoformat(),
        })

        meta_entry = {
            "pillar": pillar,
            "clothing_type": clothing,
            "event_type": event_type,
            "event_location": location,
            "featured_person": person,
            "hook_category": hook,
            "text_hook": text_hook,
            "cta": cta,
            "audio": audio,
            "length_s": str(length_s),
            "consistency": "5",
        }
        if exp_id:
            meta_entry["experiment"] = exp_id
            meta_entry["variant"] = variant
        if is_viral_outlier:
            meta_entry["prompt_ref"] = "content-marketing-workspace/2026-11-21-post1-nba-signature-book1-shares.md"
        elif i == 20:
            meta_entry["prompt_ref"] = "content-marketing-workspace/2026-11-21-post2-tokyo-selvedge-formula-saves.md"
        metadata[pid] = meta_entry

        # Add 4-hour velocity snapshots for every Reel
        snaps = []
        for age_h in (0.5, 1.0, 2.0, 4.0, 12.0, 24.0):
            frac = min(1.0, (age_h / 24.0) ** 0.55)
            early_watch = int(avg_watch_ms * rng.uniform(0.97, 1.04))
            snaps.append({
                "t": (ts + dt.timedelta(hours=age_h)).isoformat(),
                "age_h": age_h,
                "views": max(10, int(views * frac)),
                "reach": max(10, int(reach * frac)),
                "likes": max(1, int(likes * frac)),
                "comments": max(0, int(comments * frac)),
                "shares": max(0, int(shares * frac)),
                "saved": max(0, int(saved * frac)),
                "ig_reels_avg_watch_time": early_watch,
                "reels_skip_rate": skip_rate,
            })
        snapshots[pid] = snaps

    # Daily account metrics & follower growth history (60 days)
    viral_day = (now - dt.timedelta(days=42 - 9)).strftime("%Y-%m-%d")
    account_daily = []
    history_rows = []
    followers = 1850
    for d in range(60):
        day = (now - dt.timedelta(days=59 - d)).strftime("%Y-%m-%d")
        delta = rng.randint(25, 70)
        if day == viral_day:
            delta = 265  # Follower conversion spike coinciding with ace_demo_10 viral breakout
        followers += delta
        d_reach = rng.randint(6000, 18000)
        d_views = int(d_reach * 1.35)
        d_shares = int(d_reach * 0.014)
        d_saves = int(d_reach * 0.019)
        d_likes = int(d_reach * 0.06)
        d_comments = int(d_shares * 0.35)
        account_daily.append({
            "date": day,
            "views": d_views,
            "reach": d_reach,
            "accounts_engaged": int(d_reach * 0.08),
            "total_interactions": d_likes + d_comments + d_shares + d_saves,
            "likes": d_likes,
            "comments": d_comments,
            "shares": d_shares,
            "saves": d_saves,
            "replies": rng.randint(5, 20),
            "profile_links_taps": rng.randint(8, 35),
            "follows": delta,
            "unfollows": rng.randint(1, 5),
            "follower_change": delta,
        })
        history_rows.append({"date": day, "followers": followers, "following": 42, "posts": min(42, max(0, d - 17))})

    profile["followers_count"] = followers

    demographics = {
        "follower_demographics": {
            "age": {"13-17": 110, "18-24": 1820, "25-34": 2110, "35-44": 490, "45+": 90},
            "gender": {"M": 3420, "F": 1080, "U": 120},
            "country": {"US": 2850, "JP": 480, "GB": 410, "CA": 340, "FR": 220, "DE": 160},
            "city": {
                "Los Angeles, California": 690,
                "New York, New York": 540,
                "Atlanta, Georgia": 480,
                "Tokyo, Japan": 310,
                "London, England": 240,
            },
        }
    }

    write_json("profile.json", profile)
    write_json("settings.json", settings)
    write_json("experiments.json", experiments)
    write_json("media.json", media)
    write_json("metadata.json", metadata)
    write_json("snapshots.json", snapshots)
    write_json("account_daily.json", account_daily)
    write_json("demographics.json", demographics)

    with open(os.path.join(DEMO_DIR, "history.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["date", "followers", "following", "posts"])
        w.writeheader()
        w.writerows(history_rows)

    # Also rebuild dashboard_data.js so serve.py --demo shows the exact same Ace dataset!
    fi.DATA = DEMO_DIR
    assembled = fi.assemble_data(profile, account_daily, history_rows, media, demographics, demo=True)
    with open(os.path.join(DEMO_DIR, "dashboard_data.js"), "w") as f:
        f.write("window.IG_DATA = " + json.dumps(assembled) + ";\n")

    print(f"Generated Ace demo dataset in {DEMO_DIR}: {len(media)} Reels, {len(experiments)} experiments, {followers} followers.")


if __name__ == "__main__":
    main()
