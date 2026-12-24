import type { PluginLogger } from "@opencode-qq/plugin-sdk";
import { Cron } from "croner";
import type { DigestSender } from "./delivery.js";
import { type AgentCompleteFn, buildDigest, isQuietHours } from "./digest.js";
import { applyFilter, type BooleanJudge } from "./filter.js";
import { itemUrlHash, type SourceItem } from "./normalize.js";
import {
  type AutomationJob,
  type AutomationOptions,
  type AutomationSchedule,
  type DigestConfig,
  parseAtTimestamp,
} from "./options.js";
import { fetchBestBlogs } from "./sources/bestblogs.js";
import { type FeedFetchResult, fetchRssFeed } from "./sources/rss.js";
import type { AutomationStore, JobState, SeenItemInput } from "./store.js";

export const QUIET_RECHECK_MS = 5 * 60_000;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface SchedulerTimer {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimer: SchedulerTimer = {
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export type JudgeProvider = (job: AutomationJob) => BooleanJudge | null | undefined;

export interface AutomationSchedulerDeps {
  options: AutomationOptions;
  store: AutomationStore;
  delivery: DigestSender;
  logger?: PluginLogger;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  judge?: BooleanJudge | JudgeProvider | null;
  complete?: AgentCompleteFn;
  timer?: SchedulerTimer;
}

export type JobRunStatus =
  | "initialized"
  | "not_modified"
  | "no_new_items"
  | "sent"
  | "quiet_hours"
  | "error";

export interface JobRunResult {
  jobId: string;
  status: JobRunStatus;
  items?: number;
  delivered?: number;
  messageId?: string;
  error?: string;
  failureCount?: number;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
}

export interface AutomationJobStatus {
  id: string;
  enabled: boolean;
  schedule: AutomationSchedule;
  sourceKind: "rss" | "bestblogs";
  sourceUrl: string;
  filter: {
    keywords: string[];
    excludeKeywords: string[];
    categories: string[];
    minScore: number | null;
    judgeEnabled: boolean;
    judgeApiKeyEnv: string | null;
  };
  digest: DigestConfig;
  running: boolean;
  state: JobState | null;
}

/** Compute the next scheduled run timestamp (ms). Expired one-shot `at` runs immediately. */
export function nextRunAt(
  schedule: AutomationSchedule,
  now: number | Date,
  defaultTimezone?: string | null,
): number {
  const nowMs = typeof now === "number" ? now : now.getTime();
  if (!Number.isFinite(nowMs)) throw new Error("nextRunAt: invalid now timestamp");
  if (schedule.type === "every") {
    if (!Number.isFinite(schedule.ms) || schedule.ms <= 0) {
      throw new Error("nextRunAt: every schedule requires positive ms");
    }
    return nowMs + schedule.ms;
  }
  if (schedule.type === "at") {
    const atMs = parseAtTimestamp(schedule.at);
    if (Number.isNaN(atMs)) {
      throw new Error(
        `nextRunAt: invalid at date '${schedule.at}' (expected ISO8601 with explicit timezone offset)`,
      );
    }
    return atMs > nowMs ? atMs : nowMs;
  }
  const timezone = schedule.timezone ?? defaultTimezone ?? undefined;
  const job = new Cron(schedule.expr, {
    paused: true,
    ...(timezone !== undefined ? { timezone } : {}),
  });
  try {
    const next = job.nextRun(new Date(nowMs));
    if (next === null) {
      throw new Error(`nextRunAt: cron expression '${schedule.expr}' has no future run`);
    }
    return next.getTime();
  } finally {
    job.stop();
  }
}

export const computeNextRun = nextRunAt;

export function retryDelayMs(failureCount: number, baseMs: number, maxMs: number): number {
  const exponent = Math.max(0, Math.floor(failureCount) - 1);
  const raw = baseMs * 2 ** exponent;
  return Math.min(maxMs, Number.isFinite(raw) ? raw : maxMs);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nextAfterSuccess(job: AutomationJob, now: number, timezone: string | null): number | null {
  if (job.schedule.type === "at") return null;
  return nextRunAt(job.schedule, now, timezone);
}

function toSeenInputs(items: SourceItem[]): SeenItemInput[] {
  return items.map((item) => ({
    externalId: item.externalId,
    urlHash: itemUrlHash(item),
  }));
}

export class AutomationScheduler {
  readonly #options: AutomationOptions;
  readonly #store: AutomationStore;
  readonly #delivery: DigestSender;
  readonly #logger: PluginLogger | undefined;
  readonly #fetch: typeof globalThis.fetch | undefined;
  readonly #now: () => number;
  readonly #env: NodeJS.ProcessEnv;
  readonly #judge: BooleanJudge | JudgeProvider | null | undefined;
  readonly #complete: AgentCompleteFn | undefined;
  readonly #timer: SchedulerTimer;
  readonly #inflight = new Map<string, Promise<JobRunResult>>();
  readonly #controllers = new Set<AbortController>();
  #queue: Promise<void> = Promise.resolve();
  #stopController = new AbortController();
  #started = false;
  #stopped = false;
  #timerHandle: unknown = null;
  #hasTimer = false;
  #tickDepth = 0;

  constructor(deps: AutomationSchedulerDeps) {
    this.#options = deps.options;
    this.#store = deps.store;
    this.#delivery = deps.delivery;
    this.#logger = deps.logger;
    this.#fetch = deps.fetch;
    this.#now = deps.now ?? (() => Date.now());
    this.#env = deps.env ?? process.env;
    this.#judge = deps.judge;
    this.#complete = deps.complete;
    this.#timer = deps.timer ?? defaultTimer;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stopped = false;
    this.#stopController = new AbortController();
    this.#ensureJobs(this.#now());
    this.#armTimer();
  }

  async stop(): Promise<void> {
    this.#started = false;
    if (!this.#stopped) {
      this.#stopped = true;
      this.#clearTimer();
      this.#stopController.abort();
      for (const controller of this.#controllers) controller.abort();
    }
    await Promise.allSettled([...this.#inflight.values()]);
    await this.#queue.catch(() => undefined);
  }

  isRunning(jobId: string): boolean {
    return this.#inflight.has(jobId);
  }

  status(): AutomationJobStatus[] {
    return this.#options.jobs.map((job) => {
      const sourceUrl = job.source.kind === "rss" ? job.source.url : job.source.feedUrl;
      const judgeConfig = job.filter.judge;
      return {
        id: job.id,
        enabled: job.enabled,
        schedule: job.schedule,
        sourceKind: job.source.kind,
        sourceUrl,
        filter: {
          keywords: job.filter.keywords,
          excludeKeywords: job.filter.excludeKeywords,
          categories: job.filter.categories,
          minScore: job.filter.minScore,
          judgeEnabled: judgeConfig?.enabled === true,
          judgeApiKeyEnv: judgeConfig?.apiKeyEnv ?? null,
        },
        digest: job.digest,
        running: this.isRunning(job.id),
        state: this.#store.loadJob(job.id),
      };
    });
  }

  async tick(): Promise<JobRunResult[]> {
    if (this.#stopped) return [];
    const now = this.#now();
    this.#ensureJobs(now);
    const due: AutomationJob[] = [];
    for (const job of this.#options.jobs) {
      if (!job.enabled) continue;
      const state = this.#store.loadJob(job.id);
      if (state === null || state.nextRunAt === null) continue;
      if (state.nextRunAt <= now) due.push(job);
    }
    this.#tickDepth += 1;
    const results: JobRunResult[] = [];
    try {
      for (const job of due) {
        if (this.#stopped) break;
        results.push(await this.runJob(job.id));
      }
    } finally {
      this.#tickDepth -= 1;
      if (!this.#stopped) this.#armTimer();
    }
    return results;
  }

  runJob(jobId: string): Promise<JobRunResult> {
    const existing = this.#inflight.get(jobId);
    if (existing !== undefined) return existing;
    if (this.#stopped) {
      return Promise.reject(new Error("automation scheduler is stopped"));
    }
    const job = this.#options.jobs.find((candidate) => candidate.id === jobId);
    if (job === undefined) {
      return Promise.reject(new Error(`unknown automation job '${jobId}'`));
    }
    const task = this.#queue.then(() => {
      if (this.#stopped) throw new Error("automation scheduler is stopped");
      return this.#executeJob(job);
    });
    const tracked = task.finally(() => {
      this.#inflight.delete(jobId);
      if (this.#started && !this.#stopped && this.#tickDepth === 0) this.#armTimer();
    });
    this.#queue = tracked.then(
      () => undefined,
      () => undefined,
    );
    this.#inflight.set(jobId, tracked);
    return tracked;
  }

  #ensureJobs(now: number): void {
    for (const job of this.#options.jobs) {
      const existing = this.#store.loadJob(job.id);
      if (existing === null) {
        const next = nextRunAt(job.schedule, now, this.#options.timezone);
        this.#store.upsertJob(job.id, now, next);
        continue;
      }
      this.#store.upsertJob(job.id, now);
      const exhaustedOneShot =
        job.schedule.type === "at" && existing.nextRunAt === null && existing.lastRunAt !== null;
      if (existing.nextRunAt === null && !exhaustedOneShot) {
        const next = nextRunAt(job.schedule, now, this.#options.timezone);
        this.#store.updateJob(job.id, { nextRunAt: next }, now);
      }
    }
  }

  #clearTimer(): void {
    if (this.#hasTimer) {
      this.#timer.clearTimeout(this.#timerHandle);
      this.#hasTimer = false;
      this.#timerHandle = null;
    }
  }

  #armTimer(): void {
    this.#clearTimer();
    if (!this.#started || this.#stopped) return;
    const now = this.#now();
    let earliest: number | null = null;
    for (const job of this.#options.jobs) {
      if (!job.enabled) continue;
      const state = this.#store.loadJob(job.id);
      if (state === null || state.nextRunAt === null) continue;
      if (earliest === null || state.nextRunAt < earliest) earliest = state.nextRunAt;
    }
    if (earliest === null) return;
    const delay = Math.min(Math.max(0, earliest - now), MAX_TIMER_DELAY_MS);
    const handle = this.#timer.setTimeout(() => {
      this.#timerHandle = null;
      this.#hasTimer = false;
      void this.tick().catch((error) => {
        this.#logger?.error({ error: errorMessage(error) }, "automation tick failed");
      });
    }, delay);
    this.#timerHandle = handle;
    this.#hasTimer = true;
  }

  #judgeFor(job: AutomationJob): BooleanJudge | null {
    if (typeof this.#judge === "function") return this.#judge(job) ?? null;
    return this.#judge ?? null;
  }

  async #runSource(
    job: AutomationJob,
    state: JobState,
    signal: AbortSignal,
  ): Promise<FeedFetchResult> {
    if (job.source.kind === "rss") {
      return fetchRssFeed({
        sourceId: job.id,
        url: job.source.url,
        etag: state.etag,
        lastModified: state.lastModified,
        ...(this.#fetch !== undefined ? { fetch: this.#fetch } : {}),
        timeoutMs: this.#options.fetchTimeoutMs,
        signal,
      });
    }
    return fetchBestBlogs({
      sourceId: job.id,
      config: job.source,
      etag: state.etag,
      lastModified: state.lastModified,
      ...(this.#fetch !== undefined ? { fetch: this.#fetch } : {}),
      timeoutMs: this.#options.fetchTimeoutMs,
      signal,
    });
  }

  async #executeJob(job: AutomationJob): Promise<JobRunResult> {
    const now = this.#now();
    this.#ensureJobs(now);
    const state = this.#store.loadJob(job.id);
    if (state === null) throw new Error(`automation job '${job.id}' state is missing`);

    if (isQuietHours(now, this.#options.quietHours, this.#options.timezone)) {
      const next = now + QUIET_RECHECK_MS;
      this.#store.updateJob(job.id, { nextRunAt: next }, now);
      this.#logger?.info(
        { jobId: job.id, nextRunAt: next },
        "automation job skipped in quiet hours",
      );
      return {
        jobId: job.id,
        status: "quiet_hours",
        nextRunAt: next,
        lastRunAt: state.lastRunAt,
      };
    }

    const controller = new AbortController();
    this.#controllers.add(controller);
    const onStop = (): void => controller.abort();
    if (this.#stopController.signal.aborted) controller.abort();
    else this.#stopController.signal.addEventListener("abort", onStop, { once: true });

    try {
      const fetched = await this.#runSource(job, state, controller.signal);
      if (this.#stopped) throw new Error("automation scheduler is stopped");
      return await this.#processResult(job, state, fetched, now, controller.signal);
    } catch (error) {
      if (this.#stopped || this.#stopController.signal.aborted) throw error;
      return this.#recordFailure(job, state, error, now);
    } finally {
      this.#controllers.delete(controller);
      this.#stopController.signal.removeEventListener("abort", onStop);
    }
  }

  async #processResult(
    job: AutomationJob,
    state: JobState,
    fetched: FeedFetchResult,
    now: number,
    signal: AbortSignal,
  ): Promise<JobRunResult> {
    const nextRun = nextAfterSuccess(job, now, this.#options.timezone);
    const etag = fetched.etag;
    const lastModified = fetched.lastModified;

    if (!state.initialized) {
      const seenItems = toSeenInputs(fetched.items);
      this.#store.transaction(() => {
        this.#store.markMany(job.id, seenItems, now);
        this.#store.updateJob(
          job.id,
          {
            initialized: true,
            etag,
            lastModified,
            lastRunAt: now,
            lastStatus: "success",
            lastError: null,
            failureCount: 0,
            nextRunAt: nextRun,
          },
          now,
        );
      });
      return {
        jobId: job.id,
        status: "initialized",
        items: fetched.items.length,
        delivered: 0,
        nextRunAt: nextRun,
        lastRunAt: now,
      };
    }

    if (fetched.notModified) {
      this.#store.updateJob(
        job.id,
        {
          etag,
          lastModified,
          initialized: true,
          lastRunAt: now,
          lastStatus: "success",
          lastError: null,
          failureCount: 0,
          nextRunAt: nextRun,
        },
        now,
      );
      return {
        jobId: job.id,
        status: "not_modified",
        items: 0,
        delivered: 0,
        nextRunAt: nextRun,
        lastRunAt: now,
      };
    }

    const entries = fetched.items
      .filter((item) => item.externalId.length > 0)
      .map((item) => ({
        item,
        externalId: item.externalId,
        urlHash: itemUrlHash(item),
      }));
    const unseen = this.#store.filterUnseen(job.id, entries);
    const unseenItems = unseen.map((entry) => entry.item);

    const filtered = await applyFilter(unseenItems, job.filter, {
      env: this.#env,
      judge: this.#judgeFor(job),
      ...(this.#fetch !== undefined ? { fetch: this.#fetch } : {}),
    });

    if (filtered.length === 0) {
      this.#store.transaction(() => {
        this.#store.markMany(job.id, toSeenInputs(unseenItems), now);
        this.#store.updateJob(
          job.id,
          {
            initialized: true,
            etag,
            lastModified,
            lastRunAt: now,
            lastStatus: "success",
            lastError: null,
            failureCount: 0,
            nextRunAt: nextRun,
          },
          now,
        );
      });
      return {
        jobId: job.id,
        status: "no_new_items",
        items: fetched.items.length,
        delivered: 0,
        nextRunAt: nextRun,
        lastRunAt: now,
      };
    }

    const maxItems = job.digest.maxItems ?? this.#options.maxItemsPerDigest;
    const digestItems = filtered.slice(0, maxItems);
    const deferredKeys = new Set(filtered.slice(maxItems).map((item) => item.externalId));
    const title = job.digest.title ?? `自动摘要：${job.id}`;
    const text = await buildDigest({
      items: digestItems,
      title,
      maxItems,
      maxChars: this.#options.digestMaxChars,
      useAgentSummary: job.digest.useAgentSummary,
      ...(this.#complete !== undefined ? { complete: this.#complete } : {}),
      signal,
      timezone: this.#options.timezone,
      now,
    });
    if (this.#stopped) throw new Error("automation scheduler is stopped");

    const delivery = await this.#delivery.send(text);
    const seenToMark = unseen
      .filter((entry) => !deferredKeys.has(entry.externalId))
      .map((entry) => ({ externalId: entry.externalId, urlHash: entry.urlHash }));
    // If more candidates remain than fit in one digest, keep the cursor open
    // (no conditional request) so the next run can fetch and deliver them.
    const deferRemaining = deferredKeys.size > 0;
    const storedEtag = deferRemaining ? null : etag;
    const storedLastModified = deferRemaining ? null : lastModified;
    this.#store.transaction(() => {
      this.#store.markMany(job.id, seenToMark, now);
      this.#store.updateJob(
        job.id,
        {
          initialized: true,
          etag: storedEtag,
          lastModified: storedLastModified,
          lastRunAt: now,
          lastStatus: "success",
          lastError: null,
          failureCount: 0,
          nextRunAt: nextRun,
        },
        now,
      );
    });
    this.#logger?.info(
      { jobId: job.id, delivered: digestItems.length },
      "automation digest delivered",
    );
    return {
      jobId: job.id,
      status: "sent",
      items: fetched.items.length,
      delivered: digestItems.length,
      messageId: delivery.messageId,
      nextRunAt: nextRun,
      lastRunAt: now,
    };
  }

  #recordFailure(job: AutomationJob, state: JobState, error: unknown, now: number): JobRunResult {
    const message = errorMessage(error);
    const failureCount = state.failureCount + 1;
    const delay = retryDelayMs(failureCount, this.#options.retryBaseMs, this.#options.retryMaxMs);
    const nextRun = now + delay;
    this.#store.updateJob(
      job.id,
      {
        lastRunAt: now,
        lastStatus: "error",
        lastError: message,
        failureCount,
        nextRunAt: nextRun,
      },
      now,
    );
    this.#logger?.error(
      { jobId: job.id, failureCount, nextRunAt: nextRun, error: message },
      "automation job failed",
    );
    return {
      jobId: job.id,
      status: "error",
      error: message,
      failureCount,
      nextRunAt: nextRun,
      lastRunAt: now,
    };
  }
}
