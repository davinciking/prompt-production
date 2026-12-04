import { Redis } from "@upstash/redis";
import type { BotConfig } from "./config.js";

export interface FlaggedComment {
  commentId: string;
  mediaId?: string;
  permalink?: string;
  username: string;
  text: string;
  reason: string;
  flaggedAt: string;
}

export interface BotStore {
  /**
   * Atomically marks a comment ID as claimed for processing.
   * Returns true if this caller claimed it (first time seen), false if already processed.
   */
  claimComment(commentId: string, ttlSeconds?: number): Promise<boolean>;
  releaseClaim(commentId: string): Promise<void>;
  addFlaggedComment(item: FlaggedComment): Promise<void>;
  listFlaggedComments(limit?: number): Promise<FlaggedComment[]>;
  removeFlaggedComment(commentId: string): Promise<boolean>;
}

const PROCESSED_PREFIX = "ace:ig:processed:";
const FLAGGED_KEY = "ace:ig:flagged";
const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export class UpstashStore implements BotStore {
  private readonly redis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token });
  }

  async claimComment(commentId: string, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<boolean> {
    const res = await this.redis.set(`${PROCESSED_PREFIX}${commentId}`, "1", {
      nx: true,
      ex: ttlSeconds,
    });
    return res === "OK";
  }

  async releaseClaim(commentId: string): Promise<void> {
    await this.redis.del(`${PROCESSED_PREFIX}${commentId}`);
  }

  async addFlaggedComment(item: FlaggedComment): Promise<void> {
    await this.redis.lpush(FLAGGED_KEY, JSON.stringify(item));
    await this.redis.ltrim(FLAGGED_KEY, 0, 199); // keep latest 200 flagged items
  }

  async listFlaggedComments(limit = 50): Promise<FlaggedComment[]> {
    const raw = await this.redis.lrange<string | FlaggedComment>(FLAGGED_KEY, 0, Math.max(0, limit - 1));
    return raw
      .map((entry) => {
        if (typeof entry === "string") {
          try {
            return JSON.parse(entry) as FlaggedComment;
          } catch {
            return null;
          }
        }
        return entry;
      })
      .filter((x): x is FlaggedComment => Boolean(x));
  }

  async removeFlaggedComment(commentId: string): Promise<boolean> {
    const all = await this.listFlaggedComments(200);
    const remaining = all.filter((item) => item.commentId !== commentId);
    if (remaining.length === all.length) return false;
    await this.redis.del(FLAGGED_KEY);
    if (remaining.length > 0) {
      // preserve order (newest first)
      await this.redis.rpush(FLAGGED_KEY, ...remaining.map((item) => JSON.stringify(item)));
    }
    return true;
  }
}

/**
 * In-memory store for local development & unit tests when Upstash Redis is not configured.
 */
export class MemoryStore implements BotStore {
  private readonly processed = new Set<string>();
  private flagged: FlaggedComment[] = [];

  async claimComment(commentId: string): Promise<boolean> {
    if (this.processed.has(commentId)) return false;
    this.processed.add(commentId);
    return true;
  }

  async releaseClaim(commentId: string): Promise<void> {
    this.processed.delete(commentId);
  }

  async addFlaggedComment(item: FlaggedComment): Promise<void> {
    this.flagged.unshift(item);
    if (this.flagged.length > 200) {
      this.flagged.length = 200;
    }
  }

  async listFlaggedComments(limit = 50): Promise<FlaggedComment[]> {
    return this.flagged.slice(0, limit);
  }

  async removeFlaggedComment(commentId: string): Promise<boolean> {
    const before = this.flagged.length;
    this.flagged = this.flagged.filter((item) => item.commentId !== commentId);
    return this.flagged.length < before;
  }
}

let cachedMemoryStore: MemoryStore | null = null;

export function createStore(config: Pick<BotConfig, "redisUrl" | "redisToken">): BotStore {
  if (config.redisUrl && config.redisToken) {
    return new UpstashStore(config.redisUrl, config.redisToken);
  }
  console.warn("[store] UPSTASH_REDIS_REST_URL not set; using in-memory store (not durable across serverless cold starts).");
  if (!cachedMemoryStore) {
    cachedMemoryStore = new MemoryStore();
  }
  return cachedMemoryStore;
}
