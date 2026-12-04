import { loadConfig } from "../lib/config.js";

export async function GET(): Promise<Response> {
  const config = loadConfig();
  return Response.json(
    {
      ok: true,
      account: `@${config.igUsername}`,
      model: config.geminiModel,
      dryRun: config.dryRun,
      configured: {
        igAccessToken: Boolean(config.igAccessToken),
        metaVerifyToken: Boolean(config.metaVerifyToken),
        metaAppSecret: Boolean(config.metaAppSecret),
        geminiApiKey: Boolean(config.geminiApiKey),
        upstashRedis: Boolean(config.redisUrl && config.redisToken),
        adminApiKey: Boolean(config.adminApiKey),
        notifyWebhook: Boolean(config.notifyWebhookUrl),
      },
    },
    { status: 200 }
  );
}
