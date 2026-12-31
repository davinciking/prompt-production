import { loadConfig } from "../lib/config.js";
import { draftCommentsForPost, draftPendingPosts } from "../lib/gemini.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore } from "../lib/store.js";

export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      postId?: string;
      limit?: number;
      status?: "pending" | "saved";
    };
    const store = createStore(config);

    let result;
    if (body.postId) {
      const post = await store.getPost(body.postId);
      if (!post) {
        return Response.json({ ok: false, error: "Post not found" }, { status: 404 });
      }
      result = await draftCommentsForPost(store, config, post, true);
    } else {
      const limit = Math.min(20, Math.max(1, Number(body.limit ?? 8) || 8));
      result = await draftPendingPosts(store, config, limit, body.status);
    }

    const state = await buildDashboardState(store, config);
    return Response.json({ ok: true, result, state });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
