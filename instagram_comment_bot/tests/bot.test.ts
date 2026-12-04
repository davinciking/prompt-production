import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { loadConfig } from "../lib/config.js";
import type { AceDecision, CommentResponder } from "../lib/gemini.js";
import {
  extractCommentEvents,
  processCommentEvent,
  type MetaWebhookPayload,
  type ProcessorDeps,
} from "../lib/processor.js";
import { verifyMetaSignature } from "../lib/security.js";
import { MemoryStore, type FlaggedComment } from "../lib/store.js";

function makeDeps(
  decision: AceDecision,
  overrides: Partial<ProcessorDeps> & { dryRun?: boolean } = {}
) {
  const replies: Array<{ commentId: string; message: string }> = [];
  const notifications: FlaggedComment[] = [];
  const store = overrides.store ?? new MemoryStore();
  const config = loadConfig({
    IG_ACCESS_TOKEN: "test-token",
    IG_USER_ID: "17841468148073270",
    IG_USERNAME: "doctoraceboogie",
    DRY_RUN: overrides.dryRun ? "true" : "false",
  });

  const responder: CommentResponder = {
    async decide() {
      return decision;
    },
  };

  const instagram = {
    async getMediaContext(mediaId: string) {
      return {
        id: mediaId,
        caption: "Cropped 12oz duck canvas + wide pleated trousers.",
        media_type: "REELS",
        permalink: "https://www.instagram.com/reel/test/",
      };
    },
    async getCommentContext() {
      return null;
    },
    async replyToComment(commentId: string, message: string) {
      replies.push({ commentId, message });
      return { id: `reply_${commentId}` };
    },
  };

  const deps: ProcessorDeps = {
    config,
    instagram,
    responder,
    store,
    notify: async (flagged) => {
      notifications.push(flagged);
    },
    ...overrides,
  };

  return { deps, replies, notifications, store };
}

describe("verifyMetaSignature", () => {
  it("accepts a valid sha256 HMAC signature", () => {
    const secret = "super-secret-app-key";
    const body = JSON.stringify({ object: "instagram", entry: [] });
    const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
    assert.equal(verifyMetaSignature(body, sig, secret), true);
  });

  it("rejects tampered bodies or wrong secrets", () => {
    const secret = "super-secret-app-key";
    const body = JSON.stringify({ object: "instagram", entry: [] });
    const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
    assert.equal(verifyMetaSignature(body + " ", sig, secret), false);
    assert.equal(verifyMetaSignature(body, sig, "wrong-secret"), false);
    assert.equal(verifyMetaSignature(body, null, secret), false);
  });
});

describe("extractCommentEvents", () => {
  it("extracts only Instagram comments changes", () => {
    const payload: MetaWebhookPayload = {
      object: "instagram",
      entry: [
        {
          id: "17841468148073270",
          changes: [
            {
              field: "comments",
              value: {
                id: "c_100",
                text: "Heavyweight spec looks clean",
                from: { id: "u_999", username: "holder_one" },
                media: { id: "m_555", media_product_type: "REELS" },
              },
            },
            {
              field: "mentions",
              value: { id: "m_ignored", text: "ignored" },
            },
          ],
        },
      ],
    };

    const events = extractCommentEvents(payload);
    assert.equal(events.length, 1);
    assert.equal(events[0].commentId, "c_100");
    assert.equal(events[0].fromUsername, "holder_one");
    assert.equal(events[0].mediaId, "m_555");
  });
});

describe("processCommentEvent", () => {
  it("skips Ace's own comments to prevent reply loops", async () => {
    const { deps, replies } = makeDeps({ action: "reply", reply_text: "Never sent", reason: "ok" });
    const outcome = await processCommentEvent(
      {
        commentId: "c_self",
        text: "Appreciate the holders.",
        fromId: "17841468148073270",
        fromUsername: "doctoraceboogie",
      },
      deps
    );
    assert.equal(outcome.status, "skipped_self");
    assert.equal(replies.length, 0);
  });

  it("posts a reply and deduplicates retries", async () => {
    const { deps, replies } = makeDeps({
      action: "reply",
      reply_text: "Heavyweight duck canvas does the talking. Appreciate you holding it down.",
      reason: "Supportive comment",
    });

    const event = {
      commentId: "c_200",
      text: "Jacket drape is insane",
      fromId: "u_1",
      fromUsername: "selvedge_fan",
      mediaId: "m_1",
    };

    const first = await processCommentEvent(event, deps);
    assert.equal(first.status, "replied");
    assert.equal(first.replyId, "reply_c_200");
    assert.equal(replies.length, 1);

    const retry = await processCommentEvent(event, deps);
    assert.equal(retry.status, "skipped_duplicate");
    assert.equal(replies.length, 1);
  });

  it("skips spam without replying", async () => {
    const { deps, replies } = makeDeps({
      action: "skip_spam",
      reply_text: "",
      reason: "Promo bot",
    });
    const outcome = await processCommentEvent(
      {
        commentId: "c_spam",
        text: "DM me for promo @fake_network",
        fromId: "u_bot",
        fromUsername: "bot_123",
      },
      deps
    );
    assert.equal(outcome.status, "skipped_spam");
    assert.equal(replies.length, 0);
  });

  it("flags business/sensitive comments for human review without replying", async () => {
    const { deps, replies, notifications, store } = makeDeps({
      action: "flag_human",
      reply_text: "",
      reason: "Paid brand partnership inquiry",
    });
    const outcome = await processCommentEvent(
      {
        commentId: "c_biz",
        text: "Who handles your brand partnerships?",
        fromId: "u_pr",
        fromUsername: "brand_mgr",
        mediaId: "m_9",
      },
      deps
    );
    assert.equal(outcome.status, "flagged_human");
    assert.equal(replies.length, 0);
    assert.equal(notifications.length, 1);
    const flagged = await store.listFlaggedComments();
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].commentId, "c_biz");
  });

  it("respects DRY_RUN mode without calling Instagram reply API", async () => {
    const { deps, replies } = makeDeps(
      { action: "reply", reply_text: "Vision is always forward.", reason: "Shades question" },
      { dryRun: true }
    );
    const outcome = await processCommentEvent(
      {
        commentId: "c_dry",
        text: "Why the shades indoors?",
        fromId: "u_2",
        fromUsername: "curious_fan",
      },
      deps
    );
    assert.equal(outcome.status, "dry_run_reply");
    assert.equal(replies.length, 0);
  });
});
