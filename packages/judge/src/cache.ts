import { createHash } from "node:crypto";
import { isRecord } from "./protocol.js";
import type { JudgeRequest, JudgeResult } from "./types.js";

/** In-memory TTL/LRU response cache keyed by endpoint/model/state/questions. */
export class JudgeResponseCache {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, { expiresAt: number; result: JudgeResult }>();

  constructor(options: { ttlMs: number; maxEntries: number; now: () => number }) {
    this.#ttlMs = options.ttlMs;
    this.#maxEntries = options.maxEntries;
    this.#now = options.now;
  }

  get enabled(): boolean {
    return this.#ttlMs > 0 && this.#maxEntries > 0;
  }

  key(url: string, model: string, request: JudgeRequest): string {
    return createHash("sha256")
      .update(
        stableStringify({
          url,
          model,
          state: request.state,
          questions: request.questions,
        }),
      )
      .digest("hex");
  }

  get(key: string): JudgeResult | null {
    if (!this.enabled) return null;
    const entry = this.#cache.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt <= this.#now()) {
      this.#cache.delete(key);
      return null;
    }
    return structuredClone(entry.result);
  }

  set(key: string, result: JudgeResult): void {
    if (!this.enabled) return;
    if (this.#cache.size >= this.#maxEntries && !this.#cache.has(key)) {
      const oldest = this.#cache.keys().next().value as string | undefined;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(key, {
      expiresAt: this.#now() + this.#ttlMs,
      result: structuredClone(result),
    });
  }

  clear(): void {
    this.#cache.clear();
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
