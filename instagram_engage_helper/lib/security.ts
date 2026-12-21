import crypto from "node:crypto";
import type { AppConfig } from "./config.js";

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Checks x-admin-key header against ADMIN_API_KEY.
 * If ADMIN_API_KEY is unset (local dev), allows requests through.
 */
export function isAuthorized(request: Request, config: Pick<AppConfig, "adminApiKey">): boolean {
  if (!config.adminApiKey) return true;
  const headerKey = (request.headers.get("x-admin-key") ?? "").trim();
  if (!headerKey) return false;
  return safeEqual(headerKey, config.adminApiKey);
}

export function unauthorizedResponse(): Response {
  return Response.json(
    { ok: false, error: "Unauthorized — enter your ADMIN_API_KEY to unlock." },
    { status: 401 }
  );
}
