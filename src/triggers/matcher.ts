import type { AppConfig, TriggerScopeConfig } from "../config/schema.js";
import type { IncomingMessage, MessageTrigger } from "../domain/message.js";

export type TriggerBlockReason = "no_match" | "cooldown" | "hourly_limit";

export type TriggerDecision =
  | { triggered: true; trigger?: MessageTrigger }
  | { triggered: false; reason: TriggerBlockReason };

export interface TriggerEvaluateOptions {
  isBotReply: boolean;
}

interface ScopeState {
  lastTriggerAt: number;
  hits: number[];
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Declarative message activation: mention/reply/keyword matching with per-scope
 * cooldown and hourly limits. When `config.triggers` is omitted the legacy
 * `security.require_mention_in_group` behavior is preserved.
 */
export class TriggerMatcher {
  readonly #config: AppConfig;
  readonly #now: () => number;
  readonly #scopes = new Map<string, ScopeState>();

  constructor(config: AppConfig, options: { now?: () => number } = {}) {
    this.#config = config;
    this.#now = options.now ?? Date.now;
  }

  evaluate(message: IncomingMessage, options: TriggerEvaluateOptions): TriggerDecision {
    const matched = this.#match(message, options);
    if (matched === null) return { triggered: false, reason: "no_match" };

    const configured = this.#config.triggers;
    if (configured === undefined) {
      return { triggered: true, ...(matched !== undefined ? { trigger: matched } : {}) };
    }
    const scopeConfig = message.chat.type === "group" ? configured.group : configured.private;
    const now = this.#now();
    const key =
      message.chat.type === "group"
        ? `group:${message.chat.groupId ?? message.chat.chatKey}`
        : `private:${message.userId}`;
    let state = this.#scopes.get(key);
    if (state === undefined) {
      state = { lastTriggerAt: 0, hits: [] };
      this.#scopes.set(key, state);
    }

    if (scopeConfig.cooldown_ms > 0 && now - state.lastTriggerAt < scopeConfig.cooldown_ms) {
      return { triggered: false, reason: "cooldown" };
    }
    const cutoff = now - HOUR_MS;
    state.hits = state.hits.filter((timestamp) => timestamp > cutoff);
    if (scopeConfig.max_per_hour !== null && state.hits.length >= scopeConfig.max_per_hour) {
      return { triggered: false, reason: "hourly_limit" };
    }

    state.lastTriggerAt = now;
    state.hits.push(now);
    return { triggered: true, ...(matched !== undefined ? { trigger: matched } : {}) };
  }

  /** Reset counters (tests / hot reload). */
  reset(): void {
    this.#scopes.clear();
  }

  #match(
    message: IncomingMessage,
    options: TriggerEvaluateOptions,
  ): MessageTrigger | undefined | null {
    const configured = this.#config.triggers;
    if (configured === undefined) {
      if (message.chat.type === "private") return undefined;
      if (!this.#config.security.require_mention_in_group) return undefined;
      if (message.mentionsBot) return { type: "mention" };
      if (options.isBotReply) return { type: "reply" };
      return null;
    }

    const scope: TriggerScopeConfig =
      message.chat.type === "group" ? configured.group : configured.private;
    const keyword = matchKeyword(message.text, scope.keywords);

    if (message.chat.type === "group") {
      if (scope.mention && message.mentionsBot) return { type: "mention" };
      if (scope.reply_to_bot && options.isBotReply) return { type: "reply" };
      if (keyword !== null) return { type: "keyword", keyword };
      return null;
    }

    if (scope.keywords.length === 0) {
      if (scope.reply_to_bot && options.isBotReply) return { type: "reply" };
      return undefined;
    }
    if (scope.reply_to_bot && options.isBotReply) return { type: "reply" };
    if (keyword !== null) return { type: "keyword", keyword };
    return null;
  }
}

function matchKeyword(text: string, keywords: readonly string[]): string | null {
  if (keywords.length === 0) return null;
  const lower = text.toLowerCase();
  for (const keyword of keywords) {
    const normalized = keyword.trim().toLowerCase();
    if (normalized.length > 0 && lower.includes(normalized)) return keyword;
  }
  return null;
}
