import crypto from "node:crypto";
import type { AppConfig } from "./config.js";
import type {
  AccountSource,
  EngageStore,
  PostSourceType,
  QueuedPost,
  Relationship,
} from "./store.js";

export const DEFAULT_HASHTAGS = [
  "menswear",
  "streetwear",
  "selvedgedenim",
  "workwear",
  "fitcheck",
];

export function cleanUsername(handle: string): string {
  return handle.trim().replace(/^@+/, "").toLowerCase();
}

export function cleanTag(tag: string): string {
  return tag.trim().replace(/^#+/, "").replace(/[^a-zA-Z0-9_]/g, "").toLowerCase();
}

/**
 * Parses handles from Meta's official Instagram Accounts Center JSON exports
 * (following.json, followers_1.json) OR a plain comma/newline list of handles.
 */
export function parseInstagramExportHandles(input: unknown): string[] {
  const out = new Set<string>();

  const extractHandle = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const urlMatch = trimmed.match(/instagram\.com\/(?:_u\/)?([a-zA-Z0-9._]+)/i);
    const candidate = urlMatch ? urlMatch[1] : trimmed;
    const cleaned = cleanUsername(candidate).replace(/[^a-z0-9._]/g, "");
    if (cleaned && cleaned !== "_u") out.add(cleaned);
  };

  if (typeof input === "string") {
    for (const part of input.split(/[\s,;]+/)) {
      extractHandle(part);
    }
    return [...out];
  }

  let items: unknown[] = [];
  if (Array.isArray(input)) {
    items = input;
  } else if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    if (Array.isArray(obj.relationships_following)) items = obj.relationships_following;
    else if (Array.isArray(obj.relationships_followers)) items = obj.relationships_followers;
    else if (Array.isArray(obj.handles)) items = obj.handles;
  }

  for (const entry of items) {
    if (typeof entry === "string") {
      extractHandle(entry);
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    // Meta's newer following.json often puts the username in `title`
    if (typeof rec.title === "string" && rec.title.trim()) {
      extractHandle(rec.title);
      continue;
    }
    const sld = Array.isArray(rec.string_list_data) ? rec.string_list_data : [];
    const first = sld[0] as Record<string, unknown> | undefined;
    if (first && typeof first.value === "string" && first.value.trim()) {
      extractHandle(first.value);
    } else if (first && typeof first.href === "string" && first.href.trim()) {
      extractHandle(first.href);
    }
  }

  return [...out];
}

async function igGet(
  config: AppConfig,
  path: string,
  params: Record<string, string | number>
): Promise<{ status: number; data: Record<string, any> }> {
  if (!config.igAccessToken) {
    throw new Error("IG_ACCESS_TOKEN is not configured in environment variables.");
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    qs.set(k, String(v));
  }
  qs.set("access_token", config.igAccessToken);
  const url = `${config.igApiHost}/${config.igApiVersion}/${path.replace(/^\/+/, "")}?${qs.toString()}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "AceEngageCopilot/1.0" },
  });
  let data: Record<string, any> = {};
  try {
    data = (await res.json()) as Record<string, any>;
  } catch {
    data = { error: { message: `HTTP ${res.status}` } };
  }
  return { status: res.status, data };
}

export async function addWatchedAccount(
  store: EngageStore,
  username: string,
  relationship: Relationship = "non_follower",
  source: AccountSource = "manual",
  note = ""
): Promise<boolean> {
  const u = cleanUsername(username);
  if (!u) return false;
  const existing = await store.getAccount(u);
  if (existing) {
    if (note && !existing.note) {
      existing.note = note;
      await store.saveAccount(existing);
    }
    return false;
  }
  await store.saveAccount({
    username: u,
    relationship,
    source,
    isBusinessCreator: null,
    followersCount: null,
    note,
    addedAt: new Date().toISOString(),
    lastFetchedAt: null,
    lastError: "",
  });
  return true;
}

export async function addWatchedHashtag(store: EngageStore, tag: string): Promise<boolean> {
  const t = cleanTag(tag);
  if (!t) return false;
  const existing = await store.getHashtag(t);
  if (existing) {
    if (!existing.enabled) {
      existing.enabled = true;
      await store.saveHashtag(existing);
    }
    return false;
  }
  await store.saveHashtag({
    tag: t,
    hashtagId: null,
    enabled: true,
    addedAt: new Date().toISOString(),
    lastFetchedAt: null,
  });
  return true;
}

async function upsertPost(
  store: EngageStore,
  input: Omit<QueuedPost, "status" | "postedComment" | "actedAt" | "fetchedAt" | "drafts">
): Promise<boolean> {
  const existing = await store.getPost(input.id);
  if (existing) {
    if (existing.status === "pending") {
      existing.likeCount = input.likeCount ?? existing.likeCount;
      existing.commentsCount = input.commentsCount ?? existing.commentsCount;
      if (input.mediaUrl) existing.mediaUrl = input.mediaUrl;
      if (input.thumbnailUrl) existing.thumbnailUrl = input.thumbnailUrl;
      if (input.childMediaUrls && input.childMediaUrls.length > 0) {
        existing.childMediaUrls = input.childMediaUrls;
      }
      await store.savePost(existing);
    }
    return false;
  }
  await store.savePost({
    ...input,
    status: "pending",
    postedComment: "",
    actedAt: null,
    fetchedAt: new Date().toISOString(),
    drafts: [],
  });
  return true;
}

export async function autoseed(store: EngageStore, config: AppConfig) {
  const addedAccounts: string[] = [];
  const addedHashtags: string[] = [];
  const errors: string[] = [];

  const mediaRes = await igGet(config, `${config.igUserId}/media`, {
    fields: "id,permalink,comments_count",
    limit: 25,
  });

  if (mediaRes.status !== 200) {
    errors.push(mediaRes.data?.error?.message ?? "Failed to read own media");
  } else {
    const items: any[] = mediaRes.data?.data ?? [];
    for (const item of items) {
      if (!item?.id) continue;
      const cRes = await igGet(config, `${item.id}/comments`, {
        fields: "id,username,text,timestamp",
        limit: 50,
      });
      if (cRes.status !== 200) continue;
      for (const c of cRes.data?.data ?? []) {
        const u = cleanUsername(String(c.username ?? ""));
        if (!u || u === config.igUsername) continue;
        const snippet = String(c.text ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
        const added = await addWatchedAccount(
          store,
          u,
          "follower",
          "auto_commenter",
          snippet ? `Commented: "${snippet}"` : "Commented on Ace post"
        );
        if (added) addedAccounts.push(u);
      }
    }
  }

  const existingTags = await store.listHashtags();
  if (existingTags.length === 0) {
    for (const t of DEFAULT_HASHTAGS) {
      if (await addWatchedHashtag(store, t)) {
        addedHashtags.push(t);
      }
    }
  }

  return { addedAccounts, addedHashtags, errors };
}

function extractPreviewUrls(m: Record<string, any>): {
  mediaUrl: string;
  thumbnailUrl: string;
  childMediaUrls: string[];
} {
  let mediaUrl = String(m.media_url ?? "");
  let thumbnailUrl = String(m.thumbnail_url ?? "");
  const childMediaUrls: string[] = [];
  const children: any[] = m?.children?.data ?? [];
  for (const c of children) {
    const url =
      c?.media_type === "VIDEO"
        ? String(c?.thumbnail_url ?? "")
        : String(c?.media_url ?? c?.thumbnail_url ?? "");
    if (url && childMediaUrls.length < 5) {
      childMediaUrls.push(url);
    }
  }
  if (!mediaUrl && childMediaUrls.length > 0) {
    mediaUrl = childMediaUrls[0];
  }
  return { mediaUrl, thumbnailUrl, childMediaUrls };
}

export async function fetchAccountPosts(
  store: EngageStore,
  config: AppConfig,
  username: string,
  relationship: Relationship,
  limit = 5
) {
  const u = cleanUsername(username);
  const fields = `business_discovery.username(${u}){username,followers_count,media.limit(${limit}){id,caption,media_type,media_url,thumbnail_url,children{media_type,media_url,thumbnail_url},permalink,timestamp,like_count,comments_count}}`;
  const res = await igGet(config, config.igUserId, { fields });
  const now = new Date().toISOString();
  const acc = (await store.getAccount(u)) ?? {
    username: u,
    relationship,
    source: "manual" as AccountSource,
    isBusinessCreator: null,
    followersCount: null,
    note: "",
    addedAt: now,
    lastFetchedAt: null,
    lastError: "",
  };

  if (res.status !== 200) {
    const err = res.data?.error ?? {};
    const msg = String(err.message ?? "Unknown API error");
    const subcode = err.error_subcode;
    const isPersonal =
      subcode === 2207013 || subcode === 33 || msg.includes("Invalid user") || msg.includes("business_discovery");
    acc.isBusinessCreator = isPersonal ? false : null;
    acc.lastFetchedAt = now;
    acc.lastError = isPersonal ? "Personal/private account (use Quick-Check link)" : msg.slice(0, 200);
    await store.saveAccount(acc);
    return { username: u, newPosts: 0, newPostIds: [] as string[], isBusinessCreator: false, error: msg };
  }

  const bd = res.data?.business_discovery ?? {};
  const mediaList: any[] = bd?.media?.data ?? [];
  let newPosts = 0;
  const newPostIds: string[] = [];

  for (const m of mediaList) {
    if (!m?.id || !m?.permalink) continue;
    const { mediaUrl, thumbnailUrl, childMediaUrls } = extractPreviewUrls(m);
    const id = String(m.id);
    const inserted = await upsertPost(store, {
      id,
      sourceType: relationship as PostSourceType,
      sourceRef: u,
      authorUsername: u,
      mediaType: String(m.media_type ?? "UNKNOWN"),
      caption: String(m.caption ?? ""),
      permalink: String(m.permalink),
      mediaUrl,
      thumbnailUrl,
      childMediaUrls,
      timestamp: String(m.timestamp ?? ""),
      likeCount: typeof m.like_count === "number" ? m.like_count : null,
      commentsCount: typeof m.comments_count === "number" ? m.comments_count : null,
    });
    if (inserted) {
      newPosts += 1;
      newPostIds.push(id);
    }
  }

  acc.isBusinessCreator = true;
  acc.followersCount = typeof bd.followers_count === "number" ? bd.followers_count : acc.followersCount;
  acc.lastFetchedAt = now;
  acc.lastError = "";
  await store.saveAccount(acc);

  return { username: u, newPosts, newPostIds, isBusinessCreator: true, error: "" };
}

export async function fetchHashtagPosts(
  store: EngageStore,
  config: AppConfig,
  tag: string,
  limitPerEdge = 4
) {
  const t = cleanTag(tag);
  const now = new Date().toISOString();
  const h = (await store.getHashtag(t)) ?? {
    tag: t,
    hashtagId: null,
    enabled: true,
    addedAt: now,
    lastFetchedAt: null,
  };

  let hashtagId = h.hashtagId;
  if (!hashtagId) {
    const searchRes = await igGet(config, "ig_hashtag_search", {
      user_id: config.igUserId,
      q: t,
    });
    hashtagId = searchRes.data?.data?.[0]?.id ?? null;
    if (searchRes.status !== 200 || !hashtagId) {
      const msg = searchRes.data?.error?.message ?? `No hashtag ID found for #${t}`;
      return { tag: t, newPosts: 0, error: msg };
    }
    h.hashtagId = String(hashtagId);
    await store.saveHashtag(h);
  }

  let newPosts = 0;
  const errors: string[] = [];

  for (const edge of ["top_media", "recent_media"] as const) {
    const edgeRes = await igGet(config, `${hashtagId}/${edge}`, {
      user_id: config.igUserId,
      fields: "id,caption,media_type,media_url,children{media_type,media_url},permalink,timestamp,like_count,comments_count",
      limit: limitPerEdge,
    });
    if (edgeRes.status !== 200) {
      errors.push(edgeRes.data?.error?.message ?? `Failed ${edge}`);
      continue;
    }
    for (const m of edgeRes.data?.data ?? []) {
      if (!m?.id || !m?.permalink) continue;
      const { mediaUrl, thumbnailUrl, childMediaUrls } = extractPreviewUrls(m);
      const inserted = await upsertPost(store, {
        id: String(m.id),
        sourceType: "hashtag",
        sourceRef: `#${t}`,
        authorUsername: "",
        mediaType: String(m.media_type ?? "UNKNOWN"),
        caption: String(m.caption ?? "").trim(),
        permalink: String(m.permalink),
        mediaUrl,
        thumbnailUrl,
        childMediaUrls,
        timestamp: String(m.timestamp ?? ""),
        likeCount: typeof m.like_count === "number" ? m.like_count : null,
        commentsCount: typeof m.comments_count === "number" ? m.comments_count : null,
      });
      if (inserted) newPosts += 1;
    }
  }

  h.lastFetchedAt = now;
  await store.saveHashtag(h);

  return { tag: t, newPosts, error: errors.join("; ") };
}

export async function addManualPost(
  store: EngageStore,
  permalink: string,
  authorUsername = "",
  caption = ""
): Promise<string> {
  const url = permalink.trim();
  const id = "manual:" + crypto.createHash("sha1").update(url).digest("hex").slice(0, 16);
  const author = cleanUsername(authorUsername);
  await upsertPost(store, {
    id,
    sourceType: "manual",
    sourceRef: author || "manual",
    authorUsername: author,
    mediaType: url.includes("/reel/") ? "REEL" : "POST",
    caption: caption.trim(),
    permalink: url,
    mediaUrl: "",
    thumbnailUrl: "",
    timestamp: new Date().toISOString(),
    likeCount: null,
    commentsCount: null,
  });
  return id;
}

export async function fetchAccountsBatch(
  store: EngageStore,
  config: AppConfig,
  options: { relationship?: Relationship; maxAccounts?: number; perAccount?: number } = {}
) {
  const maxAccounts = Math.min(25, Math.max(1, options.maxAccounts ?? 15));
  const perAccount = Math.min(10, Math.max(1, options.perAccount ?? 4));
  let accounts = await store.listAccounts();
  if (options.relationship) {
    accounts = accounts.filter((a) => a.relationship === options.relationship);
  }
  // Skip accounts already known to be personal/private unless never fetched
  accounts = accounts.filter((a) => a.isBusinessCreator !== false);
  // Prioritize never-fetched accounts first, then oldest fetched
  accounts.sort((a, b) => {
    if (!a.lastFetchedAt && b.lastFetchedAt) return -1;
    if (a.lastFetchedAt && !b.lastFetchedAt) return 1;
    return (a.lastFetchedAt ?? "").localeCompare(b.lastFetchedAt ?? "");
  });

  const batch = accounts.slice(0, maxAccounts);
  const results = [];
  let totalNewPosts = 0;
  const newPostIds: string[] = [];
  for (const acc of batch) {
    const res = await fetchAccountPosts(store, config, acc.username, acc.relationship, perAccount);
    results.push(res);
    totalNewPosts += res.newPosts;
    newPostIds.push(...res.newPostIds);
  }
  const remainingUnfetched = accounts
    .slice(batch.length)
    .filter((a) => !a.lastFetchedAt).length;

  return {
    fetchedAccounts: results.length,
    totalNewPosts,
    newPostIds,
    remainingUnfetched,
    results,
  };
}

export async function fetchAllTargets(store: EngageStore, config: AppConfig) {
  const seed = await autoseed(store, config);
  const hashtags = (await store.listHashtags()).filter((h) => h.enabled);

  // Batch up to 15 accounts per Refresh Feed so large following lists stay within Vercel's 60s limit
  const accBatch = await fetchAccountsBatch(store, config, { maxAccounts: 15, perAccount: 4 });
  let totalNewPosts = accBatch.totalNewPosts;

  const hashtagResults = [];
  for (const h of hashtags) {
    const res = await fetchHashtagPosts(store, config, h.tag, 4);
    hashtagResults.push(res);
    totalNewPosts += res.newPosts;
  }

  return {
    autoseed: seed,
    accounts: accBatch.results,
    remainingUnfetchedAccounts: accBatch.remainingUnfetched,
    hashtags: hashtagResults,
    totalNewPosts,
  };
}
