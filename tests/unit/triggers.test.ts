import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "../../src/domain/message.js";
import { TriggerMatcher } from "../../src/triggers/matcher.js";
import { makeIncomingMessage, makeTestConfig } from "../helpers/fakes.js";

async function setup(overrides: {
  triggers?: {
    group?: Partial<{
      mention: boolean;
      reply_to_bot: boolean;
      keywords: string[];
      cooldown_ms: number;
      max_per_hour: number | null;
    }>;
    private?: Partial<{
      mention: boolean;
      reply_to_bot: boolean;
      keywords: string[];
      cooldown_ms: number;
      max_per_hour: number | null;
    }>;
  };
  requireMention?: boolean;
  now?: () => number;
}) {
  const projectPath = await mkdtemp(join(tmpdir(), "qq-triggers-"));
  const config = makeTestConfig({ projectPath });
  config.security.require_mention_in_group = overrides.requireMention ?? true;
  if (overrides.triggers !== undefined) {
    const defaults = {
      mention: true,
      reply_to_bot: true,
      keywords: [] as string[],
      cooldown_ms: 0,
      max_per_hour: null as number | null,
    };
    config.triggers = {
      group: { ...defaults, ...overrides.triggers.group },
      private: { ...defaults, ...overrides.triggers.private },
    };
  }
  const matcher = new TriggerMatcher(config, {
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
  });
  return { config, matcher };
}

function groupMessage(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return makeIncomingMessage({
    chat: { type: "group", userId: 20000, groupId: 30001, chatKey: "group:30001:20000" },
    ...overrides,
  });
}

describe("TriggerMatcher", () => {
  it("preserves legacy behavior when triggers is omitted", async () => {
    const { matcher } = await setup({});
    expect(
      matcher.evaluate(groupMessage({ text: "hi", mentionsBot: false }), {
        isBotReply: false,
      }),
    ).toEqual({ triggered: false, reason: "no_match" });
    expect(
      matcher.evaluate(groupMessage({ text: "hi", mentionsBot: true }), { isBotReply: false }),
    ).toEqual({ triggered: true, trigger: { type: "mention" } });
    expect(
      matcher.evaluate(groupMessage({ text: "hi", mentionsBot: false }), { isBotReply: true }),
    ).toEqual({ triggered: true, trigger: { type: "reply" } });
    expect(
      matcher.evaluate(makeIncomingMessage({ text: "private" }), { isBotReply: false }),
    ).toEqual({ triggered: true });
  });

  it("honors legacy require_mention_in_group=false for groups", async () => {
    const { matcher } = await setup({ requireMention: false });
    expect(
      matcher.evaluate(groupMessage({ text: "any group chatter", mentionsBot: false }), {
        isBotReply: false,
      }),
    ).toEqual({ triggered: true });
  });

  it("matches group mentions, bot replies and keywords with a single trigger", async () => {
    const { matcher } = await setup({
      triggers: {
        group: { keywords: ["小助手", "BOT"], cooldown_ms: 0 },
      },
    });
    expect(
      matcher.evaluate(groupMessage({ text: "小助手 BOT 帮我看看", mentionsBot: true }), {
        isBotReply: true,
      }),
    ).toEqual({ triggered: true, trigger: { type: "mention" } });
    expect(
      matcher.evaluate(groupMessage({ text: "小助手帮我看看", mentionsBot: false }), {
        isBotReply: false,
      }),
    ).toEqual({ triggered: true, trigger: { type: "keyword", keyword: "小助手" } });
    expect(
      matcher.evaluate(groupMessage({ text: "hello bot", mentionsBot: false }), {
        isBotReply: false,
      }),
    ).toEqual({ triggered: true, trigger: { type: "keyword", keyword: "BOT" } });
    expect(
      matcher.evaluate(groupMessage({ text: "无关消息", mentionsBot: false }), {
        isBotReply: false,
      }),
    ).toEqual({ triggered: false, reason: "no_match" });
  });

  it("supports disabling mention/reply fields in group config", async () => {
    const { matcher } = await setup({
      triggers: {
        group: { mention: false, reply_to_bot: false, keywords: ["ping"] },
      },
    });
    expect(
      matcher.evaluate(groupMessage({ text: "hi", mentionsBot: true }), { isBotReply: true }),
    ).toEqual({ triggered: false, reason: "no_match" });
    expect(
      matcher.evaluate(groupMessage({ text: "ping", mentionsBot: false }), { isBotReply: false }),
    ).toEqual({ triggered: true, trigger: { type: "keyword", keyword: "ping" } });
  });

  it("private keywords empty responds to everything; non-empty restricts to keyword/reply", async () => {
    const all = await setup({ triggers: { private: { keywords: [] } } });
    expect(
      all.matcher.evaluate(makeIncomingMessage({ text: "anything" }), { isBotReply: false }),
    ).toEqual({ triggered: true });

    const restricted = await setup({ triggers: { private: { keywords: ["查"] } } });
    expect(
      restricted.matcher.evaluate(makeIncomingMessage({ text: "帮我查一下" }), {
        isBotReply: false,
      }),
    ).toEqual({ triggered: true, trigger: { type: "keyword", keyword: "查" } });
    expect(
      restricted.matcher.evaluate(makeIncomingMessage({ text: "普通聊天" }), {
        isBotReply: false,
      }),
    ).toEqual({ triggered: false, reason: "no_match" });
    expect(
      restricted.matcher.evaluate(makeIncomingMessage({ text: "普通聊天" }), { isBotReply: true }),
    ).toEqual({ triggered: true, trigger: { type: "reply" } });
  });

  it("enforces per-scope cooldown and hourly quota", async () => {
    let now = 1_000_000;
    const { matcher } = await setup({
      now: () => now,
      triggers: {
        group: { keywords: ["hi"], cooldown_ms: 1000, max_per_hour: 2 },
      },
    });
    const msg = () => groupMessage({ text: "hi there" });
    expect(matcher.evaluate(msg(), { isBotReply: false }).triggered).toBe(true);
    now += 500;
    expect(matcher.evaluate(msg(), { isBotReply: false })).toEqual({
      triggered: false,
      reason: "cooldown",
    });
    now += 600;
    expect(matcher.evaluate(msg(), { isBotReply: false }).triggered).toBe(true);
    now += 1200;
    expect(matcher.evaluate(msg(), { isBotReply: false })).toEqual({
      triggered: false,
      reason: "hourly_limit",
    });
    now += 60 * 60 * 1000;
    expect(matcher.evaluate(msg(), { isBotReply: false }).triggered).toBe(true);
  });

  it("tracks scopes independently for groups and users", async () => {
    let now = 1_000_000;
    const { matcher } = await setup({
      now: () => now,
      triggers: { group: { keywords: ["hi"], max_per_hour: 1 } },
    });
    expect(matcher.evaluate(groupMessage({ text: "hi" }), { isBotReply: false }).triggered).toBe(
      true,
    );
    expect(
      matcher.evaluate(
        groupMessage({
          chat: { type: "group", userId: 20000, groupId: 30002, chatKey: "group:30002:20000" },
          text: "hi",
        }),
        { isBotReply: false },
      ).triggered,
    ).toBe(true);
    now += 1000;
    expect(matcher.evaluate(groupMessage({ text: "hi" }), { isBotReply: false })).toEqual({
      triggered: false,
      reason: "hourly_limit",
    });
  });
});
