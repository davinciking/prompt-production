import { GoogleGenAI, Type } from "@google/genai";
import type { AppConfig } from "./config.js";
import { generateWithFallback } from "./gemini.js";
import {
  computePercentile,
  computePostScores,
  DEFAULT_V2_PROFILES,
  TOTAL_SCORE_WEIGHTS,
  V2_LABEL_REWARDS,
  type EngageStore,
  type PostStatus,
  type QueuedPost,
  type V2Label,
  type V2MemoryEntry,
  type V2PostGrade,
  type V2PostStatusEntry,
  type V2PostVector,
  type V2PrecedentRef,
  type V2Profile,
  type V2VectorMediaMode,
  type WatchedAccount,
  type WatchedHashtag,
} from "./store.js";

export const V2_MIN_SEED_LABELS = 10;
export const V2_MIN_POSITIVES = 2;
export const V2_MIN_NEGATIVES = 2;

const V2_EMBEDDING_MODELS = ["gemini-embedding-001", "text-embedding-004"];

export function sanitizeProfileId(raw: string): string {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean || "zach";
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!denom || !Number.isFinite(denom)) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

export interface KnnScoreResult {
  vectorScore: number;
  posPrecedents: V2PrecedentRef[];
  negPrecedents: V2PrecedentRef[];
}

/**
 * Similarity-weighted k-Nearest Neighbors over all labeled memory vectors.
 * Returns a 0-100 Taste Similarity Score plus the closest positive & negative precedents
 * for dynamic few-shot RAG retrieval.
 */
export function computeV2KnnScore(
  targetEmbedding: number[],
  memoryWithVectors: Array<{ entry: V2MemoryEntry; embedding: number[] }>,
  excludePostId?: string,
  k = 12
): KnnScoreResult {
  const scored = memoryWithVectors
    .filter((m) => m.entry.postId !== excludePostId && m.embedding.length > 0)
    .map((m) => ({
      entry: m.entry,
      similarity: cosineSimilarity(targetEmbedding, m.embedding),
    }))
    .sort((a, b) => b.similarity - a.similarity);

  if (scored.length === 0) {
    return { vectorScore: 50, posPrecedents: [], negPrecedents: [] };
  }

  const topK = scored.slice(0, k);
  let weightedSum = 0;
  let weightTotal = 0;

  for (const item of topK) {
    const simPos = Math.max(0.02, item.similarity);
    const weight = simPos * simPos;
    weightedSum += weight * item.entry.reward;
    weightTotal += weight;
  }

  const raw = weightTotal > 0 ? weightedSum / weightTotal : 0; // [-1, +1]
  const vectorScore = Math.max(0, Math.min(100, Math.round(((raw + 1) / 2) * 100)));

  const toRef = (item: { entry: V2MemoryEntry; similarity: number }): V2PrecedentRef => ({
    postId: item.entry.postId,
    label: item.entry.label,
    authorUsername: item.entry.authorUsername,
    similarity: Math.round(item.similarity * 1000) / 1000,
    visualFingerprint: item.entry.visualFingerprint,
    permalink: item.entry.permalink,
  });

  const posPrecedents = scored
    .filter((s) => s.entry.label === "comment" || s.entry.label === "save")
    .slice(0, 3)
    .map(toRef);

  const negPrecedents = scored
    .filter((s) => s.entry.label === "pass" || s.entry.label === "reject")
    .slice(0, 2)
    .map(toRef);

  return { vectorScore, posPrecedents, negPrecedents };
}

async function fetchBinaryBase64(
  url: string,
  allowedPrefix: "image/" | "video/",
  maxBytes: number
): Promise<{ mimeType: string; data: string; byteLength: number } | null> {
  if (!url) return null;
  try {
    const res = await fetch(url, { headers: { "User-Agent": "AceEngageCopilot/2.0" } });
    if (!res.ok) return null;
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > maxBytes) return null;
    const mimeType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!mimeType.startsWith(allowedPrefix)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) return null;
    return { mimeType, data: buf.toString("base64"), byteLength: buf.length };
  } catch {
    return null;
  }
}

function getBestThumbUrl(post: QueuedPost): string {
  return (
    post.thumbnailUrl ||
    (post.childMediaUrls && post.childMediaUrls[0]) ||
    (post.mediaType !== "VIDEO" && post.mediaType !== "REEL" ? post.mediaUrl : "") ||
    ""
  );
}

interface FingerprintResult {
  visualFingerprint: string;
  mediaMode: V2VectorMediaMode;
  slidesEmbedded: number;
  totalSlides: number;
}

const MAX_CAROUSEL_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_SLIDE_BYTES = 2.5 * 1024 * 1024;

async function generateVisualFingerprint(
  ai: GoogleGenAI,
  config: AppConfig,
  post: QueuedPost
): Promise<FingerprintResult> {
  const capFallback = () => {
    const cap = (post.caption || "").replace(/\s+/g, " ").trim().slice(0, 260);
    return cap ? `Caption-only: ${cap}` : `${post.mediaType} post by @${post.authorUsername || post.sourceRef}`;
  };

  // 1. Video / Reel: watch the actual mp4 (up to 12 MB), fallback to cover frame
  if (post.mediaType === "VIDEO" || post.mediaType === "REEL") {
    if (post.mediaUrl) {
      const vid = await fetchBinaryBase64(post.mediaUrl, "video/", 12 * 1024 * 1024);
      if (vid) {
        try {
          const fb = await generateWithFallback(
            config.geminiModel,
            config.geminiBackupModel,
            (model) =>
              ai.models.generateContent({
                model,
                contents: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: "Watch this Instagram Reel/video and summarize it objectively in 2-3 concise sentences (35-65 words): what happens, outfits/garments/footwear/objects shown, setting, visual style, and any clear spoken or on-screen hook. No fluff.",
                      },
                      { inlineData: { mimeType: vid.mimeType, data: vid.data } },
                    ],
                  },
                ],
                config: { temperature: 0.2 },
              })
          );
          const text = String(fb.value.text ?? "").replace(/\s+/g, " ").trim().slice(0, 420);
          if (text) {
            return { visualFingerprint: text, mediaMode: "video", slidesEmbedded: 1, totalSlides: 1 };
          }
        } catch {
          // Fall through to cover frame
        }
      }
    }

    if (post.thumbnailUrl) {
      const thumb = await fetchBinaryBase64(post.thumbnailUrl, "image/", 2.5 * 1024 * 1024);
      if (thumb) {
        try {
          const fb = await generateWithFallback(
            config.geminiModel,
            config.geminiBackupModel,
            (model) =>
              ai.models.generateContent({
                model,
                contents: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: "Describe this Instagram video cover frame objectively in 1-2 concise sentences (20-40 words): main subject, clothing/footwear/objects, setting, and visual style. No fluff.",
                      },
                      { inlineData: { mimeType: thumb.mimeType, data: thumb.data } },
                    ],
                  },
                ],
                config: { temperature: 0.2 },
              })
          );
          const text = String(fb.value.text ?? "").replace(/\s+/g, " ").trim().slice(0, 320);
          if (text) {
            return { visualFingerprint: text, mediaMode: "cover_only", slidesEmbedded: 1, totalSlides: 1 };
          }
        } catch {
          // Fall through
        }
      }
    }

    return { visualFingerprint: capFallback(), mediaMode: "caption_only", slidesEmbedded: 0, totalSlides: 1 };
  }

  // 2. Carousel: fetch ALL slides in parallel (no slide count cap, only 16 MB inline payload guard)
  if (post.mediaType === "CAROUSEL_ALBUM" && Array.isArray(post.childMediaUrls) && post.childMediaUrls.length > 0) {
    const urls = post.childMediaUrls;
    const totalSlides = urls.length;
    const fetched = await Promise.all(
      urls.map((u) => fetchBinaryBase64(u, "image/", MAX_SINGLE_SLIDE_BYTES))
    );

    const inlineParts: Array<{ inlineData: { mimeType: string; data: string } }> = [];
    let totalBytes = 0;
    for (const item of fetched) {
      if (!item) continue;
      if (totalBytes + item.byteLength > MAX_CAROUSEL_TOTAL_BYTES) break;
      totalBytes += item.byteLength;
      inlineParts.push({ inlineData: { mimeType: item.mimeType, data: item.data } });
    }

    const slidesEmbedded = inlineParts.length;
    if (slidesEmbedded > 0) {
      try {
        const fb = await generateWithFallback(
          config.geminiModel,
          config.geminiBackupModel,
          (model) =>
            ai.models.generateContent({
              model,
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: `Inspect these ${slidesEmbedded} Instagram carousel slides and summarize the full carousel objectively in 2-3 concise sentences (35-70 words): main subjects across the slides, clothing/footwear/garment details, progression/variety, setting, and visual aesthetic. No fluff.`,
                    },
                    ...inlineParts,
                  ],
                },
              ],
              config: { temperature: 0.2 },
            })
        );
        const text = String(fb.value.text ?? "").replace(/\s+/g, " ").trim().slice(0, 440);
        if (text) {
          return {
            visualFingerprint: text,
            mediaMode: slidesEmbedded > 1 ? "multi_image" : "image",
            slidesEmbedded,
            totalSlides,
          };
        }
      } catch {
        // Fall through
      }
    }

    return { visualFingerprint: capFallback(), mediaMode: "caption_only", slidesEmbedded: 0, totalSlides };
  }

  // 3. Single image
  const imgUrl = getBestThumbUrl(post);
  if (imgUrl) {
    const img = await fetchBinaryBase64(imgUrl, "image/", MAX_SINGLE_SLIDE_BYTES);
    if (img) {
      try {
        const fb = await generateWithFallback(
          config.geminiModel,
          config.geminiBackupModel,
          (model) =>
            ai.models.generateContent({
              model,
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: "Describe this Instagram post image objectively in 1-2 concise sentences (20-40 words): main subject, clothing/footwear/object details, setting, and visual style. No fluff.",
                    },
                    { inlineData: { mimeType: img.mimeType, data: img.data } },
                  ],
                },
              ],
              config: { temperature: 0.2 },
            })
        );
        const text = String(fb.value.text ?? "").replace(/\s+/g, " ").trim().slice(0, 320);
        if (text) {
          return { visualFingerprint: text, mediaMode: "image", slidesEmbedded: 1, totalSlides: 1 };
        }
      } catch {
        // Fall through
      }
    }
  }

  return { visualFingerprint: capFallback(), mediaMode: "caption_only", slidesEmbedded: 0, totalSlides: 1 };
}

async function embedText(ai: GoogleGenAI, text: string): Promise<{ embedding: number[]; model: string }> {
  let lastErr: unknown;
  for (const model of V2_EMBEDDING_MODELS) {
    try {
      const res = await ai.models.embedContent({
        model,
        contents: text,
      });
      const values = res.embeddings?.[0]?.values;
      if (Array.isArray(values) && values.length > 0) {
        return { embedding: values, model };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "Failed to generate embedding"));
}

/**
 * Ensures a post has a cached visual fingerprint + vector embedding in the shared V2 vector store.
 */
export async function ensurePostVector(
  store: EngageStore,
  config: AppConfig,
  post: QueuedPost,
  forceRefresh = false
): Promise<V2PostVector> {
  const existing = await store.getV2Vector(post.id);
  if (!forceRefresh && existing && Array.isArray(existing.embedding) && existing.embedding.length > 0) {
    return existing;
  }
  if (!config.geminiApiKey) {
    throw new Error("GEMINI_API_KEY is not set in Vercel environment variables.");
  }

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const fp = await generateVisualFingerprint(ai, config, post);
  const embedInput = [
    `Author: @${post.authorUsername || post.sourceRef}`,
    `Channel: ${post.sourceType}`,
    `Media: ${post.mediaType}`,
    `Visual: ${fp.visualFingerprint}`,
    post.caption ? `Caption: ${post.caption.slice(0, 450)}` : "",
  ]
    .filter(Boolean)
    .join(" | ");

  const { embedding, model } = await embedText(ai, embedInput);
  const vec: V2PostVector = {
    postId: post.id,
    visualFingerprint: fp.visualFingerprint,
    embedding,
    model,
    mediaMode: fp.mediaMode,
    slidesEmbedded: fp.slidesEmbedded,
    totalSlides: fp.totalSlides,
    createdAt: new Date().toISOString(),
  };
  await store.saveV2Vector(vec);
  return vec;
}

export async function labelV2Post(
  store: EngageStore,
  config: AppConfig,
  profileId: string,
  postId: string,
  label: V2Label,
  options: { markDone?: boolean; postedComment?: string } = {}
): Promise<{ ok: boolean; entry?: V2MemoryEntry; error?: string }> {
  const post = await store.getPost(postId);
  if (!post) {
    return { ok: false, error: "Post not found." };
  }

  const now = new Date().toISOString();
  let visualFingerprint = (post.caption || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (config.geminiApiKey) {
    try {
      const vec = await ensurePostVector(store, config, post);
      visualFingerprint = vec.visualFingerprint;
    } catch {
      // Non-fatal: still save label; vector can be generated during grading
    }
  }

  const entry: V2MemoryEntry = {
    postId: post.id,
    label,
    reward: V2_LABEL_REWARDS[label],
    authorUsername: post.authorUsername || post.sourceRef,
    permalink: post.permalink,
    mediaType: post.mediaType,
    caption: (post.caption || "").slice(0, 300),
    thumbnailUrl: getBestThumbUrl(post),
    visualFingerprint,
    labeledAt: now,
  };
  await store.saveV2Memory(profileId, entry);

  const existingStatus = await store.getV2Status(profileId, post.id);
  const nextStatus: PostStatus =
    label === "comment"
      ? options.markDone
        ? "done"
        : "saved"
      : label === "save"
        ? "saved"
        : label === "pass"
          ? "skipped"
          : "rejected";

  const statusEntry: V2PostStatusEntry = {
    postId: post.id,
    status: nextStatus,
    postedComment: String(options.postedComment ?? existingStatus?.postedComment ?? "").trim(),
    actedAt: now,
  };
  await store.saveV2Status(profileId, statusEntry);

  return { ok: true, entry };
}

export function getV2CalibrationStats(memory: V2MemoryEntry[]) {
  const counts = { comment: 0, save: 0, pass: 0, reject: 0 };
  for (const m of memory) {
    if (m.label in counts) counts[m.label] += 1;
  }
  const positives = counts.comment + counts.save;
  const negatives = counts.pass + counts.reject;
  const total = memory.length;
  const unlocked =
    total >= V2_MIN_SEED_LABELS &&
    positives >= V2_MIN_POSITIVES &&
    negatives >= V2_MIN_NEGATIVES;
  return {
    unlocked,
    total,
    required: V2_MIN_SEED_LABELS,
    positives,
    negatives,
    minPositives: V2_MIN_POSITIVES,
    minNegatives: V2_MIN_NEGATIVES,
    counts,
  };
}

const V2_RAG_GRADER_SYSTEM_INSTRUCTION = `You are a personalized Instagram engagement grader for Ace (@doctoraceboogie).
Instead of a static rubric, you are given each candidate post ALONGSIDE the closest past posts this user actually COMMENTED/SAVED vs PASSED/REJECTED (retrieved via vector similarity).

Your job:
1. Study each candidate post's visual fingerprint, caption, and author.
2. Compare it directly against its retrieved past Positive precedents (Comment/Save) and Negative precedents (Pass/Reject).
3. Pay special attention to subtle distinctions between positive and negative precedents (e.g. on-foot styling vs stock product shot, authentic craft vs generic promo, strong comment hook vs thin caption).
4. Score each post from 0 to 100 based on how likely this user is to want to leave a comment on it.

Return ONLY a valid JSON array with one object per candidate post:
  { "id": "<exact post id>", "score": <integer 0-100>, "reason": "<crisp 6-14 word reason referencing why it matches or misses their taste>" }`;

export async function gradeV2Posts(
  store: EngageStore,
  config: AppConfig,
  profileId: string,
  options: { force?: boolean; limit?: number; postIds?: string[]; llmLimit?: number } = {}
): Promise<{
  ok: boolean;
  graded: number;
  vectorOnly: number;
  llmGraded: number;
  usedBackup?: boolean;
  backupNotice?: string | null;
  error?: string;
}> {
  if (!config.geminiApiKey) {
    return {
      ok: false,
      graded: 0,
      vectorOnly: 0,
      llmGraded: 0,
      error: "GEMINI_API_KEY is not set in Vercel environment variables.",
    };
  }

  const [allPosts, memory, existingGrades, statuses, allVectors] = await Promise.all([
    store.listPosts(),
    store.listV2Memory(profileId),
    store.listV2Grades(profileId),
    store.listV2Statuses(profileId),
    store.listV2Vectors(),
  ]);

  const cal = getV2CalibrationStats(memory);
  if (!cal.unlocked) {
    return {
      ok: false,
      graded: 0,
      vectorOnly: 0,
      llmGraded: 0,
      error: `Label at least ${V2_MIN_SEED_LABELS} posts (${V2_MIN_POSITIVES}+ positive and ${V2_MIN_NEGATIVES}+ negative) before V2 grading unlocks.`,
    };
  }

  const postMap = new Map(allPosts.map((p) => [p.id, p]));
  const vectorMap = new Map(allVectors.map((v) => [v.postId, v]));
  const gradeMap = new Map(existingGrades.map((g) => [g.postId, g]));
  const statusMap = new Map(statuses.map((s) => [s.postId, s.status]));

  // Ensure every labeled memory item has an embedding vector
  const memoryWithVectors: Array<{ entry: V2MemoryEntry; embedding: number[] }> = [];
  for (const entry of memory) {
    let vec = vectorMap.get(entry.postId);
    if (!vec) {
      const p = postMap.get(entry.postId);
      if (p) {
        try {
          vec = await ensurePostVector(store, config, p);
          vectorMap.set(p.id, vec);
        } catch {
          continue;
        }
      }
    }
    if (vec && vec.embedding.length > 0) {
      memoryWithVectors.push({ entry, embedding: vec.embedding });
    }
  }

  if (memoryWithVectors.length < 2) {
    return {
      ok: false,
      graded: 0,
      vectorOnly: 0,
      llmGraded: 0,
      error: "Could not compute embeddings for your labeled memory posts.",
    };
  }

  const force = Boolean(options.force);
  const limit = Math.min(60, Math.max(1, options.limit ?? 30));
  const idFilter = options.postIds ? new Set(options.postIds) : null;

  const targets = allPosts
    .filter((p) => {
      const st = statusMap.get(p.id) ?? "pending";
      if (st === "rejected") return false;
      if (!idFilter && st !== "pending" && st !== "saved") return false;
      if (idFilter && !idFilter.has(p.id)) return false;
      if (!force && gradeMap.has(p.id)) return false;
      return true;
    })
    .sort((a, b) => (b.timestamp || b.fetchedAt).localeCompare(a.timestamp || a.fetchedAt))
    .slice(0, limit);

  if (targets.length === 0) {
    return { ok: true, graded: 0, vectorOnly: 0, llmGraded: 0 };
  }

  // Stage 1: Ensure embeddings & compute k-NN Vector Taste Match + Precedents
  const stage1: Array<{
    post: QueuedPost;
    vec: V2PostVector;
    knn: KnnScoreResult;
  }> = [];

  for (const post of targets) {
    try {
      const cached = vectorMap.get(post.id);
      // If single-post force re-grade is requested and cached vector lacks rich mediaMode metadata, refresh it!
      const needsUpgrade = Boolean(idFilter && force && cached && !cached.mediaMode);
      const vec = cached && !needsUpgrade
        ? cached
        : await ensurePostVector(store, config, post, needsUpgrade);
      vectorMap.set(post.id, vec);
      const knn = computeV2KnnScore(vec.embedding, memoryWithVectors, post.id);
      stage1.push({ post, vec, knn });
    } catch {
      // Skip post if embedding fails
    }
  }

  // Sort by Stage-1 Vector Match descending so LLM focuses on the strongest candidates first
  stage1.sort((a, b) => b.knn.vectorScore - a.knn.vectorScore);

  const llmCap = idFilter ? stage1.length : Math.min(stage1.length, options.llmLimit ?? 20);
  const llmTargets = stage1.slice(0, llmCap);
  const vectorOnlyTargets = stage1.slice(llmCap);

  const now = new Date().toISOString();
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  let llmGraded = 0;
  let vectorOnly = 0;
  let usedBackup = false;
  let backupNotice: string | null = null;

  // Stage 2: RAG Few-Shot LLM Reranking in batches of 10
  const batchSize = 10;
  for (let i = 0; i < llmTargets.length; i += batchSize) {
    const batch = llmTargets.slice(i, i + batchSize);
    const byId = new Map(batch.map((item) => [item.post.id, item]));

    const payload = batch.map(({ post, vec, knn }) => ({
      id: post.id,
      author: `@${post.authorUsername || post.sourceRef}`,
      mediaType: post.mediaType,
      visual: vec.visualFingerprint,
      caption: (post.caption || "(no caption)").slice(0, 320),
      stage1VectorMatch: knn.vectorScore,
      closestLikedPastPosts: knn.posPrecedents.map((pr) => ({
        label: pr.label.toUpperCase(),
        similarity: `${Math.round(pr.similarity * 100)}%`,
        author: `@${pr.authorUsername}`,
        visual: pr.visualFingerprint,
      })),
      closestPassedPastPosts: knn.negPrecedents.map((pr) => ({
        label: pr.label.toUpperCase(),
        similarity: `${Math.round(pr.similarity * 100)}%`,
        author: `@${pr.authorUsername}`,
        visual: pr.visualFingerprint,
      })),
    }));

    try {
      const fb = await generateWithFallback(
        config.geminiModel,
        config.geminiBackupModel,
        (model) =>
          ai.models.generateContent({
            model,
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text: `Grade these ${batch.length} posts (0-100) using each post's retrieved past precedents:\n${JSON.stringify(payload, null, 2)}`,
                  },
                ],
              },
            ],
            config: {
              systemInstruction: V2_RAG_GRADER_SYSTEM_INSTRUCTION,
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

      const parsed = JSON.parse(fb.value.text ?? "[]") as Array<{
        id?: string;
        score?: number;
        reason?: string;
      }>;
      const handled = new Set<string>();

      for (const resItem of parsed) {
        const match = resItem.id ? byId.get(String(resItem.id)) : undefined;
        if (!match) continue;
        const rawScore = Number(resItem.score);
        if (!Number.isFinite(rawScore)) continue;
        const llmScore = Math.max(0, Math.min(100, Math.round(rawScore)));
        const grade: V2PostGrade = {
          postId: match.post.id,
          vectorScore: match.knn.vectorScore,
          llmScore,
          finalScore: llmScore,
          reason: String(resItem.reason ?? "").trim().slice(0, 140),
          posPrecedents: match.knn.posPrecedents,
          negPrecedents: match.knn.negPrecedents,
          memoryCountAtGrade: memory.length,
          gradedAt: now,
        };
        await store.saveV2Grade(profileId, grade);
        handled.add(match.post.id);
        llmGraded += 1;
      }

      // Fallback for any item omitted by LLM response
      for (const item of batch) {
        if (handled.has(item.post.id)) continue;
        await store.saveV2Grade(profileId, {
          postId: item.post.id,
          vectorScore: item.knn.vectorScore,
          llmScore: null,
          finalScore: item.knn.vectorScore,
          reason: "Stage-1 Vector Taste Match (k-NN)",
          posPrecedents: item.knn.posPrecedents,
          negPrecedents: item.knn.negPrecedents,
          memoryCountAtGrade: memory.length,
          gradedAt: now,
        });
        vectorOnly += 1;
      }
    } catch (err) {
      return {
        ok: false,
        graded: llmGraded + vectorOnly,
        vectorOnly,
        llmGraded,
        usedBackup,
        backupNotice,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Save Stage-1 vector-only scores for remaining posts beyond the LLM cap
  for (const item of vectorOnlyTargets) {
    await store.saveV2Grade(profileId, {
      postId: item.post.id,
      vectorScore: item.knn.vectorScore,
      llmScore: null,
      finalScore: item.knn.vectorScore,
      reason: "Stage-1 Vector Taste Match (k-NN)",
      posPrecedents: item.knn.posPrecedents,
      negPrecedents: item.knn.negPrecedents,
      memoryCountAtGrade: memory.length,
      gradedAt: now,
    });
    vectorOnly += 1;
  }

  return {
    ok: true,
    graded: llmGraded + vectorOnly,
    vectorOnly,
    llmGraded,
    usedBackup,
    backupNotice,
  };
}

export interface V2QueuedPost extends QueuedPost {
  v2Status: PostStatus;
  v2PostedComment: string;
  v2ActedAt: string | null;
  v2Label: V2Label | null;
  v2Grade: V2PostGrade | null;
  v2VisualFingerprint: string;
  v2MediaMode: V2VectorMediaMode | null;
  v2SlidesEmbedded: number | null;
  v2TotalSlides: number | null;
}

export interface V2DashboardState {
  profile: V2Profile;
  profiles: V2Profile[];
  calibration: ReturnType<typeof getV2CalibrationStats>;
  memory: V2MemoryEntry[];
  posts: V2QueuedPost[];
  accounts: WatchedAccount[];
  hashtags: WatchedHashtag[];
  stats: {
    pending: number;
    saved: number;
    doneToday: number;
    doneTotal: number;
    graded: number;
  };
  config: {
    igUsername: string;
    hasIgToken: boolean;
    hasGeminiKey: boolean;
    geminiModel: string;
    hasRedis: boolean;
    authRequired: boolean;
  };
}

const V2_STATUS_ORDER: Record<PostStatus, number> = {
  saved: 0,
  pending: 1,
  done: 2,
  skipped: 3,
  rejected: 4,
};

export async function buildV2DashboardState(
  store: EngageStore,
  config: AppConfig,
  requestedProfileId?: string
): Promise<V2DashboardState> {
  const profiles = await store.listV2Profiles();
  const safeId = sanitizeProfileId(requestedProfileId || profiles[0]?.id || DEFAULT_V2_PROFILES[0].id);
  const profile = profiles.find((p) => p.id === safeId) ?? profiles[0] ?? DEFAULT_V2_PROFILES[0];

  const [accounts, hashtags, rawPosts, memory, grades, statuses, vectors] = await Promise.all([
    store.listAccounts(),
    store.listHashtags(),
    store.listPosts(),
    store.listV2Memory(profile.id),
    store.listV2Grades(profile.id),
    store.listV2Statuses(profile.id),
    store.listV2Vectors(),
  ]);

  const memoryMap = new Map(memory.map((m) => [m.postId, m]));
  const gradeMap = new Map(grades.map((g) => [g.postId, g]));
  const statusMap = new Map(statuses.map((s) => [s.postId, s]));
  const vectorMap = new Map(vectors.map((v) => [v.postId, v]));

  const posts: V2QueuedPost[] = rawPosts
    .map((p) => {
      const st = statusMap.get(p.id);
      const v2Status: PostStatus = st?.status ?? "pending";
      const v2Grade = gradeMap.get(p.id) ?? null;
      const mem = memoryMap.get(p.id) ?? null;
      const vec = vectorMap.get(p.id) ?? null;
      const interactionScore = computePostScores(p).interactionScore;
      return {
        ...p,
        status: v2Status,
        postedComment: st?.postedComment ?? "",
        actedAt: st?.actedAt ?? null,
        v2Status,
        v2PostedComment: st?.postedComment ?? "",
        v2ActedAt: st?.actedAt ?? null,
        v2Label: mem?.label ?? null,
        v2Grade,
        v2VisualFingerprint: vec?.visualFingerprint ?? mem?.visualFingerprint ?? "",
        v2MediaMode: vec?.mediaMode ?? null,
        v2SlidesEmbedded: typeof vec?.slidesEmbedded === "number" ? vec.slidesEmbedded : null,
        v2TotalSlides: typeof vec?.totalSlides === "number" ? vec.totalSlides : null,
        relevanceScore: v2Grade ? v2Grade.finalScore : null,
        relevanceReason: v2Grade ? v2Grade.reason : "",
        relevanceScoredAt: v2Grade ? v2Grade.gradedAt : null,
        interactionScore,
        relevancePercentile: null,
        interactionPercentile: null,
        totalScore: null,
      };
    })
    .filter((p) => p.v2Status !== "rejected");

  // Compute V2 70/30 percentiles across active (pending + saved) posts
  const activePosts = posts.filter((p) => p.v2Status === "pending" || p.v2Status === "saved");
  const gradedActive = activePosts.filter((p) => p.v2Grade !== null);
  if (gradedActive.length > 0) {
    const relPool = gradedActive.map((p) => p.v2Grade!.finalScore);
    const intPool = activePosts.map((p) => p.interactionScore ?? 0);
    for (const p of gradedActive) {
      const relPct = computePercentile(p.v2Grade!.finalScore, relPool);
      const intPct = computePercentile(p.interactionScore ?? 0, intPool);
      p.relevancePercentile = relPct;
      p.interactionPercentile = intPct;
      p.totalScore =
        Math.round(
          (TOTAL_SCORE_WEIGHTS.relevance * relPct + TOTAL_SCORE_WEIGHTS.interaction * intPct) * 10
        ) / 10;
    }
  }

  posts.sort((a, b) => {
    const sa = V2_STATUS_ORDER[a.v2Status] ?? 4;
    const sb = V2_STATUS_ORDER[b.v2Status] ?? 4;
    if (sa !== sb) return sa - sb;
    if (
      (a.v2Status === "pending" || a.v2Status === "saved") &&
      (b.v2Status === "pending" || b.v2Status === "saved")
    ) {
      const ta = typeof a.totalScore === "number" ? a.totalScore : -1;
      const tb = typeof b.totalScore === "number" ? b.totalScore : -1;
      if (ta !== tb) return tb - ta;
      const ra = a.v2Grade ? a.v2Grade.finalScore : -1;
      const rb = b.v2Grade ? b.v2Grade.finalScore : -1;
      if (ra !== rb) return rb - ra;
    }
    return (b.timestamp || b.fetchedAt || "").localeCompare(a.timestamp || a.fetchedAt || "");
  });

  memory.sort((a, b) => (b.labeledAt || "").localeCompare(a.labeledAt || ""));

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const pending = posts.filter((p) => p.v2Status === "pending").length;
  const saved = posts.filter((p) => p.v2Status === "saved").length;
  const doneTotal = posts.filter((p) => p.v2Status === "done").length;
  const doneToday = posts.filter((p) => p.v2Status === "done" && (p.v2ActedAt ?? "").startsWith(todayPrefix)).length;
  const graded = posts.filter((p) => p.v2Grade !== null).length;

  return {
    profile,
    profiles,
    calibration: getV2CalibrationStats(memory),
    memory,
    posts: posts.slice(0, 250),
    accounts,
    hashtags,
    stats: { pending, saved, doneToday, doneTotal, graded },
    config: {
      igUsername: config.igUsername,
      hasIgToken: Boolean(config.igAccessToken),
      hasGeminiKey: Boolean(config.geminiApiKey),
      geminiModel: config.geminiModel,
      hasRedis: Boolean(config.redisUrl && config.redisToken),
      authRequired: Boolean(config.adminApiKey),
    },
  };
}
