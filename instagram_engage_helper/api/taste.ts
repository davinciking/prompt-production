import { loadConfig } from "../lib/config.js";
import {
  advanceTasteInterview,
  advanceTasteV2,
  continueTasteV2,
  saveRubricVersion,
  scorePostsRelevance,
  startTasteInterview,
  startTasteV2,
  synthesizeTasteFromPicks,
} from "../lib/gemini.js";
import { fetchAccountsBatch } from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore, selectPostGrade } from "../lib/store.js";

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
        | "select_grade"
        | "interview_start"
        | "interview_answer"
        | "interview_apply"
        | "interview_reset"
        | "v2_start"
        | "v2_answer"
        | "v2_continue"
        | "v2_apply"
        | "v2_reset"
        | "set_active_rubric";
      postId?: string;
      gradeId?: string;
      rubricId?: string;
      postIds?: string[];
      rankedPostIds?: string[];
      classifications?: Record<string, "comment" | "pass">;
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
      const shouldRegrade = body.regrade !== false && Boolean(config.geminiApiKey);
      const examples = iv.rubricExamples?.length ? iv.rubricExamples : settings.rubricExamples ?? [];
      const summary = iv.draftSummary || settings.tasteSummary || "";
      const savedRubric = await saveRubricVersion(store, config, {
        name: iv.draftName,
        criteria: iv.draftRubric.slice(0, 1500),
        summary,
        examples,
        source: "taste_architect",
        createdAt: now,
      });

      await store.saveSettings({
        ...settings,
        relevanceCriteria: savedRubric.criteria,
        activeRubricId: savedRubric.id,
        activeRubricName: savedRubric.name,
        tasteSummary: summary,
        rubricExamples: examples,
        tastePickIds: positivePicks.length > 0 ? positivePicks : settings.tastePickIds,
        tasteUpdatedAt: now,
        updatedAt: now,
        tasteInterview: {
          ...iv,
          draftName: savedRubric.name,
          status: "complete",
          currentQuestion: null,
          updatedAt: now,
          completionMessage:
            iv.completionMessage ||
            (shouldRegrade
              ? `Saved "${savedRubric.name}" and re-graded the queue!`
              : `Saved "${savedRubric.name}" as your active rubric (without re-grading existing posts).`),
        },
      });

      const scoreResult = shouldRegrade
        ? await scorePostsRelevance(store, config, { force: true, limit: 120 })
        : {
            ok: true,
            scored: 0,
            criteria: savedRubric.criteria,
            rubricId: savedRubric.id,
            rubricName: savedRubric.name,
            usedBackup: false,
            backupNotice: null,
          };

      const state = await buildDashboardState(store, config);
      return Response.json({
        ok: true,
        savedRubric,
        scoreResult,
        usedBackup: scoreResult.usedBackup,
        backupNotice: scoreResult.backupNotice,
        state,
      });
    }

    if (action === "select_grade") {
      const postId = String(body.postId ?? "").trim();
      const gradeId = String(body.gradeId ?? "").trim();
      if (!postId || !gradeId) {
        return Response.json({ ok: false, error: "postId and gradeId are required." }, { status: 400 });
      }
      const post = await store.getPost(postId);
      if (!post) {
        return Response.json({ ok: false, error: "Post not found." }, { status: 404 });
      }
      const selected = selectPostGrade(post, gradeId);
      if (!selected) {
        return Response.json({ ok: false, error: "Grade version not found on this post." }, { status: 404 });
      }
      await store.savePost(post);
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: true, selected, state });
    }

    if (action === "set_active_rubric") {
      const rubricId = String(body.rubricId ?? "").trim();
      if (!rubricId) {
        return Response.json({ ok: false, error: "rubricId is required." }, { status: 400 });
      }
      const rubric = await store.getRubric(rubricId);
      if (!rubric) {
        return Response.json({ ok: false, error: "Rubric version not found." }, { status: 404 });
      }
      const settings = await store.getSettings();
      const now = new Date().toISOString();
      await store.saveSettings({
        ...settings,
        relevanceCriteria: rubric.criteria,
        activeRubricId: rubric.id,
        activeRubricName: rubric.name,
        tasteSummary: rubric.summary || settings.tasteSummary || "",
        rubricExamples: rubric.examples?.length ? rubric.examples : settings.rubricExamples ?? [],
        updatedAt: now,
      });

      const scoreResult =
        body.regrade === true && config.geminiApiKey
          ? await scorePostsRelevance(store, config, { force: true, limit: 120 })
          : { ok: true, scored: 0, criteria: rubric.criteria, rubricId: rubric.id, rubricName: rubric.name };

      const state = await buildDashboardState(store, config);
      return Response.json({ ok: true, activeRubric: rubric, scoreResult, state });
    }

    if (action === "interview_reset") {
      const settings = await store.getSettings();
      await store.saveSettings({ ...settings, tasteInterview: null });
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: true, state });
    }

    if (action === "v2_start") {
      const result = await startTasteV2(store, config);
      const state = await buildDashboardState(store, config);
      return Response.json(
        {
          ok: result.ok,
          interviewV2: result.interviewV2,
          autoFetchedPosts: result.autoFetchedPosts,
          usedBackup: result.usedBackup,
          backupNotice: result.backupNotice,
          error: result.error,
          state,
        },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (action === "v2_answer") {
      const result = await advanceTasteV2(store, config, {
        rankedPostIds: body.rankedPostIds,
        classifications: body.classifications,
      });
      const state = await buildDashboardState(store, config);
      return Response.json(
        {
          ok: result.ok,
          interviewV2: result.interviewV2,
          imagesAnalyzed: result.imagesAnalyzed,
          autoFetchedPosts: result.autoFetchedPosts,
          usedBackup: result.usedBackup,
          backupNotice: result.backupNotice,
          error: result.error,
          state,
        },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (action === "v2_continue") {
      const result = await continueTasteV2(store, config, body.answerText);
      const state = await buildDashboardState(store, config);
      return Response.json(
        {
          ok: result.ok,
          interviewV2: result.interviewV2,
          autoFetchedPosts: result.autoFetchedPosts,
          usedBackup: result.usedBackup,
          backupNotice: result.backupNotice,
          error: result.error,
          state,
        },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (action === "v2_apply") {
      const settings = await store.getSettings();
      const iv2 = settings.tasteInterviewV2;
      if (!iv2 || !iv2.draftRubric) {
        return Response.json({ ok: false, error: "No draft rubric from Visual Calibration to save." }, { status: 400 });
      }

      const now = new Date().toISOString();
      const shouldRegrade = body.regrade !== false && Boolean(config.geminiApiKey);
      const examples = iv2.rubricExamples?.length ? iv2.rubricExamples : settings.rubricExamples ?? [];
      const summary = iv2.draftSummary || settings.tasteSummary || "";
      const savedRubric = await saveRubricVersion(store, config, {
        name: iv2.draftName,
        criteria: iv2.draftRubric.slice(0, 1500),
        summary,
        examples,
        source: "taste_architect",
        createdAt: now,
      });

      await store.saveSettings({
        ...settings,
        relevanceCriteria: savedRubric.criteria,
        activeRubricId: savedRubric.id,
        activeRubricName: savedRubric.name,
        tasteSummary: summary,
        rubricExamples: examples,
        tasteUpdatedAt: now,
        updatedAt: now,
        tasteInterviewV2: {
          ...iv2,
          draftName: savedRubric.name,
          status: "complete",
          currentQuestion: null,
          updatedAt: now,
          completionMessage: shouldRegrade
            ? `Saved "${savedRubric.name}" and re-graded your queue!`
            : `Saved "${savedRubric.name}" as your active rubric (without re-grading existing posts).`,
        },
      });

      const scoreResult = shouldRegrade
        ? await scorePostsRelevance(store, config, { force: true, limit: 120 })
        : {
            ok: true,
            scored: 0,
            criteria: savedRubric.criteria,
            rubricId: savedRubric.id,
            rubricName: savedRubric.name,
            usedBackup: false,
            backupNotice: null,
          };

      const state = await buildDashboardState(store, config);
      return Response.json({
        ok: true,
        savedRubric,
        scoreResult,
        usedBackup: scoreResult.usedBackup,
        backupNotice: scoreResult.backupNotice,
        state,
      });
    }

    if (action === "v2_reset") {
      const settings = await store.getSettings();
      await store.saveSettings({ ...settings, tasteInterviewV2: null });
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
