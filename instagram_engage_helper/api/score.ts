import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance } from "../lib/gemini.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      force?: boolean;
      limit?: number;
      postIds?: string[];
    };
    const store = createStore(config);
    const result = await scorePostsRelevance(store, config, {
      force: Boolean(body.force),
      limit: body.limit ? Number(body.limit) : 80,
      postIds: Array.isArray(body.postIds) ? body.postIds.map(String) : undefined,
    });
    const state = await buildDashboardState(store, config);
    return Response.json({ ok: result.ok, result, state });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
