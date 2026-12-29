import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance } from "../lib/gemini.js";
import {
  addWatchedAccount,
  cleanUsername,
  fetchAccountPosts,
  fetchAccountsBatch,
  parseInstagramExportHandles,
} from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore, type Relationship } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      username?: string;
      relationship?: string;
      note?: string;
      data?: unknown;
      fetchLimit?: number;
    };
    const relRaw = String(body.relationship ?? "non_follower");
    const relationship: Relationship =
      relRaw === "follower" || relRaw === "following" || relRaw === "non_follower"
        ? relRaw
        : "non_follower";

    const store = createStore(config);

    // Bulk import path (following.json, followers_1.json, or pasted handle list)
    if (body.action === "import" || body.data !== undefined) {
      const importRel: Relationship =
        relRaw === "follower" || relRaw === "following" || relRaw === "non_follower"
          ? relRaw
          : "following";
      const handles = parseInstagramExportHandles(body.data);
      if (handles.length === 0) {
        return Response.json(
          {
            ok: false,
            error:
              "No valid Instagram handles found. Upload Meta's following.json / followers_1.json or paste @handles.",
          },
          { status: 400 }
        );
      }
      let added = 0;
      for (const h of handles) {
        if (h === config.igUsername) continue;
        const inserted = await addWatchedAccount(
          store,
          h,
          importRel,
          "import",
          `Imported (${importRel})`
        );
        if (inserted) added += 1;
      }
      const fetchLimit = Math.min(20, Math.max(0, Number(body.fetchLimit ?? 12) || 12));
      const batchResult =
        fetchLimit > 0
          ? await fetchAccountsBatch(store, config, {
              relationship: importRel,
              maxAccounts: fetchLimit,
              perAccount: 4,
            })
          : { fetchedAccounts: 0, totalNewPosts: 0, remainingUnfetched: 0, results: [] };
      let scoreResult = null;
      if (config.geminiApiKey && batchResult.totalNewPosts > 0) {
        scoreResult = await scorePostsRelevance(store, config, { force: false, limit: 60 });
      }
      const state = await buildDashboardState(store, config);
      return Response.json({
        ok: true,
        parsedCount: handles.length,
        addedAccounts: added,
        batchResult,
        scoreResult,
        state,
      });
    }

    // Single handle add
    const username = cleanUsername(String(body.username ?? ""));
    if (!username) {
      return Response.json({ ok: false, error: "Username is required" }, { status: 400 });
    }
    const note = String(body.note ?? "").trim();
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
