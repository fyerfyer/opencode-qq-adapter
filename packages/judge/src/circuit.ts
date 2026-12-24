import type { JudgeCircuitState } from "./types.js";

/** Consecutive-failure circuit breaker for judge calls. */
export class JudgeCircuitBreaker {
  readonly #failureThreshold: number;
  readonly #cooldownMs: number;
  readonly #now: () => number;
  #consecutiveFailures = 0;
  #openUntil = 0;

  constructor(options: { failureThreshold: number; cooldownMs: number; now: () => number }) {
    this.#failureThreshold = options.failureThreshold;
    this.#cooldownMs = options.cooldownMs;
    this.#now = options.now;
  }

  /** Remaining open time in ms, or `null` when the circuit allows a call. */
  openRemainingMs(): number | null {
    if (this.#openUntil === 0) return null;
    const now = this.#now();
    if (this.#openUntil > now) return this.#openUntil - now;
    this.#openUntil = 0;
    return null;
  }

  recordFailure(): void {
    this.#consecutiveFailures += 1;
    if (this.#consecutiveFailures >= this.#failureThreshold) {
      this.#openUntil = this.#now() + this.#cooldownMs;
    }
  }

  recordSuccess(): void {
    this.#consecutiveFailures = 0;
    this.#openUntil = 0;
  }

  state(): JudgeCircuitState {
    const open = this.#openUntil > this.#now();
    return {
      open,
      consecutiveFailures: this.#consecutiveFailures,
      openUntil: open ? this.#openUntil : null,
    };
  }
}
