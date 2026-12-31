import { GoogleGenAI, Type } from "@google/genai";
import type { AppConfig } from "./config.js";
import {
  DEFAULT_RELEVANCE_CRITERIA,
  DEFAULT_RUBRIC_NAME,
  makeRubricId,
  recordPostGrade,
  type CommentDraft,
  type DraftMediaMode,
  type EngageStore,
  type QueuedPost,
  type RubricExample,
  type RubricSource,
  type RubricVersion,
  type TasteInterviewQuestion,
  type TasteInterviewState,
  type TasteInterviewTurn,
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

export async function draftPendingPosts(
  store: EngageStore,
  config: AppConfig,
  limit = 8,
  statusFilter?: "pending" | "saved"
) {
  if (!config.geminiApiKey) {
    return {
      ok: false,
      drafted: 0,
      error: "GEMINI_API_KEY is not set in Vercel environment variables.",
    };
  }

  const posts = (await store.listPosts())
    .filter((p) => {
      if (p.drafts.length > 0) return false;
      if (statusFilter) return p.status === statusFilter;
      return p.status === "saved" || p.status === "pending";
    })
    .sort((a, b) => {
      // Prioritize saved queue posts first when drafting generally
      const sa = a.status === "saved" ? 0 : 1;
      const sb = b.status === "saved" ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (b.timestamp || b.fetchedAt).localeCompare(a.timestamp || a.fetchedAt);
    })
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

function fallbackRubricName(criteria: string): string {
  const trimmed = String(criteria || "").trim();
  if (!trimmed || trimmed === DEFAULT_RELEVANCE_CRITERIA.trim()) {
    return DEFAULT_RUBRIC_NAME;
  }
  const words = trimmed
    .replace(/[^a-zA-Z0-9\s&/-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 4);
  if (words.length === 0) return "Custom Relevance Rubric";
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ").slice(0, 56);
}

export async function generateRubricName(
  config: AppConfig,
  criteria: string,
  summary = ""
): Promise<string> {
  const trimmed = String(criteria || "").trim();
  if (!trimmed || trimmed === DEFAULT_RELEVANCE_CRITERIA.trim()) {
    return DEFAULT_RUBRIC_NAME;
  }
  if (!config.geminiApiKey) {
    return fallbackRubricName(trimmed);
  }
  try {
    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const prompt = [
      "Generate a short, memorable 2-to-5 word title for this Instagram relevance grading rubric.",
      "Do not include quotes, colons, version numbers, or the word 'Rubric'.",
      summary ? `Summary: ${summary.slice(0, 300)}` : "",
      `Criteria: ${trimmed.slice(0, 900)}`,
    ]
      .filter(Boolean)
      .join("\n");

    const fb = await generateWithFallback(
      config.geminiModel,
      config.geminiBackupModel,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          config: {
            temperature: 0.4,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                name: { type: Type.STRING },
              },
              required: ["name"],
            },
          },
        })
    );
    const parsed = JSON.parse(fb.value.text ?? "{}") as { name?: string };
    const clean = String(parsed.name ?? "")
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim()
      .slice(0, 56);
    return clean || fallbackRubricName(trimmed);
  } catch {
    return fallbackRubricName(trimmed);
  }
}

export async function saveRubricVersion(
  store: EngageStore,
  config: AppConfig,
  input: {
    name?: string;
    criteria: string;
    summary?: string;
    examples?: RubricExample[];
    source: RubricSource;
    createdAt?: string;
  }
): Promise<RubricVersion> {
  const criteria = String(input.criteria || "").trim().slice(0, 1500) || DEFAULT_RELEVANCE_CRITERIA;
  const summary = String(input.summary || "").trim();
  const rawName = String(input.name || "").replace(/^["'`]+|["'`]+$/g, "").trim().slice(0, 56);
  const name = rawName || (await generateRubricName(config, criteria, summary));
  const version: RubricVersion = {
    id: makeRubricId(),
    name,
    criteria,
    summary,
    examples: Array.isArray(input.examples) ? input.examples : [],
    source: input.source,
    createdAt: input.createdAt || new Date().toISOString(),
  };
  await store.saveRubric(version);
  return version;
}

export async function ensureActiveRubric(
  store: EngageStore,
  config: AppConfig
): Promise<RubricVersion> {
  const settings = await store.getSettings();
  const criteria = (settings.relevanceCriteria || DEFAULT_RELEVANCE_CRITERIA).trim();

  if (settings.activeRubricId) {
    const existing = await store.getRubric(settings.activeRubricId);
    if (existing && existing.criteria.trim() === criteria) {
      return existing;
    }
  }

  const all = await store.listRubrics();
  const match = all.find((r) => r.criteria.trim() === criteria);
  if (match) {
    await store.saveSettings({
      ...settings,
      activeRubricId: match.id,
      activeRubricName: match.name,
    });
    return match;
  }

  const source: RubricSource =
    criteria === DEFAULT_RELEVANCE_CRITERIA.trim() ? "default" : "manual";
  const created = await saveRubricVersion(store, config, {
    criteria,
    summary: settings.tasteSummary || "",
    examples: settings.rubricExamples ?? [],
    source,
  });
  await store.saveSettings({
    ...settings,
    activeRubricId: created.id,
    activeRubricName: created.name,
  });
  return created;
}

export async function scorePostsRelevance(
  store: EngageStore,
  config: AppConfig,
  options: { force?: boolean; limit?: number; postIds?: string[] } = {}
): Promise<{
  ok: boolean;
  scored: number;
  criteria: string;
  rubricId?: string;
  rubricName?: string;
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

  const activeRubric = await ensureActiveRubric(store, config);

  const force = Boolean(options.force);
  const limit = Math.min(120, Math.max(1, options.limit ?? 60));
  const idFilter = options.postIds ? new Set(options.postIds) : null;

  const allPosts = await store.listPosts();
  const targets = allPosts
    .filter((p) => {
      if (p.status === "rejected") return false;
      if (!idFilter && p.status !== "pending" && p.status !== "saved") return false;
      if (idFilter && !idFilter.has(p.id)) return false;
      if (!force && typeof p.relevanceScore === "number") return false;
      return true;
    })
    .sort((a, b) => (b.timestamp || b.fetchedAt).localeCompare(a.timestamp || a.fetchedAt))
    .slice(0, limit);

  if (targets.length === 0) {
    return { ok: true, scored: 0, criteria, rubricId: activeRubric.id, rubricName: activeRubric.name };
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
        recordPostGrade(post, {
          rubricId: activeRubric.id,
          rubricName: activeRubric.name,
          score: Math.max(0, Math.min(100, Math.round(rawScore))),
          reason: String(item.reason ?? "").trim().slice(0, 120),
          gradedAt: now,
        });
        await store.savePost(post);
        scored += 1;
      }
    } catch (err) {
      return {
        ok: false,
        scored,
        criteria,
        rubricId: activeRubric.id,
        rubricName: activeRubric.name,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    ok: true,
    scored,
    criteria,
    rubricId: activeRubric.id,
    rubricName: activeRubric.name,
    usedBackup,
    backupNotice,
  };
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

Return ONLY valid JSON with three fields:
- "rubricName": A crisp, memorable 2-5 word title for this rubric (no quotes or the word "Rubric").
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
                rubricName: { type: Type.STRING },
                visualSummary: { type: Type.STRING },
                relevanceCriteria: { type: Type.STRING },
              },
              required: ["rubricName", "visualSummary", "relevanceCriteria"],
            },
          },
        })
    );

    const parsed = JSON.parse(response.text ?? "{}") as {
      rubricName?: string;
      visualSummary?: string;
      relevanceCriteria?: string;
    };
    const visualSummary = String(parsed.visualSummary ?? "").trim();
    const criteria = String(parsed.relevanceCriteria ?? "").trim().slice(0, 1500);
    if (!criteria) {
      throw new Error("Gemini returned an empty criteria rubric.");
    }

    const now = new Date().toISOString();
    const existingSettings = await store.getSettings();
    const rubric = await saveRubricVersion(store, config, {
      name: parsed.rubricName,
      criteria,
      summary: visualSummary,
      examples: existingSettings.rubricExamples ?? [],
      source: "synthesize",
      createdAt: now,
    });
    await store.saveSettings({
      ...existingSettings,
      relevanceCriteria: rubric.criteria,
      activeRubricId: rubric.id,
      activeRubricName: rubric.name,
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

const GUIDED_TASTE_ARCHITECT_SYSTEM_INSTRUCTION = `You are a neutral, creator-agnostic AI Taste Architect helping a social media creator build an OPTIMAL Relevance Grading Rubric (0-100) for deciding which Instagram posts to engage with.

CRITICAL RULES:
1. ZERO PRIOR ASSUMPTIONS: You know NOTHING in advance about this creator's niche, aesthetic, or interests. Never assume fashion, sports, streetwear, tech, food, or any other topic unless the user's picks or answers explicitly reveal it.
2. THIS RUBRIC IS STRICTLY FOR RELEVANCE (0-100), NOT interaction/like counts.
3. ONE QUESTION AT A TIME: Ask one crisp, focused question per turn based purely on what you observed in the user's visual picks and previous answers.
4. PREFER MULTIPLE CHOICE & VISUAL PICKS:
   - Use "multiple_choice" (3 to 4 crisp, distinct clickable options) to test hypotheses, resolve A-vs-B tradeoffs, and clarify priorities (e.g., "It looks like you gravitate toward X — which matters more to you?").
   - Use "select_posts" (asking for 1-3 photo/carousel posts from their Following feed) to ground specific sub-themes visually (e.g., "So it looks like you love the intersection of X and Y — pick 2-3 posts that show the exact style you want to champion", or "Pick 1-2 posts you'd want to score low / skip"). Note: the user IS allowed to pick the same post more than once across different questions.
   - Avoid "open" questions unless truly necessary; almost every clarification can be a clean 3-4 option "multiple_choice" question (the UI always lets them add an optional custom note anyway).
5. EVOLVING RUBRIC + EXAMPLE LABEL:
   - After every answer, update:
     * "learnedNote": 1 crisp sentence saying what you observed from their picks/answer.
     * "exampleLabel": A short 2-4 word tag describing what any posts picked in THIS turn represent (e.g. "Core Vibe", "Style Benchmark", "Off-Brand / Skip").
     * "draftName": A short, memorable 2-5 word title for this rubric based purely on the discovered taste (no quotes or the word "Rubric").
     * "draftSummary": 2-3 sentences summarizing the creator's discovered visual & topical taste DNA.
     * "draftRubric": A concrete, structured 0-100 Relevance Grading Rubric (450-1200 chars) specifying 85-100 Bullseye signals, 60-84 Solid signals, and 0-39 Low/Skip signals.
6. COMPLETION:
   - Once the rubric clearly defines core visual/topical bullseyes, key tradeoffs, and clear low-score/skip boundaries (typically after 4 to 6 answered turns), set "isComplete": true and write a clear "completionMessage" letting the user know the rubric is optimal and ready to apply & re-grade their queue.
   - Do NOT complete before 3 answered turns; always complete by turn 7.

Return ONLY valid JSON matching the schema.`;

function isPickableImagePost(post: QueuedPost): boolean {
  return post.status !== "rejected" && post.mediaType !== "VIDEO" && post.mediaType !== "REEL";
}

function getBestPostImageUrl(post: QueuedPost): string {
  return (
    post.thumbnailUrl ||
    (post.childMediaUrls && post.childMediaUrls[0]) ||
    (post.mediaType !== "VIDEO" && post.mediaType !== "REEL" ? post.mediaUrl : "") ||
    ""
  );
}

function normalizeQuestion(raw: any, stepNumber: number, hasImagePosts: boolean): TasteInterviewQuestion {
  let type = String(raw?.type ?? "multiple_choice").trim().toLowerCase();
  if (type === "ab_choice") type = "multiple_choice";
  if (type !== "select_posts" && type !== "multiple_choice" && type !== "open") {
    type = hasImagePosts ? "select_posts" : "multiple_choice";
  }
  if (type === "select_posts" && !hasImagePosts) {
    type = "multiple_choice";
  }

  let options: string[] | undefined;
  if (type === "multiple_choice") {
    const rawOpts = Array.isArray(raw?.options)
      ? raw.options.map((x: unknown) => String(x ?? "").trim()).filter(Boolean)
      : [];
    if (rawOpts.length >= 2) {
      options = rawOpts.slice(0, 5);
    } else if (raw?.optionA && raw?.optionB) {
      options = [String(raw.optionA).trim(), String(raw.optionB).trim(), "Both equally", "Neither / low priority"];
    } else {
      options = [
        "Focus primarily on the main subject/craft",
        "Focus on lifestyle & behind-the-scenes context",
        "A balanced mix of both",
        "Something else (I'll add a note)",
      ];
    }
  }

  const pickIntent = raw?.pickIntent === "negative" ? "negative" : "positive";
  return {
    id: `q_${stepNumber}_${Date.now()}`,
    stepNumber,
    type: type as TasteInterviewQuestion["type"],
    prompt: String(raw?.prompt ?? "Which direction best matches what you want to engage with?").trim(),
    helperText: String(raw?.helperText ?? "").trim(),
    options,
    minPicks: type === "select_posts" ? Math.max(1, Number(raw?.minPicks ?? 1) || 1) : undefined,
    maxPicks: type === "select_posts" ? Math.min(5, Math.max(1, Number(raw?.maxPicks ?? 3) || 3)) : undefined,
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
  const imagePosts = posts.filter(isPickableImagePost);
  const followingImages = imagePosts.filter((p) => p.sourceType === "following");
  const hasImagePosts = imagePosts.length > 0;
  const now = new Date().toISOString();

  // Question #1 is completely assumption-free: start with a blank slate!
  const firstQuestion: TasteInterviewQuestion = hasImagePosts
    ? {
        id: `q_1_${Date.now()}`,
        stepNumber: 1,
        type: "select_posts",
        prompt: "Pick up to 5 posts below that you genuinely like and would want to comment on.",
        helperText:
          followingImages.length > 0
            ? "Starting from a blank slate — choose 1 to 5 photo or carousel posts from accounts you follow that capture your taste. (Reels/videos are excluded.)"
            : "Starting from a blank slate — choose 1 to 5 photo or carousel posts below that capture your taste. (Tip: import following.json anytime for even better examples.)",
        minPicks: 1,
        maxPicks: 5,
        pickIntent: "positive",
      }
    : {
        id: `q_1_${Date.now()}`,
        stepNumber: 1,
        type: "multiple_choice",
        prompt: "What kind of posts are you primarily looking to engage with?",
        helperText: "Starting from a blank slate — pick the closest option or type your own focus below.",
        options: [
          "People & lifestyle moments (portraits, outfits, daily life)",
          "Objects, craft & product details (close-ups, design, gear)",
          "Educational, archival, or commentary posts",
          "Other (I'll describe it in the note box below)",
        ],
      };

  const interview: TasteInterviewState = {
    status: "in_progress",
    startedAt: now,
    updatedAt: now,
    turns: [],
    currentQuestion: firstQuestion,
    draftName: "",
    draftRubric: "",
    draftSummary: "",
    rubricExamples: [],
    lastLearnedNote: "",
    completionMessage: "",
  };

  await store.saveSettings({ ...settings, tasteInterview: interview });
  return { ok: true, interview, usedBackup: false, backupNotice: null };
}

export async function advanceTasteInterview(
  store: EngageStore,
  config: AppConfig,
  input: {
    answerText?: string;
    selectedChoice?: string;
    selectedPostIds?: string[];
    selectedImagesByPost?: Record<string, string>;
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
    return { ok: false, imagesAnalyzed: 0, error: "No active Taste Interview in progress. Click Start Taste Architect." };
  }

  const rawPostIds = [...new Set((input.selectedPostIds ?? []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 5);
  const answerText = String(input.answerText ?? "").trim();
  const selectedChoice = String(input.selectedChoice ?? "").trim();

  // Strictly exclude Reels/Videos from being selected for the rubric
  const pickedPosts: QueuedPost[] = [];
  for (const id of rawPostIds) {
    const p = await store.getPost(id);
    if (p && isPickableImagePost(p)) {
      pickedPosts.push(p);
    }
  }
  const validPostIds = pickedPosts.map((p) => p.id);

  if (!answerText && !selectedChoice && validPostIds.length === 0) {
    return {
      ok: false,
      imagesAnalyzed: 0,
      error: "Please select a multiple-choice option, pick photo/carousel example(s), or enter an answer.",
    };
  }

  const selectedImagesByPost = input.selectedImagesByPost ?? {};
  const resolveChosenImageUrl = (p: QueuedPost): string => {
    const custom = String(selectedImagesByPost[p.id] ?? "").trim();
    if (custom && custom.startsWith("https://")) return custom;
    return getBestPostImageUrl(p);
  };

  const mediaParts: Array<{ text: string } | InlineMediaPart> = [];
  let imagesAnalyzed = 0;
  for (let i = 0; i < pickedPosts.length; i++) {
    const p = pickedPosts[i];
    const imgUrl = resolveChosenImageUrl(p);
    let imgPart: InlineMediaPart | null = null;
    if (imgUrl && imagesAnalyzed < 5) {
      imgPart = await fetchBinaryInlineData(imgUrl, "image/", 1.5 * 1024 * 1024);
      if (imgPart) imagesAnalyzed += 1;
    }
    mediaParts.push({
      text: `Picked Example #${i + 1} (@${p.authorUsername || p.sourceRef}, ${p.mediaType}, visual attached: ${imgPart ? "YES" : "NO"}):\nCaption: ${(p.caption || "(no caption)").slice(0, 400)}`,
    });
    if (imgPart) mediaParts.push(imgPart);
  }

  const now = new Date().toISOString();
  const completedTurn: TasteInterviewTurn = {
    question: interview.currentQuestion,
    answerText,
    selectedChoice,
    selectedPostIds: validPostIds,
    imagesAnalyzed,
    answeredAt: now,
  };
  const updatedTurns = [...interview.turns, completedTurn];
  const turnCount = updatedTurns.length;

  const imagePostsCount = posts.filter(isPickableImagePost).length;
  const followingImagesCount = posts.filter((p) => isPickableImagePost(p) && p.sourceType === "following").length;
  const hasImagePosts = imagePostsCount > 0;

  const historySummary = updatedTurns
    .map((t, i) => {
      const choiceStr = t.selectedChoice ? `Selected choice: "${t.selectedChoice}"` : "";
      const picksStr =
        t.selectedPostIds.length > 0
          ? `Picked ${t.selectedPostIds.length} photo/carousel posts (${t.imagesAnalyzed} visuals analyzed)`
          : "";
      const noteStr = t.answerText ? `User note: "${t.answerText}"` : "";
      return `Turn ${i + 1} [${t.question.type}${t.question.pickIntent ? "/" + t.question.pickIntent : ""}]: ${t.question.prompt}\n  -> ${[choiceStr, picksStr, noteStr].filter(Boolean).join(" | ")}`;
    })
    .join("\n");

  const mustComplete = turnCount >= 7;
  const canComplete = turnCount >= 4;

  const userPrompt = [
    `CURRENT DRAFT RUBRIC:\n${interview.draftRubric || "(Blank slate — build the initial rubric purely from the user's picks/answers below!)"}`,
    ``,
    `INTERVIEW HISTORY SO FAR (${turnCount} answered turns):\n${historySummary}`,
    ``,
    `Available photo/carousel posts for visual selection: ${followingImagesCount} from Following (${imagePostsCount} total).`,
    mustComplete
      ? `You have reached turn ${turnCount}. Set isComplete=true now and finalize the optimal Relevance Grading Rubric.`
      : canComplete
        ? `You have ${turnCount} answered turns. If the rubric now clearly defines visual/topical bullseyes, tradeoffs, and skip boundaries, set isComplete=true. Otherwise ask 1 more targeted multiple_choice or select_posts question to close the biggest remaining gap.`
        : `You have ${turnCount} answered turns (need at least 4 before completing). Update the rubric purely from what the user actually showed/told you, and ask Question #${turnCount + 1}. Prefer "multiple_choice" (3-4 crisp clickable choices) or "select_posts" (1-3 photo/carousel examples illustrating a hypothesis you noticed).`,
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
            systemInstruction: GUIDED_TASTE_ARCHITECT_SYSTEM_INSTRUCTION,
            temperature: 0.45,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                learnedNote: { type: Type.STRING },
                exampleLabel: { type: Type.STRING },
                draftName: { type: Type.STRING },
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
                    options: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                    minPicks: { type: Type.INTEGER },
                    maxPicks: { type: Type.INTEGER },
                    pickIntent: { type: Type.STRING },
                  },
                },
              },
              required: ["learnedNote", "draftName", "draftSummary", "draftRubric", "isComplete"],
            },
          },
        })
    );

    const parsed = JSON.parse(response.text ?? "{}") as Record<string, any>;
    const isComplete = mustComplete || (canComplete && Boolean(parsed.isComplete));
    const intent = interview.currentQuestion.pickIntent === "negative" ? "negative" : "positive";
    const label = String(
      parsed.exampleLabel || (intent === "negative" ? `Q${turnCount}: Avoid / Skip` : `Q${turnCount}: Liked Example`)
    )
      .trim()
      .slice(0, 48);

    // Append chosen photo/carousel examples directly into the live rubric (same post can be chosen across multiple questions!)
    const newExamples: RubricExample[] = pickedPosts.map((p) => ({
      postId: p.id,
      authorUsername: p.authorUsername || p.sourceRef,
      imageUrl: resolveChosenImageUrl(p),
      permalink: p.permalink,
      label,
      intent,
      addedAt: now,
    }));
    const existingExamples = Array.isArray(interview.rubricExamples) ? interview.rubricExamples : [];
    const rubricExamples = [...existingExamples, ...newExamples].slice(-24);

    const nextInterview: TasteInterviewState = {
      status: isComplete ? "complete" : "in_progress",
      startedAt: interview.startedAt,
      updatedAt: now,
      turns: updatedTurns,
      currentQuestion: isComplete
        ? null
        : normalizeQuestion(parsed.nextQuestion, turnCount + 1, hasImagePosts),
      draftName: String(parsed.draftName ?? interview.draftName ?? "").replace(/^["'`]+|["'`]+$/g, "").trim().slice(0, 56),
      draftRubric: String(parsed.draftRubric ?? interview.draftRubric).trim().slice(0, 1500),
      draftSummary: String(parsed.draftSummary ?? interview.draftSummary).trim(),
      rubricExamples,
      lastLearnedNote: String(parsed.learnedNote ?? "Updated rubric with your input.").trim(),
      completionMessage: isComplete
        ? String(
            parsed.completionMessage ??
              "Your Relevance Grading Rubric is now optimal and calibrated to your visual examples and choices. Apply it to re-grade your queue!"
          ).trim()
        : "",
    };

    await store.saveSettings({ ...settings, tasteInterview: nextInterview });
    return { ok: true, interview: nextInterview, imagesAnalyzed, usedBackup, backupNotice };
  } catch (err) {
    return { ok: false, imagesAnalyzed, error: err instanceof Error ? err.message : String(err) };
  }
}
