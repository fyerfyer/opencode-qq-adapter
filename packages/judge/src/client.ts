import { JudgeResponseCache } from "./cache.js";
import { JudgeCircuitBreaker } from "./circuit.js";
import { JudgeError, type JudgeErrorCode, type JudgeErrorContext } from "./errors.js";
import { ConcurrencyLimiter } from "./limiter.js";
import {
  clampInt,
  extractUpstreamError,
  isAborted,
  isRecord,
  parseAnswers,
  parseUsage,
  requireText,
  serializeQuestions,
  validateRequest,
  validateUrl,
} from "./protocol.js";
import {
  DEFAULT_JUDGE_MODEL,
  DEFAULT_JUDGE_TIMEOUT_MS,
  type JudgeAnswer,
  type JudgeCircuitState,
  type JudgeClientOptions,
  type JudgeFetch,
  type JudgeRequest,
  type JudgeResult,
} from "./types.js";

export class JudgeClient {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #timeoutMs: number;
  readonly #fetch: JudgeFetch;
  readonly #now: () => number;
  readonly #cache: JudgeResponseCache;
  readonly #circuit: JudgeCircuitBreaker;
  readonly #limiter: ConcurrencyLimiter;

  constructor(options: JudgeClientOptions) {
    this.#url = validateUrl(options.url);
    this.#apiKey = requireText(options.apiKey, "apiKey");
    this.#model = requireText(options.model ?? DEFAULT_JUDGE_MODEL, "model");
    this.#timeoutMs = clampInt(options.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS, 50, 60_000);
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#cache = new JudgeResponseCache({
      ttlMs: clampInt(options.cacheTtlMs ?? 5 * 60_000, 0, 24 * 60 * 60_000),
      maxEntries: clampInt(options.maxCacheEntries ?? 200, 0, 10_000),
      now: this.#now,
    });
    this.#circuit = new JudgeCircuitBreaker({
      failureThreshold: clampInt(options.failureThreshold ?? 3, 1, 100),
      cooldownMs: clampInt(options.circuitCooldownMs ?? 30_000, 0, 3_600_000),
      now: this.#now,
    });
    this.#limiter = new ConcurrencyLimiter(clampInt(options.maxConcurrent ?? 2, 1, 64));
  }

  get endpoint(): string {
    return this.#url;
  }

  get model(): string {
    return this.#model;
  }

  circuitState(): JudgeCircuitState {
    return this.#circuit.state();
  }

  clearCache(): void {
    this.#cache.clear();
  }

  async evaluate(request: JudgeRequest): Promise<JudgeResult> {
    const invalid = validateRequest(request);
    if (invalid !== null) throw this.#error("invalid_request", invalid);
    const cacheKey = this.#cache.key(this.#url, this.#model, request);
    const cached = this.#cache.get(cacheKey);
    if (cached !== null) return { ...cached, cached: true, latencyMs: 0 };
    const openRemainingMs = this.#circuit.openRemainingMs();
    if (openRemainingMs !== null) {
      throw this.#error(
        "circuit_open",
        `judge circuit is open for ${openRemainingMs}ms after repeated failures`,
      );
    }

    const signal = request.signal;
    await this.#limiter.acquire(signal, (message) => this.#error("aborted", message));
    const startedAt = this.#now();
    const controller = new AbortController();
    const timeoutMs = clampInt(request.timeoutMs ?? this.#timeoutMs, 50, 60_000);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    const onExternalAbort = (): void => controller.abort();
    if (isAborted(signal)) {
      controller.abort();
    } else {
      signal?.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      try {
        if (isAborted(signal)) {
          throw this.#error("aborted", "judge request was aborted");
        }
        const response = await this.#post(
          request,
          controller.signal,
          signal,
          () => timedOut,
          timeoutMs,
        );
        if (!response.ok) {
          const responseBody = await response.text().catch(() => "");
          const upstream = extractUpstreamError(responseBody);
          throw this.#error(
            "http",
            `Judge HTTP ${response.status}: ${upstream.message ?? responseBody.slice(0, 300)}`,
            {
              status: response.status,
              requestId: upstream.requestId,
              responseBody: responseBody.slice(0, 500),
            },
          );
        }

        const payload = await this.#readJson(response, signal, () => timedOut, timeoutMs);
        if (isRecord(payload) && payload.error !== undefined) {
          const upstream = extractUpstreamError(payload);
          throw this.#error(
            "invalid_response",
            `Judge upstream error: ${upstream.message ?? "unknown error"}`,
            {
              requestId: upstream.requestId,
              responseBody: JSON.stringify(payload).slice(0, 500),
            },
          );
        }

        let answers: Record<string, JudgeAnswer>;
        try {
          answers = parseAnswers(request.questions, payload);
        } catch (error) {
          if (error instanceof JudgeError) {
            throw this.#error(error.code, error.message, {
              status: error.status,
              requestId: error.requestId,
              responseBody: error.responseBody,
              cause: error,
            });
          }
          throw error;
        }
        const result: JudgeResult = {
          answers,
          usage: parseUsage(payload),
          cached: false,
          latencyMs: Math.max(0, this.#now() - startedAt),
        };
        this.#circuit.recordSuccess();
        this.#cache.set(cacheKey, result);
        return result;
      } catch (error) {
        const normalized =
          error instanceof JudgeError
            ? error
            : this.#error("network", error instanceof Error ? error.message : String(error), {
                cause: error,
              });
        if (
          normalized.code !== "aborted" &&
          normalized.code !== "circuit_open" &&
          normalized.code !== "invalid_request"
        ) {
          this.#circuit.recordFailure();
        }
        throw normalized;
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
      this.#limiter.release();
    }
  }

  async #post(
    request: JudgeRequest,
    fetchSignal: AbortSignal,
    callerSignal: AbortSignal | undefined,
    isTimedOut: () => boolean,
    timeoutMs: number,
  ): Promise<Response> {
    try {
      return await this.#fetch(this.#url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.#model,
          state: request.state,
          questions: serializeQuestions(request.questions),
        }),
        signal: fetchSignal,
      });
    } catch (error) {
      if (isAborted(callerSignal)) {
        throw this.#error("aborted", "judge request was aborted");
      }
      if (isTimedOut()) {
        throw this.#error("timeout", `judge request timed out after ${timeoutMs}ms`, {
          cause: error,
        });
      }
      throw this.#error("network", error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
  }

  async #readJson(
    response: Response,
    callerSignal: AbortSignal | undefined,
    isTimedOut: () => boolean,
    timeoutMs: number,
  ): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      if (isAborted(callerSignal)) {
        throw this.#error("aborted", "judge request was aborted");
      }
      if (isTimedOut()) {
        throw this.#error("timeout", `judge request timed out after ${timeoutMs}ms`, {
          cause: error,
        });
      }
      throw this.#error("invalid_response", "judge response was not valid JSON", {
        cause: error,
      });
    }
  }

  #error(code: JudgeErrorCode, message: string, context: JudgeErrorContext = {}): JudgeError {
    return new JudgeError(code, message, {
      endpoint: this.#url,
      model: this.#model,
      ...context,
    });
  }
}
