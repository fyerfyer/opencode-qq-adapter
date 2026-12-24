import type { Logger } from "pino";

export interface OutboundFailure {
  chatKey: string;
  attempts: number;
  error: unknown;
}

export interface OutboundQueueOptions {
  logger: Logger;
  maxAttempts?: number;
  retryDelayMs?: number;
  onFailure?: (failure: OutboundFailure) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Per-chat FIFO outbound queue with bounded retries.
 *
 * Tasks for the same chat run strictly in insertion order; different chats run
 * independently. A failed task rejects its caller promise after retries and
 * never blocks later tasks for that chat.
 */
export class OutboundQueue {
  readonly #logger: Logger;
  readonly #maxAttempts: number;
  readonly #retryDelayMs: number;
  readonly #onFailure: ((failure: OutboundFailure) => void) | undefined;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #tails = new Map<string, Promise<void>>();
  readonly #idleWaiters = new Set<() => void>();
  #pending = 0;
  #closed = false;

  constructor(options: OutboundQueueOptions) {
    this.#logger = options.logger;
    this.#maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.#retryDelayMs = Math.max(0, options.retryDelayMs ?? 500);
    this.#onFailure = options.onFailure;
    this.#now = options.now ?? Date.now;
    this.#sleep =
      options.sleep ??
      ((ms) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
        }));
  }

  get pending(): number {
    return this.#pending;
  }

  enqueue<T>(chatKey: string, task: () => Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new Error("Outbound queue is closed"));
    }
    this.#pending += 1;
    const previous = this.#tails.get(chatKey) ?? Promise.resolve();
    let resolveResult!: (value: T) => void;
    let rejectResult!: (reason: unknown) => void;
    const result = new Promise<T>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });

    const run = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          const value = await this.#execute(chatKey, task);
          resolveResult(value);
        } catch (error) {
          rejectResult(error);
        } finally {
          this.#pending -= 1;
          this.#notifyIdle();
        }
      });
    this.#tails.set(chatKey, run);
    void run.finally(() => {
      if (this.#tails.get(chatKey) === run) this.#tails.delete(chatKey);
    });
    return result;
  }

  /** Stop accepting new tasks and wait for already queued tasks to settle. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.drain();
  }

  async drain(): Promise<void> {
    if (this.#pending === 0) return;
    await new Promise<void>((resolve) => {
      this.#idleWaiters.add(resolve);
    });
  }

  async #execute<T>(chatKey: string, task: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.#maxAttempts; attempt += 1) {
      try {
        return await task();
      } catch (error) {
        lastError = error;
        if (attempt >= this.#maxAttempts) break;
        this.#logger.warn(
          { err: error, chatKey, attempt, maxAttempts: this.#maxAttempts },
          "Outbound task failed; retrying",
        );
        if (this.#retryDelayMs > 0) await this.#sleep(this.#retryDelayMs);
      }
    }
    const failure: OutboundFailure = {
      chatKey,
      attempts: this.#maxAttempts,
      error: lastError,
    };
    this.#logger.error(
      { err: lastError, chatKey, attempts: this.#maxAttempts, at: this.#now() },
      "Outbound task failed permanently",
    );
    try {
      this.#onFailure?.(failure);
    } catch (callbackError) {
      this.#logger.warn({ err: callbackError, chatKey }, "Outbound failure callback failed");
    }
    throw lastError;
  }

  #notifyIdle(): void {
    if (this.#pending > 0) return;
    for (const waiter of this.#idleWaiters) waiter();
    this.#idleWaiters.clear();
  }
}
