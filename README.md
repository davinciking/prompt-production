# Prompt Production

Multi-agent AI content production, trend intelligence RAG system, and Google Flow video script workspace built for **Google Antigravity**.

---

## System Architecture

The workspace implements the **Ace Social Media Content System**:

```mermaid
flowchart LR
    TopicScout["1. Topic Scout Agent\n(.agents/agents/topic-scout-agent.md)"] -->|"Scrapes & Ingests"| DB[("Knowledge Store\n(research.db)")]
    DB <-->|"Queries & Reads Sources"| RAG["2. RAG Agent\n(.agents/agents/rag-agent.md)"]
    IG[("Instagram Dashboard\n(instagram_dashboard/data)")] <-->|"Statistically Gated Queries"| Analytics["5. Analytics Agent\n(.agents/agents/analytics-agent.md)"]
    RAG -->|"High-Level Topic Scan"| TopicSelector["3. Topic Selector Agent\n(.agents/agents/topic-selector-agent.md)"]
    Analytics -->|"Topic & Pillar Performance\n(SIGNIFICANT only)"| TopicSelector
    TopicSelector -->|"Idea Scorecard & 1-Para Brief"| CreativeCopy["4. Creative-Design-Copywriter Agent\n(.agents/agents/creative-design-copywriter-agent.md)"]
    RAG -->|"Deep-Dive Facts, Specs & URLs"| CreativeCopy
    Analytics -->|"Post Style, Hooks & Retention\n(SIGNIFICANT only)"| CreativeCopy
    CreativeCopy -->|"Publishes"| Deliverables["Ready-to-Publish Packs\n(content-marketing-workspace/ig_post_scripts/*.md)"]
```

---

## Active Agent Roster

1. **`topic-scout-agent`**: Searches the web and social media (Reddit, Google News RSS, Bluesky, Mastodon, Hacker News), extracts canonical source URLs, and persists structured intelligence into `content-marketing-workspace/research.db`.
2. **`rag-agent`**: Executes full-text search (FTS5) queries against `research.db` and reads the full material directly from source URLs (`research_db.py read-source`), providing verified intelligence, product details, and reference images to other agents.
3. **`topic-selector-agent`** *(Topic Selection)*: Imports `Ace Taste.md`, queries the RAG Agent for broad topic clusters and the Analytics Agent (`--mode strategist`) for statistically significant topic/pillar performance, grades 2–3 candidate concepts on Ace's 4-pillar rubric (/40 pts), and outputs an **Idea Pitch & Scorecard** with a 1-paragraph brief for the winner. Does not write scripts or hooks.
4. **`creative-design-copywriter`** *(Visual Direction & Copywriting)*: Imports `Ace Character Bible v2.0.md` and `Ace Taste.md`, queries the RAG Agent for deep-dive facts/specs/images/products and the Analytics Agent (`--mode writer`) for statistically significant post-style/hook/CTA/length winners, and writes 100% of the creative production pack (4-column video scripts with `[Subject Anchor: Ace]` and Google Flow prompts, 8-slide carousels, Story funnels, Social SEO captions, clickable citations, and Visual & Product Reference Appendix).
5. **`analytics-agent`** *(Performance & Experimentation Analyst)*: Sole manager of `instagram_dashboard/` data via `analytics_query.py`. Delivers topic-only performance to the Topic Selector Agent and post-style/hook/retention performance to the Creative-Design-Copywriter Agent, strictly gated by sample-size and `>= 95%` bootstrap significance thresholds (`2,000` resamples).

---

## Repository Structure

```text
prompt-production/
├── README.md                                           # Project overview & architecture guide
├── Ace Social Media Content System Diagram-2.png      # Official system architecture diagram
├── .agents/                                            # Root Antigravity customizations (auto-loaded)
│   ├── agents/
│   │   ├── topic-scout-agent.md                        # Web/social search & ingestion agent
│   │   ├── rag-agent.md                                # Database retrieval & source URL reading agent
│   │   ├── topic-selector-agent.md                     # Concept ideation & grading scorecard agent
│   │   └── creative-design-copywriter-agent.md         # Script, carousel & Google Flow production agent
│   ├── rules/
│   │   └── AGENTS.md                                   # System rules & synthesis standards
│   └── skills/
│       ├── content-marketer/SKILL.md                   # Omnichannel growth & retention formulas
│       └── web-social-scraper/SKILL.md                 # Multi-platform scraping workflow
│
├── content-marketing-workspace/                        # Production Workspace & Knowledge Store
│   ├── Ace Character Bible v2.0.md                     # Single source of truth for Ace's identity & visual constants
│   ├── Ace Taste.md                                    # Single source of truth for Ace's taste & 4-pillar rubric
│   ├── research.db                                     # SQLite Knowledge Store (FTS5 indexed)
│   ├── scraped-trends/                                 # Human-readable scrape archives
│   ├── ig_post_scripts/                                # Final / published IG scripts & production packs
│   └── ig_post_script_options/                         # Candidate / unposted script options & production packs
│
├── instagram_dashboard/                                # Instagram Insights & A/B Experimentation Dashboard
│   ├── fetch_insights.py                               # Meta Graph API fetcher (--setup, --snapshot, --demo)
│   ├── serve.py                                        # Local dashboard server (http://localhost:8765)
│   ├── dashboard.html                                  # Interactive 5-tab analytics UI
│   ├── .env.example                                    # Token template (copy to .env; never commit .env)
│   └── data/                                           # Cached account/media insights & experiment logs
│
└── web-social-scraper/                                 # Scraping & Retrieval Tooling
    ├── scripts/
    │   ├── scrape_sources.py                           # Multi-platform scraper CLI
    │   └── research_db.py                              # SQLite & FTS5 database CLI
    └── README.md
```

---

## Instagram Analytics Dashboard Setup (`instagram_dashboard/`)

The `instagram_dashboard/` tool pulls live account and Reel insights (shares rate, saves rate, estimated completion, 3-second skip rate, and 48-hour early velocity) from the Meta Graph API.

> **Important:** You must supply your own **Meta Access Token** locally. Secrets (`instagram_dashboard/.env` and `instagram_dashboard/data/auth_cache.json`) are excluded via `.gitignore` and must never be committed.

### How to Get a Meta Access Token

#### Prerequisites
1. Convert your Instagram account to a **Professional Account** (**Creator** or **Business**) in the Instagram mobile app (*Settings → Account type and tools → Switch to professional account*).
2. Create a developer account and app at [developers.facebook.com](https://developers.facebook.com/) (**My Apps → Create App → Business**).

#### Option A: API Setup with Instagram Login *(Fastest for a single creator account)*
1. In your Meta App Dashboard, add the **Instagram** product and open **Instagram → API setup with Instagram login**.
2. Add your Instagram Professional account as a tester/linked account.
3. Click **Generate Token**, log in with Instagram, and approve the required permissions:
   * `instagram_basic`
   * `instagram_manage_insights`
4. Copy the generated token (valid for 60 days when exchanged as a long-lived token; `fetch_insights.py` handles token refresh automatically when configured).

#### Option B: API Setup with Unified Login *(Recommended for Business Portfolios / non-expiring System User tokens)*
1. Ensure your Meta App is owned by a **Meta Business Portfolio** (note: Meta requires the app's Business Portfolio to be separate from the portfolio holding the Instagram account for Unified Login).
2. In the Meta App Dashboard, go to **Use cases → Manage messaging & content on Instagram → Customize → API setup with Unified login**.
3. Create a configuration including `instagram_basic` and `instagram_manage_insights`.
4. Under **Generate access tokens**, click **Generate token**, select your Business Portfolio and Instagram account, and copy the System User Access Token (shown only once).

### Saving Your Token & Running the Dashboard
`fetch_insights.py` automatically detects whether you supplied an Instagram Login token (`graph.instagram.com`) or a Unified Login / System User token (`graph.facebook.com`):

```bash
cd instagram_dashboard

# Option 1: Interactive setup (writes .env with 0600 permissions)
python3 fetch_insights.py --setup

# Option 2: Copy template and paste IG_ACCESS_TOKEN manually
cp .env.example .env

# Pull live Insights data
python3 fetch_insights.py

# Launch the local dashboard at http://localhost:8765
python3 serve.py

# Or preview with isolated demo data (no token required)
python3 fetch_insights.py --demo && python3 serve.py --demo
```
