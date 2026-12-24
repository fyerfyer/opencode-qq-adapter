import { Cron } from "croner";

export const DEFAULT_BESTBLOGS_FEED_URL = "https://www.bestblogs.dev/zh/feeds/rss";
export const DEFAULT_JUDGE_URL = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_JUDGE_MODEL = "jev-1.14.0";
export const DEFAULT_JUDGE_API_KEY_ENV = "JEV_API_KEY";
export const DEFAULT_JUDGE_TIMEOUT_MS = 20_000;

export interface CronSchedule {
  type: "cron";
  expr: string;
  timezone?: string;
}

export interface EverySchedule {
  type: "every";
  ms: number;
}

export interface AtSchedule {
  type: "at";
  /** ISO8601 timestamp with an explicit timezone offset (`Z` or `±HH:MM`). */
  at: string;
}

export type AutomationSchedule = CronSchedule | EverySchedule | AtSchedule;

export interface QuietHours {
  /** Local time in `HH:MM` (24-hour clock). */
  start: string;
  /** Local time in `HH:MM` (24-hour clock). */
  end: string;
}

export interface RssSourceConfig {
  kind: "rss";
  url: string;
}

export interface BestBlogsSourceConfig {
  kind: "bestblogs";
  feedUrl: string;
  category?: string;
  type?: string;
  language?: string;
  timeFilter?: string;
  minScore?: number;
  keyword?: string;
  featured?: boolean;
  qualified?: boolean;
}

export type AutomationSourceConfig = RssSourceConfig | BestBlogsSourceConfig;

export interface JudgeFilterConfig {
  enabled: boolean;
  url: string;
  model: string;
  apiKeyEnv: string;
  timeoutMs: number;
}

export interface FilterConfig {
  keywords: string[];
  excludeKeywords: string[];
  categories: string[];
  minScore: number | null;
  judge: JudgeFilterConfig | null;
}

export interface DigestConfig {
  maxItems: number | null;
  useAgentSummary: boolean;
  title: string | null;
}

export interface AutomationJob {
  id: string;
  enabled: boolean;
  schedule: AutomationSchedule;
  source: AutomationSourceConfig;
  filter: FilterConfig;
  digest: DigestConfig;
}

export interface AutomationOptions {
  ownerQq: number;
  timezone: string | null;
  quietHours: QuietHours | null;
  fetchTimeoutMs: number;
  maxItemsPerDigest: number;
  digestMaxChars: number;
  retryBaseMs: number;
  retryMaxMs: number;
  jobs: AutomationJob[];
}

export class AutomationOptionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationOptionsError";
  }
}

function fail(context: string, message: string): never {
  throw new AutomationOptionsError(
    `automation options${context ? ` (${context})` : ""}: ${message}`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) fail(context, "must be an object");
  return value;
}

function assertKnownFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  context: string,
): void {
  const allowedFields = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedFields.has(key)) fail(`${context}.${key}`, "unknown option");
  }
}

function positiveInteger(value: unknown, context: string, fallback?: number): number {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    fail(context, "is required");
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    fail(context, "must be a positive integer");
  }
  return value;
}

function optionalNumber(value: unknown, context: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(context, "must be a finite number");
  }
  return value;
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") fail(context, "must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) fail(context, "must be a non-empty string");
  return trimmed;
}

function optionalBoolean(value: unknown, context: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(context, "must be a boolean");
  return value;
}

function optionalBooleanValue(value: unknown, context: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(context, "must be a boolean");
  return value;
}

export function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function validateTimeZone(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(context, "must be a non-empty IANA timezone");
  }
  const timezone = value.trim();
  if (!isValidTimeZone(timezone)) fail(context, `unknown IANA timezone '${timezone}'`);
  return timezone;
}

function validateHttpUrl(value: unknown, context: string, fallback?: string): string {
  const raw = value === undefined && fallback !== undefined ? fallback : value;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    fail(context, "must be a non-empty http(s) URL");
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail(context, `invalid URL '${trimmed}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(context, "must use http:// or https://");
  }
  return trimmed;
}

function validateEnvName(value: unknown, context: string, fallback: string): string {
  const raw = value === undefined ? fallback : value;
  if (typeof raw !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.trim())) {
    fail(context, "must be a valid environment variable name");
  }
  return raw.trim();
}

function validateCronExpression(
  expr: string,
  timezone: string | undefined,
  context: string,
): string {
  const trimmed = expr.trim();
  if (trimmed.length === 0) fail(context, "cron expression must be non-empty");
  let next: Date | null = null;
  let job: Cron | null = null;
  try {
    job = new Cron(trimmed, {
      paused: true,
      ...(timezone !== undefined ? { timezone } : {}),
    });
    next = job.nextRun(new Date());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(context, `invalid cron expression '${trimmed}': ${message}`);
  } finally {
    job?.stop();
  }
  if (next === null) fail(context, `cron expression '${trimmed}' has no future run`);
  return trimmed;
}

const DURATION_UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseDuration(value: string, context: string): number {
  const match = /^(\d+)\s*([smhd])$/i.exec(value.trim());
  if (match === null) {
    fail(context, `invalid duration '${value}' (expected e.g. 30s, 30m, 2h, 1d)`);
  }
  const amount = Number.parseInt(match[1] ?? "", 10);
  const unit = (match[2] ?? "").toLowerCase();
  const unitMs = DURATION_UNITS[unit];
  if (!Number.isFinite(amount) || amount <= 0 || unitMs === undefined) {
    fail(context, `invalid duration '${value}' (duration must be positive)`);
  }
  return amount * unitMs;
}

const EXPLICIT_OFFSET_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Parse an ISO8601 timestamp that carries an explicit `Z` or `±HH:MM` offset. */
export function parseAtTimestamp(value: string): number {
  const trimmed = value.trim();
  if (!EXPLICIT_OFFSET_TIMESTAMP.test(trimmed)) return Number.NaN;
  return Date.parse(trimmed);
}

function parseAtDate(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(context, "must be an ISO8601 timestamp with an explicit timezone offset (Z or ±HH:MM)");
  }
  const trimmed = value.trim();
  if (!EXPLICIT_OFFSET_TIMESTAMP.test(trimmed)) {
    fail(
      context,
      `must include an explicit timezone offset (Z or ±HH:MM) in ISO8601 timestamp '${trimmed}'`,
    );
  }
  if (Number.isNaN(Date.parse(trimmed))) {
    fail(context, `invalid ISO8601 date '${trimmed}'`);
  }
  return trimmed;
}

function parseSchedule(
  input: unknown,
  context: string,
  globalTimezone: string | null,
): AutomationSchedule {
  const timezoneForCron = globalTimezone ?? undefined;
  if (typeof input === "string") {
    const raw = input.trim();
    if (raw.length === 0) fail(context, "schedule must be non-empty");
    const every = /^every\s+(.+)$/i.exec(raw);
    if (every !== null) {
      return { type: "every", ms: parseDuration(every[1] ?? "", context) };
    }
    const at = /^at\s+(.+)$/i.exec(raw);
    if (at !== null) {
      return { type: "at", at: parseAtDate(at[1], context) };
    }
    return {
      type: "cron",
      expr: validateCronExpression(raw, timezoneForCron, context),
    };
  }
  if (!isRecord(input)) fail(context, "schedule must be a string or object");
  const type = input.type;
  if (type === "cron") {
    assertKnownFields(input, ["type", "expr", "timezone"], context);
    const exprRaw = input.expr;
    if (typeof exprRaw !== "string") fail(`${context}.expr`, "must be a string");
    const timezone =
      input.timezone === undefined
        ? undefined
        : validateTimeZone(input.timezone, `${context}.timezone`);
    const expr = validateCronExpression(exprRaw, timezone ?? timezoneForCron, context);
    return { type: "cron", expr, ...(timezone !== undefined ? { timezone } : {}) };
  }
  if (type === "every") {
    assertKnownFields(input, ["type", "ms"], context);
    const ms = input.ms;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
      fail(`${context}.ms`, "must be a positive number of milliseconds");
    }
    return { type: "every", ms: Math.floor(ms) };
  }
  if (type === "at") {
    if ("timezone" in input) {
      fail(
        `${context}.timezone`,
        "is not supported for at schedules; include an explicit timezone offset (Z or ±HH:MM) in 'at'",
      );
    }
    assertKnownFields(input, ["type", "at"], context);
    const at = parseAtDate(input.at, `${context}.at`);
    return { type: "at", at };
  }
  fail(`${context}.type`, "must be one of: cron, every, at");
}

function parseQuietHours(input: unknown): QuietHours | null {
  if (input === undefined || input === null) return null;
  const value = requireRecord(input, "quiet_hours");
  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
  const start = value.start;
  const end = value.end;
  if (typeof start !== "string" || !timePattern.test(start)) {
    fail("quiet_hours.start", "must be a 24-hour time in HH:MM format");
  }
  if (typeof end !== "string" || !timePattern.test(end)) {
    fail("quiet_hours.end", "must be a 24-hour time in HH:MM format");
  }
  if (start === end) fail("quiet_hours", "start and end must differ");
  return { start, end };
}

function parseRssSource(value: Record<string, unknown>, context: string): RssSourceConfig {
  assertKnownFields(value, ["kind", "url"], context);
  return {
    kind: "rss",
    url: validateHttpUrl(value.url, `${context}.url`),
  };
}

const BESTBLOGS_SOURCE_FIELDS = [
  "kind",
  "feed_url",
  "category",
  "type",
  "language",
  "timeFilter",
  "minScore",
  "keyword",
  "featured",
  "qualified",
] as const;

function parseBestBlogsSource(
  value: Record<string, unknown>,
  context: string,
): BestBlogsSourceConfig {
  assertKnownFields(value, BESTBLOGS_SOURCE_FIELDS, context);
  const feedUrl = validateHttpUrl(
    value.feed_url,
    `${context}.feed_url`,
    DEFAULT_BESTBLOGS_FEED_URL,
  );
  const category = optionalString(value.category, `${context}.category`);
  const type = optionalString(value.type, `${context}.type`);
  const language = optionalString(value.language, `${context}.language`);
  const timeFilter = optionalString(value.timeFilter, `${context}.timeFilter`);
  const minScore = optionalNumber(value.minScore, `${context}.minScore`);
  const keyword = optionalString(value.keyword, `${context}.keyword`);
  const featured = optionalBooleanValue(value.featured, `${context}.featured`);
  const qualified = optionalBooleanValue(value.qualified, `${context}.qualified`);
  return {
    kind: "bestblogs",
    feedUrl,
    ...(category !== undefined ? { category } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(timeFilter !== undefined ? { timeFilter } : {}),
    ...(minScore !== undefined ? { minScore } : {}),
    ...(keyword !== undefined ? { keyword } : {}),
    ...(featured !== undefined ? { featured } : {}),
    ...(qualified !== undefined ? { qualified } : {}),
  };
}

function parseSource(input: unknown, context: string): AutomationSourceConfig {
  const value = requireRecord(input, context);
  if (value.kind === "rss") return parseRssSource(value, context);
  if (value.kind === "bestblogs") return parseBestBlogsSource(value, context);
  fail(`${context}.kind`, "must be one of: rss, bestblogs");
}

function parseStringArray(value: unknown, context: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(context, "must be an array of strings");
  const result: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (typeof entry !== "string" || entry.trim().length === 0) {
      fail(`${context}[${index}]`, "must be a non-empty string");
    }
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function parseJudgeFilter(input: unknown, context: string): JudgeFilterConfig | null {
  if (input === undefined || input === null) return null;
  const value = requireRecord(input, context);
  const enabled = optionalBoolean(value.enabled, `${context}.enabled`, true);
  const url = validateHttpUrl(value.url, `${context}.url`, DEFAULT_JUDGE_URL);
  const model = optionalString(value.model, `${context}.model`) ?? DEFAULT_JUDGE_MODEL;
  const apiKeyEnv = validateEnvName(
    value.api_key_env,
    `${context}.api_key_env`,
    DEFAULT_JUDGE_API_KEY_ENV,
  );
  const timeoutMs =
    value.timeout_ms === undefined
      ? DEFAULT_JUDGE_TIMEOUT_MS
      : positiveInteger(value.timeout_ms, `${context}.timeout_ms`);
  if (timeoutMs > 60_000) fail(`${context}.timeout_ms`, "must be <= 60000");
  return { enabled, url, model, apiKeyEnv, timeoutMs };
}

function parseFilter(input: unknown, context: string): FilterConfig {
  if (input === undefined || input === null) {
    return {
      keywords: [],
      excludeKeywords: [],
      categories: [],
      minScore: null,
      judge: null,
    };
  }
  const value = requireRecord(input, context);
  const minScore = optionalNumber(value.min_score, `${context}.min_score`);
  return {
    keywords: parseStringArray(value.keywords, `${context}.keywords`),
    excludeKeywords: parseStringArray(value.exclude_keywords, `${context}.exclude_keywords`),
    categories: parseStringArray(value.categories, `${context}.categories`),
    minScore: minScore ?? null,
    judge: parseJudgeFilter(value.judge, `${context}.judge`),
  };
}

function parseDigestConfig(input: unknown, context: string): DigestConfig {
  if (input === undefined || input === null) {
    return { maxItems: null, useAgentSummary: false, title: null };
  }
  const value = requireRecord(input, context);
  const maxItems =
    value.max_items === undefined ? null : positiveInteger(value.max_items, `${context}.max_items`);
  const useAgentSummary = optionalBoolean(
    value.use_agent_summary,
    `${context}.use_agent_summary`,
    false,
  );
  const title = optionalString(value.title, `${context}.title`) ?? null;
  return { maxItems, useAgentSummary, title };
}

function parseJob(input: unknown, index: number, globalTimezone: string | null): AutomationJob {
  const context = `jobs[${index}]`;
  const value = requireRecord(input, context);
  const id = value.id;
  if (typeof id !== "string" || !/^[a-z0-9_-]+$/.test(id)) {
    fail(`${context}.id`, "must contain only lowercase letters, digits, '-' and '_'");
  }
  const enabled = optionalBoolean(value.enabled, `${context}.enabled`, true);
  const schedule = parseSchedule(value.schedule, `${context}.schedule`, globalTimezone);
  const source = parseSource(value.source, `${context}.source`);
  const filter = parseFilter(value.filter, `${context}.filter`);
  const digest = parseDigestConfig(value.digest, `${context}.digest`);
  return { id, enabled, schedule, source, filter, digest };
}

export function parseAutomationOptions(input: unknown): AutomationOptions {
  if (input !== undefined && !isRecord(input)) {
    fail("", "options must be an object");
  }
  const value = isRecord(input) ? input : {};
  const ownerQq = value.owner_qq;
  if (typeof ownerQq !== "number" || !Number.isInteger(ownerQq) || ownerQq <= 0) {
    fail("owner_qq", "is required and must be a positive integer");
  }
  const timezone =
    value.timezone === undefined || value.timezone === null
      ? null
      : validateTimeZone(value.timezone, "timezone");
  const quietHours = parseQuietHours(value.quiet_hours);
  const fetchTimeoutMs = positiveInteger(value.fetch_timeout_ms, "fetch_timeout_ms", 15_000);
  const maxItemsPerDigest = positiveInteger(value.max_items_per_digest, "max_items_per_digest", 8);
  const digestMaxChars = positiveInteger(value.digest_max_chars, "digest_max_chars", 1800);
  const retryBaseMs = positiveInteger(value.retry_base_ms, "retry_base_ms", 60_000);
  const retryMaxMs = positiveInteger(value.retry_max_ms, "retry_max_ms", 1_800_000);
  if (retryMaxMs < retryBaseMs) {
    fail("retry_max_ms", "must be greater than or equal to retry_base_ms");
  }

  let jobsInput: unknown = value.jobs;
  if (jobsInput === undefined || jobsInput === null) jobsInput = [];
  if (!Array.isArray(jobsInput)) fail("jobs", "must be an array");
  const jobs: AutomationJob[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < jobsInput.length; index += 1) {
    const job = parseJob(jobsInput[index], index, timezone);
    if (seenIds.has(job.id)) fail(`jobs[${index}].id`, `duplicate job id '${job.id}'`);
    seenIds.add(job.id);
    jobs.push(job);
  }

  return {
    ownerQq,
    timezone,
    quietHours,
    fetchTimeoutMs,
    maxItemsPerDigest,
    digestMaxChars,
    retryBaseMs,
    retryMaxMs,
    jobs,
  };
}

export function validateAutomationOwner(
  options: AutomationOptions,
  ownerQqs: readonly number[],
): void {
  if (!ownerQqs.includes(options.ownerQq)) {
    throw new AutomationOptionsError(
      `automation options (owner_qq): owner_qq ${options.ownerQq} is not in the configured owner list (${ownerQqs.join(", ") || "empty"})`,
    );
  }
}
