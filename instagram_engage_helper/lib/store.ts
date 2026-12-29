import { Redis } from "@upstash/redis";
import type { AppConfig } from "./config.js";

export type Relationship = "follower" | "following" | "non_follower";
export type AccountSource = "auto_commenter" | "manual" | "import";
export type PostSourceType = "follower" | "following" | "non_follower" | "hashtag" | "manual";
export type PostStatus = "pending" | "done" | "skipped" | "rejected";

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

export type DraftMediaMode = "video" | "multi_image" | "image" | "caption_only";

export const INTERACTION_WEIGHTS = {
  like: 1,
  comment: 5,
} as const;

export const TOTAL_SCORE_WEIGHTS = {
  relevance: 0.7,
  interaction: 0.3,
} as const;

export interface InteractionBreakdown {
  likes: number;
  comments: number;
  likeWeight: number;
  commentWeight: number;
  likePoints: number;
  commentPoints: number;
  interactionScore: number;
}

export function computePostScores(post: Pick<QueuedPost, "likeCount" | "commentsCount">): InteractionBreakdown {
  const likes = typeof post.likeCount === "number" && post.likeCount > 0 ? Math.floor(post.likeCount) : 0;
  const comments = typeof post.commentsCount === "number" && post.commentsCount > 0 ? Math.floor(post.commentsCount) : 0;
  const likePoints = likes * INTERACTION_WEIGHTS.like;
  const commentPoints = comments * INTERACTION_WEIGHTS.comment;
  const interactionScore = likePoints + commentPoints;
  return {
    likes,
    comments,
    likeWeight: INTERACTION_WEIGHTS.like,
    commentWeight: INTERACTION_WEIGHTS.comment,
    likePoints,
    commentPoints,
    interactionScore,
  };
}

/**
 * Computes mid-rank percentile (0..100) for `value` within `pool`.
 * Min -> 0, Max -> 100, ties share midpoint rank, single-item pool -> 100.
 */
export function computePercentile(value: number, pool: number[]): number {
  const n = pool.length;
  if (n <= 1) return 100;
  let less = 0;
  let equal = 0;
  for (const x of pool) {
    if (x < value) less += 1;
    else if (x === value) equal += 1;
  }
  const pct = ((less + 0.5 * Math.max(0, equal - 1)) / (n - 1)) * 100;
  return Math.round(pct * 10) / 10;
}

/**
 * Computes uncapped interactionScore for every post, and 70/30 percentile-weighted
 * totalScore among all graded pending posts.
 */
export function applyPercentileScores(posts: QueuedPost[]): void {
  for (const p of posts) {
    p.interactionScore = computePostScores(p).interactionScore;
    p.relevancePercentile = null;
    p.interactionPercentile = null;
    p.totalScore = null;
  }

  const gradedPending = posts.filter(
    (p) => p.status === "pending" && typeof p.relevanceScore === "number"
  );
  if (gradedPending.length === 0) return;

  const relPool = gradedPending.map((p) => p.relevanceScore as number);
  const intPool = gradedPending.map((p) => p.interactionScore ?? 0);

  for (const p of gradedPending) {
    const relPct = computePercentile(p.relevanceScore as number, relPool);
    const intPct = computePercentile(p.interactionScore ?? 0, intPool);
    p.relevancePercentile = relPct;
    p.interactionPercentile = intPct;
    p.totalScore =
      Math.round(
        (TOTAL_SCORE_WEIGHTS.relevance * relPct + TOTAL_SCORE_WEIGHTS.interaction * intPct) * 10
      ) / 10;
  }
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
  childMediaUrls?: string[];
  timestamp: string;
  likeCount: number | null;
  commentsCount: number | null;
  status: PostStatus;
  postedComment: string;
  actedAt: string | null;
  fetchedAt: string;
  drafts: CommentDraft[];
  lastDraftMediaMode?: DraftMediaMode | null;
  lastDraftMediaNote?: string;
  relevanceScore?: number | null;
  relevanceReason?: string;
  relevanceScoredAt?: string | null;
  interactionScore?: number;
  relevancePercentile?: number | null;
  interactionPercentile?: number | null;
  totalScore?: number | null;
}

export type TasteQuestionType = "select_posts" | "multiple_choice" | "ab_choice" | "open";

export interface RubricExample {
  postId: string;
  authorUsername: string;
  imageUrl: string;
  permalink: string;
  label: string;
  intent: "positive" | "negative";
  addedAt: string;
}

export interface TasteInterviewQuestion {
  id: string;
  stepNumber: number;
  type: TasteQuestionType;
  prompt: string;
  helperText: string;
  options?: string[];
  optionA?: string;
  optionB?: string;
  minPicks?: number;
  maxPicks?: number;
  pickIntent?: "positive" | "negative";
}

export interface TasteInterviewTurn {
  question: TasteInterviewQuestion;
  answerText: string;
  selectedChoice?: string;
  selectedPostIds: string[];
  imagesAnalyzed: number;
  answeredAt: string;
}

export interface TasteInterviewState {
  status: "idle" | "in_progress" | "complete";
  startedAt: string;
  updatedAt: string;
  turns: TasteInterviewTurn[];
  currentQuestion: TasteInterviewQuestion | null;
  draftRubric: string;
  draftSummary: string;
  rubricExamples: RubricExample[];
  lastLearnedNote: string;
  completionMessage: string;
}

export interface EngageSettings {
  relevanceCriteria: string;
  updatedAt: string;
  tastePickIds?: string[];
  tasteSummary?: string;
  rubricExamples?: RubricExample[];
  tasteUpdatedAt?: string;
  tasteInterview?: TasteInterviewState | null;
}

export const DEFAULT_RELEVANCE_CRITERIA =
  "Sports culture (NBA/NFL tunnel fits, athlete style, athletics), menswear & streetwear fashion, fit checks (silhouette, proportions, drape, tailoring, heavyweight fabrics, workwear, selvedge denim), and sneakers/footwear culture.";

export interface DashboardState {
  posts: QueuedPost[];
  accounts: WatchedAccount[];
  hashtags: WatchedHashtag[];
  settings: EngageSettings;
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

  getSettings(): Promise<EngageSettings>;
  saveSettings(settings: EngageSettings): Promise<void>;
}

const ACCOUNTS_KEY = "ace:engage:accounts";
const HASHTAGS_KEY = "ace:engage:hashtags";
const POSTS_KEY = "ace:engage:posts";
const SETTINGS_KEY = "ace:engage:settings";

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

  async getSettings(): Promise<EngageSettings> {
    const saved = parseJson<EngageSettings>(await this.redis.get(SETTINGS_KEY));
    if (saved && saved.relevanceCriteria) {
      return {
        tastePickIds: [],
        tasteSummary: "",
        rubricExamples: [],
        tasteUpdatedAt: "",
        tasteInterview: null,
        ...saved,
      };
    }
    return {
      relevanceCriteria: DEFAULT_RELEVANCE_CRITERIA,
      updatedAt: "",
      tastePickIds: [],
      tasteSummary: "",
      rubricExamples: [],
      tasteUpdatedAt: "",
      tasteInterview: null,
    };
  }

  async saveSettings(settings: EngageSettings): Promise<void> {
    await this.redis.set(SETTINGS_KEY, JSON.stringify(settings));
  }
}

export class MemoryEngageStore implements EngageStore {
  private readonly accounts = new Map<string, WatchedAccount>();
  private readonly hashtags = new Map<string, WatchedHashtag>();
  private readonly posts = new Map<string, QueuedPost>();
  private settings: EngageSettings = {
    relevanceCriteria: DEFAULT_RELEVANCE_CRITERIA,
    updatedAt: "",
    tastePickIds: [],
    tasteSummary: "",
    rubricExamples: [],
    tasteUpdatedAt: "",
    tasteInterview: null,
  };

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

  async getSettings(): Promise<EngageSettings> {
    return { ...this.settings };
  }

  async saveSettings(settings: EngageSettings): Promise<void> {
    this.settings = { ...settings };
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

const STATUS_ORDER: Record<PostStatus, number> = { pending: 0, done: 1, skipped: 2, rejected: 3 };

export async function buildDashboardState(store: EngageStore, config: AppConfig): Promise<DashboardState> {
  const [accounts, hashtags, posts, settings] = await Promise.all([
    store.listAccounts(),
    store.listHashtags(),
    store.listPosts(),
    store.getSettings(),
  ]);

  const relRank: Record<Relationship, number> = { follower: 0, following: 1, non_follower: 2 };
  accounts.sort((a, b) => {
    const ra = relRank[a.relationship] ?? 3;
    const rb = relRank[b.relationship] ?? 3;
    if (ra !== rb) return ra - rb;
    return b.addedAt.localeCompare(a.addedAt);
  });

  hashtags.sort((a, b) => a.addedAt.localeCompare(b.addedAt));

  const visiblePosts = posts.filter((p) => p.status !== "rejected");
  applyPercentileScores(visiblePosts);

  visiblePosts.sort((a, b) => {
    const sa = STATUS_ORDER[a.status] ?? 3;
    const sb = STATUS_ORDER[b.status] ?? 3;
    if (sa !== sb) return sa - sb;
    // Within pending posts (and each discovery channel tab), sort by 70/30 percentile totalScore descending
    if (a.status === "pending" && b.status === "pending") {
      const taScore = typeof a.totalScore === "number" ? a.totalScore : -1;
      const tbScore = typeof b.totalScore === "number" ? b.totalScore : -1;
      if (taScore !== tbScore) return tbScore - taScore;
      const ra = typeof a.relevanceScore === "number" ? a.relevanceScore : -1;
      const rb = typeof b.relevanceScore === "number" ? b.relevanceScore : -1;
      if (ra !== rb) return rb - ra;
    }
    const ta = a.timestamp || a.fetchedAt;
    const tb = b.timestamp || b.fetchedAt;
    return tb.localeCompare(ta);
  });

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const pending = visiblePosts.filter((p) => p.status === "pending").length;
  const doneTotal = visiblePosts.filter((p) => p.status === "done").length;
  const doneToday = visiblePosts.filter((p) => p.status === "done" && (p.actedAt ?? "").startsWith(todayPrefix)).length;

  return {
    posts: visiblePosts.slice(0, 250),
    accounts,
    hashtags,
    settings,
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
