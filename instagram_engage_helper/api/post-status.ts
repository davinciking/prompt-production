import { loadConfig } from "../lib/config.js";
import { draftCommentsForPost } from "../lib/gemini.js";
import { addManualPost } from "../lib/instagram.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore, type PostStatus } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      postId?: string;
      status?: string;
      postedComment?: string;
      permalink?: string;
      authorUsername?: string;
      caption?: string;
    };

    const store = createStore(config);

    // Quick Paste manual post path
    if (body.action === "manual" || body.permalink) {
      const permalink = String(body.permalink ?? "").trim();
      if (!permalink.startsWith("http")) {
        return Response.json({ ok: false, error: "Valid Instagram URL is required" }, { status: 400 });
      }
      const postId = await addManualPost(
        store,
        permalink,
        String(body.authorUsername ?? ""),
        String(body.caption ?? "")
      );
      let draftResult = null;
      if (config.geminiApiKey) {
        const post = await store.getPost(postId);
        if (post) {
          draftResult = await draftCommentsForPost(store, config, post, true);
        }
      }
      const state = await buildDashboardState(store, config);
      return Response.json({ ok: true, postId, draft: draftResult, state });
    }

    const postId = String(body.postId ?? "").trim();
    const status = body.status as PostStatus;
    if (!postId) {
      return Response.json({ ok: false, error: "postId is required" }, { status: 400 });
    }
    if (!["pending", "saved", "done", "skipped", "rejected"].includes(status)) {
      return Response.json({ ok: false, error: "Invalid status" }, { status: 400 });
    }

    const post = await store.getPost(postId);
    if (!post) {
      return Response.json({ ok: false, error: "Post not found" }, { status: 404 });
    }

    post.status = status;
    post.postedComment = String(body.postedComment ?? post.postedComment ?? "").trim();
    post.actedAt = status === "pending" ? null : new Date().toISOString();
    await store.savePost(post);

    const state = await buildDashboardState(store, config);
    return Response.json({ ok: true, state });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
