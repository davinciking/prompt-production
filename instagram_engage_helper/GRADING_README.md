# Post Grading & Machine Learning Architecture

This document explains how **Ace Engagement Copilot** grades and ranks Instagram posts across **V1 (Rubric Grader)** and **V2 (Memory-Powered Grader)**, along with a plain-English refresher on the machine learning concepts behind each stage.

---

## Quick Comparison: V1 vs. V2

| Dimension | V1 — Rubric Grader (`/`) | V2 — Memory Grader (`/v2.html`) |
|---|---|---|
| **Core Mechanism** | Explicit text rubric (built via Taste Architect) + batch LLM grading | **Stage 1:** Multimodal Visual Fingerprint + Vector Embeddings + k-NN<br>**Stage 2:** Dynamic Few-Shot RAG LLM Reranker |
| **Memory Limit** | Up to 24 visual bookmark examples per rubric version | **Unlimited** labeled posts per profile (no 24-post cap) |
| **Learns from Daily Actions?** | Only when you run Taste Architect or edit the rubric | **Yes — continuously.** Every `Comment`, `Save`, `Pass`, or `Reject` immediately updates your profile's memory |
| **Cold Start** | Works on Post #1 (rules are written in English) | Requires a **10-post calibration gate** (≥2 positives + ≥2 negatives) before grading unlocks |
| **Multi-User Support** | Shared active rubric (with historical rubric versions) | Isolated **V2 Profiles** (`Zach`, `Deyonte`, `+ New`, `↺ Reset`) with separate memory, grades, and queues |

---

## ML Classification: What Type of Learning Is This?

If you're brushing up on ML terminology, here is exactly where each piece of this system sits:

### 1. V2 as a Whole: **Two-Stage Retrieval-Augmented Preference Learning**
V2 combines two classic ML paradigms:

- **Stage 1 (Embeddings + k-NN) → Instance-Based Online Preference Learning**
  *(In recommender systems, also called **Content-Based Filtering with Implicit Feedback**.)*
  - **Instance-based ("lazy learning"):** Rather than training/updating neural network weights every time you click a button, the system stores every labeled post as a point (instance) in memory and computes similarity on the fly.
  - **Online:** New labels are usable *immediately* on the next grade—no offline retraining job required.
  - **Preference learning / Implicit feedback:** Your normal workflow actions serve as graded preference labels:
    - `Comment` = `+1.0` (strong positive)
    - `Save` = `+0.7` (positive)
    - `Pass` = `-0.4` (weak negative)
    - `Reject` = `-1.0` (strong negative)

- **Stage 2 (Few-Shot LLM Reranker) → Retrieval-Augmented In-Context Learning (RAG Few-Shot)**
  - **In-Context Learning:** Modern LLMs can adapt to a specific user's taste purely from examples placed inside the prompt ("in context") without fine-tuning model weights.
  - **Retrieval-Augmented (RAG):** Instead of stuffing *all* past posts into the prompt (which would exceed token limits and cost too much), Stage 1's vector index retrieves only the **5 most relevant historical precedents** (3 closest positives + 2 closest negatives) for *each specific candidate post*.

### 2. V1 Taste Architect (Approach 2 — Rank & Classify): **Pool-Based Active Learning**
In standard supervised learning, you label random examples. In **Active Learning**, the model looks at the unlabeled pool of posts and *actively chooses* the specific batch of posts (X = 3–6) whose answers will maximally reduce uncertainty and sharpen the decision boundary.

### 3. Wait — Is V2 "Reinforcement Learning" (RL)?
**Close, but not strictly pure RL**—here is the textbook distinction:
- **Supervised / Preference Learning (what V2 does):** You observe a post, give it a reward/label, and the model predicts your preference on future posts. It always *exploits* what it currently thinks you like.
- **Reinforcement Learning (specifically a Contextual Bandit):** Adds an explicit **exploration vs. exploitation** mechanism—intentionally showing occasional *uncertain* or *unseen* styles (even if they don't score highest yet) to discover new pockets of taste and avoid echo chambers.
- Because V2 already gets fresh variety from separate Instagram channels (`Following`, `Followers`, `Non-Followers`, `Hashtags`), **online preference learning + RAG few-shot** captures ~90–95% of the value without RL complexity.

---

## Step-by-Step: How V2 Grades a Post

### Step 0: The 10-Post Calibration Gate (Solving Cold Start)
Before V2 grading unlocks for a profile, the user must label at least **10 posts** with at least **2 positives** (`Comment`/`Save`) and **2 negatives** (`Pass`/`Reject`).
- *Why:* Instance-based learning (k-NN) needs examples on *both* sides of the boundary; if you only had positive examples, every post would score ~100.

### Step 1: Multimodal Visual Fingerprinting (Cached Once)
Instagram captions are often too short to capture visual taste (e.g., `"Friday 🔥"`), and Instagram CDN image URLs expire after hours/days. When a post is first labeled or graded, `ensurePostVector()` in `lib/v2.ts` generates a permanent text **Visual Fingerprint**:
- **Carousels (`CAROUSEL_ALBUM`):** Downloads **all** slides in parallel (up to Gemini's safe 16 MB inline payload guard, no artificial slide-count cap) and asks Gemini to summarize the full carousel in 2–3 objective sentences. Records `slidesEmbedded / totalSlides` so partial carousels display a clear warning badge (`⚠️ Partial carousel embedded (X/Y slides)`).
- **Videos / Reels (`VIDEO` / `REEL`):** Downloads and watches the full `.mp4` (up to 12 MB) to summarize the outfits, actions, and hook in 2–3 sentences. Falls back cleanly to `cover_only` or `caption_only` if Meta omitted/expired the video.
- **Single Images:** Summarizes the photo in 1–2 objective sentences.

Because this fingerprint is **neutral** (it describes what's in the post, not who likes it), it is cached in a shared Redis hash (`ace:engage:v2:vectors`) and reused across all profiles (`Zach`, `Deyonte`, etc.) at zero extra cost.

### Step 2: Vector Embeddings (Turning Posts Into Coordinates)
Next, the system combines `Author + Channel + Media Type + Visual Fingerprint + Caption` and sends it to Gemini's embedding model (`gemini-embedding-001`, fallback `text-embedding-004`).

- **ML Refresher — What is a vector embedding?**
  An embedding is a fixed-length list of numbers (e.g., `[0.04, -0.31, 0.82, ...]`) produced by a neural network pre-trained via **contrastive learning** on billions of pairs so that semantically/visually similar posts land **close together** in multi-dimensional space—even when they share zero exact words (e.g., *"16oz Kojima selvedge"* and *"heavy Japanese raw indigo denim"*).

### Step 3: Stage 1 — Similarity-Weighted k-NN (0–100 Vector Match)
Given a new candidate post's embedding $\mathbf{x}$ and all labeled posts in the active profile's memory:
1. **Cosine Similarity:** Compute the angle-based similarity $\text{sim}(\mathbf{x}, \mathbf{v}_i) \in [-1, 1]$ against every labeled post in memory (`+1` = identical vibe, `0` = unrelated, `-1` = opposite).
2. **Top-K Neighbors (`K = 12`):** Take the 12 closest past posts and compute a squared-similarity weighted average of their reward labels $r_i \in [-1, +1]$:
   $$\text{raw}(\mathbf{x}) = \frac{\sum_{i=1}^{K} \max(0.02, \text{sim}_i)^2 \cdot r_i}{\sum_{i=1}^{K} \max(0.02, \text{sim}_i)^2}$$
   Then rescale `[-1, +1]` to `0–100`.
3. **Why k-NN instead of a single average ("centroid")?**
   If Ace likes *two distinct lanes* (e.g., **NBA tunnel fits** AND **minimalist Japanese workwear**), averaging all likes into one center lands in the empty middle between them. With **k-NN**, an NBA tunnel post is compared against its nearest NBA tunnel neighbors—preserving multi-lane taste cleanly.
4. **Precedent Retrieval:** Simultaneously pull the **top 3 closest positive posts** (`Comment`/`Save`) and **top 2 closest negative posts** (`Pass`/`Reject`) for Stage 2.

### Step 4: Stage 2 — Dynamic Few-Shot RAG Reranker (0–100 Final Grade)
- **Why Stage 1 alone isn't enough:**
  Embeddings measure *overall* similarity, so they can blur subtle **"X, except when Y"** boundaries (e.g., *on-foot sneaker styling* vs. *stock studio sneaker product shots*, which are ~88% similar in vector space) and can't easily judge **commentability** (*"Does Ace have something sharp to say here?"*).
- **How Stage 2 solves it:**
  The top candidates by Stage-1 `vectorScore` (up to 20 per batch, or 1 on single-post `⚡ Re-Grade`) are sent to Gemini in batches of 10. Each candidate includes its own retrieved **3 closest liked posts** and **2 closest passed/rejected posts** (with similarity % and visual fingerprints). Gemini compares the candidate directly against those concrete precedents and outputs a nuanced `0–100` score + a crisp 1-line reason.
- Remaining lower-ranked posts beyond the LLM cap keep their instant Stage-1 `vectorScore` so every post is ranked without wasting tokens.

### Step 5: Final Queue Ranking (70/30 Percentile Total Score)
In both V1 and V2, active posts (`pending` + `saved`) are ranked by a **70/30 percentile-weighted Total Score**:
- **Interaction Score (uncapped):** `likes × 1 + comments × 5`
- **Relevance / V2 Percentile (`relPct`):** Mid-rank percentile (`0–100`) of the post's grade among graded active posts.
- **Interaction Percentile (`intPct`):** Mid-rank percentile (`0–100`) of the post's interaction score among all active posts.
- **Total Score:** `0.7 × relPct + 0.3 × intPct`

---

## Storage Isolation Reference (Upstash Redis)

| Redis Key | Scope | Contents |
|---|---|---|
| `ace:engage:posts` | Shared (V1 + V2) | Fetched Instagram posts & comment drafts |
| `ace:engage:rubrics` | V1 only | Historical named V1 rubrics |
| `ace:engage:v2:profiles` | V2 global | Profile registry (`Zach`, `Deyonte`, custom profiles) |
| `ace:engage:v2:vectors` | V2 shared | Neutral cached visual fingerprints, slide/video coverage, & embeddings |
| `ace:engage:v2:p:<id>:memory` | Per V2 profile | Labeled `Comment / Save / Pass / Reject` history |
| `ace:engage:v2:p:<id>:grades` | Per V2 profile | Stage-1 k-NN scores, Stage-2 RAG scores, reasons, & precedents |
| `ace:engage:v2:p:<id>:status` | Per V2 profile | Isolated `Discover`, `Saved Queue`, `Done`, `Passed`, `Rejected` states |

Resetting a V2 profile (`↺ Reset`) deletes **only** that profile's three `:memory`, `:grades`, and `:status` hashes—never touching V1, other V2 profiles, or the shared vector cache.
