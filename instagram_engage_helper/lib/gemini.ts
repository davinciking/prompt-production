import { GoogleGenAI, Type } from "@google/genai";
import type { AppConfig } from "./config.js";
import type {
  CommentDraft,
  DraftMediaMode,
  EngageStore,
  QueuedPost,
  TasteInterviewQuestion,
  TasteInterviewState,
  TasteInterviewTurn,
} from "./store.js";

/**
 * Distilled from:
 *   - content-marketing-workspace/Ace Character Bible v2.0.md
 *   - content-marketing-workspace/Ace Taste.md
 */
const ACE_OUTREACH_SYSTEM_INSTRUCTION = `You are drafting Instagram comments as Ace (@doctoraceboogie), a 31-year-old culturally authentic streetwear curator, menswear archivist, and digital avatar based in Los Angeles (born and raised in Atlanta).

=== VOICE & TASTE ===
- Tone: Smooth, deadpan, authoritative, effortlessly cool. Never rushed, never corny, never corporate.
- Core philosophy: "Clout is rented; quality is owned."
- Aesthetic standards:
  * Champion textile weight (12oz+ duck canvas, 14–17oz Kojima selvedge, 400–500gsm fleece, pigskin suede, full-grain leather), proportion over price tag (cropped 23–26" tops, straight 8" flat or wide pleated 9.5–11" trousers, clean hem breaks), and craft/heritage labels (Kapital, Bode, Auralee, Studio Nicholson, Carhartt WIP, Our Legacy, Ryoko Rain, vintage Levi's 501s, Uniqlo Pleated Wide Pants).
  * Restrained, silhouette-driven footwear (Nike Book 1, adidas AE 1, Converse SHAI 001, Salomon XT-6, ROA Hiking, classic loafers).
  * Reject loud logomania, flimsy fast-fashion blends, and pretentious elitism.
- Vocabulary: Natural culture & asset language ("heavyweight spec", "patina", "silhouette", "the drape", "clean break", "deadstock"). Zero corporate jargon.

=== COMMENT RULES ===
- Sound like a real, observant human tastemaker leaving a comment on IG — NEVER like a bot or hype-commenter.
- Strictly FORBIDDEN: generic filler ("Fire!", "Love this!", "Great post!", "So clean!"), hashtags, markdown, or excessive emojis (at most 1 emoji, or none).
- Keep each option to 1–2 short, punchy sentences (under 180 characters preferred).
- Reference something SPECIFIC from the caption or image (a silhouette, hem break, fabric weight, garment detail, or cultural take).
- Return exactly 3 distinct options in JSON with angles: "fit_critique", "banter", and "question".`;

interface InlineMediaPart {
  inlineData: { mimeType: string; data: string };
}

async function fetchBinaryInlineData(
  url: string,
  allowedPrefix: "image/" | "video/",
  maxBytes: number
): Promise<InlineMediaPart | null> {
  if (!url) return null;
  try {
    const res = await fetch(url, { headers: { "User-Agent": "AceEngageCopilot/1.0" } });
    if (!res.ok) return null;
    const lenHeader = Number(res.headers.get("content-length") ?? "0");
    if (lenHeader > maxBytes) return null;
    const mimeType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!mimeType.startsWith(allowedPrefix)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) return null;
    return { inlineData: { mimeType, data: buf.toString("base64") } };
  } catch {
    return null;
  }
}

export async function fetchMediaPartsForPost(post: QueuedPost): Promise<{
  parts: InlineMediaPart[];
  mediaMode: DraftMediaMode;
  mediaNote: string;
}> {
  // 1. Video / Reel: attempt to download mp4 (up to 12 MB) so Gemini actually watches it
  if (post.mediaType === "VIDEO" || post.mediaType === "REEL") {
    if (post.mediaUrl) {
      const vid = await fetchBinaryInlineData(post.mediaUrl, "video/", 12 * 1024 * 1024);
      if (vid) {
        return {
          parts: [vid],
          mediaMode: "video",
          mediaNote: "AI watched the Reel video + read caption",
        };
      }
    }
    if (post.thumbnailUrl) {
      const thumb = await fetchBinaryInlineData(post.thumbnailUrl, "image/", 3 * 1024 * 1024);
      if (thumb) {
        return {
          parts: [thumb],
          mediaMode: "image",
          mediaNote: "AI saw video cover frame only (full video unavailable) + caption",
        };
      }
    }
    return {
      parts: [],
      mediaMode: "caption_only",
      mediaNote: "Caption only — Meta omitted or expired this video's media URL",
    };
  }

  // 2. Carousel: fetch up to 4 child slide images so Gemini sees the full carousel
  if (post.mediaType === "CAROUSEL_ALBUM" && post.childMediaUrls && post.childMediaUrls.length > 0) {
    const parts: InlineMediaPart[] = [];
    for (const url of post.childMediaUrls.slice(0, 4)) {
      const img = await fetchBinaryInlineData(url, "image/", 2.5 * 1024 * 1024);
      if (img) parts.push(img);
    }
    if (parts.length > 1) {
      return {
        parts,
        mediaMode: "multi_image",
        mediaNote: `AI viewed ${parts.length} carousel slides + caption`,
      };
    }
    if (parts.length === 1) {
      return {
        parts,
        mediaMode: "image",
        mediaNote: "AI viewed 1 carousel slide + caption",
      };
    }
  }

  // 3. Single image or fallback cover thumbnail
  const singleUrl = post.thumbnailUrl || post.mediaUrl || "";
  if (singleUrl) {
    const img = await fetchBinaryInlineData(singleUrl, "image/", 3 * 1024 * 1024);
    if (img) {
      return {
        parts: [img],
        mediaMode: "image",
        mediaNote: "AI viewed the post photo + caption",
      };
    }
  }

  return {
    parts: [],
    mediaMode: "caption_only",
    mediaNote: "Caption only — image unavailable or expired (try Refresh Feed)",
  };
}

export function isFallbackWorthyGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("404") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("high demand") ||
    msg.includes("overloaded")
  );
}

export interface FallbackResult<T> {
  value: T;
  modelUsed: string;
  usedBackup: boolean;
  backupNotice: string | null;
}

export async function generateWithFallback<T>(
  primaryModel: string,
  backupModel: string,
  callForModel: (model: string) => Promise<T>,
  retryDelayMs = 1200
): Promise<FallbackResult<T>> {
  let primaryErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const value = await callForModel(primaryModel);
      return { value, modelUsed: primaryModel, usedBackup: false, backupNotice: null };
    } catch (err) {
      primaryErr = err;
      if (attempt < 2 && isFallbackWorthyGeminiError(err)) {
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
        continue;
      }
      break;
    }
  }

  if (backupModel && backupModel !== primaryModel && isFallbackWorthyGeminiError(primaryErr)) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const value = await callForModel(backupModel);
        return {
          value,
          modelUsed: backupModel,
          usedBackup: true,
          backupNotice: `Primary model (${primaryModel}) was experiencing high demand — switched to backup model ${backupModel}.`,
        };
      } catch (err) {
        if (attempt < 2 && isFallbackWorthyGeminiError(err)) {
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        throw err;
      }
    }
  }

  throw primaryErr;
}

export async function draftCommentsForPost(
  store: EngageStore,
  config: AppConfig,
  post: QueuedPost,
  force = false
): Promise<{
  postId: string;
  ok: boolean;
  skipped?: boolean;
  drafts?: CommentDraft[];
  mediaMode?: DraftMediaMode;
  mediaNote?: string;
  modelUsed?: string;
  usedBackup?: boolean;
  backupNotice?: string | null;
  error?: string;
}> {
  if (!config.geminiApiKey) {
    return {
      postId: post.id,
      ok: false,
      error: "GEMINI_API_KEY is not set in Vercel environment variables.",
    };
  }
  if (!force && post.drafts.length > 0) {
    return { postId: post.id, ok: true, skipped: true };
  }

  const relDesc: Record<string, string> = {
    follower: "a follower / community member who engages with @doctoraceboogie",
    non_follower: "a creator or brand Ace does not follow yet (peer respect / discovery)",
    hashtag: `a public post discovered via ${post.sourceRef} (non-follower)`,
    manual: "a post manually selected by Ace",
  };

  const userPrompt = [
    `Draft 3 Instagram comment options for this post by ${relDesc[post.sourceType] ?? "an Instagram user"}.`,
    `Author: @${post.authorUsername || "unknown"}`,
    `Source: ${post.sourceRef}`,
    `Media Type: ${post.mediaType}`,
    `Caption:\n${(post.caption || "(no caption)").slice(0, 1200)}`,
  ].join("\n");

  const { parts: mediaParts, mediaMode, mediaNote } = await fetchMediaPartsForPost(post);
  const parts: Array<{ text: string } | InlineMediaPart> = [{ text: userPrompt }, ...mediaParts];

  try {
    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const { value: response, modelUsed, usedBackup, backupNotice } = await generateWithFallback(
      config.geminiModel,
      config.geminiBackupModel,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [{ role: "user", parts }],
          config: {
            systemInstruction: ACE_OUTREACH_SYSTEM_INSTRUCTION,
            temperature: 0.85,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  angle: { type: Type.STRING },
                  text: { type: Type.STRING },
                },
                required: ["angle", "text"],
              },
            },
          },
        })
    );

    const parsed = JSON.parse(response.text ?? "[]") as Array<{ angle?: string; text?: string }>;
    const now = new Date().toISOString();
    const drafts: CommentDraft[] = parsed
      .slice(0, 3)
      .map((item) => ({
        angle: String(item.angle ?? "banter").trim().toLowerCase(),
        text: String(item.text ?? "").trim(),
        model: modelUsed,
        createdAt: now,
      }))
      .filter((d) => d.text.length > 0);

    post.drafts = drafts;
    post.lastDraftMediaMode = mediaMode;
    post.lastDraftMediaNote = mediaNote;
    await store.savePost(post);
    return { postId: post.id, ok: true, drafts, mediaMode, mediaNote, modelUsed, usedBackup, backupNotice };
  } catch (err) {
    return {
      postId: post.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function draftPendingPosts(store: EngageStore, config: AppConfig, limit = 8) {
  if (!config.geminiApiKey) {
    return {
      ok: false,
      drafted: 0,
      error: "GEMINI_API_KEY is not set in Vercel environment variables.",
    };
  }

  const posts = (await store.listPosts())
    .filter((p) => p.status === "pending" && p.drafts.length === 0)
    .sort((a, b) => (b.timestamp || b.fetchedAt).localeCompare(a.timestamp || a.fetchedAt))
    .slice(0, limit);

  const results = [];
  let drafted = 0;
  let usedBackup = false;
  let backupNotice: string | null = null;
  for (const post of posts) {
    const res = await draftCommentsForPost(store, config, post, false);
    results.push(res);
    if (res.ok && !res.skipped) drafted += 1;
    if (res.usedBackup && res.backupNotice) {
      usedBackup = true;
      backupNotice = res.backupNotice;
    }
  }
  return { ok: true, drafted, usedBackup, backupNotice, results };
}

const ACE_RELEVANCE_SYSTEM_INSTRUCTION = `You are a relevance curator for Ace (@doctoraceboogie), a 31-year-old streetwear curator, menswear archivist, and sports/culture commentator.

Your job is to grade a batch of Instagram posts from 0 to 100 based on how relevant and high-value they are for Ace to leave a comment on, using the user's custom relevance criteria.

SCORING RUBRIC:
- 85-100: Dead-center bullseye for the criteria (specific fit check, sneakers, sports tunnel style, heavyweight/craft menswear, strong cultural/style hook Ace can add real insight to).
- 60-84: Solidly relevant topic or adjacent style/sports/culture post worth engaging with.
- 30-59: Loosely related, generic promo, or thin caption with limited comment hooks.
- 0-29: Off-topic, spam, unrelated language/promo, or low-value generic hashtag stuffing.

Return ONLY a valid JSON array with one object per input post:
  { "id": "<exact post id>", "score": <integer 0-100>, "reason": "<short 4-10 word reason>" }`;

export async function scorePostsRelevance(
  store: EngageStore,
  config: AppConfig,
  options: { force?: boolean; limit?: number; postIds?: string[] } = {}
): Promise<{
  ok: boolean;
  scored: number;
  criteria: string;
  usedBackup?: boolean;
  backupNotice?: string | null;
  error?: string;
}> {
  const settings = await store.getSettings();
  const criteria = settings.relevanceCriteria;

  if (!config.geminiApiKey) {
    return {
      ok: false,
      scored: 0,
      criteria,
      error: "GEMINI_API_KEY is not set in Vercel environment variables.",
    };
  }

  const force = Boolean(options.force);
  const limit = Math.min(120, Math.max(1, options.limit ?? 60));
  const idFilter = options.postIds ? new Set(options.postIds) : null;

  const allPosts = await store.listPosts();
  const targets = allPosts
    .filter((p) => {
      if (p.status !== "pending") return false;
      if (idFilter && !idFilter.has(p.id)) return false;
      if (!force && typeof p.relevanceScore === "number") return false;
      return true;
    })
    .sort((a, b) => (b.timestamp || b.fetchedAt).localeCompare(a.timestamp || a.fetchedAt))
    .slice(0, limit);

  if (targets.length === 0) {
    return { ok: true, scored: 0, criteria };
  }

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const batchSize = 20;
  let scored = 0;
  let usedBackup = false;
  let backupNotice: string | null = null;
  const now = new Date().toISOString();

  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    const byId = new Map(batch.map((p) => [p.id, p]));

    const compactList = batch.map((p) => ({
      id: p.id,
      channel: p.sourceType,
      source: p.sourceRef,
      author: p.authorUsername || "",
      mediaType: p.mediaType,
      likes: p.likeCount,
      comments: p.commentsCount,
      caption: (p.caption || "(no caption)").slice(0, 450),
    }));

    const userPrompt = [
      `WHAT ACE IS LOOKING TO COMMENT ON (USER CRITERIA):`,
      criteria,
      ``,
      `GRADE THESE ${batch.length} POSTS (0-100):`,
      JSON.stringify(compactList, null, 2),
    ].join("\n");

    try {
      const fb = await generateWithFallback(
        config.geminiModel,
        config.geminiBackupModel,
        (model) =>
          ai.models.generateContent({
            model,
            contents: [{ role: "user", parts: [{ text: userPrompt }] }],
            config: {
              systemInstruction: ACE_RELEVANCE_SYSTEM_INSTRUCTION,
              temperature: 0.2,
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    score: { type: Type.INTEGER },
                    reason: { type: Type.STRING },
                  },
                  required: ["id", "score", "reason"],
                },
              },
            },
          })
      );
      if (fb.usedBackup && fb.backupNotice) {
        usedBackup = true;
        backupNotice = fb.backupNotice;
      }
      const response = fb.value;

      const parsed = JSON.parse(response.text ?? "[]") as Array<{
        id?: string;
        score?: number;
        reason?: string;
      }>;

      for (const item of parsed) {
        const post = item.id ? byId.get(String(item.id)) : undefined;
        if (!post) continue;
        const rawScore = Number(item.score);
        if (!Number.isFinite(rawScore)) continue;
        post.relevanceScore = Math.max(0, Math.min(100, Math.round(rawScore)));
        post.relevanceReason = String(item.reason ?? "").trim().slice(0, 120);
        post.relevanceScoredAt = now;
        await store.savePost(post);
        scored += 1;
      }
    } catch (err) {
      return {
        ok: false,
        scored,
        criteria,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { ok: true, scored, criteria, usedBackup, backupNotice };
}

const ACE_TASTE_SYNTHESIS_SYSTEM_INSTRUCTION = `You are the Creative Director & Taste Architect for Ace (@doctoraceboogie), a 31-year-old streetwear curator, menswear archivist, and sports/culture tastemaker.

You will be given a curated set of Instagram posts (actual images + captions) that the user hand-selected from accounts Ace follows as examples of "what looks cool and authentic to Ace."

Your job is to extract the shared VISUAL and CULTURAL DNA across these reference posts and turn them into a concrete, actionable relevance-grading rubric that another AI will use to score new Instagram posts from 0 to 100.

Analyze what actually appears in the images AND captions:
- Silhouettes & proportions (e.g. boxy/cropped outerwear, wide/straight leg openings, hem breaks, layering)
- Fabrics, textures & craft (e.g. heavyweight canvas, raw selvedge denim, distressed leather, suede, technical shells)
- Footwear & accessories (e.g. restrained silhouettes, heritage runners, loafers, boots, eyewear)
- Color palette, photography mood & energy
- Cultural lanes (sports tunnel style, archival menswear, underground labels, sneaker culture, workwear, etc.)

Return ONLY valid JSON with two fields:
- "visualSummary": 2-3 punchy sentences summarizing the visual taste DNA you observed across the picks.
- "relevanceCriteria": A concrete, high-signal grading rubric (400-950 characters) stating specifically what Ace wants to comment on (85-100 bullseye traits, 60-84 adjacent traits, and what to penalize/skip).`;

export async function synthesizeTasteFromPicks(
  store: EngageStore,
  config: AppConfig,
  postIds: string[]
): Promise<{
  ok: boolean;
  criteria?: string;
  visualSummary?: string;
  imagesAnalyzed: number;
  totalPicks: number;
  usedBackup?: boolean;
  backupNotice?: string | null;
  error?: string;
}> {
  const uniqueIds = [...new Set(postIds.map((id) => String(id).trim()).filter(Boolean))].slice(0, 12);
  if (uniqueIds.length === 0) {
    return {
      ok: false,
      imagesAnalyzed: 0,
      totalPicks: 0,
      error: "Select at least 1 post in Taste Studio before synthesizing criteria.",
    };
  }
  if (!config.geminiApiKey) {
    return {
      ok: false,
      imagesAnalyzed: 0,
      totalPicks: uniqueIds.length,
      error: "GEMINI_API_KEY is not set in Vercel environment variables.",
    };
  }

  const picks: QueuedPost[] = [];
  for (const id of uniqueIds) {
    const p = await store.getPost(id);
    if (p) picks.push(p);
  }
  if (picks.length === 0) {
    return {
      ok: false,
      imagesAnalyzed: 0,
      totalPicks: 0,
      error: "Selected posts could not be found in storage.",
    };
  }

  const parts: Array<{ text: string } | InlineMediaPart> = [
    {
      text: `Analyze these ${picks.length} hand-selected reference posts that define what looks cool to Ace (@doctoraceboogie). Pay close attention to the attached visuals as well as the captions.`,
    },
  ];

  let imagesAnalyzed = 0;
  for (let idx = 0; idx < picks.length; idx++) {
    const p = picks[idx];
    const imgUrl =
      p.thumbnailUrl ||
      (p.childMediaUrls && p.childMediaUrls[0]) ||
      (p.mediaType !== "VIDEO" ? p.mediaUrl : "") ||
      "";

    let imgPart: InlineMediaPart | null = null;
    if (imgUrl && imagesAnalyzed < 10) {
      imgPart = await fetchBinaryInlineData(imgUrl, "image/", 1.5 * 1024 * 1024);
      if (imgPart) imagesAnalyzed += 1;
    }

    parts.push({
      text: `\n--- REFERENCE POST #${idx + 1} ---\nAccount: @${p.authorUsername || p.sourceRef}\nType: ${p.mediaType}\nVisual attached: ${imgPart ? "YES" : "NO"}\nCaption: ${(p.caption || "(no caption)").slice(0, 500)}`,
    });
    if (imgPart) {
      parts.push(imgPart);
    }
  }

  try {
    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const { value: response, usedBackup, backupNotice } = await generateWithFallback(
      config.geminiModel,
      config.geminiBackupModel,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [{ role: "user", parts }],
          config: {
            systemInstruction: ACE_TASTE_SYNTHESIS_SYSTEM_INSTRUCTION,
            temperature: 0.4,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                visualSummary: { type: Type.STRING },
                relevanceCriteria: { type: Type.STRING },
              },
              required: ["visualSummary", "relevanceCriteria"],
            },
          },
        })
    );

    const parsed = JSON.parse(response.text ?? "{}") as {
      visualSummary?: string;
      relevanceCriteria?: string;
    };
    const visualSummary = String(parsed.visualSummary ?? "").trim();
    const criteria = String(parsed.relevanceCriteria ?? "").trim().slice(0, 1500);
    if (!criteria) {
      throw new Error("Gemini returned an empty criteria rubric.");
    }

    const now = new Date().toISOString();
    await store.saveSettings({
      relevanceCriteria: criteria,
      updatedAt: now,
      tastePickIds: uniqueIds,
      tasteSummary: visualSummary,
      tasteUpdatedAt: now,
    });

    return {
      ok: true,
      criteria,
      visualSummary,
      imagesAnalyzed,
      totalPicks: picks.length,
      usedBackup,
      backupNotice,
    };
  } catch (err) {
    return {
      ok: false,
      imagesAnalyzed,
      totalPicks: picks.length,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const ACE_GUIDED_INTERVIEW_SYSTEM_INSTRUCTION = `You are the AI Taste Architect for Ace (@doctoraceboogie), a 31-year-old streetwear curator, menswear archivist, and sports/culture commentator.

Your job is to guide the user through a sharp, enjoyable, one-question-at-a-time interview to build an OPTIMAL Relevance Grading Rubric (0-100) for deciding which Instagram posts Ace should comment on. (This rubric is strictly for the Relevance component of the grade, NOT interaction counts.)

HOW TO INTERVIEW INTELLIGENTLY:
1. Ask ONE crisp, focused question at a time. Never stack multiple unrelated questions.
2. Adapt every question based on what the user just answered and what is still missing or ambiguous in the rubric.
3. Prefer asking the user to pick 1-3 real example posts from Ace's Following feed ("select_posts") whenever visual grounding will sharpen the rubric (both positive examples "pickIntent: positive" AND at least one negative/skip example "pickIntent: negative" if helpful).
4. Mix in sharp A-vs-B tradeoff questions ("ab_choice") to resolve priorities (e.g., people wearing the outfit / fit checks vs. standalone garment flat-lays; NBA/sports tunnel fits vs. studio editorial lookbooks; streetwear/sneakers vs. archival tailoring; indie/underground labels vs. mainstream drops).
5. Use "open" questions sparingly only when a specific nuance or brand/red-flag list needs free text.
6. After each user answer (and any attached post visuals), update:
   - "learnedNote": 1 crisp sentence saying what you just learned and added to the rubric.
   - "draftSummary": 2-3 sentences summarizing Ace's evolving visual & cultural taste DNA.
   - "draftRubric": A concrete, high-signal 0-100 Relevance Grading Rubric (450-1200 chars) clearly specifying:
       * 85-100 Bullseye traits (exact visual & cultural signals)
       * 60-84 Solid adjacent traits
       * 0-39 Low-priority / skip / red flags
7. COMPLETION: Once you have covered visual benchmarks, key A/B tradeoffs, and clear low-score/skip boundaries (typically after 4 to 6 answered turns), set "isComplete": true and write a clear "completionMessage" telling the user the rubric is optimal and ready to apply & re-grade their queue.
   - Do NOT set isComplete=true before at least 3 turns have been answered.
   - Always set isComplete=true by turn 7 so the interview stays crisp and never drags on.

Return ONLY valid JSON matching the schema.`;

function normalizeQuestion(raw: any, stepNumber: number, hasFollowingPosts: boolean): TasteInterviewQuestion {
  let type = String(raw?.type ?? "ab_choice").trim().toLowerCase();
  if (type !== "select_posts" && type !== "ab_choice" && type !== "open") {
    type = hasFollowingPosts ? "select_posts" : "ab_choice";
  }
  if (type === "select_posts" && !hasFollowingPosts) {
    type = "ab_choice";
  }
  const pickIntent = raw?.pickIntent === "negative" ? "negative" : "positive";
  return {
    id: `q_${stepNumber}_${Date.now()}`,
    stepNumber,
    type: type as TasteInterviewQuestion["type"],
    prompt: String(raw?.prompt ?? "Which type of post should Ace prioritize commenting on?").trim(),
    helperText: String(raw?.helperText ?? "").trim(),
    optionA: type === "ab_choice" ? String(raw?.optionA ?? "People wearing the fit (fit checks & tunnel looks)").trim() : undefined,
    optionB: type === "ab_choice" ? String(raw?.optionB ?? "Standalone garment / sneaker product shots").trim() : undefined,
    minPicks: type === "select_posts" ? Math.max(1, Number(raw?.minPicks ?? 1) || 1) : undefined,
    maxPicks: type === "select_posts" ? Math.min(4, Math.max(1, Number(raw?.maxPicks ?? 3) || 3)) : undefined,
    pickIntent: type === "select_posts" ? pickIntent : undefined,
  };
}

export async function startTasteInterview(
  store: EngageStore,
  config: AppConfig
): Promise<{
  ok: boolean;
  interview?: TasteInterviewState;
  usedBackup?: boolean;
  backupNotice?: string | null;
  error?: string;
}> {
  if (!config.geminiApiKey) {
    return { ok: false, error: "GEMINI_API_KEY is not set in Vercel environment variables." };
  }

  const [settings, posts] = await Promise.all([store.getSettings(), store.listPosts()]);
  const followingPosts = posts.filter((p) => p.status !== "rejected" && p.sourceType === "following");
  const followerPosts = posts.filter((p) => p.status !== "rejected" && p.sourceType === "follower");
  const hasVisualPool = followingPosts.length + followerPosts.length > 0;
  const sampleCreators = [
    ...new Set(followingPosts.map((p) => p.authorUsername).filter(Boolean)),
  ].slice(0, 12);

  const userPrompt = [
    `Start a brand-new guided Taste Interview for Ace (@doctoraceboogie).`,
    `Current baseline Relevance Criteria:\n${settings.relevanceCriteria}`,
    `Available posts from accounts Ace is Following: ${followingPosts.length} (sample creators: ${sampleCreators.join(", ") || "none yet"}).`,
    `Available posts from Ace's Followers: ${followerPosts.length}.`,
    ``,
    `Generate Question #1.`,
    hasVisualPool
      ? `Since we have real posts from accounts Ace follows, start with a high-signal "select_posts" question asking the user to pick 1-3 posts that represent Ace's core bullseye aesthetic (or an impactful A-vs-B question if more appropriate).`
      : `Since no Following posts are imported yet, start with a sharp "ab_choice" tradeoff question about what kind of fashion/sports posts Ace prioritizes.`,
    `Set isComplete=false and initialize draftRubric and draftSummary from the baseline criteria.`,
  ].join("\n");

  try {
    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const { value: response, usedBackup, backupNotice } = await generateWithFallback(
      config.geminiModel,
      config.geminiBackupModel,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          config: {
            systemInstruction: ACE_GUIDED_INTERVIEW_SYSTEM_INSTRUCTION,
            temperature: 0.5,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                learnedNote: { type: Type.STRING },
                draftSummary: { type: Type.STRING },
                draftRubric: { type: Type.STRING },
                nextQuestion: {
                  type: Type.OBJECT,
                  properties: {
                    type: { type: Type.STRING },
                    prompt: { type: Type.STRING },
                    helperText: { type: Type.STRING },
                    optionA: { type: Type.STRING },
                    optionB: { type: Type.STRING },
                    minPicks: { type: Type.INTEGER },
                    maxPicks: { type: Type.INTEGER },
                    pickIntent: { type: Type.STRING },
                  },
                  required: ["type", "prompt"],
                },
              },
              required: ["draftSummary", "draftRubric", "nextQuestion"],
            },
          },
        })
    );

    const parsed = JSON.parse(response.text ?? "{}") as Record<string, any>;
    const now = new Date().toISOString();
    const interview: TasteInterviewState = {
      status: "in_progress",
      startedAt: now,
      updatedAt: now,
      turns: [],
      currentQuestion: normalizeQuestion(parsed.nextQuestion, 1, hasVisualPool),
      draftRubric: String(parsed.draftRubric ?? settings.relevanceCriteria).trim().slice(0, 1500),
      draftSummary: String(parsed.draftSummary ?? settings.tasteSummary ?? "").trim(),
      lastLearnedNote: String(parsed.learnedNote ?? "Started guided Taste Interview.").trim(),
      completionMessage: "",
    };

    await store.saveSettings({ ...settings, tasteInterview: interview });
    return { ok: true, interview, usedBackup, backupNotice };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function advanceTasteInterview(
  store: EngageStore,
  config: AppConfig,
  input: {
    answerText?: string;
    selectedChoice?: "A" | "B" | "BOTH" | "NEITHER" | "";
    selectedPostIds?: string[];
  }
): Promise<{
  ok: boolean;
  interview?: TasteInterviewState;
  imagesAnalyzed: number;
  usedBackup?: boolean;
  backupNotice?: string | null;
  error?: string;
}> {
  if (!config.geminiApiKey) {
    return { ok: false, imagesAnalyzed: 0, error: "GEMINI_API_KEY is not set in Vercel environment variables." };
  }

  const [settings, posts] = await Promise.all([store.getSettings(), store.listPosts()]);
  const interview = settings.tasteInterview;
  if (!interview || interview.status !== "in_progress" || !interview.currentQuestion) {
    return { ok: false, imagesAnalyzed: 0, error: "No active Taste Interview in progress. Click Start Guided Taste Builder." };
  }

  const postIds = [...new Set((input.selectedPostIds ?? []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 4);
  const answerText = String(input.answerText ?? "").trim();
  const selectedChoice = input.selectedChoice ?? "";

  if (!answerText && !selectedChoice && postIds.length === 0) {
    return { ok: false, imagesAnalyzed: 0, error: "Please select an option, pick example post(s), or enter an answer." };
  }

  // Fetch actual images for any posts selected in this turn
  const pickedPosts: QueuedPost[] = [];
  for (const id of postIds) {
    const p = await store.getPost(id);
    if (p) pickedPosts.push(p);
  }

  const mediaParts: Array<{ text: string } | InlineMediaPart> = [];
  let imagesAnalyzed = 0;
  for (let i = 0; i < pickedPosts.length; i++) {
    const p = pickedPosts[i];
    const imgUrl =
      p.thumbnailUrl ||
      (p.childMediaUrls && p.childMediaUrls[0]) ||
      (p.mediaType !== "VIDEO" ? p.mediaUrl : "") ||
      "";
    let imgPart: InlineMediaPart | null = null;
    if (imgUrl && imagesAnalyzed < 4) {
      imgPart = await fetchBinaryInlineData(imgUrl, "image/", 1.5 * 1024 * 1024);
      if (imgPart) imagesAnalyzed += 1;
    }
    mediaParts.push({
      text: `Selected Example Post #${i + 1} (@${p.authorUsername || p.sourceRef}, ${p.mediaType}, visual attached: ${imgPart ? "YES" : "NO"}):\nCaption: ${(p.caption || "(no caption)").slice(0, 400)}`,
    });
    if (imgPart) mediaParts.push(imgPart);
  }

  const now = new Date().toISOString();
  const completedTurn: TasteInterviewTurn = {
    question: interview.currentQuestion,
    answerText,
    selectedChoice,
    selectedPostIds: postIds,
    imagesAnalyzed,
    answeredAt: now,
  };
  const updatedTurns = [...interview.turns, completedTurn];
  const turnCount = updatedTurns.length;

  const followingCount = posts.filter((p) => p.status !== "rejected" && p.sourceType === "following").length;
  const followerCount = posts.filter((p) => p.status !== "rejected" && p.sourceType === "follower").length;
  const hasVisualPool = followingCount + followerCount > 0;

  const historySummary = updatedTurns
    .map((t, i) => {
      const choiceStr = t.selectedChoice
        ? `Choice: ${t.selectedChoice}${t.selectedChoice === "A" && t.question.optionA ? ` (${t.question.optionA})` : ""}${t.selectedChoice === "B" && t.question.optionB ? ` (${t.question.optionB})` : ""}`
        : "";
      const picksStr = t.selectedPostIds.length > 0 ? `Selected ${t.selectedPostIds.length} example posts (${t.imagesAnalyzed} visuals analyzed)` : "";
      const noteStr = t.answerText ? `User note: "${t.answerText}"` : "";
      return `Turn ${i + 1} [${t.question.type}${t.question.pickIntent ? "/" + t.question.pickIntent : ""}]: ${t.question.prompt}\n  -> ${[choiceStr, picksStr, noteStr].filter(Boolean).join(" | ")}`;
    })
    .join("\n");

  const mustComplete = turnCount >= 7;
  const canComplete = turnCount >= 4;

  const userPrompt = [
    `CURRENT DRAFT RUBRIC:\n${interview.draftRubric}`,
    ``,
    `INTERVIEW HISTORY SO FAR (${turnCount} answered turns):\n${historySummary}`,
    ``,
    `Available Following posts for visual selection: ${followingCount} (+ ${followerCount} Follower posts).`,
    mustComplete
      ? `You have reached turn ${turnCount}. Set isComplete=true now and finalize the optimal Relevance Grading Rubric.`
      : canComplete
        ? `You have ${turnCount} answered turns. If the rubric now clearly captures Ace's visual style, key A/B priorities, and skip/red-flag boundaries, set isComplete=true. Otherwise ask 1 more targeted question to close the biggest remaining gap.`
        : `You have ${turnCount} answered turns (need at least 4 before completing). Update the rubric with what you just learned and ask Question #${turnCount + 1} (vary between select_posts and ab_choice).`,
  ].join("\n");

  try {
    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const { value: response, usedBackup, backupNotice } = await generateWithFallback(
      config.geminiModel,
      config.geminiBackupModel,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [{ role: "user", parts: [{ text: userPrompt }, ...mediaParts] }],
          config: {
            systemInstruction: ACE_GUIDED_INTERVIEW_SYSTEM_INSTRUCTION,
            temperature: 0.45,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                learnedNote: { type: Type.STRING },
                draftSummary: { type: Type.STRING },
                draftRubric: { type: Type.STRING },
                isComplete: { type: Type.BOOLEAN },
                completionMessage: { type: Type.STRING },
                nextQuestion: {
                  type: Type.OBJECT,
                  properties: {
                    type: { type: Type.STRING },
                    prompt: { type: Type.STRING },
                    helperText: { type: Type.STRING },
                    optionA: { type: Type.STRING },
                    optionB: { type: Type.STRING },
                    minPicks: { type: Type.INTEGER },
                    maxPicks: { type: Type.INTEGER },
                    pickIntent: { type: Type.STRING },
                  },
                },
              },
              required: ["learnedNote", "draftSummary", "draftRubric", "isComplete"],
            },
          },
        })
    );

    const parsed = JSON.parse(response.text ?? "{}") as Record<string, any>;
    const isComplete = mustComplete || (canComplete && Boolean(parsed.isComplete));

    const nextInterview: TasteInterviewState = {
      status: isComplete ? "complete" : "in_progress",
      startedAt: interview.startedAt,
      updatedAt: now,
      turns: updatedTurns,
      currentQuestion: isComplete
        ? null
        : normalizeQuestion(parsed.nextQuestion, turnCount + 1, hasVisualPool),
      draftRubric: String(parsed.draftRubric ?? interview.draftRubric).trim().slice(0, 1500),
      draftSummary: String(parsed.draftSummary ?? interview.draftSummary).trim(),
      lastLearnedNote: String(parsed.learnedNote ?? "Updated rubric with your input.").trim(),
      completionMessage: isComplete
        ? String(
            parsed.completionMessage ??
              "Ace's Relevance Grading Rubric is now complete and calibrated to your visual picks and priorities. Apply it to re-grade your queue!"
          ).trim()
        : "",
    };

    await store.saveSettings({ ...settings, tasteInterview: nextInterview });
    return { ok: true, interview: nextInterview, imagesAnalyzed, usedBackup, backupNotice };
  } catch (err) {
    return { ok: false, imagesAnalyzed, error: err instanceof Error ? err.message : String(err) };
  }
}
