import { loadConfig } from "../lib/config.js";
import { safeEqual } from "../lib/security.js";
import { createStore } from "../lib/store.js";

function isAuthorized(request: Request, adminKey: string): boolean {
  if (!adminKey) return false;
  const headerKey = request.headers.get("x-admin-key") ?? "";
  return safeEqual(headerKey, adminKey);
}

/**
 * GET /api/flagged?limit=50
 * Lists Instagram comments flagged by Gemini for human review (business inquiries, legal, sensitive).
 */
export async function GET(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config.adminApiKey)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50));
  const store = createStore(config);
  const items = await store.listFlaggedComments(limit);

  return Response.json({ count: items.length, items }, { status: 200 });
}

/**
 * DELETE /api/flagged?commentId=<id>
 * Removes a resolved comment from the human-review queue.
 */
export async function DELETE(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config.adminApiKey)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const commentId = (url.searchParams.get("commentId") ?? "").trim();
  if (!commentId) {
    return Response.json({ error: "Missing commentId query parameter" }, { status: 400 });
  }

  const store = createStore(config);
  const removed = await store.removeFlaggedComment(commentId);
  return Response.json({ removed, commentId }, { status: 200 });
}
