import type { BotConfig } from "./config.js";

export interface MediaContext {
  id: string;
  caption?: string;
  media_type?: string;
  permalink?: string;
}

export interface ParentCommentContext {
  id: string;
  text?: string;
  username?: string;
}

export interface ReplyResponse {
  id: string;
}

export class InstagramApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: number
  ) {
    super(message);
    this.name = "InstagramApiError";
  }
}

export class InstagramClient {
  private readonly baseUrl: string;
  private readonly accessToken: string;

  constructor(config: Pick<BotConfig, "igApiHost" | "igApiVersion" | "igAccessToken">) {
    this.baseUrl = `${config.igApiHost}/${config.igApiVersion}`;
    this.accessToken = config.igAccessToken;
  }

  private async request<T>(
    path: string,
    options: { method?: "GET" | "POST"; params?: Record<string, string>; body?: Record<string, string> } = {}
  ): Promise<T> {
    if (!this.accessToken) {
      throw new InstagramApiError("IG_ACCESS_TOKEN is not configured", 500);
    }

    const method = options.method ?? "GET";
    const url = new URL(`${this.baseUrl}/${path.replace(/^\/+/, "")}`);

    if (method === "GET") {
      const search = new URLSearchParams(options.params ?? {});
      search.set("access_token", this.accessToken);
      url.search = search.toString();
    }

    const init: RequestInit = { method };
    if (method === "POST") {
      const form = new URLSearchParams(options.body ?? {});
      form.set("access_token", this.accessToken);
      init.headers = { "Content-Type": "application/x-www-form-urlencoded" };
      init.body = form.toString();
    }

    const res = await fetch(url.toString(), init);
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // non-JSON response
    }

    if (!res.ok) {
      const errObj = (parsed.error ?? {}) as { message?: string; code?: number };
      throw new InstagramApiError(
        errObj.message ?? `Instagram API HTTP ${res.status}: ${text.slice(0, 200)}`,
        res.status,
        errObj.code
      );
    }

    return parsed as T;
  }

  async getMediaContext(mediaId: string): Promise<MediaContext | null> {
    try {
      return await this.request<MediaContext>(mediaId, {
        method: "GET",
        params: { fields: "id,caption,media_type,permalink" },
      });
    } catch (err) {
      console.warn(`[instagram] Could not fetch media ${mediaId}:`, err);
      return null;
    }
  }

  async getCommentContext(commentId: string): Promise<ParentCommentContext | null> {
    try {
      return await this.request<ParentCommentContext>(commentId, {
        method: "GET",
        params: { fields: "id,text,username" },
      });
    } catch (err) {
      console.warn(`[instagram] Could not fetch parent comment ${commentId}:`, err);
      return null;
    }
  }

  /**
   * Posts a reply to a comment via the Unified Instagram Graph API:
   * POST https://graph.facebook.com/v21.0/{comment-id}/replies
   */
  async replyToComment(commentId: string, message: string): Promise<ReplyResponse> {
    return this.request<ReplyResponse>(`${commentId}/replies`, {
      method: "POST",
      body: { message },
    });
  }
}
