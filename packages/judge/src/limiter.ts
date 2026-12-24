import type { JudgeError } from "./errors.js";
import { isAborted } from "./protocol.js";

/** Bounded concurrency gate whose queued waiters honour AbortSignal. */
export class ConcurrencyLimiter {
  readonly #maxConcurrent: number;
  readonly #waiters: Array<{
    done: boolean;
    resolve: () => void;
    reject: (error: JudgeError) => void;
    cleanup: () => void;
  }> = [];
  #active = 0;

  constructor(maxConcurrent: number) {
    this.#maxConcurrent = maxConcurrent;
  }

  async acquire(
    signal: AbortSignal | undefined,
    createAbortError: (message: string) => JudgeError,
  ): Promise<void> {
    if (isAborted(signal)) {
      throw createAbortError("judge request was aborted");
    }
    if (this.#active < this.#maxConcurrent) {
      this.#active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        done: false,
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (error: JudgeError) => {
          waiter.cleanup();
          reject(error);
        },
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = (): void => {
        if (waiter.done) return;
        waiter.done = true;
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        waiter.reject(createAbortError("judge request was aborted while queued"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  release(): void {
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      if (waiter === undefined || waiter.done) continue;
      waiter.done = true;
      // Transfer the already-counted concurrency slot to the next waiter.
      waiter.resolve();
      return;
    }
    this.#active = Math.max(0, this.#active - 1);
  }
}
