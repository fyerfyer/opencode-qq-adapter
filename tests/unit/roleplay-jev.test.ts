import { describe, expect, it, vi } from "vitest";
import { JudgeClient } from "../../packages/judge/src/index.js";
import { EmotionJudge, emotionCriteria } from "../../packages/roleplay/src/emotion-judge.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function judgeWith(fetch: typeof globalThis.fetch): EmotionJudge {
  const client = new JudgeClient({
    url: "https://relay.test/v1/evaluate",
    apiKey: "secret",
    model: "jev-1.13",
    timeoutMs: 1000,
    cacheTtlMs: 0,
    fetch,
  });
  return new EmotionJudge(client);
}

describe("roleplay emotion judge", () => {
  it("asks one Choice + one Boolean question and parses typed answers", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse({
        model: "jev-1.14.0",
        answers: {
          emotion: {
            type: "choice",
            choice: "sad",
            confidence: 0.81,
            probabilities: { sad: 0.83, angry: 0.15, none: 0.02 },
          },
          sticker_ok: { type: "boolean", probability: 0.82 },
        },
        usage: { input_tokens: 403, output_tokens: 58, cost: 0.00002 },
      }),
    );
    const judge = judgeWith(fetch as unknown as typeof globalThis.fetch);
    const result = await judge.judge({
      userText: "我今天被老板骂了",
      replyText: "别理那个老板，先坐下吃饭。",
      emotions: ["sad", "angry", "happy"],
    });

    expect(result).toEqual({
      emotion: "sad",
      confidence: 0.81,
      stickerOk: 0.82,
      probabilities: { sad: 0.83, angry: 0.15, none: 0.02 },
      usage: { inputTokens: 403, outputTokens: 58, cost: 0.00002 },
    });
    expect(fetch).toHaveBeenCalledOnce();
    const call = fetch.mock.calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const [url, init] = call;
    expect(url).toBe("https://relay.test/v1/evaluate");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
    const body = JSON.parse(String(init.body)) as {
      model: string;
      state: string;
      questions: Record<string, { type: string; criteria: Record<string, string> }>;
    };
    expect(body.model).toBe("jev-1.13");
    expect(body.state).toContain("用户：我今天被老板骂了");
    expect(body.state).toContain("助手：别理那个老板");
    expect(body.questions.emotion?.type).toBe("choice");
    expect(body.questions.emotion?.criteria).toMatchObject({
      sad: expect.stringContaining("难过"),
      happy: expect.stringContaining("开心"),
      none: expect.any(String),
    });
    expect(body.questions.sticker_ok?.type).toBe("boolean");
  });

  it("returns null for none or an unavailable choice", async () => {
    for (const choice of ["none", "sleepy"]) {
      const fetch = (async () =>
        jsonResponse({
          answers: {
            emotion: { choice, confidence: 0.9 },
            sticker_ok: { type: "boolean", probability: 0.9 },
          },
        })) as unknown as typeof globalThis.fetch;
      const result = await judgeWith(fetch).judge({
        userText: "hello",
        replyText: "hi",
        emotions: ["sad", "happy"],
      });
      expect(result.emotion).toBeNull();
    }
  });

  it("throws a typed error with trace context for HTTP failures", async () => {
    const fetch = (async () =>
      new Response("upstream down", { status: 503 })) as unknown as typeof globalThis.fetch;
    const judge = judgeWith(fetch);
    await expect(
      judge.judge({ userText: "hello", replyText: "hi", emotions: ["happy"] }),
    ).rejects.toMatchObject({
      name: "JudgeError",
      code: "http",
      status: 503,
      endpoint: "https://relay.test/v1/evaluate",
      model: "jev-1.13",
    });
  });

  it("builds criteria only for available emotions", () => {
    const criteria = emotionCriteria(["happy", "tsundere", "custom"]);
    expect(criteria).toMatchObject({
      happy: expect.stringContaining("开心"),
      tsundere: expect.stringContaining("傲娇"),
      custom: "custom",
      none: expect.any(String),
    });
    expect(criteria.sad).toBeUndefined();
  });

  it("appends asset captions to criteria and sends persona context", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse({
        answers: {
          emotion: { choice: "clingy", confidence: 0.9 },
          sticker_ok: { type: "boolean", probability: 0.9 },
        },
      }),
    );
    const judge = judgeWith(fetch as unknown as typeof globalThis.fetch);
    await judge.judge({
      userText: "在干嘛呢",
      replyText: "蹭过来贴贴。",
      emotions: ["clingy", "happy"],
      personaName: "蓝色大肥鱼",
      hintEmotion: "clingy",
      emotionHints: { clingy: "蹭枕头/撒娇、碰鼻子/亲昵" },
    });
    const call = fetch.mock.calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const body = JSON.parse(String(call[1].body)) as {
      state: string;
      questions: { emotion: { criteria: Record<string, string> } };
    };
    expect(body.state).toContain("蓝色大肥鱼");
    expect(body.state).toContain("助手情绪建议：clingy");
    expect(body.questions.emotion.criteria.clingy).toContain("撒娇");
    expect(body.questions.emotion.criteria.clingy).toContain("蹭枕头/撒娇");
    expect(body.questions.emotion.criteria.happy).not.toContain("素材");
  });

  it("drops a suggestion that has no sticker assets", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse({
        answers: {
          emotion: { choice: "happy", confidence: 0.9 },
          sticker_ok: { type: "boolean", probability: 0.9 },
        },
      }),
    );
    const judge = judgeWith(fetch as unknown as typeof globalThis.fetch);
    await judge.judge({
      userText: "hi",
      replyText: "hello",
      emotions: ["happy"],
      hintEmotion: "dance",
    });
    const call = fetch.mock.calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const body = JSON.parse(String(call[1].body)) as { state: string };
    expect(body.state).not.toContain("助手情绪建议");
  });
});
