import { GoogleGenAI, Type } from "@google/genai";
import type { AppConfig } from "./config.js";
import type { CommentDraft, EngageStore, QueuedPost } from "./store.js";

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

async function fetchImageInlineData(post: QueuedPost): Promise<{ mimeType: string; data: string } | null> {
  const url =
    post.thumbnailUrl ||
    (post.mediaUrl && (post.mediaType === "IMAGE" || post.mediaType === "CAROUSEL_ALBUM") ? post.mediaUrl : "");
  if (!url) return null;

  try {
    const res = await fetch(url, { headers: { "User-Agent": "AceEngageCopilot/1.0" } });
    if (!res.ok) return null;
    const mimeType = (res.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim();
    if (!mimeType.startsWith("image/")) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 3 * 1024 * 1024) return null;
    return { mimeType, data: buf.toString("base64") };
  } catch {
    return null;
  }
}

export async function draftCommentsForPost(
  store: EngageStore,
  config: AppConfig,
  post: QueuedPost,
  force = false
): Promise<{ postId: string; ok: boolean; skipped?: boolean; drafts?: CommentDraft[]; error?: string }> {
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

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
    { text: userPrompt },
  ];
  const img = await fetchImageInlineData(post);
  if (img) {
    parts.push({ inlineData: img });
  }

  try {
    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const response = await ai.models.generateContent({
      model: config.geminiModel,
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
    });

    const parsed = JSON.parse(response.text ?? "[]") as Array<{ angle?: string; text?: string }>;
    const now = new Date().toISOString();
    const drafts: CommentDraft[] = parsed
      .slice(0, 3)
      .map((item) => ({
        angle: String(item.angle ?? "banter").trim().toLowerCase(),
        text: String(item.text ?? "").trim(),
        model: config.geminiModel,
        createdAt: now,
      }))
      .filter((d) => d.text.length > 0);

    post.drafts = drafts;
    await store.savePost(post);
    return { postId: post.id, ok: true, drafts };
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
  for (const post of posts) {
    const res = await draftCommentsForPost(store, config, post, false);
    results.push(res);
    if (res.ok && !res.skipped) drafted += 1;
  }
  return { ok: true, drafted, results };
}
