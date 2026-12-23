export interface AppConfig {
  igAccessToken: string;
  igUserId: string;
  igUsername: string;
  igApiVersion: string;
  igApiHost: string;
  geminiApiKey: string;
  geminiModel: string;
  redisUrl: string;
  redisToken: string;
  adminApiKey: string;
}

export function loadConfig(): AppConfig {
  return {
    igAccessToken: (process.env.IG_ACCESS_TOKEN ?? "").trim(),
    igUserId: (process.env.IG_USER_ID ?? "17841468148073270").trim(),
    igUsername: (process.env.IG_USERNAME ?? "doctoraceboogie").trim().replace(/^@/, "").toLowerCase(),
    igApiVersion: (process.env.IG_API_VERSION ?? "v26.0").trim(),
    igApiHost: (process.env.IG_API_HOST ?? "https://graph.facebook.com").trim().replace(/\/+$/, ""),
    geminiApiKey: (process.env.GEMINI_API_KEY ?? "").trim(),
    geminiModel: (process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite").trim(),
    redisUrl: (process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL ?? "").trim(),
    redisToken: (process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN ?? "").trim(),
    adminApiKey: (process.env.ADMIN_API_KEY ?? "").trim(),
  };
}
