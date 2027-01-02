import { Redis } from "@upstash/redis";
import type { AppConfig } from "./config.js";

export type Relationship = "follower" | "following" | "non_follower";
export type AccountSource = "auto_commenter" | "manual" | "import";
export type PostSourceType = "follower" | "following" | "non_follower" | "hashtag" | "manual";
export type PostStatus = "pending" | "saved" | "done" | "skipped" | "rejected";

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

  const activePosts = posts.filter((p) => p.status === "pending" || p.status === "saved");
  const gradedActive = activePosts.filter((p) => typeof p.relevanceScore === "number");
  if (gradedActive.length === 0) return;

  const relPool = gradedActive.map((p) => p.relevanceScore as number);
  const intPool = activePosts.map((p) => p.interactionScore ?? 0);

  for (const p of gradedActive) {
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

export interface PostRelevanceGrade {
  id: string;
  rubricId: string;
  rubricName: string;
  score: number;
  reason: string;
  gradedAt: string;
}

export type RubricSource = "default" | "taste_architect" | "synthesize" | "manual" | "legacy";

export interface RubricVersion {
  id: string;
  name: string;
  criteria: string;
  summary: string;
  examples: RubricExample[];
  source: RubricSource;
  createdAt: string;
}

export function makeRubricId(): string {
  return `rubric_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function makeGradeId(): string {
  return `grade_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Records a new relevance grade on a post, preserving any prior pre-history grade
 * and setting the new grade as the post's active relevance score.
 */
export function recordPostGrade(
  post: QueuedPost,
  grade: Omit<PostRelevanceGrade, "id"> & { id?: string }
): PostRelevanceGrade {
  const existing: PostRelevanceGrade[] = Array.isArray(post.relevanceHistory)
    ? [...post.relevanceHistory]
    : [];

  if (existing.length === 0 && typeof post.relevanceScore === "number" && post.relevanceScoredAt) {
    existing.push({
      id: post.relevanceGradeId || makeGradeId(),
      rubricId: post.relevanceRubricId || "legacy",
      rubricName: post.relevanceRubricName || "Previous Rubric",
      score: post.relevanceScore,
      reason: post.relevanceReason || "",
      gradedAt: post.relevanceScoredAt,
    });
  }

  const entry: PostRelevanceGrade = {
    id: grade.id || makeGradeId(),
    rubricId: grade.rubricId,
    rubricName: grade.rubricName,
    score: grade.score,
    reason: grade.reason,
    gradedAt: grade.gradedAt,
  };

  post.relevanceHistory = [entry, ...existing].slice(0, 25);
  post.relevanceScore = entry.score;
  post.relevanceReason = entry.reason;
  post.relevanceScoredAt = entry.gradedAt;
  post.relevanceRubricId = entry.rubricId;
  post.relevanceRubricName = entry.rubricName;
  post.relevanceGradeId = entry.id;
  return entry;
}

/**
 * Switches a post's active relevance score to a previously recorded historical grade.
 */
export function selectPostGrade(post: QueuedPost, gradeId: string): PostRelevanceGrade | null {
  const history = Array.isArray(post.relevanceHistory) ? post.relevanceHistory : [];
  const found = history.find((g) => g.id === gradeId);
  if (!found) return null;

  post.relevanceScore = found.score;
  post.relevanceReason = found.reason;
  post.relevanceScoredAt = found.gradedAt;
  post.relevanceRubricId = found.rubricId;
  post.relevanceRubricName = found.rubricName;
  post.relevanceGradeId = found.id;
  return found;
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
  relevanceRubricId?: string | null;
  relevanceRubricName?: string | null;
  relevanceGradeId?: string | null;
  relevanceHistory?: PostRelevanceGrade[];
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
  draftName?: string;
  draftRubric: string;
  draftSummary: string;
  rubricExamples: RubricExample[];
  lastLearnedNote: string;
  completionMessage: string;
}

export type TasteV2QuestionType = "rank" | "classify";

export interface TasteV2Question {
  id: string;
  stepNumber: number;
  type: TasteV2QuestionType;
  prompt: string;
  helperText: string;
  postIds: string[];
  focusHypothesis?: string;
}

export interface TasteV2Turn {
  question: TasteV2Question;
  rankedPostIds?: string[];
  classifications?: Record<string, "comment" | "pass">;
  imagesAnalyzed: number;
  answeredAt: string;
}

export interface TasteV2State {
  status: "idle" | "in_progress" | "review" | "complete";
  startedAt: string;
  updatedAt: string;
  turns: TasteV2Turn[];
  seenPostIds: string[];
  currentQuestion: TasteV2Question | null;
  draftName: string;
  draftRubric: string;
  draftSummary: string;
  rubricExamples: RubricExample[];
  lastLearnedNote: string;
  completionMessage: string;
}

export interface EngageSettings {
  relevanceCriteria: string;
  updatedAt: string;
  activeRubricId?: string;
  activeRubricName?: string;
  tastePickIds?: string[];
  tasteSummary?: string;
  rubricExamples?: RubricExample[];
  tasteUpdatedAt?: string;
  tasteInterview?: TasteInterviewState | null;
  tasteInterviewV2?: TasteV2State | null;
}

export const DEFAULT_RELEVANCE_CRITERIA =
  "Sports culture (NBA/NFL tunnel fits, athlete style, athletics), menswear & streetwear fashion, fit checks (silhouette, proportions, drape, tailoring, heavyweight fabrics, workwear, selvedge denim), and sneakers/footwear culture.";

export const DEFAULT_RUBRIC_NAME = "Default Streetwear & Sports Culture";

export interface DashboardState {
  posts: QueuedPost[];
  accounts: WatchedAccount[];
  hashtags: WatchedHashtag[];
  settings: EngageSettings;
  rubrics: RubricVersion[];
  stats: {
    pending: number;
    saved: number;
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

export interface V2Profile {
  id: string;
  name: string;
  createdAt: string;
}

export type V2Label = "comment" | "save" | "pass" | "reject";

export const V2_LABEL_REWARDS: Record<V2Label, number> = {
  comment: 1.0,
  save: 0.7,
  pass: -0.4,
  reject: -1.0,
};

export type V2VectorMediaMode = "video" | "multi_image" | "image" | "cover_only" | "caption_only";

export interface V2PostVector {
  postId: string;
  visualFingerprint: string;
  embedding: number[];
  model: string;
  mediaMode?: V2VectorMediaMode;
  slidesEmbedded?: number;
  totalSlides?: number;
  createdAt: string;
}

export interface V2MemoryEntry {
  postId: string;
  label: V2Label;
  reward: number;
  authorUsername: string;
  permalink: string;
  mediaType: string;
  caption: string;
  thumbnailUrl: string;
  visualFingerprint: string;
  labeledAt: string;
}

export interface V2PrecedentRef {
  postId: string;
  label: V2Label;
  authorUsername: string;
  similarity: number;
  visualFingerprint: string;
  permalink: string;
}

export interface V2PostGrade {
  postId: string;
  vectorScore: number;
  llmScore: number | null;
  finalScore: number;
  reason: string;
  posPrecedents: V2PrecedentRef[];
  negPrecedents: V2PrecedentRef[];
  memoryCountAtGrade: number;
  gradedAt: string;
}

export interface V2PostStatusEntry {
  postId: string;
  status: PostStatus;
  postedComment: string;
  actedAt: string | null;
}

export const DEFAULT_V2_PROFILES: V2Profile[] = [
  { id: "zach", name: "Zach", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "deyonte", name: "Deyonte", createdAt: "2026-01-01T00:00:01.000Z" },
];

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

  getRubric(rubricId: string): Promise<RubricVersion | null>;
  saveRubric(rubric: RubricVersion): Promise<void>;
  listRubrics(): Promise<RubricVersion[]>;

  // V2 Profile-Scoped Memory, Vectors, Grades & Queue Status
  listV2Profiles(): Promise<V2Profile[]>;
  saveV2Profile(profile: V2Profile): Promise<void>;

  getV2Vector(postId: string): Promise<V2PostVector | null>;
  saveV2Vector(vec: V2PostVector): Promise<void>;
  listV2Vectors(): Promise<V2PostVector[]>;

  getV2Memory(profileId: string, postId: string): Promise<V2MemoryEntry | null>;
  saveV2Memory(profileId: string, entry: V2MemoryEntry): Promise<void>;
  deleteV2Memory(profileId: string, postId: string): Promise<boolean>;
  listV2Memory(profileId: string): Promise<V2MemoryEntry[]>;

  getV2Grade(profileId: string, postId: string): Promise<V2PostGrade | null>;
  saveV2Grade(profileId: string, grade: V2PostGrade): Promise<void>;
  listV2Grades(profileId: string): Promise<V2PostGrade[]>;

  getV2Status(profileId: string, postId: string): Promise<V2PostStatusEntry | null>;
  saveV2Status(profileId: string, entry: V2PostStatusEntry): Promise<void>;
  listV2Statuses(profileId: string): Promise<V2PostStatusEntry[]>;

  resetV2Profile(profileId: string): Promise<void>;
}

const ACCOUNTS_KEY = "ace:engage:accounts";
const HASHTAGS_KEY = "ace:engage:hashtags";
const POSTS_KEY = "ace:engage:posts";
const SETTINGS_KEY = "ace:engage:settings";
const RUBRICS_KEY = "ace:engage:rubrics";
const V2_PROFILES_KEY = "ace:engage:v2:profiles";
const V2_VECTORS_KEY = "ace:engage:v2:vectors";
const v2MemoryKey = (profileId: string) => `ace:engage:v2:p:${profileId}:memory`;
const v2GradesKey = (profileId: string) => `ace:engage:v2:p:${profileId}:grades`;
const v2StatusKey = (profileId: string) => `ace:engage:v2:p:${profileId}:status`;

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
        tasteInterviewV2: null,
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
      tasteInterviewV2: null,
    };
  }

  async saveSettings(settings: EngageSettings): Promise<void> {
    await this.redis.set(SETTINGS_KEY, JSON.stringify(settings));
  }

  async getRubric(rubricId: string): Promise<RubricVersion | null> {
    return parseJson<RubricVersion>(await this.redis.hget(RUBRICS_KEY, rubricId));
  }

  async saveRubric(rubric: RubricVersion): Promise<void> {
    await this.redis.hset(RUBRICS_KEY, { [rubric.id]: JSON.stringify(rubric) });
  }

  async listRubrics(): Promise<RubricVersion[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(RUBRICS_KEY);
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<RubricVersion>(v))
      .filter((x): x is RubricVersion => Boolean(x));
  }

  async listV2Profiles(): Promise<V2Profile[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(V2_PROFILES_KEY);
    const list = map
      ? Object.values(map)
          .map((v) => parseJson<V2Profile>(v))
          .filter((x): x is V2Profile => Boolean(x))
      : [];
    if (list.length === 0) {
      for (const p of DEFAULT_V2_PROFILES) {
        await this.saveV2Profile(p);
      }
      return [...DEFAULT_V2_PROFILES];
    }
    return list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async saveV2Profile(profile: V2Profile): Promise<void> {
    await this.redis.hset(V2_PROFILES_KEY, { [profile.id]: JSON.stringify(profile) });
  }

  async getV2Vector(postId: string): Promise<V2PostVector | null> {
    return parseJson<V2PostVector>(await this.redis.hget(V2_VECTORS_KEY, postId));
  }

  async saveV2Vector(vec: V2PostVector): Promise<void> {
    await this.redis.hset(V2_VECTORS_KEY, { [vec.postId]: JSON.stringify(vec) });
  }

  async listV2Vectors(): Promise<V2PostVector[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(V2_VECTORS_KEY);
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<V2PostVector>(v))
      .filter((x): x is V2PostVector => Boolean(x));
  }

  async getV2Memory(profileId: string, postId: string): Promise<V2MemoryEntry | null> {
    return parseJson<V2MemoryEntry>(await this.redis.hget(v2MemoryKey(profileId), postId));
  }

  async saveV2Memory(profileId: string, entry: V2MemoryEntry): Promise<void> {
    await this.redis.hset(v2MemoryKey(profileId), { [entry.postId]: JSON.stringify(entry) });
  }

  async deleteV2Memory(profileId: string, postId: string): Promise<boolean> {
    const n = await this.redis.hdel(v2MemoryKey(profileId), postId);
    return n > 0;
  }

  async listV2Memory(profileId: string): Promise<V2MemoryEntry[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(v2MemoryKey(profileId));
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<V2MemoryEntry>(v))
      .filter((x): x is V2MemoryEntry => Boolean(x));
  }

  async getV2Grade(profileId: string, postId: string): Promise<V2PostGrade | null> {
    return parseJson<V2PostGrade>(await this.redis.hget(v2GradesKey(profileId), postId));
  }

  async saveV2Grade(profileId: string, grade: V2PostGrade): Promise<void> {
    await this.redis.hset(v2GradesKey(profileId), { [grade.postId]: JSON.stringify(grade) });
  }

  async listV2Grades(profileId: string): Promise<V2PostGrade[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(v2GradesKey(profileId));
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<V2PostGrade>(v))
      .filter((x): x is V2PostGrade => Boolean(x));
  }

  async getV2Status(profileId: string, postId: string): Promise<V2PostStatusEntry | null> {
    return parseJson<V2PostStatusEntry>(await this.redis.hget(v2StatusKey(profileId), postId));
  }

  async saveV2Status(profileId: string, entry: V2PostStatusEntry): Promise<void> {
    await this.redis.hset(v2StatusKey(profileId), { [entry.postId]: JSON.stringify(entry) });
  }

  async listV2Statuses(profileId: string): Promise<V2PostStatusEntry[]> {
    const map = await this.redis.hgetall<Record<string, unknown>>(v2StatusKey(profileId));
    if (!map) return [];
    return Object.values(map)
      .map((v) => parseJson<V2PostStatusEntry>(v))
      .filter((x): x is V2PostStatusEntry => Boolean(x));
  }

  async resetV2Profile(profileId: string): Promise<void> {
    await Promise.all([
      this.redis.del(v2MemoryKey(profileId)),
      this.redis.del(v2GradesKey(profileId)),
      this.redis.del(v2StatusKey(profileId)),
    ]);
  }
}

export class MemoryEngageStore implements EngageStore {
  private readonly accounts = new Map<string, WatchedAccount>();
  private readonly hashtags = new Map<string, WatchedHashtag>();
  private readonly posts = new Map<string, QueuedPost>();
  private readonly rubrics = new Map<string, RubricVersion>();
  private readonly v2Profiles = new Map<string, V2Profile>(DEFAULT_V2_PROFILES.map((p) => [p.id, { ...p }]));
  private readonly v2Vectors = new Map<string, V2PostVector>();
  private readonly v2Memory = new Map<string, Map<string, V2MemoryEntry>>();
  private readonly v2Grades = new Map<string, Map<string, V2PostGrade>>();
  private readonly v2Statuses = new Map<string, Map<string, V2PostStatusEntry>>();
  private settings: EngageSettings = {
    relevanceCriteria: DEFAULT_RELEVANCE_CRITERIA,
    updatedAt: "",
    tastePickIds: [],
    tasteSummary: "",
    rubricExamples: [],
    tasteUpdatedAt: "",
    tasteInterview: null,
    tasteInterviewV2: null,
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

  async getRubric(rubricId: string): Promise<RubricVersion | null> {
    return this.rubrics.get(rubricId) ?? null;
  }

  async saveRubric(rubric: RubricVersion): Promise<void> {
    this.rubrics.set(rubric.id, rubric);
  }

  async listRubrics(): Promise<RubricVersion[]> {
    return [...this.rubrics.values()];
  }

  private bucket<T>(root: Map<string, Map<string, T>>, profileId: string): Map<string, T> {
    let m = root.get(profileId);
    if (!m) {
      m = new Map<string, T>();
      root.set(profileId, m);
    }
    return m;
  }

  async listV2Profiles(): Promise<V2Profile[]> {
    return [...this.v2Profiles.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async saveV2Profile(profile: V2Profile): Promise<void> {
    this.v2Profiles.set(profile.id, profile);
  }

  async getV2Vector(postId: string): Promise<V2PostVector | null> {
    return this.v2Vectors.get(postId) ?? null;
  }

  async saveV2Vector(vec: V2PostVector): Promise<void> {
    this.v2Vectors.set(vec.postId, vec);
  }

  async listV2Vectors(): Promise<V2PostVector[]> {
    return [...this.v2Vectors.values()];
  }

  async getV2Memory(profileId: string, postId: string): Promise<V2MemoryEntry | null> {
    return this.bucket(this.v2Memory, profileId).get(postId) ?? null;
  }

  async saveV2Memory(profileId: string, entry: V2MemoryEntry): Promise<void> {
    this.bucket(this.v2Memory, profileId).set(entry.postId, entry);
  }

  async deleteV2Memory(profileId: string, postId: string): Promise<boolean> {
    return this.bucket(this.v2Memory, profileId).delete(postId);
  }

  async listV2Memory(profileId: string): Promise<V2MemoryEntry[]> {
    return [...this.bucket(this.v2Memory, profileId).values()];
  }

  async getV2Grade(profileId: string, postId: string): Promise<V2PostGrade | null> {
    return this.bucket(this.v2Grades, profileId).get(postId) ?? null;
  }

  async saveV2Grade(profileId: string, grade: V2PostGrade): Promise<void> {
    this.bucket(this.v2Grades, profileId).set(grade.postId, grade);
  }

  async listV2Grades(profileId: string): Promise<V2PostGrade[]> {
    return [...this.bucket(this.v2Grades, profileId).values()];
  }

  async getV2Status(profileId: string, postId: string): Promise<V2PostStatusEntry | null> {
    return this.bucket(this.v2Statuses, profileId).get(postId) ?? null;
  }

  async saveV2Status(profileId: string, entry: V2PostStatusEntry): Promise<void> {
    this.bucket(this.v2Statuses, profileId).set(entry.postId, entry);
  }

  async listV2Statuses(profileId: string): Promise<V2PostStatusEntry[]> {
    return [...this.bucket(this.v2Statuses, profileId).values()];
  }

  async resetV2Profile(profileId: string): Promise<void> {
    this.v2Memory.delete(profileId);
    this.v2Grades.delete(profileId);
    this.v2Statuses.delete(profileId);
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

const STATUS_ORDER: Record<PostStatus, number> = { saved: 0, pending: 1, done: 2, skipped: 3, rejected: 4 };

export async function buildDashboardState(store: EngageStore, config: AppConfig): Promise<DashboardState> {
  const [accounts, hashtags, posts, settings, rubrics] = await Promise.all([
    store.listAccounts(),
    store.listHashtags(),
    store.listPosts(),
    store.getSettings(),
    store.listRubrics(),
  ]);

  rubrics.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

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
    // Within active posts (saved or pending), sort by 70/30 percentile totalScore descending
    if (
      (a.status === "pending" || a.status === "saved") &&
      (b.status === "pending" || b.status === "saved")
    ) {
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
  const saved = visiblePosts.filter((p) => p.status === "saved").length;
  const doneTotal = visiblePosts.filter((p) => p.status === "done").length;
  const doneToday = visiblePosts.filter((p) => p.status === "done" && (p.actedAt ?? "").startsWith(todayPrefix)).length;

  const slicedPosts = visiblePosts.slice(0, 250);
  const slicedIds = new Set(slicedPosts.map((p) => p.id));
  const pinnedV2Ids = settings.tasteInterviewV2?.currentQuestion?.postIds ?? [];
  for (const id of pinnedV2Ids) {
    if (!slicedIds.has(id)) {
      const match = visiblePosts.find((p) => p.id === id);
      if (match) {
        slicedPosts.push(match);
        slicedIds.add(id);
      }
    }
  }

  return {
    posts: slicedPosts,
    accounts,
    hashtags,
    settings,
    rubrics,
    stats: { pending, saved, doneToday, doneTotal },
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
