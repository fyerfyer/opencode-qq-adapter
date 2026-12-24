import {
  type JudgeBooleanQuestion,
  JudgeClient,
  JudgeError,
  type JudgeRequest,
  type JudgeResult,
} from "@opencode-qq/judge";
import type { SourceItem } from "./normalize.js";
import type { FilterConfig, JudgeFilterConfig } from "./options.js";

export interface JudgeBooleanInput {
  state: string;
  instructions: string;
  criteria?: Record<string, string>;
}

export interface JudgeBooleanResult {
  value: boolean;
  probability?: number;
}

export interface BooleanJudge {
  boolean(input: JudgeBooleanInput): Promise<boolean | JudgeBooleanResult>;
}

export interface JudgeClientLike {
  evaluate(request: JudgeRequest): Promise<JudgeResult>;
}

export class JudgeConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgeConfigurationError";
  }
}

/** Adapts the shared JudgeClient to a single typed boolean relevance question. */
export class JudgeBooleanAdapter implements BooleanJudge {
  readonly #client: JudgeClientLike;

  constructor(client: JudgeClientLike) {
    this.#client = client;
  }

  async boolean(input: JudgeBooleanInput): Promise<JudgeBooleanResult> {
    const question: JudgeBooleanQuestion = {
      type: "boolean",
      instructions: input.instructions,
      ...(input.criteria !== undefined ? { criteria: input.criteria } : {}),
    };
    const result = await this.#client.evaluate({
      state: input.state,
      questions: { relevant: question },
    });
    const answer = result.answers.relevant;
    if (answer === undefined || answer.type !== "boolean") {
      throw new JudgeError(
        "invalid_response",
        "judge response is missing boolean answer 'relevant'",
      );
    }
    return { value: answer.value, probability: answer.probability };
  }
}

export function createBooleanJudge(options: {
  url: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetch?: typeof globalThis.fetch;
}): BooleanJudge {
  const client = new JudgeClient({
    url: options.url,
    apiKey: options.apiKey,
    model: options.model,
    timeoutMs: options.timeoutMs,
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  return new JudgeBooleanAdapter(client);
}

function normalizedHaystack(item: SourceItem): string {
  return [item.title, item.summary ?? "", item.content ?? "", ...(item.tags ?? [])]
    .join("\n")
    .toLowerCase();
}

function matchesCategories(item: SourceItem, categories: string[]): boolean {
  if (categories.length === 0) return true;
  const tags = (item.tags ?? []).map((tag) => tag.trim().toLowerCase());
  if (tags.length === 0) return false;
  return categories.some((category) => {
    const wanted = category.trim().toLowerCase();
    return tags.some((tag) => tag === wanted);
  });
}

/** Apply deterministic keyword/category/score rules without judge calls. */
export function matchesDeterministicFilter(item: SourceItem, filter: FilterConfig): boolean {
  if (!matchesCategories(item, filter.categories)) return false;
  if (filter.minScore !== null && filter.minScore !== undefined) {
    if (item.score === undefined || item.score < filter.minScore) return false;
  }
  if (filter.keywords.length > 0) {
    const haystack = normalizedHaystack(item);
    const matched = filter.keywords.some((keyword) =>
      haystack.includes(keyword.trim().toLowerCase()),
    );
    if (!matched) return false;
  }
  if (filter.excludeKeywords.length > 0) {
    const haystack = normalizedHaystack(item);
    const excluded = filter.excludeKeywords.some((keyword) =>
      haystack.includes(keyword.trim().toLowerCase()),
    );
    if (excluded) return false;
  }
  return true;
}

function buildJudgeInstructions(filter: FilterConfig): string {
  const parts = [
    "Decide whether this feed item is relevant and worth pushing to the subscriber.",
    "Reject advertisements, job postings, pure marketing, clickbait, and items unrelated to the subscriber's interests.",
  ];
  if (filter.keywords.length > 0) {
    parts.push(`Subscriber keywords: ${filter.keywords.join(", ")}.`);
  }
  if (filter.categories.length > 0) {
    parts.push(`Subscriber categories: ${filter.categories.join(", ")}.`);
  }
  return parts.join(" ");
}

function buildJudgeState(item: SourceItem): string {
  const lines = [
    `Title: ${item.title}`,
    `Source: ${item.sourceId}`,
    ...(item.tags !== undefined && item.tags.length > 0 ? [`Tags: ${item.tags.join(", ")}`] : []),
    ...(item.score !== undefined ? [`Score: ${item.score}`] : []),
    ...(item.url.length > 0 ? [`URL: ${item.url}`] : []),
    ...(item.summary !== undefined && item.summary.length > 0
      ? [`Summary: ${item.summary.slice(0, 1200)}`]
      : []),
    ...(item.content !== undefined && item.content.length > 0
      ? [`Content: ${item.content.slice(0, 2000)}`]
      : []),
  ];
  return lines.join("\n");
}

export interface ApplyFilterOptions {
  /** Injectable judge implementation (for tests or custom wiring). */
  judge?: BooleanJudge | null;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
}

function resolveJudge(config: JudgeFilterConfig, options: ApplyFilterOptions): BooleanJudge {
  const env = options.env ?? process.env;
  const apiKey = env[config.apiKeyEnv]?.trim() ?? "";
  if (apiKey.length === 0) {
    throw new JudgeConfigurationError(
      `automation judge filter is enabled but environment variable ${config.apiKeyEnv} is not set`,
    );
  }
  if (options.judge !== undefined && options.judge !== null) {
    return options.judge;
  }
  return createBooleanJudge({
    url: config.url,
    apiKey,
    model: config.model,
    timeoutMs: config.timeoutMs,
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
}

async function judgeRelevant(
  judge: BooleanJudge,
  item: SourceItem,
  filter: FilterConfig,
): Promise<boolean> {
  const instructions = buildJudgeInstructions(filter);
  const result = await judge.boolean({
    state: buildJudgeState(item),
    instructions,
    criteria: {
      true: "The item is relevant to the subscriber's interests and worth including in a digest.",
      false: "The item is irrelevant, low-signal, promotional, or noise.",
    },
  });
  if (typeof result === "boolean") return result;
  if (result === null || typeof result !== "object" || typeof result.value !== "boolean") {
    throw new JudgeError("invalid_response", "injected judge returned an invalid boolean result");
  }
  return result.value;
}

/** Filter candidates; judge failures and missing judge keys are thrown, never fail-open. */
export async function applyFilter(
  items: SourceItem[],
  filter: FilterConfig,
  options: ApplyFilterOptions = {},
): Promise<SourceItem[]> {
  const deterministic = items.filter((item) => matchesDeterministicFilter(item, filter));
  const judgeConfig = filter.judge;
  if (judgeConfig === null || judgeConfig === undefined || !judgeConfig.enabled) {
    return deterministic;
  }
  const judge = resolveJudge(judgeConfig, options);
  const kept: SourceItem[] = [];
  for (const item of deterministic) {
    if (await judgeRelevant(judge, item, filter)) kept.push(item);
  }
  return kept;
}

export const filterItems = applyFilter;
