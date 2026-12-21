import { loadConfig } from "../lib/config.js";

export async function GET(): Promise<Response> {
  const config = loadConfig();
  return Response.json({
    ok: true,
    service: "ace-instagram-engage-helper",
    igUsername: config.igUsername,
    hasIgToken: Boolean(config.igAccessToken),
    hasRedis: Boolean(config.redisUrl && config.redisToken),
    hasGeminiKey: Boolean(config.geminiApiKey),
    authRequired: Boolean(config.adminApiKey),
  });
}
