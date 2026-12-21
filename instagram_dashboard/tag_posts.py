#!/usr/bin/env python3
"""AI-assisted Post Content Tagging Pipeline for instagram_dashboard.

Reads published posts from instagram_dashboard/data/media.json, matches them to
production packs in content-marketing-workspace/ig_post_scripts/, and populates
structured general + specific content/style tags in metadata.json.

Incremental by default:
  - Only tags posts/fields that are currently missing values in metadata.json.
  - Existing tag values are preserved unless --recalculate is passed.

Two execution modes:
  1. Autonomous Gemini REST mode (when GEMINI_API_KEY is set in env or .env):
       python3 instagram_dashboard/tag_posts.py
       python3 instagram_dashboard/tag_posts.py --recalculate

  2. Agent-assisted mode (no API key or network required; used by Analytics Agent):
       python3 instagram_dashboard/tag_posts.py --plan
       python3 instagram_dashboard/tag_posts.py --apply tags.json
       python3 instagram_dashboard/tag_posts.py --apply tags.json --recalculate
"""

import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import sys
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
SCRIPTS_DIR = os.path.join(REPO_ROOT, "content-marketing-workspace", "ig_post_scripts")
RESEARCH_DB = os.path.join(REPO_ROOT, "content-marketing-workspace", "research.db")

sys.path.insert(0, HERE)
import fetch_insights as fi  # noqa: E402


# ---------------------------------------------------------------------------
# Controlled Tag Taxonomy (General Enum Buckets + Specific Entity Fields)
# ---------------------------------------------------------------------------

TAG_TAXONOMY = {
    # --- Topic / Subject Tags (consumed by Topic Selector Agent) ---
    "pillar": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "Hidden Brand Lore",
            "Buy This, Not That",
            "Fit Formulas",
            "Trend Radar",
        ],
    },
    "subject_archetype": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "NBA/WNBA Star",
            "Musician / Cultural Icon",
            "Designer / Founder",
            "Garment-Led (No Celeb)",
            "Mixed / Community",
        ],
    },
    "featured_person": {
        "scope": "topic",
        "type": "list",
        "description": "Specific named people wearing or central to the fashion (e.g., ['LeBron James', 'Jayson Tatum']).",
    },
    "clothing_type": {
        "scope": "topic",
        "type": "enum_list",
        "values": [
            "Outerwear",
            "Footwear",
            "Denim / Trousers",
            "Knitwear / Fleece",
            "Shorts / Mesh",
            "Full Fit / Silhouette",
            "Accessories",
        ],
    },
    "specific_garments": {
        "scope": "topic",
        "type": "list",
        "description": "Specific named garment items/silhouettes (e.g., ['Unlined Japanese Kimono Overshirt', '320gsm Heavyweight Mesh Shorts']).",
    },
    "brand_tier": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "Indie / Athlete-Owned",
            "Heritage / Archival",
            "Luxury House",
            "Performance / Mass",
            "Fast Fashion (Critique)",
            "Mixed Comparison",
        ],
    },
    "featured_brands": {
        "scope": "topic",
        "type": "list",
        "description": "Specific brands highlighted in the post (e.g., ['Ryoko Rain', 'Honor The Gift', 'Bode']).",
    },
    "event_type": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "NBA/WNBA Tunnel",
            "Runway / Fashion Week",
            "Showcase / Pop-Up",
            "Streetwear Drop",
            "Cultural Moment",
            "None / Evergreen",
        ],
    },
    "specific_events": {
        "scope": "topic",
        "type": "list",
        "description": "Specific named events mentioned (e.g., ['NBA Tunnel Walk', 'CourtSide Melbourne']).",
    },
    "geographic_origin": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "Japan",
            "US / Americana",
            "Europe",
            "Australia / APAC",
            "Global / Mixed",
        ],
    },
    "event_location": {
        "scope": "topic",
        "type": "list",
        "description": "Specific cities/regions tied to the brand or event (e.g., ['Orange County, CA', 'Melbourne, Australia']).",
    },
    "price_accessibility": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "Accessible (<$150)",
            "Mid-Tier ($150-$400)",
            "Luxury ($400+)",
            "Multi-Tier Comparison",
        ],
    },
    "cultural_angle": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "Anti-Hype Critique",
            "Indie Spotlight",
            "Vs. / Comparison",
            "Fit Formula",
            "Origin Lore",
        ],
    },
    "pre_post_hype": {
        "scope": "topic",
        "type": "enum",
        "values": [
            "Breaking News (<48h)",
            "Rising Niche",
            "Peak Mainstream",
            "Evergreen / Archival",
        ],
    },
    "pre_post_hype_context": {
        "scope": "internal",
        "type": "string",
        "description": "1-sentence summary of the pre-post buzz/hype surrounding the clothing or brand before posting.",
    },

    # --- Creative & Execution Tags (consumed by Creative-Design-Copywriter Agent) ---
    "tone": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Analytical / Insider",
            "Contrarian / Hot Take",
            "Respectful / Archival",
            "Playful / Deadpan",
        ],
    },
    "hook_category": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Contrarian Claim",
            "Status Challenge",
            "Visual Prop Toss / Reveal",
            "Macro Textile Zoom",
            "Curiosity Gap",
            "Toothpick Shift + Bold Take",
            "Text-on-Screen Hook",
        ],
    },
    "text_hook": {
        "scope": "style",
        "type": "string",
        "description": "Exact opening on-screen text or cover headline hook.",
    },
    "visual_style": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Studio Talking Head",
            "Studio + B-Roll Cutaways",
            "Macro Detail Heavy",
            "Split-Screen / Graphic Overlay",
            "Editorial Flat-Lay / Slides",
            "Interactive Story Frame",
        ],
    },
    "audio_style": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Boom-Bap / Hip-Hop Beat",
            "Ambient / Room Tone",
            "Deadpan Voiceover Only",
            "Trending Audio",
            "Silent / Visual Only",
        ],
    },
    "specific_music": {
        "scope": "style",
        "type": "string",
        "description": "Specific music track, BPM, or audio description from the production pack (or 'None' for static carousels).",
    },
    "ace_prop_interaction": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Standard Anchor Fit",
            "Wearing Featured Piece",
            "Holding / Tossing Prop",
            "Off-Camera / Slide Only",
        ],
    },
    "value_mechanic": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Brand Directory",
            "Buy This Not That",
            "Exact Sizing / GSM Specs",
            "Debate Prompt",
            "Origin Story",
        ],
    },
    "cta_type": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Save Blueprint",
            "Comment Keyword",
            "Debate Question",
            "Cross-Format Push (Reel->Carousel)",
            "Poll / Question Sticker",
            "None",
        ],
    },
    "caption_style": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Hashtags Only",
            "Short Hook (1-3 lines)",
            "Long-Form Mini-Essay",
            "None (Story)",
        ],
    },
    "pacing_wpm_bucket": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Deliberate (<165 wpm)",
            "Mid (165-205 wpm)",
            "Fast (>205 wpm)",
            "N/A (Non-Spoken)",
        ],
    },
    "has_companion_drop": {
        "scope": "style",
        "type": "enum",
        "values": [
            "Yes (Multi-Format Drop)",
            "Single Format Only",
        ],
    },
}

MANAGED_TAG_KEYS = list(TAG_TAXONOMY.keys())


# ---------------------------------------------------------------------------
# Helpers: IO, Production Pack Matching & Deterministic Pre-Computation
# ---------------------------------------------------------------------------

def load_env_value(key):
    val = os.environ.get(key)
    if val:
        return val.strip()
    env_path = os.path.join(HERE, ".env")
    if os.path.exists(env_path):
        with open(env_path) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() == key:
                    return v.strip().strip('"').strip("'")
    return None


def read_json(path, default):
    if not os.path.exists(path):
        return default
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return default


def write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


def parse_timestamp(ts_str):
    if not ts_str:
        return None
    try:
        cleaned = ts_str.replace("+0000", "+00:00").replace("Z", "+00:00")
        return dt.datetime.fromisoformat(cleaned)
    except ValueError:
        return None


def tokenize(text):
    return set(re.findall(r"[a-z0-9]{3,}", (text or "").lower()))


def list_production_packs():
    packs = []
    if not os.path.isdir(SCRIPTS_DIR):
        return packs
    for name in sorted(os.listdir(SCRIPTS_DIR)):
        if not name.endswith(".md"):
            continue
        abs_path = os.path.join(SCRIPTS_DIR, name)
        rel_path = os.path.relpath(abs_path, REPO_ROOT)
        try:
            with open(abs_path) as f:
                content = f.read()
        except OSError:
            continue
        packs.append({
            "filename": name,
            "abs_path": abs_path,
            "rel_path": rel_path,
            "content": content,
            "tokens": tokenize(name + " " + content),
            "hashtags": set(re.findall(r"#[a-z0-9_]+", content.lower())),
        })
    return packs


def match_pack_for_post(post, existing_meta, packs, matched_by_id, all_media):
    """Match a published Instagram post to a production pack in ig_post_scripts/."""
    # 1. Explicit prompt_ref already recorded
    existing_ref = (existing_meta or {}).get("prompt_ref")
    if existing_ref:
        candidate = os.path.join(REPO_ROOT, existing_ref) if not os.path.isabs(existing_ref) else existing_ref
        for p in packs:
            if os.path.abspath(p["abs_path"]) == os.path.abspath(candidate):
                return p, "existing_prompt_ref"

    # 2. Match by hashtag & caption token overlap
    caption = (post.get("caption") or "").strip()
    if caption and packs:
        cap_tags = set(re.findall(r"#[a-z0-9_]+", caption.lower()))
        cap_tokens = tokenize(caption)
        best, best_score = None, 0.0
        for p in packs:
            tag_overlap = len(cap_tags & p["hashtags"])
            tok_overlap = len(cap_tokens & p["tokens"])
            score = tag_overlap * 5.0 + tok_overlap * 0.5
            if score > best_score:
                best, best_score = p, score
        if best and best_score >= 4.0:
            return best, f"caption_match(score={best_score:.1f})"

    # 3. For captionless Stories (or sibling posts), match to a companion post within 48h
    ts = parse_timestamp(post.get("timestamp"))
    if ts and matched_by_id:
        closest_pack, closest_hours = None, 999.0
        for other in all_media:
            oid = str(other.get("id", ""))
            if oid == str(post.get("id", "")) or oid not in matched_by_id:
                continue
            ots = parse_timestamp(other.get("timestamp"))
            if not ots:
                continue
            diff_h = abs((ts - ots).total_seconds()) / 3600.0
            if diff_h <= 48.0 and diff_h < closest_hours:
                closest_pack = matched_by_id[oid]
                closest_hours = diff_h
        if closest_pack:
            return closest_pack, f"companion_window({closest_hours:.1f}h)"

    # 4. If only one pack exists in ig_post_scripts/ and post is a Story with no caption
    if len(packs) == 1 and not caption:
        return packs[0], "single_pack_fallback"

    return None, "unmatched"


def infer_caption_style(post):
    ptype = (post.get("media_product_type") or post.get("media_type") or "").upper()
    caption = (post.get("caption") or "").strip()
    if ptype == "STORY" and not caption:
        return "None (Story)"
    if not caption:
        return "Hashtags Only"
    non_tag = re.sub(r"#[A-Za-z0-9_]+", "", caption).strip()
    if not non_tag:
        return "Hashtags Only"
    lines = [ln.strip() for ln in non_tag.splitlines() if ln.strip()]
    if len(non_tag) <= 220 and len(lines) <= 3:
        return "Short Hook (1-3 lines)"
    return "Long-Form Mini-Essay"


def infer_has_companion_drop(post, matched_pack, matched_by_id):
    if not matched_pack:
        return "Single Format Only"
    same_pack_count = sum(1 for p in matched_by_id.values() if p["rel_path"] == matched_pack["rel_path"])
    return "Yes (Multi-Format Drop)" if same_pack_count >= 2 else "Single Format Only"


def infer_pacing_wpm_bucket(post, existing_meta, matched_pack):
    ptype = (post.get("media_product_type") or post.get("media_type") or "").upper()
    if ptype in ("FEED", "CAROUSEL_ALBUM", "IMAGE"):
        return "N/A (Non-Spoken)"
    if ptype == "STORY":
        return "N/A (Non-Spoken)"
    if not matched_pack:
        return None
    content = matched_pack["content"]
    # Try parsing explicit "175 spoken words" or "3.6 words/second" from script header
    m_wps = re.search(r"(\d+(?:\.\d+)?)\s*words\s*/\s*second", content, re.I)
    if m_wps:
        wpm = float(m_wps.group(1)) * 60.0
    else:
        m_words = re.search(r"(\d+)\s*spoken\s*words", content, re.I)
        length_s = None
        if existing_meta and existing_meta.get("length_s"):
            try:
                length_s = float(existing_meta["length_s"])
            except (TypeError, ValueError):
                length_s = None
        if not length_s:
            m_dur = re.search(r"Target\s*(?:Duration|Runtime).*?(?:0:)?(\d{2,3})", content, re.I)
            if m_dur:
                length_s = float(m_dur.group(1))
        if m_words and length_s and length_s > 0:
            wpm = (float(m_words.group(1)) / length_s) * 60.0
        else:
            return None
    if wpm < 165:
        return "Deliberate (<165 wpm)"
    if wpm <= 205:
        return "Mid (165-205 wpm)"
    return "Fast (>205 wpm)"


def query_research_db_hype(pack_content):
    """Return lightweight mention counts from research.db for pre-post hype grounding."""
    if not os.path.exists(RESEARCH_DB) or not pack_content:
        return []
    # Extract bolded or headline terms (capitalized phrases) as candidate lookup terms
    candidates = re.findall(r"\*\*([A-Z][A-Za-z0-9'&\-\s]{2,28})\*\*", pack_content)
    seen, terms = set(), []
    for c in candidates:
        c = c.strip()
        if c.lower() not in seen and len(c.split()) <= 3:
            seen.add(c.lower())
            terms.append(c)
        if len(terms) >= 8:
            break
    if not terms:
        return []

    hints = []
    try:
        conn = sqlite3.connect(RESEARCH_DB)
        cur = conn.cursor()
        for term in terms:
            cur.execute(
                "SELECT COUNT(*), MIN(created_at), MAX(created_at) FROM items WHERE title LIKE ? OR content LIKE ?",
                (f"%{term}%", f"%{term}%"),
            )
            row = cur.fetchone()
            if row and row[0] > 0:
                hints.append({"term": term, "db_mentions": row[0], "earliest": row[1], "latest": row[2]})
        conn.close()
    except sqlite3.Error:
        return []
    return hints


def is_missing_value(val):
    if val is None:
        return True
    if isinstance(val, str) and not val.strip():
        return True
    if isinstance(val, list) and len(val) == 0:
        return True
    return False


def missing_fields_for_post(existing_meta, recalculate=False):
    if recalculate:
        return list(MANAGED_TAG_KEYS)
    meta = existing_meta or {}
    return [k for k in MANAGED_TAG_KEYS if is_missing_value(meta.get(k))]


# ---------------------------------------------------------------------------
# Validation & Merging
# ---------------------------------------------------------------------------

def normalize_tag_value(key, val):
    spec = TAG_TAXONOMY.get(key)
    if not spec or is_missing_value(val):
        return None
    t = spec["type"]
    if t == "enum":
        s = str(val).strip()
        # Case-insensitive exact match against allowed enum values
        for allowed in spec["values"]:
            if s.lower() == allowed.lower():
                return allowed
        return s  # Keep value if slightly varied, caller gets warning
    if t == "enum_list":
        items = val if isinstance(val, list) else [x.strip() for x in str(val).split(",") if x.strip()]
        out = []
        for it in items:
            s = str(it).strip()
            matched = next((a for a in spec["values"] if a.lower() == s.lower()), s)
            if matched and matched not in out:
                out.append(matched)
        return out or None
    if t == "list":
        items = val if isinstance(val, list) else [x.strip() for x in str(val).split(",") if x.strip()]
        out = []
        for it in items:
            s = str(it).strip()
            if s and s not in out:
                out.append(s)
        return out or None
    return str(val).strip()


def merge_tags(metadata, incoming_by_id, deterministic_by_id, recalculate=False):
    """Merge tags into metadata.json. Only fills missing keys unless recalculate=True."""
    updated_posts = []
    warnings = []

    for pid, raw_tags in incoming_by_id.items():
        pid = str(pid)
        row = dict(metadata.get(pid, {}) or {})
        det = deterministic_by_id.get(pid, {})
        combined = dict(det)
        if isinstance(raw_tags, dict):
            combined.update(raw_tags)

        changed_keys = []
        for k, raw_val in combined.items():
            if k in MANAGED_TAG_KEYS:
                if not recalculate and not is_missing_value(row.get(k)):
                    continue
                norm = normalize_tag_value(k, raw_val)
                if norm is None:
                    continue
                spec = TAG_TAXONOMY[k]
                if spec["type"] == "enum" and norm not in spec["values"]:
                    warnings.append(f"post {pid}: '{k}'='{norm}' not in enum {spec['values']}")
                row[k] = norm
                changed_keys.append(k)
            elif k in ("prompt_ref", "length_s"):
                if (recalculate or is_missing_value(row.get(k))) and not is_missing_value(raw_val):
                    row[k] = str(raw_val).strip()
                    changed_keys.append(k)

        if changed_keys:
            row["tagged_at"] = dt.datetime.now(dt.timezone.utc).isoformat()
            metadata[pid] = row
            updated_posts.append({"id": pid, "fields_written": sorted(changed_keys)})

    return updated_posts, warnings


# ---------------------------------------------------------------------------
# Optional Direct Gemini REST Call (pure stdlib urllib)
# ---------------------------------------------------------------------------

def build_llm_prompt(pending_items):
    schema_lines = []
    for k, spec in TAG_TAXONOMY.items():
        if "values" in spec:
            schema_lines.append(f'  - "{k}" ({spec["type"]}): MUST pick from {spec["values"]}')
        else:
            schema_lines.append(f'  - "{k}" ({spec["type"]}): {spec.get("description", "")}')

    return (
        "You are the Instagram Analytics Tagging Engine for @doctoraceboogie.\n"
        "For each pending Instagram post below, read its live metadata (media_product_type, caption, timestamp) "
        "AND its matched production pack markdown, then output a JSON object mapping each post_id to a dict of tags.\n\n"
        "RULES:\n"
        "1. Return ONLY valid JSON: {\"<post_id>\": {\"<tag_key>\": <value>, ...}}.\n"
        "2. Populate ONLY the keys listed in `missing_fields` for each post (you may confirm/keep precomputed defaults).\n"
        "3. Use EXACT enum strings for enum and enum_list fields.\n"
        "4. Tailor execution tags (hook_category, text_hook, visual_style, audio_style, specific_music, "
        "ace_prop_interaction, cta_type, caption_style, pacing_wpm_bucket) to the specific format of THAT post "
        "(REELS vs FEED/CAROUSEL_ALBUM vs STORY), not the whole pack generically.\n"
        "5. For specific entity lists (featured_person, specific_garments, featured_brands, specific_events, "
        "event_location), use clean proper nouns (e.g. 'LeBron James', not 'NBA player').\n\n"
        "TAG TAXONOMY:\n" + "\n".join(schema_lines) + "\n\n"
        "PENDING POSTS:\n" + json.dumps(pending_items, indent=2)
    )


def call_gemini_api(prompt_text, api_key, model):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    payload = {
        "contents": [{"parts": [{"text": prompt_text}]}],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
        },
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=90) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    text = body["candidates"][0]["content"]["parts"][0]["text"]
    return json.loads(text)


# ---------------------------------------------------------------------------
# Main Pipeline
# ---------------------------------------------------------------------------

def build_plan(media, metadata, packs, recalculate=False, only_post_id=None):
    # First pass: match posts with captions / existing prompt_ref
    matched_by_id = {}
    match_reason = {}
    for post in media:
        pid = str(post.get("id", ""))
        pack, reason = match_pack_for_post(post, metadata.get(pid), packs, matched_by_id, media)
        if pack:
            matched_by_id[pid] = pack
            match_reason[pid] = reason

    # Second pass: catch captionless Stories via companion window now that Reel/Carousel matched
    for post in media:
        pid = str(post.get("id", ""))
        if pid in matched_by_id:
            continue
        pack, reason = match_pack_for_post(post, metadata.get(pid), packs, matched_by_id, media)
        if pack:
            matched_by_id[pid] = pack
            match_reason[pid] = reason

    pending = []
    skipped = []
    deterministic_by_id = {}

    for post in media:
        pid = str(post.get("id", ""))
        if only_post_id and pid != str(only_post_id):
            continue
        existing = metadata.get(pid, {}) or {}
        missing = missing_fields_for_post(existing, recalculate=recalculate)
        pack = matched_by_id.get(pid)

        det = {
            "caption_style": infer_caption_style(post),
            "has_companion_drop": infer_has_companion_drop(post, pack, matched_by_id),
        }
        if pack:
            det["prompt_ref"] = pack["rel_path"]
        wpm_bucket = infer_pacing_wpm_bucket(post, existing, pack)
        if wpm_bucket:
            det["pacing_wpm_bucket"] = wpm_bucket
        deterministic_by_id[pid] = det

        if not missing and not recalculate:
            skipped.append({
                "id": pid,
                "shortcode": post.get("shortcode"),
                "media_product_type": post.get("media_product_type") or post.get("media_type"),
                "prompt_ref": existing.get("prompt_ref"),
            })
            continue

        pending.append({
            "id": pid,
            "shortcode": post.get("shortcode"),
            "media_product_type": post.get("media_product_type") or post.get("media_type"),
            "media_type": post.get("media_type"),
            "timestamp": post.get("timestamp"),
            "caption": post.get("caption") or "",
            "existing_metadata": existing,
            "missing_fields": missing,
            "matched_pack_path": pack["rel_path"] if pack else None,
            "match_reason": match_reason.get(pid, "unmatched"),
            "precomputed_deterministic": det,
            "research_db_hype_hints": query_research_db_hype(pack["content"]) if pack else [],
        })

    return pending, skipped, matched_by_id, deterministic_by_id


def main():
    parser = argparse.ArgumentParser(
        description="Incrementally tag published Instagram posts from ig_post_scripts/ production packs."
    )
    parser.add_argument("--demo", action="store_true", help="Operate on data_demo/ instead of live data/.")
    parser.add_argument(
        "--recalculate",
        action="store_true",
        help="Recalculate and overwrite ALL managed tags instead of only filling missing fields.",
    )
    parser.add_argument("--post-id", help="Restrict tagging/planning to a single Instagram media ID.")
    parser.add_argument(
        "--status",
        action="store_true",
        help="Report tagging coverage (tagged vs missing) without modifying any files.",
    )
    parser.add_argument(
        "--plan",
        action="store_true",
        help="Output JSON plan of posts missing tags + matched production packs + taxonomy (for Agent-assisted tagging).",
    )
    parser.add_argument(
        "--apply",
        metavar="JSON_PATH",
        help="Apply a JSON map of {post_id: {tag: value}} (use '-' to read stdin), merge missing tags, and rebuild dashboard_data.js.",
    )
    parser.add_argument(
        "--model",
        default=os.environ.get("GEMINI_MODEL", "gemini-2.5-flash"),
        help="Gemini model name for autonomous API mode (default: gemini-2.5-flash).",
    )
    args = parser.parse_args()

    data_dir = os.path.join(HERE, "data_demo") if args.demo else os.path.join(HERE, "data")
    fi.DATA = data_dir
    media_path = os.path.join(data_dir, "media.json")
    meta_path = os.path.join(data_dir, "metadata.json")

    media = read_json(media_path, [])
    metadata = read_json(meta_path, {})
    packs = list_production_packs()

    pending, skipped, matched_by_id, deterministic_by_id = build_plan(
        media, metadata, packs, recalculate=args.recalculate, only_post_id=args.post_id
    )

    if args.status:
        print(json.dumps({
            "data_dir": os.path.relpath(data_dir, REPO_ROOT),
            "total_posts": len(media),
            "fully_tagged_count": len(skipped),
            "needs_tagging_count": len(pending),
            "skipped_posts": skipped,
            "pending_posts": [
                {
                    "id": p["id"],
                    "shortcode": p["shortcode"],
                    "media_product_type": p["media_product_type"],
                    "matched_pack_path": p["matched_pack_path"],
                    "missing_count": len(p["missing_fields"]),
                    "missing_fields": p["missing_fields"],
                }
                for p in pending
            ],
        }, indent=2))
        return

    if args.apply:
        raw = sys.stdin.read() if args.apply == "-" else open(args.apply).read()
        incoming = json.loads(raw)
        if not isinstance(incoming, dict):
            sys.exit("Error: --apply input must be a JSON object mapping post_id -> {tag: value}.")
        # Filter to only pending posts unless --recalculate
        if not args.recalculate:
            pending_ids = {p["id"] for p in pending}
            incoming = {k: v for k, v in incoming.items() if str(k) in pending_ids}
        updated, warnings = merge_tags(metadata, incoming, deterministic_by_id, recalculate=args.recalculate)
        if updated:
            write_json(meta_path, metadata)
            fi.rebuild_from_cache()
        print(json.dumps({
            "ok": True,
            "mode": "recalculate" if args.recalculate else "incremental_missing_only",
            "updated_posts": updated,
            "skipped_already_tagged": [s["id"] for s in skipped],
            "warnings": warnings,
            "rebuilt_dashboard_data_js": bool(updated),
        }, indent=2))
        return

    if args.plan:
        print(json.dumps({
            "mode": "recalculate" if args.recalculate else "incremental_missing_only",
            "total_posts": len(media),
            "skipped_already_tagged": skipped,
            "pending_posts": pending,
            "taxonomy": TAG_TAXONOMY,
        }, indent=2))
        return

    # Default autonomous mode: exit early if nothing needs tagging
    if not pending:
        print(json.dumps({
            "ok": True,
            "message": "All posts already have complete metadata tags. Pass --recalculate to overwrite.",
            "total_posts": len(media),
            "skipped_already_tagged": [s["id"] for s in skipped],
        }, indent=2))
        return

    api_key = load_env_value("GEMINI_API_KEY")
    if not api_key:
        print(json.dumps({
            "ok": False,
            "needs_agent_or_api_key": True,
            "message": (
                "GEMINI_API_KEY not found in environment or instagram_dashboard/.env. "
                "Either set GEMINI_API_KEY for autonomous mode, or run with --plan and --apply <json> "
                "from the Analytics Agent."
            ),
            "pending_count": len(pending),
            "pending_post_ids": [p["id"] for p in pending],
        }, indent=2))
        sys.exit(2)

    # Attach production pack contents for Gemini
    llm_items = []
    for p in pending:
        item = dict(p)
        pack = matched_by_id.get(p["id"])
        item["production_pack_markdown"] = pack["content"] if pack else ""
        llm_items.append(item)

    prompt = build_llm_prompt(llm_items)
    try:
        incoming = call_gemini_api(prompt, api_key, args.model)
    except (urllib.error.URLError, KeyError, json.JSONDecodeError) as exc:
        sys.exit(f"Gemini API tagging failed: {exc}")

    updated, warnings = merge_tags(metadata, incoming, deterministic_by_id, recalculate=args.recalculate)
    if updated:
        write_json(meta_path, metadata)
        fi.rebuild_from_cache()
    print(json.dumps({
        "ok": True,
        "mode": "recalculate" if args.recalculate else "incremental_missing_only",
        "model": args.model,
        "updated_posts": updated,
        "skipped_already_tagged": [s["id"] for s in skipped],
        "warnings": warnings,
        "rebuilt_dashboard_data_js": bool(updated),
    }, indent=2))


if __name__ == "__main__":
    main()
