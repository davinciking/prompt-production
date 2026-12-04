import type { BotConfig } from "./config.js";
import type { AceDecision, CommentResponder } from "./gemini.js";
import type { InstagramClient } from "./instagram.js";
import type { BotStore, FlaggedComment } from "./store.js";

export interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    changes?: Array<{
      field?: string;
      value?: {
        id?: string;
        text?: string;
        parent_id?: string;
        from?: {
          id?: string;
          username?: string;
        };
        media?: {
          id?: string;
          media_product_type?: string;
        };
      };
    }>;
  }>;
}

export interface IncomingCommentEvent {
  commentId: string;
  text: string;
  fromId: string;
  fromUsername: string;
  mediaId?: string;
  mediaProductType?: string;
  parentId?: string;
}

export interface ProcessOutcome {
  commentId: string;
  status:
    | "replied"
    | "dry_run_reply"
    | "skipped_self"
    | "skipped_duplicate"
    | "skipped_empty"
    | "skipped_spam"
    | "flagged_human"
    | "error";
  replyText?: string;
  replyId?: string;
  reason?: string;
}

export function extractCommentEvents(payload: MetaWebhookPayload): IncomingCommentEvent[] {
  if (payload.object !== "instagram" || !Array.isArray(payload.entry)) {
    return [];
  }

  const events: IncomingCommentEvent[] = [];
  for (const entry of payload.entry) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "comments" || !change.value) continue;
      const v = change.value;
      if (!v.id) continue;
      events.push({
        commentId: String(v.id),
        text: String(v.text ?? ""),
        fromId: String(v.from?.id ?? ""),
        fromUsername: String(v.from?.username ?? ""),
        mediaId: v.media?.id ? String(v.media.id) : undefined,
        mediaProductType: v.media?.media_product_type,
        parentId: v.parent_id ? String(v.parent_id) : undefined,
      });
    }
  }
  return events;
}

export interface ProcessorDeps {
  config: BotConfig;
  instagram: Pick<InstagramClient, "getMediaContext" | "getCommentContext" | "replyToComment">;
  responder: CommentResponder;
  store: BotStore;
  notify?: (flagged: FlaggedComment) => Promise<void>;
}

export async function processCommentEvent(
  event: IncomingCommentEvent,
  deps: ProcessorDeps
): Promise<ProcessOutcome> {
  const { config, instagram, responder, store } = deps;

  // 1. Loop guard: never reply to Ace's own comments/replies
  const isSelfId = Boolean(event.fromId && config.igUserId && event.fromId === config.igUserId);
  const isSelfUser = Boolean(
    event.fromUsername &&
      config.igUsername &&
      event.fromUsername.toLowerCase() === config.igUsername.toLowerCase()
  );
  if (isSelfId || isSelfUser) {
    return { commentId: event.commentId, status: "skipped_self", reason: "Own account comment" };
  }

  // 2. Empty comment guard
  const trimmedText = event.text.trim();
  if (!trimmedText) {
    return { commentId: event.commentId, status: "skipped_empty", reason: "Empty comment text" };
  }

  // 3. Atomic deduplication (prevents double-replies on Meta webhook retries)
  const claimed = await store.claimComment(event.commentId);
  if (!claimed) {
    return { commentId: event.commentId, status: "skipped_duplicate", reason: "Already processed" };
  }

  try {
    // 4. Context enrichment (best-effort; never blocks replying if unavailable)
    const [mediaCtx, parentCtx] = await Promise.all([
      event.mediaId ? instagram.getMediaContext(event.mediaId) : Promise.resolve(null),
      event.parentId ? instagram.getCommentContext(event.parentId) : Promise.resolve(null),
    ]);

    // 5. Ask Gemini (as Ace) to classify & draft reply
    const decision: AceDecision = await responder.decide({
      commentId: event.commentId,
      username: event.fromUsername || "unknown",
      commentText: trimmedText,
      mediaCaption: mediaCtx?.caption,
      mediaType: mediaCtx?.media_type ?? event.mediaProductType,
      parentCommentText: parentCtx?.text,
      parentCommentUsername: parentCtx?.username,
    });

    // 6. Execute routing decision
    if (decision.action === "skip_spam") {
      console.log(`[bot] skip_spam comment=${event.commentId} user=@${event.fromUsername} reason=${decision.reason}`);
      return { commentId: event.commentId, status: "skipped_spam", reason: decision.reason };
    }

    if (decision.action === "flag_human") {
      const flagged: FlaggedComment = {
        commentId: event.commentId,
        mediaId: event.mediaId,
        permalink: mediaCtx?.permalink,
        username: event.fromUsername || "unknown",
        text: trimmedText,
        reason: decision.reason,
        flaggedAt: new Date().toISOString(),
      };
      await store.addFlaggedComment(flagged);
      if (deps.notify) {
        await deps.notify(flagged).catch((err) => console.warn("[notify] Failed:", err));
      } else if (config.notifyWebhookUrl) {
        await sendNotification(config.notifyWebhookUrl, flagged).catch((err) =>
          console.warn("[notify] Failed:", err)
        );
      }
      console.log(`[bot] flag_human comment=${event.commentId} user=@${event.fromUsername} reason=${decision.reason}`);
      return { commentId: event.commentId, status: "flagged_human", reason: decision.reason };
    }

    // action === "reply"
    if (config.dryRun) {
      console.log(
        `[bot] DRY_RUN reply comment=${event.commentId} user=@${event.fromUsername} reply="${decision.reply_text}"`
      );
      return {
        commentId: event.commentId,
        status: "dry_run_reply",
        replyText: decision.reply_text,
        reason: decision.reason,
      };
    }

    const posted = await instagram.replyToComment(event.commentId, decision.reply_text);
    console.log(
      `[bot] replied comment=${event.commentId} replyId=${posted.id} user=@${event.fromUsername} reply="${decision.reply_text}"`
    );
    return {
      commentId: event.commentId,
      status: "replied",
      replyId: posted.id,
      replyText: decision.reply_text,
      reason: decision.reason,
    };
  } catch (err) {
    // Release claim so a Meta retry can succeed if this was a transient network/API failure
    await store.releaseClaim(event.commentId).catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[bot] error processing comment=${event.commentId}:`, err);
    return { commentId: event.commentId, status: "error", reason: message };
  }
}

async function sendNotification(webhookUrl: string, flagged: FlaggedComment): Promise<void> {
  const text = [
    `⚠️ *Ace IG Comment Flagged for Human Review*`,
    `• User: @${flagged.username}`,
    `• Comment: "${flagged.text}"`,
    `• Reason: ${flagged.reason}`,
    flagged.permalink ? `• Post: ${flagged.permalink}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, content: text }),
  });
}
