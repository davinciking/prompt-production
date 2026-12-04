import { GoogleGenAI, Type } from "@google/genai";
import { ACE_SYSTEM_INSTRUCTION, buildUserPrompt, type CommentContextInput } from "./ace-prompt.js";
import type { BotConfig } from "./config.js";

export type DecisionAction = "reply" | "skip_spam" | "flag_human";

export interface AceDecision {
  action: DecisionAction;
  reply_text: string;
  reason: string;
}

const DECISION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    action: {
      type: Type.STRING,
      enum: ["reply", "skip_spam", "flag_human"],
      description: "Routing decision for this comment.",
    },
    reply_text: {
      type: Type.STRING,
      description:
        "Ace's reply (1-2 short punchy sentences, under 220 chars, no hashtags). Empty string unless action is 'reply'.",
    },
    reason: {
      type: Type.STRING,
      description: "Brief internal reason for the classification.",
    },
  },
  required: ["action", "reply_text", "reason"],
};

export interface CommentResponder {
  decide(input: CommentContextInput): Promise<AceDecision>;
}

export class GeminiAceResponder implements CommentResponder {
  private readonly ai: GoogleGenAI;
  private readonly model: string;

  constructor(config: Pick<BotConfig, "geminiApiKey" | "geminiModel">) {
    if (!config.geminiApiKey) {
      throw new Error("GEMINI_API_KEY is not configured");
    }
    this.ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    this.model = config.geminiModel || "gemini-3.5-flash-lite";
  }

  async decide(input: CommentContextInput): Promise<AceDecision> {
    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: buildUserPrompt(input),
      config: {
        systemInstruction: ACE_SYSTEM_INSTRUCTION,
        temperature: 0.7,
        maxOutputTokens: 256,
        responseMimeType: "application/json",
        responseSchema: DECISION_SCHEMA,
      },
    });

    const raw = (response.text ?? "").trim();
    if (!raw) {
      throw new Error("Gemini returned an empty response");
    }

    let parsed: Partial<AceDecision>;
    try {
      parsed = JSON.parse(raw) as Partial<AceDecision>;
    } catch {
      throw new Error(`Gemini returned invalid JSON: ${raw.slice(0, 200)}`);
    }

    const action = parsed.action;
    if (action !== "reply" && action !== "skip_spam" && action !== "flag_human") {
      throw new Error(`Unexpected Gemini action: ${String(action)}`);
    }

    const replyText = action === "reply" ? sanitizeReply(parsed.reply_text ?? "") : "";
    if (action === "reply" && !replyText) {
      return {
        action: "flag_human",
        reply_text: "",
        reason: "Gemini chose reply but produced empty text",
      };
    }

    return {
      action,
      reply_text: replyText,
      reason: String(parsed.reason ?? "").trim() || "No reason provided",
    };
  }
}

export function sanitizeReply(text: string): string {
  return text
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}
