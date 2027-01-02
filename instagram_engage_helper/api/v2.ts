import { loadConfig } from "../lib/config.js";
import { draftCommentsForPost } from "../lib/gemini.js";
import { fetchAllTargets } from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { createStore, type PostStatus, type V2Label } from "../lib/store.js";
import {
  buildV2DashboardState,
  gradeV2Posts,
  labelV2Post,
  sanitizeProfileId,
} from "../lib/v2.js";

export async function GET(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  const url = new URL(request.url);
  const profileId = url.searchParams.get("profile") || undefined;
  const store = createStore(config);
  const state = await buildV2DashboardState(store, config, profileId);
  return Response.json(state, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      action?:
        | "create_profile"
        | "reset_profile"
        | "label"
        | "status"
        | "delete_memory"
        | "grade"
        | "draft"
        | "fetch";
      profileId?: string;
      profileName?: string;
      postId?: string;
      postIds?: string[];
      label?: V2Label;
      status?: PostStatus;
      postedComment?: string;
      markDone?: boolean;
      force?: boolean;
      limit?: number;
      llmLimit?: number;
      statusFilter?: "pending" | "saved";
    };

    const store = createStore(config);
    const action = body.action ?? "grade";
    const profileId = sanitizeProfileId(body.profileId || "zach");

    if (action === "create_profile") {
      const name = String(body.profileName ?? "").trim().slice(0, 32);
      if (!name) {
        return Response.json({ ok: false, error: "Profile name is required." }, { status: 400 });
      }
      const existing = await store.listV2Profiles();
      let id = sanitizeProfileId(name);
      if (existing.some((p) => p.id === id)) {
        id = `${id}-${Date.now().toString(36).slice(-4)}`;
      }
      const profile = { id, name, createdAt: new Date().toISOString() };
      await store.saveV2Profile(profile);
      const state = await buildV2DashboardState(store, config, profile.id);
      return Response.json({ ok: true, profile, state });
    }

    if (action === "reset_profile") {
      await store.resetV2Profile(profileId);
      const state = await buildV2DashboardState(store, config, profileId);
      return Response.json({ ok: true, state });
    }

    if (action === "label") {
      const postId = String(body.postId ?? "").trim();
      const label = body.label;
      if (!postId || !label || !["comment", "save", "pass", "reject"].includes(label)) {
        return Response.json({ ok: false, error: "Valid postId and label (comment/save/pass/reject) are required." }, { status: 400 });
      }
      const result = await labelV2Post(store, config, profileId, postId, label, {
        markDone: Boolean(body.markDone),
        postedComment: body.postedComment,
      });
      const state = await buildV2DashboardState(store, config, profileId);
      return Response.json({ ok: result.ok, entry: result.entry, error: result.error, state }, { status: result.ok ? 200 : 400 });
    }

    if (action === "status") {
      const postId = String(body.postId ?? "").trim();
      const status = body.status;
      if (!postId || !status || !["pending", "saved", "done", "skipped", "rejected"].includes(status)) {
        return Response.json({ ok: false, error: "Valid postId and status are required." }, { status: 400 });
      }
      if (status === "done") {
        // Marking Done in V2 automatically reinforces "comment" in this profile's memory!
        await labelV2Post(store, config, profileId, postId, "comment", {
          markDone: true,
          postedComment: body.postedComment,
        });
      } else {
        const prev = await store.getV2Status(profileId, postId);
        await store.saveV2Status(profileId, {
          postId,
          status,
          postedComment: String(body.postedComment ?? prev?.postedComment ?? "").trim(),
          actedAt: status === "pending" ? null : new Date().toISOString(),
        });
      }
      const state = await buildV2DashboardState(store, config, profileId);
      return Response.json({ ok: true, state });
    }

    if (action === "delete_memory") {
      const postId = String(body.postId ?? "").trim();
      if (!postId) {
        return Response.json({ ok: false, error: "postId is required." }, { status: 400 });
      }
      await store.deleteV2Memory(profileId, postId);
      const state = await buildV2DashboardState(store, config, profileId);
      return Response.json({ ok: true, state });
    }

    if (action === "fetch") {
      const summary = await fetchAllTargets(store, config);
      const state = await buildV2DashboardState(store, config, profileId);
      return Response.json({ ok: true, summary, state });
    }

    if (action === "draft") {
      if (body.postId) {
        const post = await store.getPost(String(body.postId));
        if (!post) {
          return Response.json({ ok: false, error: "Post not found." }, { status: 404 });
        }
        const result = await draftCommentsForPost(store, config, post, true);
        const state = await buildV2DashboardState(store, config, profileId);
        return Response.json({ ok: result.ok, result, state });
      }

      const limit = Math.min(12, Math.max(1, Number(body.limit ?? 8) || 8));
      const v2State = await buildV2DashboardState(store, config, profileId);
      const targetFilter = body.statusFilter ?? "saved";
      const candidates = v2State.posts
        .filter((p) => p.v2Status === targetFilter && (!p.drafts || p.drafts.length === 0))
        .slice(0, limit);

      let drafted = 0;
      let backupNotice: string | null = null;
      for (const item of candidates) {
        const raw = await store.getPost(item.id);
        if (!raw) continue;
        const res = await draftCommentsForPost(store, config, raw, false);
        if (res.ok && !res.skipped) drafted += 1;
        if (res.backupNotice) backupNotice = res.backupNotice;
      }
      const state = await buildV2DashboardState(store, config, profileId);
      return Response.json({ ok: true, result: { ok: true, drafted, backupNotice }, state });
    }

    // Default: "grade"
    const result = await gradeV2Posts(store, config, profileId, {
      force: Boolean(body.force),
      limit: body.limit ? Number(body.limit) : 30,
      llmLimit: body.llmLimit ? Number(body.llmLimit) : 20,
      postIds: Array.isArray(body.postIds) ? body.postIds.map(String) : undefined,
    });
    const state = await buildV2DashboardState(store, config, profileId);
    return Response.json({ ok: result.ok, result, state }, { status: result.ok ? 200 : 400 });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
