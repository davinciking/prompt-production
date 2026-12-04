export interface BotConfig {
  igAccessToken: string;
  igUserId: string;
  igUsername: string;
  igApiVersion: string;
  igApiHost: string;
  metaVerifyToken: string;
  metaAppSecret: string;
  geminiApiKey: string;
  geminiModel: string;
  redisUrl: string;
  redisToken: string;
  adminApiKey: string;
  dryRun: boolean;
  notifyWebhookUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  return {
    igAccessToken: (env.IG_ACCESS_TOKEN ?? "").trim(),
    igUserId: (env.IG_USER_ID ?? "17841468148073270").trim(),
    igUsername: (env.IG_USERNAME ?? "doctoraceboogie").trim().replace(/^@/, ""),
    igApiVersion: (env.IG_API_VERSION ?? "v21.0").trim(),
    igApiHost: (env.IG_API_HOST ?? "https://graph.facebook.com").trim().replace(/\/+$/, ""),
    metaVerifyToken: (env.META_VERIFY_TOKEN ?? "").trim(),
    metaAppSecret: (env.META_APP_SECRET ?? "").trim(),
    geminiApiKey: (env.GEMINI_API_KEY ?? "").trim(),
    geminiModel: (env.GEMINI_MODEL ?? "gemini-3.5-flash-lite").trim(),
    redisUrl: (env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL ?? "").trim(),
    redisToken: (env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN ?? "").trim(),
    adminApiKey: (env.ADMIN_API_KEY ?? "").trim(),
    dryRun: (env.DRY_RUN ?? "false").trim().toLowerCase() === "true",
    notifyWebhookUrl: (env.NOTIFY_WEBHOOK_URL ?? "").trim(),
  };
}
