import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../lib/config.js";
import { addManualPost, addWatchedAccount, addWatchedHashtag, cleanTag, cleanUsername } from "../lib/instagram.js";
import { isAuthorized } from "../lib/security.js";
import { buildDashboardState, MemoryEngageStore } from "../lib/store.js";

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
