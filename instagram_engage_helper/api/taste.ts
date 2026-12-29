import { loadConfig } from "../lib/config.js";
import { scorePostsRelevance, synthesizeTasteFromPicks } from "../lib/gemini.js";
import { fetchAccountsBatch } from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      action?: "save_picks" | "synthesize" | "fetch_more_following" | "score";
      postIds?: string[];
      regrade?: boolean;
      force?: boolean;
      limit?: number;
    };
    const store = createStore(config);
    const action = body.action ?? "synthesize";

    if (action === "score") {
      const result = await scorePostsRelevance(store, config, {
        force: Boolean(body.force),
        limit: body.limit ? Number(body.limit) : 120,
        postIds: Array.isArray(body.postIds) ? body.postIds.map(String) : undefined,
      });
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: result.ok, result, state });
    }

    if (action === "save_picks") {
      const settings = await store.getSettings();
      const ids = Array.isArray(body.postIds)
        ? [...new Set(body.postIds.map((x) => String(x).trim()).filter(Boolean))].slice(0, 12)
        : [];
      await store.saveSettings({ ...settings, tastePickIds: ids });
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: true, tastePickIds: ids, state });
    }

    if (action === "fetch_more_following") {
      const batchResult = await fetchAccountsBatch(store, config, {
        relationship: "following",
        maxAccounts: 15,
        perAccount: 4,
      });
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: true, batchResult, state });
    }

    // Default action: "synthesize" — analyze selected posts visually, generate criteria, and re-grade queue
    const settings = await store.getSettings();
    const postIds = Array.isArray(body.postIds) && body.postIds.length > 0
      ? body.postIds.map(String)
      : settings.tastePickIds ?? [];

    const synthResult = await synthesizeTasteFromPicks(store, config, postIds);
    if (!synthResult.ok) {
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: false, synthResult, state }, { status: 400 });
    }

    const shouldRegrade = body.regrade !== false && Boolean(config.geminiApiKey);
    const scoreResult = shouldRegrade
      ? await scorePostsRelevance(store, config, { force: true, limit: 120 })
      : { ok: true, scored: 0, criteria: synthResult.criteria ?? "" };

    const usedBackup = Boolean(synthResult.usedBackup || scoreResult.usedBackup);
    const backupNotice = synthResult.backupNotice || scoreResult.backupNotice || null;

    const state = await buildDashboardState(store, config);
    return Response.json({
      ok: true,
      synthResult,
      scoreResult,
      usedBackup,
      backupNotice,
      state,
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
