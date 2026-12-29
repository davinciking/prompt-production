import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance } from "../lib/gemini.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore, DEFAULT_RELEVANCE_CRITERIA } from "../lib/store.js";

export async function GET(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  const store = createStore(config);
  const settings = await store.getSettings();
  return Response.json({ ok: true, settings, defaultCriteria: DEFAULT_RELEVANCE_CRITERIA });
}

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      relevanceCriteria?: string;
      regrade?: boolean;
      resetDefault?: boolean;
    };
    const store = createStore(config);
    const nextCriteria = body.resetDefault
      ? DEFAULT_RELEVANCE_CRITERIA
      : String(body.relevanceCriteria ?? "").trim() || DEFAULT_RELEVANCE_CRITERIA;

    const settings = {
      relevanceCriteria: nextCriteria.slice(0, 1500),
      updatedAt: new Date().toISOString(),
    };
    await store.saveSettings(settings);

    const shouldRegrade = body.regrade !== false && Boolean(config.geminiApiKey);
    const scoreResult = shouldRegrade
      ? await scorePostsRelevance(store, config, { force: true, limit: 120 })
      : { ok: true, scored: 0, criteria: settings.relevanceCriteria };

    const state = await buildDashboardState(store, config);
    return Response.json({ ok: true, settings, scoreResult, state });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
