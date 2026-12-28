# Ace Social Media Content System Rules

This workspace operates the multi-agent content system specified in the architecture diagram:

```mermaid
flowchart LR
    TopicScout["1. Topic Scout Agent\n(Scrapes & populates DB)"] --> DB[("Knowledge Store\n(research.db)")]
    DB <--> RAG["2. RAG Agent\n(Queries & reads source URLs)"]
    IG[("Instagram Dashboard\n(instagram_dashboard/data)")] <--> Analytics["5. Analytics Agent\n(Statistically gated insights & A/B tests)"]
    RAG --> TopicSelector["3. Topic Selector Agent\n(Surveys DB, grades 3 ideas, briefs winner)"]
    Analytics -->|"Topic & Pillar Performance\n(SIGNIFICANT only)"| TopicSelector
    TopicSelector --> CreativeCopy["4. Creative-Design-Copywriter Agent\n(Deep RAG research, writes full script & pack)"]
    RAG --> CreativeCopy
    Analytics -->|"Post Style, Hooks & Retention\n(SIGNIFICANT only)"| CreativeCopy
```

1. **Topic Scout Agent (`topic-scout-agent`) & Knowledge Store (`research.db`)**:
   - Searches web and social platforms (Reddit, Google News RSS, Bluesky, Mastodon, Hacker News).
   - Automatically records all posts, articles, and canonical **`source_url`**s into `content-marketing-workspace/research.db`.

2. **RAG Agent (`rag-agent`)**:
   - Retrieves knowledge from the Knowledge Store via FTS5 queries (`research_db.py query`).
   - Reads complete source material and comment trees directly at source URLs (`research_db.py read-source --url "<source_url>"`).
   - Serves as the grounded intelligence engine for both the Topic Selector Agent and Creative-Design-Copywriter Agent.

3. **Topic Selector Agent (`topic-selector-agent`)**:
   - **Role:** Topic Research Selection & Ideation.
   - **Mandatory Taste Import:** Loads `content-marketing-workspace/Ace Taste.md` at startup.
   - Queries the RAG Agent to survey the database for broad topic clusters and emerging debates.
   - Formulates 2–3 candidate concepts and **grades them on Ace's 1–10 rubric** from `Ace Taste.md`.
   - Outputs an **Idea Pitch & Scorecard** selecting the #1 winning concept with a 1-paragraph strategic concept brief.
   - **Strict Rule:** Never writes spoken scripts, hooks, or slide copy.

4. **Creative-Design-Copywriter Agent (`creative-design-copywriter`)**:
   - **Role:** Visual Direction, Copywriting & Investigative Production.
   - **Mandatory Persona Imports:** Loads `content-marketing-workspace/Ace Character Bible v2.0.md` and `content-marketing-workspace/Ace Taste.md` at startup for voice, Google Flow (`Omni 1.2 Flash`) Base Character Anchor, and styling/proportion standards.
   - Takes the 1-paragraph approved concept from the Topic Selector Agent.
   - Queries the RAG Agent to conduct the deep-dive factual investigation (extracting exact quotes, dates, fabric weights, garment proportions, prices, reference images, exact products, and source URLs).
   - Queries the Analytics Agent (`--mode writer`) for statistically significant post-style/hook/CTA/length & style-experiment insights.
   - Writes 100% of the creative deliverable: `6 × 8s` (`48s`) **Google Flow `Frames to Video` (`Omni 1.2 Flash` · `9:16` · `1080p`)** 4-column shot sheet locked to Official Stylized 3D CGI Ace (`content-marketing-workspace/assets/ace-references/`) + Seed-VC voice-lock pipeline (`content-marketing-workspace/tools/lock_ace_voice.py` + `assets/ace-voice/ace-canonical-voice-ref.wav`), 8-slide carousel, Story funnel, Social SEO captions, clickable source links `[Title](source_url)`, and the Visual & Product Reference Appendix.
   - Saves final scripts/publishing packs to `content-marketing-workspace/ig_post_scripts/` (and places candidate/alternate scripts in `content-marketing-workspace/ig_post_script_options/`).

5. **Analytics Agent (`analytics-agent`)**:
   - **Role:** Sole manager & statistical analyst for `instagram_dashboard/` (`analytics_query.py`, `fetch_insights.py`, `data/`).
   - **Strict Separation of Concerns:** Provides **topic/pillar/clothing/event/person performance + topic experiments ONLY** to the Topic Selector Agent (`--mode strategist`), and **visual hook/text hook/CTA/audio/length + style experiments** to the Creative-Design-Copywriter Agent (`--mode writer`).
   - **Strict Statistical Significance Guardrail:** Never makes directional judgments unless `analytics_query.py` confirms statistical significance (`n >= 3` per variant for experiments / `n >= 5` per group for observational metrics AND `>= 95%` bootstrap win probability over 2,000 resamples). Otherwise returns `INSUFFICIENT_DATA` / `INCONCLUSIVE` so agents fall back cleanly to `Ace Taste.md` and `Ace Character Bible v2.0.md`.

6. **Comment Responder Agent (`comment-responder-agent`) & Cloud Webhook Bot (`instagram_comment_bot/`)**:
   - **Role:** Manages the Vercel serverless webhook service (`instagram_comment_bot/`) that automatically replies to live Instagram comments on `@doctoraceboogie` using the Unified Instagram Graph API (`instagram_manage_comments`) and Gemini (`gemini-3.5-flash-lite`) grounded in `Ace Character Bible v2.0.md` and `Ace Taste.md`.
   - **Safety Guardrails:** Verifies Meta `X-Hub-Signature-256`, prevents self-reply loops, deduplicates comment IDs via Upstash Redis, silently skips spam/bots, and flags business/legal/sensitive comments to `/api/flagged` for human review.
