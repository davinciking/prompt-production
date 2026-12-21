#!/usr/bin/env python3
"""Deterministic Statistical Analytics Engine for the Analytics Agent.

Reads instagram_dashboard data (live ./data or ./data_demo) and outputs
statistically gated reports tailored to:
  --mode strategist : Topic, pillar, clothing/event/person metadata & topic experiments
  --mode writer     : Visual hooks, text hooks, CTAs, audio, Reel lengths & style experiments
  --mode overview   : Account health, growth, early velocity, and all active experiments

Statistical Guardrails:
  - Controlled A/B experiments require n >= experiment.min_per_variant (min 3) per variant
    AND >= 95% bootstrap win probability (2,000 resamples) to declare a significant winner.
  - Observational groupings (pillars, topics, hooks, CTAs, length buckets) require
    n >= 5 posts per group AND >= 95% bootstrap probability vs. the rest of the account
    to declare a statistically significant judgment.
  - Below those thresholds, the engine explicitly emits INSUFFICIENT_DATA or INCONCLUSIVE
    so downstream agents do NOT overfit to small-sample noise.
"""

import argparse
import csv
import json
import math
import os
import random
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

# Statistical thresholds
MIN_OBSERVATIONAL_N = 5
MIN_EXPERIMENT_N_FLOOR = 3
MIN_OUTLIER_BASELINE_N = 10
MIN_DEMOGRAPHICS_FOLLOWERS = 100
SIGNIFICANCE_THRESHOLD = 0.95  # >= 95% bootstrap win probability (alpha = 0.05)
BOOTSTRAP_ITERS = 2000

# Lower is better for skip_rate; higher is better for all other primary metrics
LOWER_IS_BETTER = {"skip_rate", "reels_skip_rate"}

# Internal / non-grouping metadata keys excluded from automatic observational grouping
INTERNAL_META_KEYS = {"experiment", "variant", "notes", "prompt_ref", "post_link_or_shortcode", "length_s", "hook_desc", "pre_post_hype_context", "tagged_at"}

# Default fallback field hints when --fields is not explicitly supplied by the Analytics Agent
DEFAULT_TOPIC_HINTS = ("pillar", "topic", "clothing", "garment", "event", "location", "person", "athlete", "brand", "designer", "season", "theme", "subject", "archetype", "tier", "price", "cultural", "angle", "hype", "origin", "geographic")
DEFAULT_STYLE_HINTS = ("hook", "cta", "audio", "music", "length_bucket", "format", "style", "pacing", "wpm", "camera", "lens", "visual", "text", "edit", "transition", "lighting", "consistency", "tone", "prop", "value_mechanic", "caption_style", "companion")


def read_json(path, default):
    if not os.path.exists(path):
        return default
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return default


def read_csv_rows(path):
    if not os.path.exists(path):
        return []
    with open(path, newline="") as f:
        return list(csv.DictReader(f))


def safe_float(val):
    if val is None or val == "":
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def length_bucket(length_s):
    if length_s is None:
        return None
    if length_s <= 15:
        return "short (<=15s)"
    if length_s <= 35:
        return "medium (16-35s)"
    if length_s <= 60:
        return "standard (36-60s)"
    return "long (>60s)"


def enrich_posts(media, metadata, snapshots, settings, account_daily=None):
    """Merge media insights with metadata, 48h follower lift, and derived distribution/retention metrics."""
    check_hour = float(settings.get("check_hour", 4))
    completion_target = float(settings.get("completion_target", 0.75))

    # Map YYYY-MM-DD -> follower_change for 48h follower conversion attribution
    daily_followers = {}
    for row in (account_daily or []):
        d = str(row.get("date") or "")[:10]
        fc = safe_float(row.get("follower_change"))
        if d and fc is not None:
            daily_followers[d] = fc

    enriched = []

    for m in media:
        pid = str(m.get("id", ""))
        meta = metadata.get(pid, {}) or {}
        ins = m.get("insights") if isinstance(m.get("insights"), dict) else m
        reach = safe_float(ins.get("reach")) or 0.0
        views = safe_float(ins.get("views")) or 0.0
        shares = safe_float(ins.get("shares")) or 0.0
        saved = safe_float(ins.get("saved")) or 0.0
        likes = safe_float(ins.get("likes")) or 0.0
        comments = safe_float(ins.get("comments")) or 0.0
        skip_rate = safe_float(ins.get("reels_skip_rate"))
        avg_watch_ms = safe_float(ins.get("ig_reels_avg_watch_time"))
        length_s = safe_float(meta.get("length_s"))

        shares_rate = (shares / reach * 1000.0) if reach > 0 else None
        saves_rate = (saved / reach * 1000.0) if reach > 0 else None
        completion = None
        if avg_watch_ms is not None and length_s and length_s > 0:
            completion = min(1.0, (avg_watch_ms / 1000.0) / length_s)

        # 48h follower conversion attribution (post day + next day)
        follower_lift_48h = None
        ts_str = str(m.get("timestamp") or "")[:10]
        if ts_str and daily_followers:
            try:
                y, mo, da = (int(x) for x in ts_str.split("-"))
                import datetime as _dt
                d0 = _dt.date(y, mo, da)
                d1 = d0 + _dt.timedelta(days=1)
                vals = [daily_followers[k] for k in (d0.isoformat(), d1.isoformat()) if k in daily_followers]
                if vals:
                    follower_lift_48h = round(sum(vals), 1)
            except ValueError:
                pass

        # Hour-N early completion from snapshots
        early_completion = None
        hit_early_target = None
        post_snaps = snapshots.get(pid, [])
        if post_snaps and length_s and length_s > 0:
            near = [s for s in post_snaps if safe_float(s.get("age_h")) is not None and safe_float(s.get("age_h")) <= check_hour + 0.5]
            if near:
                best_snap = max(near, key=lambda s: safe_float(s.get("age_h")) or 0.0)
                snap_watch = safe_float(best_snap.get("ig_reels_avg_watch_time"))
                if snap_watch is not None:
                    early_completion = min(1.0, (snap_watch / 1000.0) / length_s)
                    hit_early_target = early_completion >= completion_target

        enriched.append({
            "id": pid,
            "shortcode": m.get("shortcode"),
            "timestamp": m.get("timestamp"),
            "product_type": m.get("product_type") or m.get("media_type"),
            "caption": (m.get("caption") or "")[:140],
            "prompt_ref": meta.get("prompt_ref") or None,
            "metrics": {
                "views": views,
                "reach": reach,
                "shares": shares,
                "saved": saved,
                "likes": likes,
                "comments": comments,
                "shares_rate": round(shares_rate, 2) if shares_rate is not None else None,
                "saves_rate": round(saves_rate, 2) if saves_rate is not None else None,
                "completion": round(completion, 4) if completion is not None else None,
                "skip_rate": round(skip_rate, 2) if skip_rate is not None else None,
                "early_completion": round(early_completion, 4) if early_completion is not None else None,
                "hit_early_target": hit_early_target,
                "follower_lift_48h": follower_lift_48h,
            },
            "meta": {
                **meta,
                "length_s": length_s,
                "length_bucket": length_bucket(length_s),
            },
        })
    return enriched


def bootstrap_compare(vals_a, vals_b, lower_is_better=False, iters=BOOTSTRAP_ITERS, seed=42):
    """Compare two samples via bootstrap resampling of medians.

    Returns dict with median_a, median_b, diff, win_prob_a, win_prob_b.
    """
    rng = random.Random(seed)
    n_a, n_b = len(vals_a), len(vals_b)
    wins_a = 0
    wins_b = 0
    for _ in range(iters):
        sa = [vals_a[rng.randrange(n_a)] for _ in range(n_a)]
        sb = [vals_b[rng.randrange(n_b)] for _ in range(n_b)]
        ma = statistics.median(sa)
        mb = statistics.median(sb)
        if lower_is_better:
            if ma < mb:
                wins_a += 1
            elif mb < ma:
                wins_b += 1
        else:
            if ma > mb:
                wins_a += 1
            elif mb > ma:
                wins_b += 1
    med_a = statistics.median(vals_a)
    med_b = statistics.median(vals_b)
    return {
        "median_a": round(med_a, 4),
        "median_b": round(med_b, 4),
        "diff_a_minus_b": round(med_a - med_b, 4),
        "win_prob_a": round(wins_a / iters, 4),
        "win_prob_b": round(wins_b / iters, 4),
    }


def discover_schema(enriched_posts, experiments):
    """Inspect all available metadata fields and experiments so the Analytics Agent can choose relevant ones dynamically."""
    field_values = {}
    for p in enriched_posts:
        for k, v in p["meta"].items():
            if k in INTERNAL_META_KEYS:
                continue
            vals = v if isinstance(v, list) else ([v] if v is not None and str(v).strip() else [])
            if not vals:
                continue
            entry = field_values.setdefault(k, {"n_posts": 0, "unique_values": set()})
            entry["n_posts"] += 1
            for item in vals:
                entry["unique_values"].add(str(item).strip())

    discovered_fields = []
    for k, info in sorted(field_values.items(), key=lambda kv: (-kv[1]["n_posts"], kv[0])):
        samples = sorted(info["unique_values"])[:6]
        discovered_fields.append({
            "field": k,
            "n_posts_with_field": info["n_posts"],
            "n_unique_values": len(info["unique_values"]),
            "sample_values": samples,
        })

    discovered_experiments = []
    for exp in experiments:
        exp_id = exp.get("id")
        variants = exp.get("variants") or ["A", "B"]
        counts = {v: 0 for v in variants}
        for p in enriched_posts:
            if p["meta"].get("experiment") == exp_id:
                v = p["meta"].get("variant")
                if v in counts:
                    counts[v] += 1
        discovered_experiments.append({
            "id": exp_id,
            "name": exp.get("name"),
            "template": exp.get("template"),
            "status": exp.get("status"),
            "variable": exp.get("variable"),
            "hypothesis": exp.get("hypothesis"),
            "primary_metric": exp.get("primary") or "shares_rate",
            "min_per_variant": max(MIN_EXPERIMENT_N_FLOOR, int(exp.get("min_per_variant") or MIN_EXPERIMENT_N_FLOOR)),
            "variant_post_counts": counts,
        })

    return {
        "available_metadata_fields": discovered_fields,
        "available_experiments": discovered_experiments,
    }


def auto_select_fields(discovered_fields, mode):
    """Fallback heuristic field selection if caller did not pass explicit --fields."""
    selected = []
    for f in discovered_fields:
        name = f["field"].lower()
        # Skip high-cardinality free-text fields unless explicitly requested via --fields
        if f["n_unique_values"] > max(12, f["n_posts_with_field"] * 0.8) and f["n_posts_with_field"] >= 5:
            continue
        is_style = any(h in name for h in DEFAULT_STYLE_HINTS)
        is_topic = any(h in name for h in DEFAULT_TOPIC_HINTS)
        if mode == "strategist" and not is_style:
            selected.append(f["field"])
        elif mode == "writer" and is_style:
            selected.append(f["field"])
        elif mode == "overview":
            selected.append(f["field"])
    return selected


def evaluate_experiments(experiments, enriched_posts, filter_scope=None, selected_ids=None):
    """Evaluate experiments with strict sample-size and >=95% bootstrap significance gates."""
    results = []
    for exp in experiments:
        exp_id = exp.get("id")
        if selected_ids is not None:
            if exp_id not in selected_ids:
                continue
        else:
            template = (exp.get("template") or "").lower()
            variable = (exp.get("variable") or "").lower()

            # Fallback heuristic classification when --experiments is not explicitly supplied
            is_topic_exp = any(k in template or k in variable for k in DEFAULT_TOPIC_HINTS)
            is_style_exp = any(k in template or k in variable for k in DEFAULT_STYLE_HINTS)
            if filter_scope == "strategist" and is_style_exp and not is_topic_exp:
                continue
            if filter_scope == "writer" and is_topic_exp and not is_style_exp:
                continue

        primary = exp.get("primary") or "shares_rate"
        lower_better = primary in LOWER_IS_BETTER
        min_n = max(MIN_EXPERIMENT_N_FLOOR, int(exp.get("min_per_variant") or MIN_EXPERIMENT_N_FLOOR))
        variants = exp.get("variants") or ["A", "B"]
        labels = exp.get("variant_labels") or {}

        grouped = {v: [] for v in variants}
        for p in enriched_posts:
            if p["meta"].get("experiment") == exp_id:
                v = p["meta"].get("variant")
                if v in grouped:
                    grouped[v].append(p)

        variant_summaries = {}
        for v in variants:
            vals = [p["metrics"].get(primary) for p in grouped[v] if p["metrics"].get(primary) is not None]
            lengths = [p["meta"].get("length_s") for p in grouped[v] if p["meta"].get("length_s") is not None]
            variant_summaries[v] = {
                "label": labels.get(v, v),
                "n_posts": len(grouped[v]),
                "n_valid_primary": len(vals),
                "median_primary": round(statistics.median(vals), 4) if vals else None,
                "median_length_s": round(statistics.median(lengths), 1) if lengths else None,
            }

        # Check sample size sufficiency
        underpowered = [v for v in variants if variant_summaries[v]["n_valid_primary"] < min_n]
        verdict = {
            "status": "INSUFFICIENT_DATA",
            "winner": None,
            "confidence": None,
            "reason": "",
            "fairness_warnings": [],
        }

        if underpowered:
            verdict["status"] = "INSUFFICIENT_DATA"
            verdict["reason"] = (
                f"Need at least {min_n} posts with valid '{primary}' per variant; "
                f"currently underpowered: " + ", ".join(f"{v} (n={variant_summaries[v]['n_valid_primary']})" for v in underpowered)
            )
        elif len(variants) >= 2:
            # Pairwise compare top 2 variants (or A vs B)
            va, vb = variants[0], variants[1]
            vals_a = [p["metrics"][primary] for p in grouped[va] if p["metrics"].get(primary) is not None]
            vals_b = [p["metrics"][primary] for p in grouped[vb] if p["metrics"].get(primary) is not None]
            comp = bootstrap_compare(vals_a, vals_b, lower_is_better=lower_better)

            # Fairness check on Reel length
            la, lb = variant_summaries[va]["median_length_s"], variant_summaries[vb]["median_length_s"]
            if la and lb and abs(la - lb) / max(la, lb) > 0.30:
                verdict["fairness_warnings"].append(
                    f"Length imbalance between variants ({va}: {la}s vs {vb}: {lb}s) may confound results."
                )

            best_prob = max(comp["win_prob_a"], comp["win_prob_b"])
            leader = va if comp["win_prob_a"] >= comp["win_prob_b"] else vb
            verdict["confidence"] = best_prob
            verdict["comparison"] = comp

            if best_prob >= SIGNIFICANCE_THRESHOLD:
                verdict["status"] = "SIGNIFICANT"
                verdict["winner"] = f"{leader} ({labels.get(leader, leader)})"
                verdict["reason"] = (
                    f"Statistically significant winner: {leader} ({labels.get(leader, leader)}) "
                    f"beat the alternative in {best_prob * 100:.1f}% of {BOOTSTRAP_ITERS} bootstrap resamples on '{primary}'."
                )
            else:
                verdict["status"] = "INCONCLUSIVE"
                verdict["reason"] = (
                    f"Not statistically significant yet ({leader} leads in only {best_prob * 100:.1f}% of resamples; "
                    f"threshold is {SIGNIFICANCE_THRESHOLD * 100:.0f}%). Do NOT make a final judgment yet."
                )

        results.append({
            "id": exp_id,
            "name": exp.get("name"),
            "status": exp.get("status"),
            "variable": exp.get("variable"),
            "hypothesis": exp.get("hypothesis"),
            "primary_metric": primary,
            "min_per_variant": min_n,
            "variants": variant_summaries,
            "verdict": verdict,
        })
    return results


def evaluate_dimension(enriched_posts, field_name, metric_names):
    """Evaluate an observational metadata dimension (e.g., pillar, hook_category) with strict n>=5 & >=95% gates."""
    groups = {}
    for p in enriched_posts:
        val = p["meta"].get(field_name)
        if isinstance(val, list):
            keys = [str(x).strip() for x in val if str(x).strip()]
        elif val is not None and str(val).strip():
            keys = [str(val).strip()]
        else:
            keys = []
        for k in keys:
            groups.setdefault(k, []).append(p)

    if not groups:
        return {
            "dimension": field_name,
            "status": "INSUFFICIENT_DATA",
            "reason": f"No posts have '{field_name}' metadata logged yet.",
            "significant_findings": [],
            "groups": [],
        }

    group_reports = []
    significant_findings = []

    for label, g_posts in sorted(groups.items(), key=lambda kv: -len(kv[1])):
        rest_posts = [p for p in enriched_posts if p not in g_posts]
        metric_stats = {}
        for m in metric_names:
            g_vals = [p["metrics"].get(m) for p in g_posts if p["metrics"].get(m) is not None]
            r_vals = [p["metrics"].get(m) for p in rest_posts if p["metrics"].get(m) is not None]
            entry = {
                "n": len(g_vals),
                "median": round(statistics.median(g_vals), 4) if g_vals else None,
                "status": "INSUFFICIENT_DATA",
            }
            if len(g_vals) >= MIN_OBSERVATIONAL_N and len(r_vals) >= MIN_OBSERVATIONAL_N:
                comp = bootstrap_compare(g_vals, r_vals, lower_is_better=(m in LOWER_IS_BETTER))
                entry["baseline_median"] = comp["median_b"]
                entry["outperform_prob"] = comp["win_prob_a"]
                entry["underperform_prob"] = comp["win_prob_b"]
                if comp["win_prob_a"] >= SIGNIFICANCE_THRESHOLD:
                    entry["status"] = "SIGNIFICANT_OUTPERFORMER"
                    significant_findings.append(
                        f"{field_name}='{label}' significantly OUTPERFORMS on {m} "
                        f"(median {entry['median']} vs baseline {entry['baseline_median']}, "
                        f"n={len(g_vals)}, {comp['win_prob_a']*100:.1f}% bootstrap confidence)."
                    )
                elif comp["win_prob_b"] >= SIGNIFICANCE_THRESHOLD:
                    entry["status"] = "SIGNIFICANT_UNDERPERFORMER"
                    significant_findings.append(
                        f"{field_name}='{label}' significantly UNDERPERFORMS on {m} "
                        f"(median {entry['median']} vs baseline {entry['baseline_median']}, "
                        f"n={len(g_vals)}, {comp['win_prob_b']*100:.1f}% bootstrap confidence)."
                    )
                else:
                    entry["status"] = "INCONCLUSIVE"
            else:
                entry["reason"] = f"Need n>={MIN_OBSERVATIONAL_N} in group (have {len(g_vals)}) and baseline (have {len(r_vals)})."
            metric_stats[m] = entry

        group_reports.append({
            "value": label,
            "n_posts": len(g_posts),
            "metrics": metric_stats,
        })

    overall_status = "SIGNIFICANT" if significant_findings else (
        "INCONCLUSIVE" if any(g["n_posts"] >= MIN_OBSERVATIONAL_N for g in group_reports) else "INSUFFICIENT_DATA"
    )
    return {
        "dimension": field_name,
        "status": overall_status,
        "significant_findings": significant_findings,
        "groups": group_reports,
    }


def detect_outliers(enriched_posts, mode):
    """Identify individual viral breakout hits and severe flops using Median + MAD.

    Gated at n >= MIN_OUTLIER_BASELINE_N (10 posts) so we have a real account baseline.
    Explicitly tagged as OUTLIER_SIGNAL (n=1 — sequel/hypothesis only, never a global rule).
    """
    if len(enriched_posts) < MIN_OUTLIER_BASELINE_N:
        return {
            "status": "INSUFFICIENT_DATA",
            "reason": f"Need at least {MIN_OUTLIER_BASELINE_N} posts to establish an outlier baseline (have {len(enriched_posts)}).",
            "viral_outliers": [],
            "severe_underperformers": [],
        }

    check_metrics = ["reach", "shares_rate", "saves_rate", "follower_lift_48h"]
    stats_by_metric = {}
    for m in check_metrics:
        vals = sorted([p["metrics"].get(m) for p in enriched_posts if p["metrics"].get(m) is not None])
        if len(vals) < MIN_OUTLIER_BASELINE_N:
            continue
        med = statistics.median(vals)
        abs_devs = [abs(v - med) for v in vals]
        mad = statistics.median(abs_devs)
        p90 = vals[int(len(vals) * 0.90)]
        stats_by_metric[m] = {"median": med, "mad": mad, "p90": p90}

    viral = []
    flops = []

    for p in enriched_posts:
        # Filter metadata shown based on mode so strategist never sees hook/style fields on outliers
        raw_meta = p["meta"]
        if mode == "strategist":
            scoped_meta = {
                k: v for k, v in raw_meta.items()
                if k not in INTERNAL_META_KEYS and not any(h in k.lower() for h in DEFAULT_STYLE_HINTS)
            }
        elif mode == "writer":
            scoped_meta = {
                k: v for k, v in raw_meta.items()
                if k not in INTERNAL_META_KEYS and any(h in k.lower() for h in DEFAULT_STYLE_HINTS)
            }
        else:
            scoped_meta = {k: v for k, v in raw_meta.items() if k not in INTERNAL_META_KEYS}

        viral_reasons = []
        flop_reasons = []
        for m, st in stats_by_metric.items():
            val = p["metrics"].get(m)
            if val is None or st["median"] <= 0:
                continue
            ratio = val / st["median"]
            mod_z = (0.6745 * (val - st["median"]) / st["mad"]) if st["mad"] > 0 else (ratio - 1.0) * 3.0
            if ratio >= 2.0 and (mod_z >= 3.0 or val >= st["p90"] * 1.4):
                viral_reasons.append(f"{m}={val} ({ratio:.1f}x median {st['median']:.1f}, z={mod_z:.1f})")
            elif m in ("reach", "shares_rate", "saves_rate") and ratio <= 0.45 and mod_z <= -2.0:
                flop_reasons.append(f"{m}={val} ({ratio:.2f}x median {st['median']:.1f}, z={mod_z:.1f})")

        if viral_reasons:
            viral.append({
                "id": p["id"],
                "shortcode": p["shortcode"],
                "timestamp": p["timestamp"],
                "caption": p["caption"],
                "prompt_ref": p.get("prompt_ref"),
                "signal_type": "OUTLIER_SIGNAL (n=1 — Sequel/Hypothesis Only, Not a Global Rule)",
                "reasons": viral_reasons,
                "metrics": {k: p["metrics"].get(k) for k in ("reach", "shares_rate", "saves_rate", "completion", "skip_rate", "follower_lift_48h")},
                "scoped_meta": scoped_meta,
            })
        elif len(flop_reasons) >= 2:
            flops.append({
                "id": p["id"],
                "shortcode": p["shortcode"],
                "timestamp": p["timestamp"],
                "caption": p["caption"],
                "prompt_ref": p.get("prompt_ref"),
                "signal_type": "OUTLIER_SIGNAL (n=1 — Post-Mortem Diagnostic Only)",
                "reasons": flop_reasons,
                "metrics": {k: p["metrics"].get(k) for k in ("reach", "shares_rate", "saves_rate", "completion", "skip_rate", "follower_lift_48h")},
                "scoped_meta": scoped_meta,
            })

    viral.sort(key=lambda x: (x["metrics"].get("reach") or 0), reverse=True)
    flops.sort(key=lambda x: (x["metrics"].get("reach") or 0))
    return {
        "status": "OUTLIERS_FOUND" if (viral or flops) else "NO_STATISTICAL_OUTLIERS",
        "baseline_n": len(enriched_posts),
        "viral_outliers": viral[:3],
        "severe_underperformers": flops[:3],
        "selective_script_teardown_eligible": [
            x["prompt_ref"] for x in (viral[:2] + flops[:2]) if x.get("prompt_ref")
        ],
    }


def summarize_demographics(demographics, followers_count):
    """Summarize audience demographics (gated at >=100 followers, matching Meta's unlock threshold)."""
    if not followers_count or followers_count < MIN_DEMOGRAPHICS_FOLLOWERS or not demographics:
        return {
            "status": "INSUFFICIENT_DATA",
            "reason": f"Audience demographics require >= {MIN_DEMOGRAPHICS_FOLLOWERS} followers (current: {followers_count or 0}).",
        }

    summary = {"status": "AVAILABLE", "followers_count": followers_count, "segments": {}}
    for seg_key in ("follower_demographics", "engaged_audience_demographics", "reached_audience_demographics"):
        seg = demographics.get(seg_key)
        if not isinstance(seg, dict) or not seg:
            continue
        seg_out = {}
        for dim_key in ("age", "gender", "country", "city"):
            counts = seg.get(dim_key)
            if not isinstance(counts, dict) or not counts:
                continue
            total = sum(v for v in counts.values() if isinstance(v, (int, float)))
            if total <= 0:
                continue
            ranked = sorted(counts.items(), key=lambda kv: -kv[1])[:5]
            seg_out[dim_key] = [
                {"label": k, "count": v, "pct": round(v / total * 100.0, 1)}
                for k, v in ranked
            ]
        if seg_out:
            summary["segments"][seg_key] = seg_out

    if not summary["segments"]:
        return {"status": "INSUFFICIENT_DATA", "reason": "No demographic breakdown entries available yet."}
    return summary


def build_report(data_dir, mode, selected_fields=None, selected_experiments=None, discover_only=False):
    profile = read_json(os.path.join(data_dir, "profile.json"), {})
    media = read_json(os.path.join(data_dir, "media.json"), [])
    metadata = read_json(os.path.join(data_dir, "metadata.json"), {})
    experiments = read_json(os.path.join(data_dir, "experiments.json"), [])
    snapshots = read_json(os.path.join(data_dir, "snapshots.json"), {})
    settings = read_json(os.path.join(data_dir, "settings.json"), {})
    demographics = read_json(os.path.join(data_dir, "demographics.json"), {})
    account_daily = read_json(os.path.join(data_dir, "account_daily.json"), [])
    history = read_csv_rows(os.path.join(data_dir, "history.csv"))

    enriched = enrich_posts(media, metadata, snapshots, settings, account_daily=account_daily)
    total_posts = len(enriched)
    schema = discover_schema(enriched, experiments)

    if discover_only:
        return {
            "mode": "discover",
            "data_source": os.path.basename(data_dir.rstrip("/")),
            "account": {
                "username": profile.get("username"),
                "followers_count": profile.get("followers_count"),
                "total_posts_analyzed": total_posts,
            },
            **schema,
        }

    report = {
        "mode": mode,
        "data_source": os.path.basename(data_dir.rstrip("/")),
        "account": {
            "username": profile.get("username"),
            "followers_count": profile.get("followers_count"),
            "total_posts_analyzed": total_posts,
            "days_of_daily_data": len(account_daily),
            "history_points": len(history),
        },
        "statistical_policy": {
            "min_experiment_posts_per_variant": MIN_EXPERIMENT_N_FLOOR,
            "min_observational_posts_per_group": MIN_OBSERVATIONAL_N,
            "min_outlier_baseline_posts": MIN_OUTLIER_BASELINE_N,
            "bootstrap_resamples": BOOTSTRAP_ITERS,
            "confidence_threshold": SIGNIFICANCE_THRESHOLD,
        },
        "demographics": summarize_demographics(demographics, profile.get("followers_count")),
        "outliers": detect_outliers(enriched, mode),
        "discovered_schema": schema,
    }

    if total_posts == 0:
        report["overall_judgment_allowed"] = False
        report["guidance"] = (
            "INSUFFICIENT_DATA: Account currently has 0 published posts in the dashboard. "
            "Do NOT make performance-based judgments. Fall back to Ace Taste.md / Ace Character Bible v2.0.md."
        )
        report["experiments"] = evaluate_experiments(
            experiments, enriched, filter_scope=mode if mode != "overview" else None, selected_ids=selected_experiments
        )
        return report

    fields_to_eval = selected_fields if selected_fields is not None else auto_select_fields(schema["available_metadata_fields"], mode)
    report["evaluated_fields"] = fields_to_eval

    if mode == "strategist":
        topic_metrics = ["shares_rate", "saves_rate", "reach", "follower_lift_48h"]
        dims = [evaluate_dimension(enriched, f, topic_metrics) for f in fields_to_eval]
        exps = evaluate_experiments(experiments, enriched, filter_scope="strategist", selected_ids=selected_experiments)
        any_sig = any(d["significant_findings"] for d in dims) or any(e["verdict"]["status"] == "SIGNIFICANT" for e in exps)
        report["overall_judgment_allowed"] = any_sig
        report["topic_dimensions"] = dims
        report["experiments"] = exps
        report["guidance"] = (
            "Statistically significant topic signals found—use only the items marked SIGNIFICANT (treat outliers as sequel/hypothesis ideas only)."
            if any_sig
            else "NO statistically significant topic winners yet. Treat numbers as descriptive context only and rely on Ace Taste.md."
        )

    elif mode == "writer":
        style_metrics = ["skip_rate", "completion", "early_completion", "shares_rate", "saves_rate"]
        dims = [evaluate_dimension(enriched, f, style_metrics) for f in fields_to_eval]
        exps = evaluate_experiments(experiments, enriched, filter_scope="writer", selected_ids=selected_experiments)
        any_sig = any(d["significant_findings"] for d in dims) or any(e["verdict"]["status"] == "SIGNIFICANT" for e in exps)
        report["overall_judgment_allowed"] = any_sig
        report["style_dimensions"] = dims
        report["experiments"] = exps
        report["guidance"] = (
            "Statistically significant post-style/hook signals found—apply only the items marked SIGNIFICANT."
            if any_sig
            else "NO statistically significant post-style winners yet. Treat numbers as descriptive context only and rely on Ace Character Bible v2.0.md + Ace Taste.md."
        )

    else:
        all_metrics = ["shares_rate", "saves_rate", "completion", "skip_rate", "reach"]
        dims = [evaluate_dimension(enriched, f, all_metrics) for f in fields_to_eval]
        exps = evaluate_experiments(experiments, enriched, filter_scope=None, selected_ids=selected_experiments)
        any_sig = any(d["significant_findings"] for d in dims) or any(e["verdict"]["status"] == "SIGNIFICANT" for e in exps)
        report["dimensions"] = dims
        report["experiments"] = exps
        report["overall_judgment_allowed"] = any_sig

    return report


def main():
    parser = argparse.ArgumentParser(description="Statistically gated analytics query CLI for the Analytics Agent.")
    parser.add_argument(
        "--discover",
        action="store_true",
        help="Step 1: Discover all available metadata fields (with sample values) and experiments before selecting relevant ones.",
    )
    parser.add_argument(
        "--mode",
        choices=["strategist", "writer", "overview"],
        default="overview",
        help="Tailored query mode: strategist (topics only), writer (post styles/hooks only), or overview.",
    )
    parser.add_argument(
        "--fields",
        nargs="*",
        default=None,
        help="Explicit metadata fields to evaluate (selected after running --discover).",
    )
    parser.add_argument(
        "--experiments",
        nargs="*",
        default=None,
        help="Explicit experiment IDs to evaluate (selected after running --discover).",
    )
    parser.add_argument(
        "--demo",
        action="store_true",
        help="Read from instagram_dashboard/data_demo/ instead of live data/.",
    )
    args = parser.parse_args()

    data_dir = os.path.join(HERE, "data_demo" if args.demo else "data")
    report = build_report(
        data_dir,
        args.mode,
        selected_fields=args.fields,
        selected_experiments=args.experiments,
        discover_only=args.discover,
    )
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
