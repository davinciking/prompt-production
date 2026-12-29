import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance } from "../lib/gemini.js";
import { addWatchedAccount, cleanUsername, fetchAccountPosts } from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore, type Relationship } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      username?: string;
      relationship?: string;
      note?: string;
    };
    const username = cleanUsername(String(body.username ?? ""));
    if (!username) {
      return Response.json({ ok: false, error: "Username is required" }, { status: 400 });
    }
    const relRaw = String(body.relationship ?? "non_follower");
    const relationship: Relationship =
      relRaw === "follower" || relRaw === "following" || relRaw === "non_follower"
        ? relRaw
        : "non_follower";
    const note = String(body.note ?? "").trim();

    const store = createStore(config);
    await addWatchedAccount(store, username, relationship, "manual", note);
    const fetchResult = await fetchAccountPosts(store, config, username, relationship, 5);
    if (config.geminiApiKey && fetchResult.newPosts > 0) {
      await scorePostsRelevance(store, config, { force: false, limit: 15 });
    }
    const state = await buildDashboardState(store, config);
    return Response.json({ ok: true, fetch: fetchResult, state });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  const url = new URL(request.url);
  const username = cleanUsername(url.searchParams.get("username") ?? "");
  if (!username) {
    return Response.json({ ok: false, error: "Missing username query parameter" }, { status: 400 });
  }
  const store = createStore(config);
  const removed = await store.deleteAccount(username);
  const state = await buildDashboardState(store, config);
  return Response.json({ ok: true, removed, state });
}
