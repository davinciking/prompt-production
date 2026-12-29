import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance } from "../lib/gemini.js";
import { addWatchedHashtag, cleanTag, fetchHashtagPosts } from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as { tag?: string };
    const tag = cleanTag(String(body.tag ?? ""));
    if (!tag) {
      return Response.json({ ok: false, error: "Hashtag is required" }, { status: 400 });
    }
    const store = createStore(config);
    await addWatchedHashtag(store, tag);
    const fetchResult = await fetchHashtagPosts(store, config, tag, 4);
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
  const tag = cleanTag(url.searchParams.get("tag") ?? "");
  if (!tag) {
    return Response.json({ ok: false, error: "Missing tag query parameter" }, { status: 400 });
  }
  const store = createStore(config);
  const removed = await store.deleteHashtag(tag);
  const state = await buildDashboardState(store, config);
  return Response.json({ ok: true, removed, state });
}
