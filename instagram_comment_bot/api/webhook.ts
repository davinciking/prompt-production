import { waitUntil } from "@vercel/functions";
import { loadConfig } from "../lib/config.js";
import { GeminiAceResponder } from "../lib/gemini.js";
import { InstagramClient } from "../lib/instagram.js";
import { extractCommentEvents, processCommentEvent, type MetaWebhookPayload } from "../lib/processor.js";
import { safeEqual, verifyMetaSignature } from "../lib/security.js";
import { createStore } from "../lib/store.js";

/**
 * Meta Webhook verification handshake:
 * GET /api/webhook?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...
 */
export async function GET(request: Request): Promise<Response> {
  const config = loadConfig();
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const challenge = url.searchParams.get("hub.challenge") ?? "";

  if (!config.metaVerifyToken) {
    console.error("[webhook] META_VERIFY_TOKEN is not configured");
    return new Response("Server misconfigured", { status: 500 });
  }

  if (mode === "subscribe" && safeEqual(token, config.metaVerifyToken)) {
    console.log("[webhook] Meta verification succeeded");
    return new Response(challenge, {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  }

  console.warn("[webhook] Meta verification failed");
  return new Response("Forbidden", { status: 403 });
}

/**
 * Meta Instagram Webhook receiver:
 * Verifies X-Hub-Signature-256, responds 200 OK immediately, and processes comments in waitUntil().
 */
export async function POST(request: Request): Promise<Response> {
  const config = loadConfig();
  const rawBody = await request.text();

  if (!config.metaAppSecret) {
    console.error("[webhook] META_APP_SECRET is not configured");
    return Response.json({ error: "META_APP_SECRET not configured" }, { status: 500 });
  }

  const signature = request.headers.get("x-hub-signature-256");
  if (!verifyMetaSignature(rawBody, signature, config.metaAppSecret)) {
    console.warn("[webhook] Invalid X-Hub-Signature-256");
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: MetaWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as MetaWebhookPayload;
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const events = extractCommentEvents(payload);
  if (events.length === 0) {
    return Response.json({ received: true, comments: 0 }, { status: 200 });
  }

  const instagram = new InstagramClient(config);
  const responder = new GeminiAceResponder(config);
  const store = createStore(config);

  const work = Promise.allSettled(
    events.map((event) =>
      processCommentEvent(event, {
        config,
        instagram,
        responder,
        store,
      })
    )
  ).then((results) => {
    for (const r of results) {
      if (r.status === "rejected") {
        console.error("[webhook] Unhandled processing error:", r.reason);
      }
    }
  });

  waitUntil(work);

  return Response.json({ received: true, queued: events.length }, { status: 200 });
}
