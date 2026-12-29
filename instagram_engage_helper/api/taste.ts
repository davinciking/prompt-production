import { loadConfig } from "../lib/config.js";
import {
  advanceTasteInterview,
  scorePostsRelevance,
  startTasteInterview,
  synthesizeTasteFromPicks,
} from "../lib/gemini.js";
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
      action?:
        | "save_picks"
        | "synthesize"
        | "fetch_more_following"
        | "score"
        | "interview_start"
        | "interview_answer"
        | "interview_apply"
        | "interview_reset";
      postIds?: string[];
      regrade?: boolean;
      force?: boolean;
      limit?: number;
      answerText?: string;
      selectedChoice?: string;
      selectedPostIds?: string[];
      selectedImagesByPost?: Record<string, string>;
    };
    const store = createStore(config);
    const action = body.action ?? "synthesize";

    if (action === "interview_start") {
      const result = await startTasteInterview(store, config);
      const state = await buildDashboardState(store, config);
      return Response.json(
        {
          ok: result.ok,
          interview: result.interview,
          usedBackup: result.usedBackup,
          backupNotice: result.backupNotice,
          error: result.error,
          state,
        },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (action === "interview_answer") {
      const result = await advanceTasteInterview(store, config, {
        answerText: body.answerText,
        selectedChoice: body.selectedChoice,
        selectedPostIds: body.selectedPostIds,
        selectedImagesByPost: body.selectedImagesByPost,
      });
      const state = await buildDashboardState(store, config);
      return Response.json(
        {
          ok: result.ok,
          interview: result.interview,
          imagesAnalyzed: result.imagesAnalyzed,
          usedBackup: result.usedBackup,
          backupNotice: result.backupNotice,
          error: result.error,
          state,
        },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (action === "interview_apply") {
      const settings = await store.getSettings();
      const iv = settings.tasteInterview;
      if (!iv || !iv.draftRubric) {
        return Response.json({ ok: false, error: "No draft rubric from interview to apply." }, { status: 400 });
      }
      const positivePicks = [
        ...new Set(
          iv.turns
            .filter((t) => t.question.pickIntent !== "negative")
            .flatMap((t) => t.selectedPostIds)
        ),
      ].slice(0, 12);

      const now = new Date().toISOString();
      await store.saveSettings({
        ...settings,
        relevanceCriteria: iv.draftRubric.slice(0, 1500),
        tasteSummary: iv.draftSummary || settings.tasteSummary || "",
        rubricExamples: iv.rubricExamples?.length ? iv.rubricExamples : settings.rubricExamples ?? [],
        tastePickIds: positivePicks.length > 0 ? positivePicks : settings.tastePickIds,
        tasteUpdatedAt: now,
        updatedAt: now,
        tasteInterview: {
          ...iv,
          status: "complete",
          currentQuestion: null,
          updatedAt: now,
          completionMessage:
            iv.completionMessage ||
            "Applied your custom Relevance Grading Rubric and re-graded the queue!",
        },
      });

      const scoreResult =
        body.regrade !== false && config.geminiApiKey
          ? await scorePostsRelevance(store, config, { force: true, limit: 120 })
          : { ok: true, scored: 0, criteria: iv.draftRubric };

      const state = await buildDashboardState(store, config);
      return Response.json({
        ok: true,
        scoreResult,
        usedBackup: scoreResult.usedBackup,
        backupNotice: scoreResult.backupNotice,
        state,
      });
    }

    if (action === "interview_reset") {
      const settings = await store.getSettings();
      await store.saveSettings({ ...settings, tasteInterview: null });
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: true, state });
    }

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
