import { Redis } from "@upstash/redis";
import type { AppConfig } from "./config.js";

export type Relationship = "follower" | "non_follower";
export type AccountSource = "auto_commenter" | "manual" | "import";
export type PostSourceType = "follower" | "non_follower" | "hashtag" | "manual";
export type PostStatus = "pending" | "done" | "skipped";

export interface WatchedAccount {
  username: string;
  relationship: Relationship;
  source: AccountSource;
  isBusinessCreator: boolean | null;
  followersCount: number | null;
  note: string;
  addedAt: string;
  lastFetchedAt: string | null;
  lastError: string;
}

export interface WatchedHashtag {
  tag: string;
  hashtagId: string | null;
  enabled: boolean;
  addedAt: string;
  lastFetchedAt: string | null;
}

export interface CommentDraft {
  angle: "fit_critique" | "banter" | "question" | string;
  text: string;
  model: string;
  createdAt: string;
}

export interface QueuedPost {
  id: string;
  sourceType: PostSourceType;
  sourceRef: string;
  authorUsername: string;
  mediaType: string;
  caption: string;
  permalink: string;
  mediaUrl: string;
  thumbnailUrl: string;
  timestamp: string;
  likeCount: number | null;
  commentsCount: number | null;
  status: PostStatus;
  postedComment: string;
  actedAt: string | null;
  fetchedAt: string;
  drafts: CommentDraft[];
}

export interface DashboardState {
  posts: QueuedPost[];
  accounts: WatchedAccount[];
  hashtags: WatchedHashtag[];
  stats: {
    pending: number;
    doneToday: number;
    doneTotal: number;
  };
  config: {
    igUsername: string;
    hasIgToken: boolean;
    hasGeminiKey: boolean;
    geminiModel: string;
    hasRedis: boolean;
    authRequired: boolean;
  };
}

export interface EngageStore {
  getAccount(username: string): Promise<WatchedAccount | null>;
  saveAccount(account: WatchedAccount): Promise<void>;
  deleteAccount(username: string): Promise<boolean>;
  listAccounts(): Promise<WatchedAccount[]>;

  getHashtag(tag: string): Promise<WatchedHashtag | null>;
  saveHashtag(hashtag: WatchedHashtag): Promise<void>;
  deleteHashtag(tag: string): Promise<boolean>;
  listHashtags(): Promise<WatchedHashtag[]>;

  getPost(postId: string): Promise<QueuedPost | null>;
  savePost(post: QueuedPost): Promise<void>;
  listPosts(): Promise<QueuedPost[]>;
}

const ACCOUNTS_KEY = "ace:engage:accounts";
const HASHTAGS_KEY = "ace:engage:hashtags";
const POSTS_KEY = "ace:engage:posts";

function parseJson<T>(raw: unknown): T | null {
  if (raw == null) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return raw as T;
}

export class UpstashEngageStore implements EngageStore {
  private readonly redis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token });
  }

  async getAccount(username: string): Promise<WatchedAccount | null> {
    return parseJson<WatchedAccount>(await this.redis.hget(ACCOUNTS_KEY, username));
  }

  async saveAccount(account: WatchedAccount): Promise<void> {
    await this.redis.hset(ACCOUNTS_KEY, { [account.username]: JSON.stringify(account) });
  }

  async deleteAccount(username: string): Promise<boolean> {
    const n = await this.redis.hdel(ACCOUNTS_KEY, username);
    return n > 0;
  }

  async listAccounts(): Promise<WatchedAccount[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(ACCOUNTS_KEY);
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<WatchedAccount>(v))
      .filter((x): x is WatchedAccount => Boolean(x));
  }

  async getHashtag(tag: string): Promise<WatchedHashtag | null> {
    return parseJson<WatchedHashtag>(await this.redis.hget(HASHTAGS_KEY, tag));
  }

  async saveHashtag(hashtag: WatchedHashtag): Promise<void> {
    await this.redis.hset(HASHTAGS_KEY, { [hashtag.tag]: JSON.stringify(hashtag) });
  }

  async deleteHashtag(tag: string): Promise<boolean> {
    const n = await this.redis.hdel(HASHTAGS_KEY, tag);
    return n > 0;
  }

  async listHashtags(): Promise<WatchedHashtag[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(HASHTAGS_KEY);
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<WatchedHashtag>(v))
      .filter((x): x is WatchedHashtag => Boolean(x));
  }

  async getPost(postId: string): Promise<QueuedPost | null> {
    return parseJson<QueuedPost>(await this.redis.hget(POSTS_KEY, postId));
  }

  async savePost(post: QueuedPost): Promise<void> {
    await this.redis.hset(POSTS_KEY, { [post.id]: JSON.stringify(post) });
  }

  async listPosts(): Promise<QueuedPost[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(POSTS_KEY);
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<QueuedPost>(v))
      .filter((x): x is QueuedPost => Boolean(x));
  }
}

export class MemoryEngageStore implements EngageStore {
  private readonly accounts = new Map<string, WatchedAccount>();
  private readonly hashtags = new Map<string, WatchedHashtag>();
  private readonly posts = new Map<string, QueuedPost>();

  async getAccount(username: string): Promise<WatchedAccount | null> {
    return this.accounts.get(username) ?? null;
  }

  async saveAccount(account: WatchedAccount): Promise<void> {
    this.accounts.set(account.username, account);
  }

  async deleteAccount(username: string): Promise<boolean> {
    return this.accounts.delete(username);
  }

  async listAccounts(): Promise<WatchedAccount[]> {
    return [...this.accounts.values()];
  }

  async getHashtag(tag: string): Promise<WatchedHashtag | null> {
    return this.hashtags.get(tag) ?? null;
  }

  async saveHashtag(hashtag: WatchedHashtag): Promise<void> {
    this.hashtags.set(hashtag.tag, hashtag);
  }

  async deleteHashtag(tag: string): Promise<boolean> {
    return this.hashtags.delete(tag);
  }

  async listHashtags(): Promise<WatchedHashtag[]> {
    return [...this.hashtags.values()];
  }

  async getPost(postId: string): Promise<QueuedPost | null> {
    return this.posts.get(postId) ?? null;
  }

  async savePost(post: QueuedPost): Promise<void> {
    this.posts.set(post.id, post);
  }

  async listPosts(): Promise<QueuedPost[]> {
    return [...this.posts.values()];
  }
}

let cachedMemoryStore: MemoryEngageStore | null = null;

export function createStore(config: Pick<AppConfig, "redisUrl" | "redisToken">): EngageStore {
  if (config.redisUrl && config.redisToken) {
    return new UpstashEngageStore(config.redisUrl, config.redisToken);
  }
  console.warn(
    "[store] UPSTASH_REDIS_REST_URL not set; using in-memory store (not durable across Vercel serverless cold starts)."
  );
  if (!cachedMemoryStore) {
    cachedMemoryStore = new MemoryEngageStore();
  }
  return cachedMemoryStore;
}

const STATUS_ORDER: Record<PostStatus, number> = { pending: 0, done: 1, skipped: 2 };

export async function buildDashboardState(store: EngageStore, config: AppConfig): Promise<DashboardState> {
  const [accounts, hashtags, posts] = await Promise.all([
    store.listAccounts(),
    store.listHashtags(),
    store.listPosts(),
  ]);

  accounts.sort((a, b) => {
    if (a.relationship !== b.relationship) return a.relationship === "follower" ? -1 : 1;
    return b.addedAt.localeCompare(a.addedAt);
  });

  hashtags.sort((a, b) => a.addedAt.localeCompare(b.addedAt));

  posts.sort((a, b) => {
    const sa = STATUS_ORDER[a.status] ?? 3;
    const sb = STATUS_ORDER[b.status] ?? 3;
    if (sa !== sb) return sa - sb;
    const ta = a.timestamp || a.fetchedAt;
    const tb = b.timestamp || b.fetchedAt;
    return tb.localeCompare(ta);
  });

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const pending = posts.filter((p) => p.status === "pending").length;
  const doneTotal = posts.filter((p) => p.status === "done").length;
  const doneToday = posts.filter((p) => p.status === "done" && (p.actedAt ?? "").startsWith(todayPrefix)).length;

  return {
    posts: posts.slice(0, 250),
    accounts,
    hashtags,
    stats: { pending, doneToday, doneTotal },
    config: {
      igUsername: config.igUsername,
      hasIgToken: Boolean(config.igAccessToken),
      hasGeminiKey: Boolean(config.geminiApiKey),
      geminiModel: config.geminiModel,
      hasRedis: Boolean(config.redisUrl && config.redisToken),
      authRequired: Boolean(config.adminApiKey),
    },
  };
}
