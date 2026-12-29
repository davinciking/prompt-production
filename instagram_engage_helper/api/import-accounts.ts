import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance } from "../lib/gemini.js";
import {
  addWatchedAccount,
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
      relationship?: string;
      data?: unknown;
      fetchLimit?: number;
    };
    const relRaw = String(body.relationship ?? "following");
    const relationship: Relationship =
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

    const store = createStore(config);
    let added = 0;
    for (const h of handles) {
      if (h === config.igUsername) continue;
      const inserted = await addWatchedAccount(
        store,
        h,
        relationship,
        "import",
        `Imported (${relationship})`
      );
      if (inserted) added += 1;
    }

    const fetchLimit = Math.min(20, Math.max(0, Number(body.fetchLimit ?? 12) || 12));
    const batchResult =
      fetchLimit > 0
        ? await fetchAccountsBatch(store, config, {
            relationship,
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
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
