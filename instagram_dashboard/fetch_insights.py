#!/usr/bin/env python3
"""
Pull Instagram Insights for your creator account and build the local dashboard data.

Usage:
    python3 fetch_insights.py            # fetch real data (needs .env, see README.md)
    python3 fetch_insights.py --demo     # write fake demo data so you can preview the dashboard
    python3 fetch_insights.py --full     # re-fetch every day/post instead of only new ones
    python3 fetch_insights.py --snapshot # quick check of Reels under 48h old (run every 15 min)
    python3 fetch_insights.py --setup    # save your token to .env

Uses only the Python standard library, so there is nothing to pip install.

Outputs (in ./data):
    dashboard_data.js     what dashboard.html reads
    account_daily.json    cached daily account metrics (grows over time, beyond IG's 30-day window)
    media.json            cached posts + their insights
    history.csv           one follower snapshot per day
    media.csv             every post with its metrics, for spreadsheets
    token_state.json      when the access token was last refreshed (no token stored here)
    snapshots.json        timed readings of each Reel during its first 48 hours
    metadata.json         what you enter per post (Reel length, hook, experiment...) via serve.py
    experiments.json      your A/B experiments
    settings.json         time zone, posting windows, hook categories...
Demo data goes to ./data_demo instead, so it never mixes with your real data.
"""

import argparse
import csv
import datetime as dt
import json
import os
import random
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
DEMO_DATA = os.path.join(HERE, "data_demo")
ENV_PATH = os.path.join(HERE, ".env")
CONTENT_LOG = os.path.join(HERE, "content_log.csv")

# The script works with a token from either setup in the Meta dashboard:
#   Instagram login -> Instagram token (usually starts "IG")  -> graph.instagram.com
#   Facebook login  -> Facebook token  (usually starts "EAA") -> graph.facebook.com
#   Unified login   -> system-user token                      -> graph.facebook.com (no Page needed)
# It works out which one you have automatically.
IG_HOST = os.environ.get("IG_API_HOST", "https://graph.instagram.com")  # overrides are for testing only
FB_HOST = os.environ.get("FB_API_HOST", "https://graph.facebook.com")

# Account metrics fetched one day at a time (metric_type=total_value).
DAILY_METRICS = [
    "views", "reach", "accounts_engaged", "total_interactions",
    "likes", "comments", "shares", "saves", "replies", "profile_links_taps",
]
# Per-post metrics. Anything Instagram rejects for a post type is skipped automatically.
MEDIA_METRICS_COMMON = ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions", "reposts"]
MEDIA_METRICS_BY_TYPE = {
    "FEED": ["follows", "profile_visits", "profile_activity"],
    "REELS": ["ig_reels_avg_watch_time", "ig_reels_video_view_total_time", "reels_skip_rate"],
    "STORY": ["replies", "navigation", "follows", "profile_visits"],
}
# Read every 15 minutes for Reels younger than SNAPSHOT_WINDOW_HOURS (early signals / velocity).
SNAPSHOT_METRICS = ["views", "reach", "likes", "comments", "shares", "saved",
                    "ig_reels_avg_watch_time", "reels_skip_rate"]
SNAPSHOT_WINDOW_HOURS = 48

DEFAULT_SETTINGS = {
    "timezone": "America/Los_Angeles",
    "completion_target": 0.75,     # "75% completion..."
    "check_hour": 4,               # "...by hour 4"
    "windows": [
        {"label": "Lunch", "days": [0, 1, 2, 3, 4], "start": 12, "end": 15},
        {"label": "Evening", "days": [0, 1, 2, 3, 4], "start": 18, "end": 21},
    ],
    "hook_categories": ["Close-up product", "Outfit transition", "Text on screen", "Motion snap / whip pan",
                        "Face to camera", "Before / after", "POV walk"],
    "pillars": ["Fit check", "Drop / product", "Styling tips", "Behind the scenes", "Culture / music"],
    "ctas": ["None", "Save for later", "Share with a friend", "Comment", "Follow", "Link in bio"],
}
DEMOGRAPHIC_METRICS = ["follower_demographics", "engaged_audience_demographics", "reached_audience_demographics"]
DEMOGRAPHIC_BREAKDOWNS = ["age", "gender", "country", "city"]

LOOKBACK_DAYS = 30          # Instagram only serves the last ~30 days of account insights
REFETCH_RECENT_DAYS = 3     # insights can lag up to 48h, so re-pull the last few days each run
MEDIA_REFRESH_DAYS = 30     # keep refreshing a post's insights while it's younger than this
TOKEN_REFRESH_EVERY_DAYS = 3

warnings = []


# ---------------------------------------------------------------- config / .env

def load_env():
    env = {}
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    for k in ("IG_ACCESS_TOKEN", "IG_API_VERSION", "IG_USER_ID", "FB_APP_ID", "FB_APP_SECRET"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    return env


def save_env_value(key, value):
    lines, found = [], False
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH) as f:
            lines = f.read().splitlines()
    for i, line in enumerate(lines):
        if line.strip().startswith(key + "="):
            lines[i] = f"{key}={value}"
            found = True
    if not found:  # fill in a commented-out placeholder like "# FB_APP_ID=" if there is one
        for i, line in enumerate(lines):
            if line.strip().lstrip("#").strip().startswith(key + "="):
                lines[i] = f"{key}={value}"
                found = True
                break
    if not found:
        lines.append(f"{key}={value}")
    tmp = ENV_PATH + ".tmp"
    with open(tmp, "w") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, ENV_PATH)
    try:
        os.chmod(ENV_PATH, 0o600)
    except OSError:
        pass


# ---------------------------------------------------------------- API helpers

def _ca_bundle_candidates():
    candidates = []
    try:
        import certifi  # optional; script stays stdlib-only
        candidates.append(certifi.where())
    except Exception:
        pass
    candidates.extend([
        "/etc/ssl/cert.pem",
        "/private/etc/ssl/cert.pem",
        "/opt/homebrew/etc/openssl@3/cert.pem",
        "/opt/homebrew/etc/ca-certificates/cert.pem",
        "/usr/local/etc/openssl@3/cert.pem",
        "/usr/local/etc/ca-certificates/cert.pem",
    ])
    return candidates


def build_ssl_context():
    """Return a verified SSLContext, loading macOS/Homebrew/certifi root CAs if Python's store is empty."""
    ctx = ssl.create_default_context()
    if ctx.cert_store_stats().get("x509_ca", 0) == 0:
        for candidate in _ca_bundle_candidates():
            if candidate and os.path.isfile(candidate):
                try:
                    ctx.load_verify_locations(cafile=candidate)
                    if ctx.cert_store_stats().get("x509_ca", 0) > 0:
                        break
                except OSError:
                    continue
    return ctx


class ApiError(Exception):
    pass


class Api:
    def __init__(self, token, version, host=IG_HOST):
        self.token = token
        self.version = version
        self.host = host
        self.login_kind = None   # "instagram", "facebook" or "unified"
        self.calls = 0
        self.ssl_context = build_ssl_context()

    @property
    def is_facebook(self):
        return self.host == FB_HOST

    def get(self, path, params=None, versioned=True, retries=3):
        params = dict(params or {})
        params["access_token"] = self.token
        base = f"{self.host}/{self.version}" if versioned else self.host
        url = path if path.startswith("http") else f"{base}/{path.lstrip('/')}"
        if "?" not in url:
            url += "?" + urllib.parse.urlencode(params)
        for attempt in range(retries):
            self.calls += 1
            try:
                with urllib.request.urlopen(url, timeout=30, context=self.ssl_context) as r:
                    return json.loads(r.read().decode())
            except urllib.error.HTTPError as e:
                body = e.read().decode(errors="replace")
                try:
                    err = json.loads(body).get("error", {})
                    msg = err.get("message", body)
                    code = err.get("code")
                except ValueError:
                    msg, code = body, None
                # 4/17/32/613 = rate limits; back off and retry
                if code in (4, 17, 32, 613) and attempt < retries - 1:
                    time.sleep(30 * (attempt + 1))
                    continue
                if e.code >= 500 and attempt < retries - 1:
                    time.sleep(5)
                    continue
                raise ApiError(f"{msg} (HTTP {e.code}, code {code})")
            except urllib.error.URLError as e:
                if attempt < retries - 1:
                    time.sleep(5)
                    continue
                raise ApiError(f"Network error: {e.reason}")

    def paged(self, path, params, max_items=1000):
        out, res = [], self.get(path, params)
        while True:
            out.extend(res.get("data", []))
            nxt = res.get("paging", {}).get("next")
            if not nxt or len(out) >= max_items:
                return out[:max_items]
            res = self.get(nxt)

    def insights(self, node, metrics, extra=None):
        """Fetch several metrics at once; if Instagram rejects the batch, retry one by one
        and skip the ones it doesn't support. Returns the raw `data` list."""
        params = dict(extra or {})
        try:
            params["metric"] = ",".join(metrics)
            return self.get(f"{node}/insights", params).get("data", [])
        except ApiError as batch_err:
            if len(metrics) == 1:
                raise batch_err
            out = []
            for m in metrics:
                params["metric"] = m
                try:
                    out.extend(self.get(f"{node}/insights", params).get("data", []))
                except ApiError as e:
                    note = f"Skipped metric '{m}' on {node}: {e}"
                    if note not in warnings:
                        warnings.append(note)
            return out


def total_value(item):
    tv = item.get("total_value") or {}
    if "value" in tv:
        return tv["value"]
    vals = item.get("values") or []
    return vals[0].get("value") if vals else None


def breakdown_map(item):
    """{'FOLLOWER': 12, 'NON_FOLLOWER': 30} from a total_value breakdown."""
    out = {}
    for b in (item.get("total_value") or {}).get("breakdowns", []):
        for r in b.get("results", []):
            key = "|".join(r.get("dimension_values", []))
            out[key] = r.get("value")
    return out


# ---------------------------------------------------------------- storage

def read_json(name, default):
    p = os.path.join(DATA, name)
    if os.path.exists(p):
        with open(p) as f:
            return json.load(f)
    return default


def write_json(name, obj):
    p = os.path.join(DATA, name)
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, p)


# ---------------------------------------------------------------- fetch steps

def detect_host(api):
    """Point the API at the right host for this token, trying the likely one first."""
    order = [FB_HOST, IG_HOST] if api.token.startswith("EAA") else [IG_HOST, FB_HOST]
    errors = []
    for host in order:
        api.host = host
        try:
            api.get("me", {"fields": "id"})
            return
        except ApiError as e:
            errors.append(f"{host}: {e}")
    raise ApiError("This token doesn't work with Instagram or Facebook.\n  " + "\n  ".join(errors))


def maybe_refresh_token(api, env):
    """Instagram-login tokens renew themselves. Facebook-login tokens renew if FB_APP_ID/SECRET are set.
    Unified-login tokens can't be renewed by the script: their lifetime is set in the dashboard
    configuration, so we just warn as expiry approaches."""
    if api.login_kind == "unified":
        check_expiry(api)
        return
    state = read_json("token_state.json", {})
    last = state.get("last_refresh")
    if last and state.get("host") == api.host:
        age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(last)
        if age < dt.timedelta(days=TOKEN_REFRESH_EVERY_DAYS):
            return
    try:
        if api.is_facebook:
            if not (env.get("FB_APP_ID") and env.get("FB_APP_SECRET")):
                _warn_once("Facebook-login token isn't auto-renewed. Add FB_APP_ID and FB_APP_SECRET "
                           "to .env (README.md, 'Token renewal') or generate a new token every ~60 days.")
                check_expiry(api)
                return
            res = api.get("oauth/access_token", {
                "grant_type": "fb_exchange_token", "client_id": env["FB_APP_ID"],
                "client_secret": env["FB_APP_SECRET"], "fb_exchange_token": api.token})
        else:
            res = api.get("refresh_access_token",
                          {"grant_type": "ig_refresh_token"}, versioned=False)
    except ApiError as e:
        # A brand-new token can't be refreshed until it's 24h old; that's fine.
        warnings.append(f"Token refresh skipped: {e}")
        return
    new = res.get("access_token")
    if new:
        api.token = new
        save_env_value("IG_ACCESS_TOKEN", new)
        expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=int(res.get("expires_in") or 5184000))
        write_json("token_state.json", {
            "last_refresh": dt.datetime.now(dt.timezone.utc).isoformat(),
            "expires_at": expires.isoformat(),
            "host": api.host,
        })
        print(f"  token refreshed, valid until {expires.date()}")


def check_expiry(api):
    """Ask Facebook when this token expires and warn if it's soon. Silent if Facebook won't say."""
    try:
        info = api.get("debug_token", {"input_token": api.token}).get("data", {})
    except ApiError:
        return
    exp = info.get("expires_at") or info.get("data_access_expires_at")
    if not exp:
        print("  token: no expiry date")
        return
    when = dt.datetime.fromtimestamp(int(exp), dt.timezone.utc)
    days = (when - dt.datetime.now(dt.timezone.utc)).days
    print(f"  token valid until {when.date()} ({days} days)")
    if days <= 14:
        _warn_once(f"Your access token expires on {when.date()} ({days} days). Generate a new one "
                   "(README.md, steps 5-6) and paste it into .env.")


def token_info(api, env=None):
    """What Facebook says about this token: type, granted permissions, and which accounts they cover.
    System-user tokens can't describe themselves; with FB_APP_ID/FB_APP_SECRET set we ask as the app."""
    try:
        return api.get("debug_token", {"input_token": api.token}).get("data", {})
    except ApiError as e:
        env = env or {}
        if env.get("FB_APP_ID") and env.get("FB_APP_SECRET"):
            saved, api.token = api.token, f"{env['FB_APP_ID']}|{env['FB_APP_SECRET']}"
            try:
                return api.get("debug_token", {"input_token": saved}).get("data", {})
            except ApiError:
                pass
            finally:
                api.token = saved
        return {"_error": str(e)}


def find_ig_account(api, env):
    """Return the Instagram account ID for a graph.facebook.com token, and set api.login_kind."""
    info = token_info(api, env)
    is_system_user = "SYSTEM" in str(info.get("type", "")).upper()

    if env.get("IG_USER_ID"):
        api.login_kind = "unified" if is_system_user else "facebook"
        return env["IG_USER_ID"]

    tried = []   # (method, outcome) for the error message if nothing works
    linked = []

    # 1. Unified login: accounts assigned straight to the token (no Facebook Page needed).
    try:
        linked = api.paged("me/assigned_instagram_accounts", {"fields": "id,username"})
        tried.append(("assigned Instagram accounts", f"{len(linked)} found"))
        if linked:
            api.login_kind = "unified"
    except ApiError as e:
        tried.append(("assigned Instagram accounts", str(e)))

    # 2. Facebook login: accounts linked through a Facebook Page you manage.
    if not linked:
        try:
            pages = api.paged("me/accounts", {"fields": "name,instagram_business_account{id,username}"})
            linked = [pg["instagram_business_account"] for pg in pages if pg.get("instagram_business_account")]
            tried.append(("Facebook Pages", f"{len(pages)} page(s), {len(linked)} with Instagram linked"))
            if linked:
                api.login_kind = "facebook"
        except ApiError as e:
            tried.append(("Facebook Pages", str(e)))

    # 3. The token itself lists the Instagram accounts each permission was granted for.
    if not linked:
        ids = []
        for g in info.get("granular_scopes", []) or []:
            if g.get("scope", "").startswith("instagram"):
                ids += [i for i in g.get("target_ids", []) or [] if i not in ids]
        found = []
        for i in ids:
            try:
                acct = api.get(i, {"fields": "id,username"})
                if acct.get("username"):
                    found.append(acct)
            except ApiError as e:
                tried.append((f"account {i} from token permissions", str(e)))
        tried.append(("accounts named in the token's permissions", f"{len(ids)} id(s), {len(found)} usable"))
        if found:
            linked = found
            api.login_kind = "unified" if is_system_user else "facebook"

    if not linked:
        # Which business portfolio is this token for, and which one owns the app?
        client_biz = app_biz = None
        try:
            client_biz = api.get("me", {"fields": "client_business_id"}).get("client_business_id")
        except ApiError:
            pass
        if env.get("FB_APP_ID") and env.get("FB_APP_SECRET"):
            saved, api.token = api.token, f"{env['FB_APP_ID']}|{env['FB_APP_SECRET']}"
            try:
                app_biz = (api.get(env["FB_APP_ID"], {"fields": "business{id,name}"}).get("business") or {})
            except ApiError:
                app_biz = None
            finally:
                api.token = saved
        tried.append(("token's business portfolio (client_business_id)", client_biz or "not returned"))
        if app_biz:
            tried.append(("business portfolio that owns the app", f"{app_biz.get('name')} ({app_biz.get('id')})"))
    if not linked:
        scopes = info.get("scopes") or []
        lines = ["No Instagram account found for this token.",
                 f"  Token type: {info.get('type') or 'unknown'}"
                 + (f" (Facebook couldn't describe it: {info['_error']})" if "_error" in info else ""),
                 f"  Permissions granted: {', '.join(scopes) if scopes else 'none listed'}"]
        lines += [f"  Tried {m}: {o}" for m, o in tried]
        missing = [x for x in ("instagram_basic", "instagram_manage_insights") if scopes and x not in scopes]
        same_portfolio = bool(client_biz and app_biz and str(client_biz) == str(app_biz.get("id")))
        if same_portfolio:
            lines.append("  -> The app and your Instagram account are in the SAME business portfolio. Facebook Login for "
                         "Business (which Unified login is built on) expects the app's portfolio to be separate from the "
                         "client's. Move the app to a different portfolio, then generate the token again (README.md, "
                         "'Other setup types').")
        elif missing:
            lines.append(f"  -> The token is missing {', '.join(missing)}. Add it under Edit permissions in the "
                         "configuration, then generate a new token.")
        elif any(m == "assigned Instagram accounts" and o == "0 found" for m, o in tried):
            lines.append("  -> This is a Unified login token, but no Instagram account is assigned to it. Check the Unified "
                         "login checklist in README.md ('Other setup types'), or use 'API setup with Instagram login', "
                         "which needs no business portfolio (README.md, steps 3-6).")
        else:
            lines.append("  -> Your Instagram account isn't attached to this token. Generate it again from the "
                         "*Generate token* button next to your Instagram username, and pick your account "
                         "(and business portfolio) if the login asks.")
        raise ApiError("\n".join(lines))
    if len(linked) > 1:
        names = ", ".join(f"@{a.get('username')} (IG_USER_ID={a['id']})" for a in linked)
        _warn_once(f"Several Instagram accounts found: {names}. Using the first; set IG_USER_ID in .env to choose.")
    return linked[0]["id"]


def fetch_profile(api, env):
    fields = "username,name,profile_picture_url,followers_count,follows_count,media_count,biography"
    if not api.is_facebook:
        api.login_kind = "instagram"
        p = api.get("me", {"fields": "user_id,account_type," + fields})
        p["ig_id"] = p.get("user_id") or p.get("id")
    else:
        ig_id = find_ig_account(api, env)
        try:
            p = api.get(ig_id, {"fields": "id," + fields})
        except ApiError as e:
            if env.get("IG_USER_ID"):
                raise ApiError(f"This token can't read the Instagram account ID set in .env (IG_USER_ID={ig_id}): {e}\n"
                               "  -> Check the ID, or remove it with: python3 fetch_insights.py --setup")
            raise
        p["ig_id"] = p["id"]
    print("  token type: " + {"instagram": "Instagram login", "facebook": "Facebook login",
                              "unified": "Unified login"}[api.login_kind])
    return p


def fetch_account_daily(api, uid, full=False):
    cache = {d["date"]: d for d in read_json("account_daily.json", [])}
    today = dt.datetime.now(dt.timezone.utc).date()
    days = [today - dt.timedelta(days=i) for i in range(LOOKBACK_DAYS, 0, -1)]  # excludes today (partial)
    recent_cut = today - dt.timedelta(days=REFETCH_RECENT_DAYS)

    todo = [d for d in days if full or d.isoformat() not in cache or d >= recent_cut]
    print(f"  account metrics: {len(todo)} day(s) to fetch")
    for d in todo:
        since = int(dt.datetime(d.year, d.month, d.day, tzinfo=dt.timezone.utc).timestamp())
        until = since + 86400
        base = {"period": "day", "metric_type": "total_value", "since": since, "until": until}
        row = cache.get(d.isoformat(), {"date": d.isoformat()})

        for item in api.insights(uid, DAILY_METRICS, base):
            row[item["name"]] = total_value(item)

        # Views split by follower vs non-follower (discovery health).
        # Not allowed on graph.facebook.com (Unified / Facebook login), so only ask on Instagram login.
        if api.is_facebook:
            pass
        else:
          try:
            for item in api.insights(uid, ["views"], {**base, "breakdown": "follower_type"}):
                bm = breakdown_map(item)
                row["views_followers"] = bm.get("FOLLOWER")
                row["views_non_followers"] = bm.get("NON_FOLLOWER")
          except ApiError as e:
            _warn_once(f"Views by follower type unavailable: {e}")

        # Follows and unfollows
        try:
            for item in api.insights(uid, ["follows_and_unfollows"], {**base, "breakdown": "follow_type"}):
                bm = breakdown_map(item)
                row["follows"] = bm.get("FOLLOWER")
                row["unfollows"] = bm.get("NON_FOLLOWER")
        except ApiError as e:
            _warn_once(f"Follows/unfollows unavailable: {e}")

        cache[d.isoformat()] = row

    # Net follower change per day (time series, last 30 days)
    try:
        since = int((dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=LOOKBACK_DAYS - 1)).timestamp())
        until = int(dt.datetime.now(dt.timezone.utc).timestamp())
        for item in api.insights(uid, ["follower_count"], {"period": "day", "since": since, "until": until}):
            for v in item.get("values", []):
                day = (dt.datetime.fromisoformat(v["end_time"].replace("+0000", "+00:00")) - dt.timedelta(days=1)).date().isoformat()
                if day in cache:
                    cache[day]["follower_change"] = v.get("value")
    except ApiError as e:
        _warn_once(f"Daily follower change unavailable (needs 100+ followers): {e}")

    rows = sorted(cache.values(), key=lambda r: r["date"])
    write_json("account_daily.json", rows)
    return rows


def _media_metrics_for(m):
    kind = m.get("media_product_type") or "FEED"
    metrics = list(MEDIA_METRICS_COMMON) + MEDIA_METRICS_BY_TYPE.get(kind, [])
    if kind == "STORY":
        metrics = [x for x in metrics if x not in ("likes", "comments", "saved")]
    return metrics


def fetch_media(api, uid, full=False):
    cache = {m["id"]: m for m in read_json("media.json", [])}
    fields = ("id,caption,media_type,media_product_type,permalink,shortcode,timestamp,"
              "like_count,comments_count,thumbnail_url,media_url")
    posts = api.paged(f"{uid}/media", {"fields": fields, "limit": 50}, max_items=500)
    try:
        posts += api.paged(f"{uid}/stories", {"fields": fields, "limit": 50}, max_items=100)
    except ApiError as e:
        _warn_once(f"Stories unavailable: {e}")

    now = dt.datetime.now(dt.timezone.utc)
    refreshed = 0
    for p in posts:
        old = cache.get(p["id"], {})
        merged = {**old, **p}
        ts = dt.datetime.fromisoformat(p["timestamp"].replace("+0000", "+00:00"))
        stale = (now - ts).days < MEDIA_REFRESH_DAYS or "insights" not in old
        if full or stale:
            ins = {}
            for item in api.insights(p["id"], _media_metrics_for(p)):
                ins[item["name"]] = total_value(item)
            merged["insights"] = ins
            merged["insights_at"] = now.isoformat()
            refreshed += 1
            age_h = (now - ts).total_seconds() / 3600
            if p.get("media_product_type") == "REELS" and age_h <= SNAPSHOT_WINDOW_HOURS:
                add_snapshot(p["id"], now, age_h, {k: ins.get(k) for k in SNAPSHOT_METRICS})
        cache[p["id"]] = merged
    print(f"  posts: {len(posts)} found, {refreshed} refreshed")
    media = sorted(cache.values(), key=lambda m: m["timestamp"], reverse=True)
    write_json("media.json", media)
    return media


def fetch_account_window(api, uid):
    """Fetch true deduplicated 7-day and 30-day window totals and official Meta breakdowns."""
    now = dt.datetime.now(dt.timezone.utc)
    today_end = dt.datetime(now.year, now.month, now.day, tzinfo=dt.timezone.utc) + dt.timedelta(days=1)
    out = {
        "fetched_at": now.isoformat(),
        "login_kind": api.login_kind or ("Unified / Facebook login" if api.is_facebook else "Instagram login"),
        "api_host": api.host,
        "windows": {},
        "availability": {},
    }

    for days in (7, 30):
        since = int((today_end - dt.timedelta(days=days)).timestamp())
        until = int(today_end.timestamp())
        base = {"period": "day", "metric_type": "total_value", "since": since, "until": until}
        win = {"days": days, "since": (today_end - dt.timedelta(days=days)).date().isoformat(), "until": today_end.date().isoformat()}

        # True deduplicated window totals (avoids cross-day double-counting of reach/engaged)
        for m in ("reach", "accounts_engaged", "views", "total_interactions", "likes", "comments", "shares", "saves", "replies", "profile_links_taps"):
            try:
                items = api.insights(uid, [m], base)
                win[m] = total_value(items[0]) if items else None
            except ApiError as e:
                win[m] = None
                out["availability"][f"window_{m}"] = str(e)

        # Breakdowns supported with metric_type=total_value
        breakdown_queries = [
            ("views_by_product_type", "views", "media_product_type"),
            ("reach_by_product_type", "reach", "media_product_type"),
            ("reach_by_follow_type", "reach", "follow_type"),
            ("profile_links_by_type", "profile_links_taps", "contact_button_type"),
        ]
        if not api.is_facebook:
            breakdown_queries.append(("views_by_follower_type", "views", "follower_type"))
        else:
            win["views_by_follower_type"] = None
            out["availability"]["views_by_follower_type"] = (
                "Restricted by Meta on Unified/Facebook login (graph.facebook.com). "
                "Requires an Instagram Login token (graph.instagram.com)."
            )

        for key, metric, bdown in breakdown_queries:
            try:
                items = api.insights(uid, [metric], {**base, "breakdown": bdown})
                bm = breakdown_map(items[0]) if items else {}
                win[key] = bm if bm else None
                if not bm:
                    out["availability"].setdefault(key, "Returned empty from Meta API (often requires >=100 followers or activity in range).")
            except ApiError as e:
                win[key] = None
                out["availability"][key] = str(e)

        out["windows"][f"{days}d"] = win

    write_json("account_window.json", out)
    return out


def fetch_demographics(api, uid, followers):
    if followers is not None and followers < 100:
        _warn_once("Audience demographics unlock at 100 followers.")
        return read_json("demographics.json", {})
    demo = {}
    for metric in DEMOGRAPHIC_METRICS:
        demo[metric] = {}
        for b in DEMOGRAPHIC_BREAKDOWNS:
            try:
                for item in api.insights(uid, [metric], {
                        "period": "lifetime", "timeframe": "this_month",
                        "metric_type": "total_value", "breakdown": b}):
                    demo[metric][b] = breakdown_map(item)
            except ApiError as e:
                _warn_once(f"{metric} by {b} unavailable: {e}")
    write_json("demographics.json", demo)
    return demo


def _warn_once(msg):
    if msg not in warnings:
        warnings.append(msg)


# ---------------------------------------------------------------- early-signal snapshots

def parse_ts(s):
    return dt.datetime.fromisoformat(s.replace("+0000", "+00:00"))


_snapshots = None


def add_snapshot(media_id, when, age_h, values):
    """Append one timed reading for a Reel. Saved by save_snapshots()."""
    global _snapshots
    if _snapshots is None:
        _snapshots = read_json("snapshots.json", {})
    rows = _snapshots.setdefault(media_id, [])
    if rows and abs(parse_ts(rows[-1]["t"]).timestamp() - when.timestamp()) < 120:
        return  # already have a reading from the last 2 minutes
    rows.append({"t": when.isoformat(), "age_h": round(age_h, 3),
                 **{k: v for k, v in values.items() if v is not None}})


def save_snapshots():
    if _snapshots is not None:
        write_json("snapshots.json", _snapshots)


def take_snapshots(api, uid):
    """Quick 15-minute job: read Reels younger than 48h and record their running totals."""
    fields = ("id,caption,media_type,media_product_type,permalink,shortcode,timestamp,"
              "like_count,comments_count,thumbnail_url,media_url")
    recent = api.get(f"{uid}/media", {"fields": fields, "limit": 15}).get("data", [])
    now = dt.datetime.now(dt.timezone.utc)
    cache = {m["id"]: m for m in read_json("media.json", [])}
    taken = 0
    for m in recent:
        if m.get("media_product_type") != "REELS":
            continue
        age_h = (now - parse_ts(m["timestamp"])).total_seconds() / 3600
        if age_h > SNAPSHOT_WINDOW_HOURS:
            continue
        vals = {}
        for item in api.insights(m["id"], SNAPSHOT_METRICS):
            vals[item["name"]] = total_value(item)
        add_snapshot(m["id"], now, age_h, vals)
        # keep the post list current too, so a new Reel appears before the daily fetch
        old = cache.get(m["id"], {})
        cache[m["id"]] = {**old, **m, "insights": {**old.get("insights", {}), **{k: v for k, v in vals.items()
                                                                               if v is not None}},
                          "insights_at": now.isoformat()}
        taken += 1
    save_snapshots()
    write_json("media.json", sorted(cache.values(), key=lambda x: x["timestamp"], reverse=True))
    return taken


def save_auth_cache(api, profile):
    write_json("auth_cache.json", {"host": api.host, "login_kind": api.login_kind,
                                   "ig_id": profile["ig_id"], "username": profile.get("username")})


def load_profile_cache():
    return read_json("profile.json", {})


# ---------------------------------------------------------------- user-entered data (written by serve.py)

def load_settings():
    s = dict(DEFAULT_SETTINGS)
    s.update(read_json("settings.json", {}))
    return s


def load_metadata(media=None):
    """metadata.json, plus a one-time import of the old content_log.csv rows."""
    meta = read_json("metadata.json", None)
    if meta is None:
        meta = {}
        log = load_content_log()
        if log and media:
            by_sc = {(m.get("shortcode") or shortcode_of(m.get("permalink", ""))): m["id"] for m in media}
            rename = {"hook_type": "text_hook", "consistency_score": "consistency",
                      "production_minutes": "production_minutes", "cost_usd": "cost_usd",
                      "pillar": "pillar", "notes": "notes", "tools_used": "tools", "prompt_ref": "prompt_ref"}
            for sc, row in log.items():
                if sc in by_sc:
                    meta[by_sc[sc]] = {rename.get(k, k): v for k, v in row.items()}
            if meta:
                write_json("metadata.json", meta)
    return meta


# ---------------------------------------------------------------- outputs

def update_history(profile):
    path = os.path.join(DATA, "history.csv")
    rows = {}
    if os.path.exists(path):
        with open(path) as f:
            for r in csv.DictReader(f):
                rows[r["date"]] = r
    today = dt.date.today().isoformat()
    rows[today] = {"date": today,
                   "followers": profile.get("followers_count", ""),
                   "following": profile.get("follows_count", ""),
                   "posts": profile.get("media_count", "")}
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["date", "followers", "following", "posts"])
        w.writeheader()
        for k in sorted(rows):
            w.writerow(rows[k])
    return [rows[k] for k in sorted(rows)]


def shortcode_of(s):
    s = (s or "").strip()
    m = re.search(r"instagram\.com/(?:p|reel|reels|tv)/([^/?#]+)", s)
    return m.group(1) if m else s


def load_content_log():
    if not os.path.exists(CONTENT_LOG):
        return {}
    out = {}
    with open(CONTENT_LOG, newline="") as f:
        for r in csv.DictReader(f):
            key = shortcode_of(r.get("post_link_or_shortcode", ""))
            if key:
                out[key] = {k: v for k, v in r.items() if k != "post_link_or_shortcode" and v not in (None, "")}
    return out


def assemble_data(profile, daily, history, media, demographics, demo=False):
    """Everything the dashboard needs, as one dict (also served live by serve.py)."""
    metadata = load_metadata(media)
    flat = []
    for m in media:
        ins = m.get("insights", {})
        sc = m.get("shortcode") or shortcode_of(m.get("permalink", ""))
        row = {
            "id": m["id"], "shortcode": sc, "permalink": m.get("permalink"),
            "timestamp": m.get("timestamp"), "media_type": m.get("media_type"),
            "product_type": m.get("media_product_type"),
            "caption": (m.get("caption") or "")[:280],
            "thumbnail": m.get("thumbnail_url") or (m.get("media_url") if m.get("media_type") == "IMAGE" else None),
            **{k: ins.get(k) for k in set(sum(MEDIA_METRICS_BY_TYPE.values(), MEDIA_METRICS_COMMON))},
        }
        if row["likes"] is None:
            row["likes"] = m.get("like_count")
        if row["comments"] is None:
            row["comments"] = m.get("comments_count")
        row["insights_at"] = m.get("insights_at")
        flat.append(row)

    ids = {r["id"] for r in flat}
    snaps = {k: v for k, v in read_json("snapshots.json", {}).items() if k in ids}
    account_window = read_json("account_window.json", {})
    return {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "demo": demo,
        "profile": {k: profile.get(k) for k in ("username", "name", "biography", "website", "followers_count", "follows_count", "media_count", "profile_picture_url")},
        "account_window": account_window,
        "account_daily": daily,
        "history": history,
        "media": flat,
        "demographics": demographics,
        "snapshots": snaps,
        "metadata": metadata,
        "experiments": read_json("experiments.json", []),
        "settings": load_settings(),
        "warnings": warnings,
    }


def build_outputs(profile, daily, history, media, demographics, demo=False):
    data = assemble_data(profile, daily, history, media, demographics, demo)
    write_json("profile.json", profile)
    write_json("demographics.json", demographics)
    with open(os.path.join(DATA, "dashboard_data.js"), "w") as f:
        f.write("window.IG_DATA = ")
        json.dump(data, f)
        f.write(";\n")

    cols = ["timestamp", "product_type", "media_type", "permalink", "views", "reach", "likes", "comments",
            "shares", "saved", "reposts", "total_interactions", "follows", "profile_visits",
            "ig_reels_avg_watch_time", "reels_skip_rate", "caption"]
    meta_cols = sorted({k for v in data["metadata"].values() for k in v})
    with open(os.path.join(DATA, "media.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols + meta_cols, extrasaction="ignore")
        w.writeheader()
        for r in data["media"]:
            w.writerow({**r, **data["metadata"].get(r["id"], {})})
    return data


def read_history():
    path = os.path.join(DATA, "history.csv")
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return list(csv.DictReader(f))


def rebuild_from_cache():
    """Rebuild dashboard_data.js from saved files, without calling Instagram."""
    return build_outputs(load_profile_cache(), read_json("account_daily.json", []), read_history(),
                         read_json("media.json", []), read_json("demographics.json", {}),
                         demo=os.path.abspath(DATA) == os.path.abspath(DEMO_DATA))


# ---------------------------------------------------------------- demo data

def make_demo():
    """Realistic-looking fake data (streetwear persona) covering every dashboard feature."""
    rnd = random.Random(7)
    now = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0)
    today = now.date()
    daily, followers = [], 1800
    for i in range(60, 0, -1):
        d = today - dt.timedelta(days=i)
        growth = 1 + (60 - i) / 40
        views = int(rnd.uniform(4000, 9000) * growth)
        f_gain = int(rnd.uniform(5, 30) * growth)
        unf = int(rnd.uniform(0, 6))
        followers += f_gain - unf
        inter = int(views * rnd.uniform(0.03, 0.07))
        daily.append({"date": d.isoformat(), "views": views, "reach": int(views * 0.62),
                      "accounts_engaged": int(inter * 0.7), "total_interactions": inter,
                      "likes": int(inter * .65), "comments": int(inter * .06), "shares": int(inter * .14),
                      "saves": int(inter * .15), "replies": int(inter * .02),
                      "profile_links_taps": rnd.randint(0, 20),
                      "follows": f_gain, "unfollows": unf, "follower_change": f_gain - unf})
    history = [{"date": (today - dt.timedelta(days=i)).isoformat(),
                "followers": followers - i * 15, "following": 40, "posts": 40 - i // 2} for i in range(30, -1, -1)]

    settings = dict(DEFAULT_SETTINGS)
    hooks = settings["hook_categories"]
    hook_effect = {h: e for h, e in zip(hooks, [1.25, 1.35, 0.85, 1.15, 1.0, 1.1, 0.9])}
    pillars, ctas = settings["pillars"], settings["ctas"]
    audios = ["Trending: drill beat", "Trending: jersey club", "Original voiceover", "Original: city ambience"]
    # Pacific posting hours (converted to UTC below); windows 12-15 and 18-21 get a small boost
    pt_offset = dt.timedelta(hours=-8)
    media, metadata, snapshots = [], {}, {}
    hook_test = {"A": "Outfit transition", "B": "Text on screen"}
    for i in range(40):
        local_day = today - dt.timedelta(days=i * 1.5 // 1 + (1 if i else 0))
        hour = rnd.choice([8, 10, 12, 13, 14, 16, 18, 19, 20, 22])
        if i == 0:                      # one Reel posted ~3 hours ago, still in its early window
            ts = now - dt.timedelta(hours=3, minutes=10)
        elif i == 1:                    # one Reel ~30 hours ago
            ts = now - dt.timedelta(hours=30)
        else:
            ts = dt.datetime.combine(local_day, dt.time(hour), dt.timezone.utc) - pt_offset
        local = ts + pt_offset
        in_window = local.weekday() < 5 and (12 <= local.hour < 15 or 18 <= local.hour < 21)
        kind = "FEED" if i % 4 == 3 else "REELS"
        mid = f"demo{i}"
        variant = None
        if kind == "REELS" and 2 <= i < 26 and i % 2 == 0:
            variant = "A" if (i // 2) % 2 else "B"
            hook = hook_test[variant]
        else:
            hook = rnd.choice(hooks)
        length = rnd.choice([7, 9, 12, 15, 18, 22])
        quality = rnd.lognormvariate(0, 0.35) * hook_effect[hook] * (1.25 if in_window else 1.0)
        reach = int(rnd.lognormvariate(8.2 if kind == "REELS" else 7.3, 0.5) * quality)
        views = int(reach * rnd.uniform(1.3, 1.8))
        shares = int(reach * rnd.uniform(0.004, 0.012) * quality)
        saved = int(reach * rnd.uniform(0.005, 0.014) * quality)
        likes = int(reach * rnd.uniform(0.03, 0.06))
        ins = {"views": views, "reach": reach, "likes": likes, "comments": int(likes * .08),
               "shares": shares, "saved": saved, "reposts": int(shares * .2)}
        ins["total_interactions"] = likes + ins["comments"] + shares + saved
        if kind == "REELS":
            completion = min(0.98, rnd.uniform(0.45, 0.8) * min(quality, 1.3))
            ins["ig_reels_avg_watch_time"] = int(length * completion * 1000)
            ins["ig_reels_video_view_total_time"] = ins["ig_reels_avg_watch_time"] * views
            ins["reels_skip_rate"] = round(max(8, min(70, rnd.uniform(25, 50) / hook_effect[hook])), 1)
        age_h = (now - ts).total_seconds() / 3600
        media.append({"id": mid, "shortcode": f"DEMO{i}", "permalink": "https://www.instagram.com/",
                      "timestamp": ts.strftime("%Y-%m-%dT%H:%M:%S+0000"),
                      "media_type": "VIDEO" if kind == "REELS" else rnd.choice(["IMAGE", "CAROUSEL_ALBUM"]),
                      "media_product_type": kind, "caption": f"Demo post {i + 1}: {hook.lower()}",
                      "insights": ins, "insights_at": now.isoformat()})
        md = {"pillar": rnd.choice(pillars), "cta": rnd.choice(ctas), "audio": rnd.choice(audios),
              "consistency": str(rnd.randint(3, 5))}
        if kind == "REELS":
            md.update({"length_s": str(length), "hook_category": hook,
                       "hook_desc": f"{hook} in the first second", "text_hook": rnd.choice(
                           ["new drop friday", "3 ways to wear it", "fit check", "rate this fit 1-10", ""])})
        if variant:
            md.update({"experiment": "exp_hook1", "variant": variant})
        elif kind == "REELS" and 26 <= i < 38:
            md.update({"experiment": "exp_time1", "variant": "In window" if in_window else "Outside window"})
        if i % 7 == 3:
            md = {k: v for k, v in md.items() if k in ("pillar",)}   # some posts with missing metadata
        metadata[mid] = md
        # 15-minute snapshots for the first 48 hours (only Reels with i < 30 have them: older ones "no early data")
        if kind == "REELS" and i < 30:
            rows, t = [], 0.25
            final_c = ins.get("ig_reels_avg_watch_time", 0)
            while t <= min(age_h, SNAPSHOT_WINDOW_HOURS):
                f = 1 - pow(2.718, -t / rnd.uniform(5, 9))           # saturating growth curve
                early_boost = min(1.0, 0.85 + 0.15 * (4 / max(t, 0.5)))
                rows.append({"t": (ts + dt.timedelta(hours=t)).isoformat(), "age_h": round(t, 3),
                             "views": int(views * f), "reach": int(reach * f), "likes": int(likes * f),
                             "comments": int(ins["comments"] * f), "shares": int(shares * f),
                             "saved": int(saved * f),
                             "ig_reels_avg_watch_time": int(final_c * min(1.25, early_boost * 1.08)),
                             "reels_skip_rate": ins["reels_skip_rate"]})
                t += 0.25 if t < 12 else 1.0
            if rows:
                snapshots[mid] = rows
    experiments = [
        {"id": "exp_hook1", "name": "Outfit transition vs text-on-screen hook", "template": "hook",
         "status": "running", "variable": "Visual hook (first 3 s)",
         "hypothesis": "An outfit transition in the first second lowers skip rate vs an on-screen text hook.",
         "constant": "Same outfit set, same audio, posted in the evening window",
         "variants": ["A", "B"], "variant_labels": {"A": "Outfit transition", "B": "Text on screen"},
         "primary": "skip_rate", "secondary": ["completion", "shares_rate", "early_completion"],
         "min_per_variant": 3, "custom_fields": [], "created": (now - dt.timedelta(days=20)).isoformat()},
        {"id": "exp_time1", "name": "Target windows vs other times", "template": "timing",
         "status": "running", "variable": "Posting time",
         "hypothesis": "Reels posted 12-3 PM or 6-9 PM on weekdays get a higher shares rate.",
         "constant": "Similar hooks and lengths", "variants": ["In window", "Outside window"],
         "variant_labels": {}, "primary": "shares_rate", "secondary": ["early_shares_vel", "early_views_vel"],
         "min_per_variant": 3,
         "custom_fields": [{"key": "lighting", "label": "Lighting", "type": "choice",
                            "options": ["Daylight", "Studio", "Night"]}],
         "created": (now - dt.timedelta(days=30)).isoformat()},
    ]
    demo_profile = {"username": "demo_streetwear", "name": "Demo Persona", "followers_count": followers,
                    "follows_count": 40, "media_count": 40}
    demographics = {"follower_demographics": {
        "age": {"13-17": 90, "18-24": 820, "25-34": 610, "35-44": 140},
        "gender": {"F": 640, "M": 980, "U": 40},
        "country": {"US": 900, "GB": 210, "CA": 160, "JP": 120, "FR": 90, "DE": 70},
        "city": {"Los Angeles, California": 220, "New York, New York": 190, "London, England": 110}}}
    return demo_profile, daily, history, media, demographics, metadata, experiments, snapshots


# ---------------------------------------------------------------- setup

def setup_env():
    """Ask for the token and app details in the terminal and save them to .env.
    Secrets aren't shown while you paste. Press Enter to keep a value that's already saved."""
    import getpass
    env = load_env() if os.path.exists(ENV_PATH) else {}
    def mask(v):
        return f"{v[:4]}... ({len(v)} chars)" if v else "not set"
    print("Saving settings to .env. Press Enter on any question to keep the current value, or type - to clear it.\n")
    fields = [
        ("IG_ACCESS_TOKEN", "Access token (paste it; it won't be shown)", True),
        ("FB_APP_ID", "App ID (App settings -> Basic)", False),
        ("FB_APP_SECRET", "App secret (App settings -> Basic; it won't be shown)", True),
        ("IG_USER_ID", "Instagram account ID (optional; only if the script can't find your account)", False),
    ]
    for key, label, secret in fields:
        current = env.get(key, "")
        if current.startswith("paste"):
            current = ""
        prompt = f"{label}\n  current: {mask(current) if secret else (current or 'not set')}\n  new: "
        value = (getpass.getpass(prompt) if secret else input(prompt)).strip().strip('"').strip("'")
        if value == "-":
            save_env_value(key, "")
            print("  cleared\n")
            continue
        if value:
            if any(c.isspace() for c in value):
                print("  That value contains spaces, so it was not saved. Run --setup again and paste just the value.")
                continue
            save_env_value(key, value)
            print(f"  saved: {mask(value) if secret else value}\n")
        else:
            print("  kept\n")
    print("Done. Now run:  python3 fetch_insights.py")


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--demo", action="store_true", help="write demo data instead of calling Instagram")
    ap.add_argument("--full", action="store_true", help="re-fetch all days and posts")
    ap.add_argument("--setup", action="store_true", help="save your token and app details to .env (no editor needed)")
    ap.add_argument("--snapshot", action="store_true", help="quick reading of Reels under 48h old (every 15 min)")
    args = ap.parse_args()
    global DATA
    if args.demo:
        DATA = DEMO_DATA
    os.makedirs(DATA, exist_ok=True)

    if args.setup:
        setup_env()
        return

    if args.demo:
        profile, daily, history, media, demographics, metadata, experiments, snaps = make_demo()
        write_json("metadata.json", metadata)
        write_json("experiments.json", experiments)
        write_json("snapshots.json", snaps)
        write_json("media.json", media)
        write_json("account_daily.json", daily)
        with open(os.path.join(DATA, "history.csv"), "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=["date", "followers", "following", "posts"])
            w.writeheader()
            w.writerows(history)
        build_outputs(profile, daily, history, media, demographics, demo=True)
        write_status(True, "Demo data written")
        print("Demo data written to data_demo/. Preview it with:  python3 serve.py --demo")
        return

    env = load_env()
    token = env.get("IG_ACCESS_TOKEN", "")

    def fail(msg):
        """Print the error and record it so the dashboard can show it too."""
        if token:
            msg = msg.replace(token, "***")
        write_status(False, msg)
        sys.exit(msg)

    if not token or token.startswith("paste"):
        fail("No access token found in .env. Paste your token after IG_ACCESS_TOKEN= (see README.md, step 6).")
    if any(c.isspace() for c in token) or token.startswith(("<", "[")):
        fail("The token in .env looks malformed (it contains spaces or brackets). Paste just the token, "
             "on one line, right after IG_ACCESS_TOKEN= with nothing around it.")
    api = Api(token, env.get("IG_API_VERSION", "v26.0"))

    if args.snapshot:
        run_snapshot(api, env, token)
        return

    started = time.time()
    print("Fetching Instagram data...")
    try:
        detect_host(api)
        profile = fetch_profile(api, env)
        maybe_refresh_token(api, env)
        save_auth_cache(api, profile)
        print(f"  @{profile.get('username')}: {profile.get('followers_count')} followers")
        uid = profile["ig_id"]
        daily = fetch_account_daily(api, uid, args.full)
        fetch_account_window(api, uid)
        media = fetch_media(api, uid, args.full)
        save_snapshots()
        demographics = fetch_demographics(api, uid, profile.get("followers_count"))
        history = update_history(profile)
        build_outputs(profile, daily, history, media, demographics)
    except ApiError as e:
        msg = str(e)
        if "code 190" in msg and "No Instagram account found" not in msg:
            msg += "\nYour token is invalid or expired. Generate a new one (README.md, steps 5-6) and update .env."
        fail(f"Instagram API error: {msg}")
    except Exception as e:  # unexpected bug: record it, then show the full traceback
        write_status(False, f"Unexpected error: {type(e).__name__}: {e}".replace(token, "***"))
        raise

    write_status(True, f"Fetched @{profile.get('username')} in {time.time() - started:.0f}s")
    print(f"Done in {time.time() - started:.0f}s ({api.calls} API calls). Open dashboard.html.")
    for w in warnings:
        print("  note:", w)


def run_snapshot(api, env, token):
    """The 15-minute job. Reuses the saved login details, so it costs ~1 call per young Reel."""
    cache = read_json("auth_cache.json", {})
    try:
        if cache.get("host") and cache.get("ig_id"):
            api.host, api.login_kind = cache["host"], cache.get("login_kind")
            uid = cache["ig_id"]
        else:
            detect_host(api)
            profile = fetch_profile(api, env)
            save_auth_cache(api, profile)
            uid = profile["ig_id"]
        n = take_snapshots(api, uid)
        rebuild_from_cache()
        write_json("snapshot_status.json", {"ok": True, "time": dt.datetime.now(dt.timezone.utc).isoformat(),
                                            "reels": n})
        print(f"Snapshot taken for {n} Reel(s) under {SNAPSHOT_WINDOW_HOURS}h old.")
    except ApiError as e:
        msg = str(e).replace(token, "***")
        write_json("snapshot_status.json", {"ok": False, "time": dt.datetime.now(dt.timezone.utc).isoformat(),
                                            "message": msg})
        if os.path.exists(os.path.join(DATA, "auth_cache.json")) and "code 190" not in msg:
            os.remove(os.path.join(DATA, "auth_cache.json"))   # re-detect login next time
        sys.exit(f"Snapshot failed: {msg}")


def write_status(ok, message):
    os.makedirs(DATA, exist_ok=True)
    status = {"ok": ok, "message": message, "time": dt.datetime.now(dt.timezone.utc).isoformat()}
    with open(os.path.join(DATA, "fetch_status.js"), "w") as f:
        f.write("window.IG_STATUS = ")
        json.dump(status, f)
        f.write(";\n")


if __name__ == "__main__":
    main()
