import type { TriggerScopeConfig, TriggersConfig } from "@/api/types";

export type ScopeKey = "group" | "private";
export const TRIGGER_SCOPES: readonly ScopeKey[] = ["group", "private"];

export interface ScopeDraft {
  mention: boolean;
  replyToBot: boolean;
  keywords: string[];
  cooldownMs: string;
  maxPerHour: string;
}

export type TriggersDraft = Record<ScopeKey, ScopeDraft>;

export interface ScopeErrors {
  keywords?: string;
  cooldownMs?: string;
  maxPerHour?: string;
}

export type TriggerErrors = Partial<Record<ScopeKey, ScopeErrors>>;

export interface ParsedScope {
  value: TriggerScopeConfig | null;
  errors: ScopeErrors;
}

function draftFromScope(config: TriggerScopeConfig): ScopeDraft {
  return {
    mention: config.mention,
    replyToBot: config.reply_to_bot,
    keywords: [...config.keywords],
    cooldownMs: String(config.cooldown_ms),
    maxPerHour: config.max_per_hour === null ? "" : String(config.max_per_hour),
  };
}

export function draftFromTriggers(triggers: TriggersConfig): TriggersDraft {
  return {
    group: draftFromScope(triggers.group),
    private: draftFromScope(triggers.private),
  };
}

function scopeDraftsEqual(left: ScopeDraft, right: ScopeDraft): boolean {
  return (
    left.mention === right.mention &&
    left.replyToBot === right.replyToBot &&
    left.cooldownMs === right.cooldownMs &&
    left.maxPerHour === right.maxPerHour &&
    left.keywords.length === right.keywords.length &&
    left.keywords.every((keyword, index) => keyword === right.keywords[index])
  );
}

export function draftsEqual(left: TriggersDraft, right: TriggersDraft): boolean {
  return scopeDraftsEqual(left.group, right.group) && scopeDraftsEqual(left.private, right.private);
}

export function parseScopeDraft(draft: ScopeDraft): ParsedScope {
  const errors: ScopeErrors = {};
  const keywords = draft.keywords.map((keyword) => keyword.trim());
  if (keywords.some((keyword) => keyword.length === 0)) {
    errors.keywords = "关键词不能为空。";
  }
  const normalizedKeywords = keywords
    .filter((keyword) => keyword.length > 0)
    .map((keyword) => keyword.toLowerCase());
  if (new Set(normalizedKeywords).size !== normalizedKeywords.length) {
    errors.keywords = errors.keywords ?? "关键词不能重复（匹配不区分大小写）。";
  }

  const cooldownText = draft.cooldownMs.trim();
  const cooldown = /^\d+$/.test(cooldownText) ? Number(cooldownText) : Number.NaN;
  if (!Number.isSafeInteger(cooldown) || cooldown < 0) {
    errors.cooldownMs = "冷却时间必须是非负整数毫秒。";
  }

  const maxText = draft.maxPerHour.trim();
  let maxPerHour: number | null = null;
  if (maxText.length > 0) {
    const value = /^\d+$/.test(maxText) ? Number(maxText) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 1) {
      errors.maxPerHour = "每小时上限必须是正整数，或留空表示不限制。";
    } else {
      maxPerHour = value;
    }
  }

  if (
    errors.keywords !== undefined ||
    errors.cooldownMs !== undefined ||
    errors.maxPerHour !== undefined
  ) {
    return { value: null, errors };
  }
  return {
    value: {
      mention: draft.mention,
      reply_to_bot: draft.replyToBot,
      keywords,
      cooldown_ms: cooldown,
      max_per_hour: maxPerHour,
    },
    errors,
  };
}

export function firstTriggerError(errors: TriggerErrors): string | null {
  for (const scope of TRIGGER_SCOPES) {
    const scopeErrors = errors[scope];
    if (scopeErrors === undefined) continue;
    const message = scopeErrors.keywords ?? scopeErrors.cooldownMs ?? scopeErrors.maxPerHour;
    if (message !== undefined) return message;
  }
  return null;
}
