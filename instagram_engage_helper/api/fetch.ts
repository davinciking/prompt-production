import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance } from "../lib/gemini.js";
import { fetchAllTargets } from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const store = createStore(config);
    const summary = await fetchAllTargets(store, config);
    let scoreResult = null;
    if (config.geminiApiKey) {
      scoreResult = await scorePostsRelevance(store, config, { force: false, limit: 60 });
    }
    const state = await buildDashboardState(store, config);
    return Response.json({ ok: true, summary, scoreResult, state });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
