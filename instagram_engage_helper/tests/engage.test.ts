import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../lib/config.js";
import { fetchMediaPartsForPost, generateWithFallback } from "../lib/gemini.js";
import {
  addManualPost,
  addWatchedAccount,
  addWatchedHashtag,
  cleanTag,
  cleanUsername,
  parseInstagramExportHandles,
} from "../lib/instagram.js";
import { isAuthorized } from "../lib/security.js";
import { buildDashboardState, computePostScores, MemoryEngageStore } from "../lib/store.js";

test("cleanUsername and cleanTag normalize inputs", () => {
  assert.equal(cleanUsername("  @DoctorAceBoogie "), "doctoraceboogie");
  assert.equal(cleanTag(" #Mens-Wear!! "), "menswear");
});

test("isAuthorized enforces ADMIN_API_KEY when set and allows when unset", () => {
  const reqNoHeader = new Request("https://example.com/api/state");
  assert.equal(isAuthorized(reqNoHeader, { adminApiKey: "" }), true);
  assert.equal(isAuthorized(reqNoHeader, { adminApiKey: "secret123" }), false);

  const reqBad = new Request("https://example.com/api/state", { headers: { "x-admin-key": "wrong" } });
  assert.equal(isAuthorized(reqBad, { adminApiKey: "secret123" }), false);

  const reqGood = new Request("https://example.com/api/state", { headers: { "x-admin-key": "secret123" } });
  assert.equal(isAuthorized(reqGood, { adminApiKey: "secret123" }), true);
});

test("MemoryEngageStore tracks accounts, hashtags, manual posts, and status stats", async () => {
  const store = new MemoryEngageStore();
  const config = loadConfig();

  assert.equal(await addWatchedAccount(store, "@RyokoRain", "follower", "auto_commenter", "Commented"), true);
  assert.equal(await addWatchedAccount(store, "ryokorain", "follower", "manual"), false);
  assert.equal(await addWatchedHashtag(store, "#menswear"), true);

  const postId = await addManualPost(
    store,
    "https://www.instagram.com/reel/DhKqKnHCOzo/",
    "@ryokorain",
    "Heavyweight 14oz selvedge check"
  );
  assert.ok(postId.startsWith("manual:"));

  let state = await buildDashboardState(store, config);
  assert.equal(state.accounts.length, 1);
  assert.equal(state.hashtags.length, 1);
  assert.equal(state.stats.pending, 1);
  assert.equal(state.stats.doneTotal, 0);

  const post = await store.getPost(postId);
  assert.ok(post);
  post.status = "done";
  post.postedComment = "That hem break over the suede lows is textbook.";
  post.actedAt = new Date().toISOString();
  await store.savePost(post);

  state = await buildDashboardState(store, config);
  assert.equal(state.stats.pending, 0);
  assert.equal(state.stats.doneTotal, 1);
  assert.equal(state.stats.doneToday, 1);
});

test("buildDashboardState sorts pending posts by relevanceScore descending and persists custom criteria", async () => {
  const store = new MemoryEngageStore();
  const config = loadConfig();

  const defaultSettings = await store.getSettings();
  assert.ok(defaultSettings.relevanceCriteria.toLowerCase().includes("sneakers"));

  await store.saveSettings({
    relevanceCriteria: "NBA tunnel fits and Japanese selvedge denim only",
    updatedAt: new Date().toISOString(),
  });

  const pLow = await addManualPost(store, "https://www.instagram.com/p/low1/", "user1", "random coffee");
  const pHigh = await addManualPost(store, "https://www.instagram.com/p/high1/", "user2", "NBA tunnel selvedge fit");
  const pUnscored = await addManualPost(store, "https://www.instagram.com/p/none1/", "user3", "unscored post");

  const lowObj = (await store.getPost(pLow))!;
  lowObj.relevanceScore = 25;
  lowObj.relevanceReason = "Off-topic coffee post";
  await store.savePost(lowObj);

  const highObj = (await store.getPost(pHigh))!;
  highObj.relevanceScore = 95;
  highObj.relevanceReason = "Direct NBA tunnel selvedge fit check";
  await store.savePost(highObj);

  const state = await buildDashboardState(store, config);
  assert.equal(state.settings.relevanceCriteria, "NBA tunnel fits and Japanese selvedge denim only");
  assert.deepEqual(
    state.posts.map((p) => p.id),
    [pHigh, pLow, pUnscored]
  );
});

test("generateWithFallback switches to backup model on 503 high demand and returns a notice", async () => {
  const calls: string[] = [];
  const res = await generateWithFallback(
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    async (model) => {
      calls.push(model);
      if (model === "gemini-3.5-flash-lite") {
        throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
      }
      return "ok-from-backup";
    },
    0
  );

  assert.equal(res.value, "ok-from-backup");
  assert.equal(res.modelUsed, "gemini-3.5-flash");
  assert.equal(res.usedBackup, true);
  assert.ok(res.backupNotice && res.backupNotice.includes("gemini-3.5-flash"));
  assert.deepEqual(calls, ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.5-flash"]);
});

test("fetchMediaPartsForPost flags caption_only when a video has no media or thumbnail URL", async () => {
  const res = await fetchMediaPartsForPost({
    id: "vid1",
    sourceType: "hashtag",
    sourceRef: "#menswear",
    authorUsername: "",
    mediaType: "VIDEO",
    caption: "Fit check",
    permalink: "https://www.instagram.com/reel/abc/",
    mediaUrl: "",
    thumbnailUrl: "",
    timestamp: "",
    likeCount: 0,
    commentsCount: 0,
    status: "pending",
    postedComment: "",
    actedAt: null,
    fetchedAt: new Date().toISOString(),
    drafts: [],
  });
  assert.equal(res.mediaMode, "caption_only");
  assert.equal(res.parts.length, 0);
  assert.ok(res.mediaNote.toLowerCase().includes("caption only"));
});

test("parseInstagramExportHandles supports Meta following.json, followers_1.json, and pasted lists", () => {
  const followingExport = {
    relationships_following: [
      { title: "kapitalglobal", string_list_data: [{ href: "https://www.instagram.com/_u/kapitalglobal" }] },
      { string_list_data: [{ value: "ourlegacy", href: "https://www.instagram.com/ourlegacy" }] },
    ],
  };
  assert.deepEqual(parseInstagramExportHandles(followingExport), ["kapitalglobal", "ourlegacy"]);

  const followersExport = [
    { string_list_data: [{ value: "ryokorain" }] },
    { string_list_data: [{ href: "https://www.instagram.com/_u/deyonteakeem" }] },
  ];
  assert.deepEqual(parseInstagramExportHandles(followersExport), ["ryokorain", "deyonteakeem"]);

  assert.deepEqual(
    parseInstagramExportHandles("@hidden.ny, https://www.instagram.com/auralee_tokyo/\n@bode"),
    ["hidden.ny", "auralee_tokyo", "bode"]
  );
});

test("computePostScores calculates uncapped weighted interactionScore and combined totalScore", () => {
  const res = computePostScores({ likeCount: 300, commentsCount: 20, relevanceScore: 92 });
  assert.equal(res.likePoints, 300);
  assert.equal(res.commentPoints, 100);
  assert.equal(res.interactionScore, 400);
  assert.equal(res.totalScore, 492);
});

test("rejected posts are permanently excluded from dashboard state and not re-added", async () => {
  const store = new MemoryEngageStore();
  const config = loadConfig();
  const url = "https://www.instagram.com/p/rejectme123/";
  const pid = await addManualPost(store, url, "spammer", "Buy crypto");

  const post = (await store.getPost(pid))!;
  post.status = "rejected";
  await store.savePost(post);

  // Attempting to re-add the same post should not resurrect it
  await addManualPost(store, url, "spammer", "Buy crypto");

  const state = await buildDashboardState(store, config);
  assert.equal(state.posts.length, 0);
  assert.equal(state.stats.pending, 0);
  const stored = await store.getPost(pid);
  assert.equal(stored?.status, "rejected");
});
