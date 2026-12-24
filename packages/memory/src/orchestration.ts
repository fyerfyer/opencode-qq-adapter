export interface MemoryCompletionOptions {
  timeoutMs: number;
  signal: AbortSignal;
}

export interface MemoryCompletionResult {
  text: string;
}

/**
 * Stateless completion callback injected by the consuming plugin/library.
 * Implementations must not create a chat session or expose tools.
 */
export type MemoryComplete = (
  prompt: string,
  options: MemoryCompletionOptions,
) => Promise<MemoryCompletionResult>;

export interface ConsolidationOutcome {
  changed: boolean;
  failed: boolean;
  summary: string;
}

export interface ConsolidationContext {
  signal: AbortSignal;
  /** False once this scope was cancelled/forgotten or the scheduler disposed. */
  isCurrent(): boolean;
}

export type ConsolidationHandler<TInput> = (
  input: TInput,
  context: ConsolidationContext,
) => Promise<ConsolidationOutcome>;

export interface ConsolidationSchedulerLogger {
  warn(detail: Record<string, unknown>, message: string): void;
}

export interface ConsolidationSchedulerOptions<TInput> {
  /** Number of recorded items for a scope that triggers consolidation. */
  everyTurns: number;
  /** Idle delay before consolidating pending items; `0` disables idle scheduling. */
  idleDebounceMs: number;
  /** Minimum gap between manual refreshes for one scope. Defaults to 0. */
  refreshCooldownMs?: number;
  /** Delay before retrying after a failed run. Defaults to 5 minutes. */
  failureRetryMs?: number;
  now?: () => number;
  logger?: ConsolidationSchedulerLogger;
  handler: ConsolidationHandler<TInput>;
}

export interface ConsolidationRefreshResult {
  cooldown: boolean;
  changed: boolean;
  failed: boolean;
  summary: string;
}

const DEFAULT_FAILURE_RETRY_MS = 5 * 60_000;

/**
 * Per-scope consolidation scheduler shared by memory consumers.
 *
 * Responsibilities: per-scope serialization, turn threshold, idle debounce,
 * refresh cooldown, failure backoff, generation invalidation and aborting
 * in-flight work on cancel/dispose. Domain prompt building and document
 * mutations stay in the injected handler.
 */
export class ConsolidationScheduler<TInput> {
  readonly #everyTurns: number;
  readonly #idleDebounceMs: number;
  readonly #refreshCooldownMs: number;
  readonly #failureRetryMs: number;
  readonly #now: () => number;
  readonly #logger: ConsolidationSchedulerLogger | undefined;
  readonly #handler: ConsolidationHandler<TInput>;
  readonly #pending = new Map<string, number>();
  readonly #jobs = new Map<string, Promise<ConsolidationOutcome>>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #lastRefresh = new Map<string, number>();
  readonly #retryAfter = new Map<string, number>();
  readonly #generation = new Map<string, number>();
  readonly #aborts = new Map<string, AbortController>();
  readonly #lastInputs = new Map<string, TInput>();
  #disposed = false;

  constructor(options: ConsolidationSchedulerOptions<TInput>) {
    if (!Number.isFinite(options.everyTurns) || options.everyTurns < 1) {
      throw new Error("everyTurns must be at least 1");
    }
    if (!Number.isFinite(options.idleDebounceMs) || options.idleDebounceMs < 0) {
      throw new Error("idleDebounceMs must be non-negative");
    }
    this.#everyTurns = Math.floor(options.everyTurns);
    this.#idleDebounceMs = Math.floor(options.idleDebounceMs);
    this.#refreshCooldownMs = Math.max(0, Math.floor(options.refreshCooldownMs ?? 0));
    this.#failureRetryMs = Math.max(
      0,
      Math.floor(options.failureRetryMs ?? DEFAULT_FAILURE_RETRY_MS),
    );
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger;
    this.#handler = options.handler;
  }

  /** Count a new turn for `scope` and trigger threshold/idle consolidation. */
  record(scope: string, input: TInput): void {
    if (this.#disposed) return;
    this.#lastInputs.set(scope, input);
    const pending = (this.#pending.get(scope) ?? 0) + 1;
    this.#pending.set(scope, pending);
    this.#scheduleIdle(scope, input);
    if (pending >= this.#everyTurns) void this.#enqueue(scope, input);
  }

  /** Force consolidation, respecting the per-scope refresh cooldown. */
  async refresh(scope: string, input: TInput): Promise<ConsolidationRefreshResult> {
    if (this.#disposed) {
      return { cooldown: false, changed: false, failed: true, summary: "disposed" };
    }
    const now = this.#now();
    const last = this.#lastRefresh.get(scope) ?? 0;
    if (now - last < this.#refreshCooldownMs) {
      return { cooldown: true, changed: false, failed: false, summary: "cooldown" };
    }
    this.#lastRefresh.set(scope, now);
    if (!this.#jobs.has(scope)) this.#pending.set(scope, 0);
    this.#lastInputs.set(scope, input);
    const outcome = await this.#enqueue(scope, input);
    return {
      cooldown: false,
      changed: outcome.changed,
      failed: outcome.failed,
      summary: outcome.summary,
    };
  }

  /**
   * Invalidate a scope (e.g. after forget/purge), abort in-flight work and
   * wait for the job to settle before the caller deletes persisted state.
   */
  async cancel(scope: string): Promise<void> {
    this.#bumpGeneration(scope);
    this.#clearTimer(scope);
    this.#pending.delete(scope);
    this.#retryAfter.delete(scope);
    this.#lastRefresh.delete(scope);
    this.#lastInputs.delete(scope);
    this.#aborts.get(scope)?.abort();
    const job = this.#jobs.get(scope);
    if (job !== undefined) await job.catch(() => undefined);
  }

  /** Wait for the current in-flight job of one scope, if any. */
  async wait(scope: string): Promise<void> {
    const job = this.#jobs.get(scope);
    if (job !== undefined) await job.catch(() => undefined);
  }

  /** Wait for all currently scheduled jobs to settle. */
  async idle(): Promise<void> {
    while (this.#jobs.size > 0) {
      await Promise.allSettled([...this.#jobs.values()]);
    }
  }

  /** Abort timers and in-flight jobs; no further work is scheduled. */
  async dispose(): Promise<void> {
    if (this.#disposed) {
      await this.idle();
      return;
    }
    this.#disposed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const controller of this.#aborts.values()) controller.abort();
    await this.idle();
    this.#pending.clear();
    this.#retryAfter.clear();
    this.#lastRefresh.clear();
    this.#lastInputs.clear();
    this.#aborts.clear();
  }

  #scheduleIdle(scope: string, input: TInput): void {
    this.#clearTimer(scope);
    if (this.#disposed || this.#idleDebounceMs <= 0) return;
    const timer = setTimeout(() => {
      this.#timers.delete(scope);
      if ((this.#pending.get(scope) ?? 0) > 0) {
        const latest = this.#lastInputs.get(scope) ?? input;
        void this.#enqueue(scope, latest);
      }
    }, this.#idleDebounceMs);
    timer.unref?.();
    this.#timers.set(scope, timer);
  }

  #clearTimer(scope: string): void {
    const timer = this.#timers.get(scope);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(scope);
    }
  }

  #enqueue(scope: string, input: TInput): Promise<ConsolidationOutcome> {
    const existing = this.#jobs.get(scope);
    if (existing !== undefined) return existing;
    if (this.#disposed) {
      return Promise.resolve({ changed: false, failed: true, summary: "disposed" });
    }
    if (this.#now() < (this.#retryAfter.get(scope) ?? 0)) {
      return Promise.resolve({
        changed: false,
        failed: true,
        summary: "previous consolidation failed; retry later",
      });
    }

    const generation = this.#generation.get(scope) ?? 0;
    const scheduledPending = this.#pending.get(scope) ?? 0;
    const controller = new AbortController();
    this.#aborts.set(scope, controller);
    let job: Promise<ConsolidationOutcome> | undefined;
    job = (async (): Promise<ConsolidationOutcome> => {
      const isCurrent = (): boolean =>
        !this.#disposed && (this.#generation.get(scope) ?? 0) === generation;
      try {
        // Defer one microtask so a synchronously throwing handler is caught
        // after `job` has been registered in `#jobs`.
        const outcome = await Promise.resolve().then(() =>
          this.#handler(input, { signal: controller.signal, isCurrent }),
        );
        if (!isCurrent()) {
          return { changed: false, failed: false, summary: "cancelled" };
        }
        this.#retryAfter.delete(scope);
        this.#finishPending(scope, input, scheduledPending);
        return outcome;
      } catch (error) {
        if (!isCurrent()) {
          return { changed: false, failed: false, summary: "cancelled" };
        }
        this.#retryAfter.set(scope, this.#now() + this.#failureRetryMs);
        this.#logger?.warn({ err: error, scope }, "Memory consolidation failed; will retry later");
        return {
          changed: false,
          failed: true,
          summary: "consolidation failed; retry later",
        };
      } finally {
        if (this.#aborts.get(scope) === controller) this.#aborts.delete(scope);
        if (job !== undefined && this.#jobs.get(scope) === job) this.#jobs.delete(scope);
      }
    })();
    this.#jobs.set(scope, job);
    return job;
  }

  #finishPending(scope: string, input: TInput, scheduledPending: number): void {
    const remaining = Math.max(
      0,
      (this.#pending.get(scope) ?? scheduledPending) - scheduledPending,
    );
    if (remaining === 0) {
      this.#pending.delete(scope);
      this.#clearTimer(scope);
      return;
    }
    this.#pending.set(scope, remaining);
    const latest = this.#lastInputs.get(scope) ?? input;
    if (remaining >= this.#everyTurns) {
      queueMicrotask(() => {
        if (!this.#disposed && (this.#pending.get(scope) ?? 0) >= this.#everyTurns) {
          void this.#enqueue(scope, latest);
        }
      });
    } else {
      this.#scheduleIdle(scope, latest);
    }
  }

  #bumpGeneration(scope: string): void {
    this.#generation.set(scope, (this.#generation.get(scope) ?? 0) + 1);
  }
}
