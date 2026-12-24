import { describe, expect, it, vi } from "vitest";
import { JudgeClient, type JudgeRequest } from "../../packages/judge/src/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function answerPayload(overrides: Record<string, unknown> = {}) {
  return {
    answers: {
      ok: { type: "boolean", probability: 0.82 },
      mood: { type: "choice", choice: "happy", confidence: 0.9, probabilities: { happy: 0.9 } },
      quality: { type: "score", score: 7 },
      ...overrides,
    },
    usage: { input_tokens: 12, output_tokens: 3, cost: 0.001 },
  };
}

function request(extra: Partial<JudgeRequest> = {}): JudgeRequest {
  return {
    state: "hello",
    questions: {
      ok: { type: "boolean", instructions: "Is this okay?" },
      mood: {
        type: "choice",
        instructions: "Pick a mood",
        criteria: { happy: "happy", sad: "sad" },
      },
      quality: { type: "score", instructions: "Rate quality", min: 0, max: 10 },
    },
    ...extra,
  };
}

function makeClient(
  fetchImpl: typeof globalThis.fetch,
  overrides: Partial<ConstructorParameters<typeof JudgeClient>[0]> = {},
): JudgeClient {
  return new JudgeClient({
    url: "https://judge.test/v1/evaluate",
    apiKey: "test-key",
    model: "jev-test",
    timeoutMs: 1000,
    cacheTtlMs: 0,
    fetch: fetchImpl,
    ...overrides,
  });
}

describe("@opencode-qq/judge", () => {
  it("parses boolean, choice and score answers", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse(answerPayload()));
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch);
    const result = await judge.evaluate(request());
    expect(result.answers).toEqual({
      ok: { type: "boolean", value: true, probability: 0.82 },
      mood: {
        type: "choice",
        choice: "happy",
        confidence: 0.9,
        probabilities: { happy: 0.9 },
      },
      quality: { type: "score", score: 7 },
    });
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 3, cost: 0.001 });
    expect(result.cached).toBe(false);

    const call = fetch.mock.calls[0];
    expect(call?.[0]).toBe("https://judge.test/v1/evaluate");
    const init = call?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(init.body)) as {
      model: string;
      state: string;
      questions: Record<string, Record<string, unknown>>;
    };
    expect(body.model).toBe("jev-test");
    expect(body.state).toBe("hello");
    expect(body.questions.ok?.type).toBe("boolean");
    expect(body.questions.mood?.type).toBe("choice");
    expect(body.questions.quality?.type).toBe("score");
    expect(body.questions.quality).not.toHaveProperty("min");
    expect(body.questions.quality).not.toHaveProperty("max");
  });

  it("clamps score answers to the declared range", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse(answerPayload({ quality: { type: "score", score: 99 } })),
    );
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch);
    const result = await judge.evaluate(request());
    expect(result.answers.quality).toEqual({ type: "score", score: 10 });
  });

  it("rejects missing typed answers and old noul responses with trace context", async () => {
    const fetch = vi.fn(async () => jsonResponse({ answers: { ok: { type: "boolean" } } }));
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch);
    await expect(judge.evaluate(request())).rejects.toMatchObject({
      name: "JudgeError",
      code: "invalid_response",
      endpoint: "https://judge.test/v1/evaluate",
      model: "jev-test",
    });

    const noulFetch = vi.fn(async () =>
      jsonResponse(answerPayload({ ok: { type: "noul", noul: 0.9 } })),
    );
    const noulJudge = makeClient(noulFetch as unknown as typeof globalThis.fetch);
    await expect(noulJudge.evaluate(request())).rejects.toMatchObject({
      code: "invalid_response",
      endpoint: "https://judge.test/v1/evaluate",
      model: "jev-test",
    });
  });

  it("caches identical successful requests", async () => {
    const fetch = vi.fn(async () => jsonResponse(answerPayload()));
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch, {
      cacheTtlMs: 60_000,
    });
    const first = await judge.evaluate(request());
    const second = await judge.evaluate(request());
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.answers).toEqual(first.answers);
    expect(fetch).toHaveBeenCalledTimes(1);
    await judge.evaluate(request({ state: "different" }));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("limits concurrent requests to maxConcurrent", async () => {
    let active = 0;
    let maxActive = 0;
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      const payload = JSON.parse(String(init.body)) as JudgeRequest;
      const answers: Record<string, unknown> = {};
      for (const name of Object.keys(payload.questions)) {
        answers[name] = { type: "boolean", probability: 0.5 };
      }
      return jsonResponse({ answers });
    });
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch, {
      maxConcurrent: 2,
    });
    const req = (index: number): JudgeRequest => ({
      state: String(index),
      questions: { ok: { type: "boolean", instructions: "ok?" } },
    });
    await Promise.all([judge.evaluate(req(1)), judge.evaluate(req(2)), judge.evaluate(req(3))]);
    expect(maxActive).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("trips a circuit breaker after consecutive failures and recovers after cooldown", async () => {
    let now = 10_000;
    let shouldFail = true;
    const fetch = vi.fn(async () => {
      if (shouldFail) throw new Error("offline");
      return jsonResponse(answerPayload());
    });
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch, {
      failureThreshold: 2,
      circuitCooldownMs: 5_000,
      now: () => now,
    });
    await expect(judge.evaluate(request())).rejects.toMatchObject({
      code: "network",
      endpoint: "https://judge.test/v1/evaluate",
      model: "jev-test",
    });
    await expect(judge.evaluate(request())).rejects.toMatchObject({ code: "network" });
    await expect(judge.evaluate(request())).rejects.toMatchObject({
      code: "circuit_open",
      endpoint: "https://judge.test/v1/evaluate",
      model: "jev-test",
    });
    expect(fetch).toHaveBeenCalledTimes(2);

    now += 5_001;
    shouldFail = false;
    const recovered = await judge.evaluate(request());
    expect(recovered.answers.ok).toMatchObject({ type: "boolean", probability: 0.82 });
    expect(judge.circuitState()).toEqual({
      open: false,
      consecutiveFailures: 0,
      openUntil: null,
    });
  });

  it("throws typed HTTP errors with endpoint, model, status, request id and body", async () => {
    const body = JSON.stringify({
      error: {
        code: "invalid_api_key",
        message: "The API key is invalid (request id=req_123)",
      },
    });
    const fetch = vi.fn(async () => new Response(body, { status: 401 }));
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch);
    await expect(judge.evaluate(request())).rejects.toMatchObject({
      name: "JudgeError",
      code: "http",
      status: 401,
      endpoint: "https://judge.test/v1/evaluate",
      model: "jev-test",
      requestId: "req_123",
      responseBody: body,
    });
  });

  it("throws on upstream error payloads returned with HTTP 200", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse({ error: { message: "upstream rejected (request id=req_200)" } }),
    );
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch);
    await expect(judge.evaluate(request())).rejects.toMatchObject({
      code: "invalid_response",
      requestId: "req_200",
    });
  });

  it("times out and aborts without swallowing errors", async () => {
    const hangingFetch = ((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      })) as unknown as typeof globalThis.fetch;

    const timed = makeClient(hangingFetch, { timeoutMs: 30 });
    await expect(timed.evaluate(request())).rejects.toMatchObject({
      name: "JudgeError",
      code: "timeout",
      endpoint: "https://judge.test/v1/evaluate",
      model: "jev-test",
    });

    const aborted = makeClient(hangingFetch, { timeoutMs: 1000 });
    const controller = new AbortController();
    const pending = aborted.evaluate(request({ signal: controller.signal }));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("rejects invalid requests without calling the endpoint", async () => {
    const fetch = vi.fn(async () => jsonResponse(answerPayload()));
    const judge = makeClient(fetch as unknown as typeof globalThis.fetch);
    await expect(
      judge.evaluate({
        state: { user: "not-a-string" } as never,
        questions: { bad: { type: "choice", instructions: "pick", criteria: {} } as never },
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      endpoint: "https://judge.test/v1/evaluate",
      model: "jev-test",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
