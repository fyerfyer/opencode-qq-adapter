import { cleanText, dedupeSourceItems, type SourceItem } from "./normalize.js";
import type { QuietHours } from "./options.js";

export interface AgentCompleteOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export type AgentCompleteFn = (
  prompt: string,
  options: AgentCompleteOptions,
) => Promise<string | { text: string }>;

export interface BuildDigestOptions {
  items: SourceItem[];
  title?: string;
  maxItems?: number;
  maxChars?: number;
  useAgentSummary?: boolean;
  complete?: AgentCompleteFn;
  agentTimeoutMs?: number;
  signal?: AbortSignal;
  timezone?: string | null;
  now?: number | Date;
}

function truncateText(value: string, maxChars: number): string {
  const limit = Math.max(1, Math.floor(maxChars));
  if (value.length <= limit) return value;
  if (limit === 1) return "…";
  return `${value.slice(0, limit - 1)}…`;
}

function shortSummary(item: SourceItem, maxChars = 180): string {
  const source = item.summary ?? item.content ?? "";
  const plain = cleanText(source);
  if (plain.length === 0) return "";
  return truncateText(plain, maxChars);
}

function formatScore(score: number): string {
  if (Number.isInteger(score)) return String(score);
  return String(Number(score.toFixed(2)));
}

function formatItemBlock(item: SourceItem, index: number): string {
  const lines = [`${index + 1}. ${item.title}`];
  const meta = [
    `来源：${item.sourceId}`,
    ...(item.score !== undefined ? [`分数：${formatScore(item.score)}`] : []),
  ].join(" · ");
  lines.push(meta);
  if (item.url.length > 0) lines.push(item.url);
  const summary = shortSummary(item);
  if (summary.length > 0) lines.push(summary);
  return lines.join("\n");
}

function buildTemplateDigest(title: string, items: SourceItem[], maxChars: number): string {
  const blocks = items.map((item, index) => formatItemBlock(item, index));
  const text = `${title}\n\n${blocks.join("\n\n")}`;
  return truncateText(text, maxChars);
}

function buildAgentPrompt(title: string, items: SourceItem[], maxChars: number): string {
  const lines = [
    `你是自动化订阅摘要助手。请根据以下条目生成一份纯文本中文摘要，标题为「${title}」。`,
    `要求：保留每条标题与链接，简明概括要点，不要编造信息，不要使用 Markdown 代码块，总长度不超过 ${maxChars} 字。`,
    "",
  ];
  items.forEach((item, index) => {
    lines.push(`[${index + 1}] ${item.title}`);
    lines.push(`来源：${item.sourceId}`);
    if (item.score !== undefined) lines.push(`分数：${formatScore(item.score)}`);
    if (item.url.length > 0) lines.push(`链接：${item.url}`);
    const summary = shortSummary(item, 400);
    if (summary.length > 0) lines.push(`摘要：${summary}`);
    lines.push("");
  });
  return lines.join("\n").trim();
}

/** Build a plain-text digest from items, optionally using a stateless agent summary. */
export function buildDigest(options: BuildDigestOptions): Promise<string>;
export function buildDigest(
  items: SourceItem[],
  options?: Omit<BuildDigestOptions, "items">,
): Promise<string>;
export async function buildDigest(
  input: BuildDigestOptions | SourceItem[],
  maybeOptions: Omit<BuildDigestOptions, "items"> = {},
): Promise<string> {
  const options: BuildDigestOptions = Array.isArray(input)
    ? { ...maybeOptions, items: input }
    : input;
  if (!Array.isArray(options.items)) {
    throw new Error("buildDigest: items must be an array");
  }
  const unique = dedupeSourceItems(options.items);
  if (unique.length === 0) {
    throw new Error("buildDigest: at least one item is required");
  }
  const maxItems =
    options.maxItems !== undefined && Number.isFinite(options.maxItems) && options.maxItems > 0
      ? Math.floor(options.maxItems)
      : 8;
  const maxChars =
    options.maxChars !== undefined && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : 1800;
  const selected = unique.slice(0, maxItems);
  const title = options.title?.trim() || "自动摘要";

  if (options.useAgentSummary === true) {
    if (options.complete === undefined) {
      throw new Error("buildDigest: use_agent_summary requires a complete() callback");
    }
    const prompt = buildAgentPrompt(title, selected, maxChars);
    const result = await options.complete(prompt, {
      timeoutMs: options.agentTimeoutMs ?? 90_000,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const text = typeof result === "string" ? result : result?.text;
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error("buildDigest: agent summary returned empty text");
    }
    return truncateText(text.trim(), maxChars);
  }

  return buildTemplateDigest(title, selected, maxChars);
}

function parseClock(value: string, label: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (match === null) {
    throw new Error(`isQuietHours: invalid ${label} time '${value}'`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export function localMinutesOfDay(now: Date | number, timezone?: string | null): number {
  const date = typeof now === "number" ? new Date(now) : now;
  if (Number.isNaN(date.getTime())) {
    throw new Error("isQuietHours: invalid date");
  }
  const formatter = new Intl.DateTimeFormat("en-GB", {
    ...(timezone !== undefined && timezone !== null ? { timeZone: timezone } : {}),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  let hour = 0;
  let minute = 0;
  for (const part of formatter.formatToParts(date)) {
    if (part.type === "hour") hour = Number.parseInt(part.value, 10);
    else if (part.type === "minute") minute = Number.parseInt(part.value, 10);
  }
  return hour * 60 + minute;
}

/** Check whether `now` falls in quiet hours; supports windows crossing midnight. */
export function isQuietHours(
  now: Date | number,
  quietHours: QuietHours | null | undefined,
  timezone?: string | null,
): boolean {
  if (quietHours === null || quietHours === undefined) return false;
  const start = parseClock(quietHours.start, "start");
  const end = parseClock(quietHours.end, "end");
  if (start === end) return false;
  const current = localMinutesOfDay(now, timezone);
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}
