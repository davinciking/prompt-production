import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../lib/config.js";
import {
  ensureActiveRubric,
  fetchMediaPartsForPost,
  generateWithFallback,
  normalizeTasteV2Question,
  saveRubricVersion,
} from "../lib/gemini.js";
import {
  addManualPost,
  addWatchedAccount,
  addWatchedHashtag,
  cleanTag,
  cleanUsername,
  parseInstagramExportHandles,
} from "../lib/instagram.js";
import { isAuthorized } from "../lib/security.js";
import {
  applyPercentileScores,
  buildDashboardState,
  computePostScores,
  MemoryEngageStore,
  recordPostGrade,
  selectPostGrade,
} from "../lib/store.js";
import {
  buildV2DashboardState,
  computeV2KnnScore,
  cosineSimilarity,
  labelV2Post,
} from "../lib/v2.js";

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

test("computePostScores calculates uncapped weighted interactionScore and applyPercentileScores computes 70/30 percentile totalScore", async () => {
  const res = computePostScores({ likeCount: 300, commentsCount: 20 });
  assert.equal(res.likePoints, 300);
  assert.equal(res.commentPoints, 100);
  assert.equal(res.interactionScore, 400);

  const store = new MemoryEngageStore();
  const config = loadConfig();
  const pHighRel = await addManualPost(store, "https://www.instagram.com/p/highrel/", "u1", "fit");
  const pViralLowRel = await addManualPost(store, "https://www.instagram.com/p/virallow/", "u2", "offtopic");
  const pMid = await addManualPost(store, "https://www.instagram.com/p/mid/", "u3", "mid");

  const a = (await store.getPost(pHighRel))!;
  a.relevanceScore = 95;
  a.likeCount = 10;
  a.commentsCount = 0; // interaction = 10 -> 0%ile, rel -> 100%ile => total = 70.0
  await store.savePost(a);

  const b = (await store.getPost(pViralLowRel))!;
  b.relevanceScore = 20;
  b.likeCount = 50000;
  b.commentsCount = 500; // interaction = 52500 -> 100%ile, rel -> 0%ile => total = 30.0
  await store.savePost(b);

  const c = (await store.getPost(pMid))!;
  c.relevanceScore = 70;
  c.likeCount = 500;
  c.commentsCount = 10; // interaction = 550 -> 50%ile, rel -> 50%ile => total = 50.0
  await store.savePost(c);

  const state = await buildDashboardState(store, config);
  assert.deepEqual(
    state.posts.map((p) => p.id),
    [pHighRel, pMid, pViralLowRel]
  );
  assert.equal(state.posts[0].totalScore, 70);
  assert.equal(state.posts[1].totalScore, 50);
  assert.equal(state.posts[2].totalScore, 30);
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

test("historical rubrics and per-post grade history support multiple grades and switching active rubric", async () => {
  const store = new MemoryEngageStore();
  const config = { ...loadConfig(), geminiApiKey: "" };

  const r1 = await saveRubricVersion(store, config, {
    name: "Heavyweight Heritage & Tunnel Fits",
    criteria: "Heavyweight canvas, Japanese selvedge denim, and NBA tunnel fits.",
    summary: "Archival craft and athlete tunnel silhouettes.",
    source: "taste_architect",
    createdAt: "2026-12-30T10:00:00.000Z",
  });
  const r2 = await saveRubricVersion(store, config, {
    criteria: "Minimalist loafers, wide pleated trousers, and tonal monochrome layering.",
    source: "manual",
    createdAt: "2026-12-31T10:00:00.000Z",
  });
  assert.ok(r2.name.length > 0);

  const pid = await addManualPost(store, "https://www.instagram.com/p/hist1/", "archivist", "Selvedge + loafers");
  const post = (await store.getPost(pid))!;

  // Simulate a pre-history legacy grade, then two versioned grades
  post.relevanceScore = 60;
  post.relevanceReason = "Old legacy grade";
  post.relevanceScoredAt = "2026-12-29T09:00:00.000Z";

  const g1 = recordPostGrade(post, {
    rubricId: r1.id,
    rubricName: r1.name,
    score: 92,
    reason: "Bullseye selvedge fit",
    gradedAt: "2026-12-30T11:00:00.000Z",
  });
  const g2 = recordPostGrade(post, {
    rubricId: r2.id,
    rubricName: r2.name,
    score: 74,
    reason: "Partial monochrome match",
    gradedAt: "2026-12-31T11:00:00.000Z",
  });
  await store.savePost(post);

  assert.equal(post.relevanceHistory?.length, 3);
  assert.equal(post.relevanceScore, 74);
  assert.equal(post.relevanceRubricId, r2.id);
  assert.equal(post.relevanceGradeId, g2.id);

  // Switch active grade back to r1 (g1)
  const switched = selectPostGrade(post, g1.id);
  assert.ok(switched);
  await store.savePost(post);

  const state = await buildDashboardState(store, config);
  assert.equal(state.rubrics.length, 2);
  assert.equal(state.rubrics[0].id, r2.id); // newest first
  assert.equal(state.rubrics[1].id, r1.id);
  assert.equal(state.posts[0].relevanceScore, 92);
  assert.equal(state.posts[0].relevanceRubricName, "Heavyweight Heritage & Tunnel Fits");
  assert.equal(state.posts[0].relevanceScoredAt, "2026-12-30T11:00:00.000Z");

  // ensureActiveRubric creates and links a rubric version when settings have no activeRubricId
  const active = await ensureActiveRubric(store, config);
  assert.ok(active.id);
  const updatedSettings = await store.getSettings();
  assert.equal(updatedSettings.activeRubricId, active.id);
});

test("saved queue status is tracked in stats, prioritized before pending, and keeps percentiles", async () => {
  const store = new MemoryEngageStore();
  const config = loadConfig();

  const p1 = await addManualPost(store, "https://www.instagram.com/p/save1/", "u1", "Great fit");
  const p2 = await addManualPost(store, "https://www.instagram.com/p/pend1/", "u2", "Another fit");
  const p3 = await addManualPost(store, "https://www.instagram.com/p/skip1/", "u3", "Passed post");

  const post1 = (await store.getPost(p1))!;
  post1.status = "saved";
  post1.relevanceScore = 90;
  post1.likeCount = 100;
  await store.savePost(post1);

  const post2 = (await store.getPost(p2))!;
  post2.relevanceScore = 70;
  post2.likeCount = 50;
  await store.savePost(post2);

  const post3 = (await store.getPost(p3))!;
  post3.status = "skipped";
  await store.savePost(post3);

  const state = await buildDashboardState(store, config);
  assert.equal(state.stats.saved, 1);
  assert.equal(state.stats.pending, 1);
  assert.equal(state.posts[0].id, p1);
  assert.equal(state.posts[0].status, "saved");
  assert.equal(typeof state.posts[0].totalScore, "number");
  assert.equal(state.posts[1].id, p2);
  assert.equal(state.posts[2].id, p3);
});

test("normalizeTasteV2Question validates rank/classify postIds and fills diverse candidates", () => {
  const candidates = [
    { id: "p1", authorUsername: "a1" },
    { id: "p2", authorUsername: "a2" },
    { id: "p3", authorUsername: "a3" },
    { id: "p4", authorUsername: "a4" },
    { id: "p5", authorUsername: "a5" },
  ] as any[];

  const qRank = normalizeTasteV2Question(
    { type: "rank", prompt: "Rank these fits", postIds: ["p2", "invalid_id", "p4", "p1"] },
    1,
    candidates
  );
  assert.equal(qRank.type, "rank");
  assert.deepEqual(qRank.postIds, ["p2", "p4", "p1"]);

  const qClassify = normalizeTasteV2Question(
    { type: "classify", postIds: ["bogus"] },
    2,
    candidates
  );
  assert.equal(qClassify.type, "classify");
  assert.equal(qClassify.postIds.length, 5);
  assert.equal(new Set(qClassify.postIds).size, 5);
});

test("buildDashboardState always includes posts referenced by active Taste Architect v2 question even beyond 250 posts", async () => {
  const store = new MemoryEngageStore();
  const config = loadConfig();

  // Add 260 posts so the oldest posts fall outside the default 250-post slice
  const ids: string[] = [];
  for (let i = 0; i < 260; i++) {
    const id = await addManualPost(store, `https://www.instagram.com/p/bulk_${i}/`, `u${i}`, `Post ${i}`);
    const p = (await store.getPost(id))!;
    p.timestamp = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
    await store.savePost(p);
    ids.push(id);
  }

  const oldestId = ids[0];
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    tasteInterviewV2: {
      status: "in_progress",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      turns: [],
      seenPostIds: [oldestId],
      currentQuestion: {
        id: "v2q_1",
        stepNumber: 1,
        type: "classify",
        prompt: "Classify",
        helperText: "",
        postIds: [oldestId, ids[259]],
      },
      draftName: "",
      draftRubric: "",
      draftSummary: "",
      rubricExamples: [],
      lastLearnedNote: "",
      completionMessage: "",
    },
  });

  const state = await buildDashboardState(store, config);
  assert.ok(state.posts.some((p) => p.id === oldestId));
  assert.ok(state.posts.some((p) => p.id === ids[259]));
});

test("V2 k-NN computes taste similarity and retrieves closest positive/negative precedents", () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [0, 1, 0])) < 1e-6);

  const memory = [
    {
      entry: {
        postId: "pos1",
        label: "comment" as const,
        reward: 1.0,
        authorUsername: "kapital",
        permalink: "https://ig/1",
        mediaType: "IMAGE",
        caption: "Selvedge",
        thumbnailUrl: "",
        visualFingerprint: "Raw Japanese selvedge denim jacket",
        labeledAt: "2027-01-01T00:00:00Z",
      },
      embedding: [0.95, 0.05, 0],
    },
    {
      entry: {
        postId: "neg1",
        label: "reject" as const,
        reward: -1.0,
        authorUsername: "spam",
        permalink: "https://ig/2",
        mediaType: "IMAGE",
        caption: "Promo",
        thumbnailUrl: "",
        visualFingerprint: "Flashy crypto promo graphic",
        labeledAt: "2027-01-01T00:00:00Z",
      },
      embedding: [0, 0.05, 0.95],
    },
  ];

  const nearPos = computeV2KnnScore([0.98, 0.02, 0], memory);
  assert.ok(nearPos.vectorScore >= 85);
  assert.equal(nearPos.posPrecedents[0].postId, "pos1");
  assert.equal(nearPos.negPrecedents[0].postId, "neg1");

  const nearNeg = computeV2KnnScore([0, 0.02, 0.98], memory);
  assert.ok(nearNeg.vectorScore <= 20);
});

test("V2 profiles isolate memory, calibration gate, queue statuses, and reset from V1 and each other", async () => {
  const store = new MemoryEngageStore();
  const config = { ...loadConfig(), geminiApiKey: "" };

  const postIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    postIds.push(await addManualPost(store, `https://www.instagram.com/p/v2_${i}/`, `creator${i}`, `Post ${i}`));
  }

  // Label 10 posts for Zach (6 positive, 4 negative) -> unlocks Zach's calibration gate
  for (let i = 0; i < 6; i++) {
    await labelV2Post(store, config, "zach", postIds[i], i < 3 ? "comment" : "save");
  }
  for (let i = 6; i < 10; i++) {
    await labelV2Post(store, config, "zach", postIds[i], i < 8 ? "pass" : "reject");
  }

  const zachState = await buildV2DashboardState(store, config, "zach");
  assert.equal(zachState.calibration.unlocked, true);
  assert.equal(zachState.calibration.total, 10);
  assert.equal(zachState.stats.saved, 6);
  assert.equal(zachState.stats.pending, 2); // 12 total - 6 saved - 2 skipped - 2 rejected = 2 pending

  // Deyonte is completely unaffected (still at 0/10, all 12 pending)
  const deyonteState = await buildV2DashboardState(store, config, "deyonte");
  assert.equal(deyonteState.calibration.unlocked, false);
  assert.equal(deyonteState.calibration.total, 0);
  assert.equal(deyonteState.stats.pending, 12);

  // V1 is completely unaffected (all 12 still pending in V1)
  const v1State = await buildDashboardState(store, config);
  assert.equal(v1State.stats.pending, 12);
  assert.equal(v1State.stats.saved, 0);

  // Resetting Zach wipes only Zach
  await store.resetV2Profile("zach");
  const zachReset = await buildV2DashboardState(store, config, "zach");
  assert.equal(zachReset.calibration.unlocked, false);
  assert.equal(zachReset.calibration.total, 0);
  assert.equal(zachReset.stats.pending, 12);
});
