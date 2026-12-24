import { describe, expect, it } from "vitest";
import { buildLogger } from "../../src/observability/logger.js";
import { OutboundQueue } from "../../src/qq/outbound-queue.js";
import { makeTestConfig } from "../helpers/fakes.js";

function makeQueue(
  options: {
    maxAttempts?: number;
    retryDelayMs?: number;
    onFailure?: (failure: { chatKey: string; attempts: number; error: unknown }) => void;
  } = {},
) {
  const config = makeTestConfig({ projectPath: "/tmp/qq-outbound" });
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  return new OutboundQueue({
    logger,
    maxAttempts: options.maxAttempts ?? 3,
    retryDelayMs: options.retryDelayMs ?? 0,
    sleep: async () => undefined,
    ...(options.onFailure !== undefined ? { onFailure: options.onFailure } : {}),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("OutboundQueue", () => {
  it("delivers tasks for the same chat strictly in order", async () => {
    const queue = makeQueue();
    const order: string[] = [];
    const first = deferred<void>();
    const sent = [
      queue.enqueue("private:1", async () => {
        await first.promise;
        order.push("first");
        return 1;
      }),
      queue.enqueue("private:1", async () => {
        order.push("second");
        return 2;
      }),
    ];
    first.resolve();
    expect(await Promise.all(sent)).toEqual([1, 2]);
    expect(order).toEqual(["first", "second"]);
  });

  it("runs different chats concurrently", async () => {
    const queue = makeQueue();
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    let started = 0;
    const a = queue.enqueue("private:a", async () => {
      started += 1;
      await gateA.promise;
      return "a";
    });
    const b = queue.enqueue("private:b", async () => {
      started += 1;
      await gateB.promise;
      return "b";
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(2);
    gateA.resolve();
    gateB.resolve();
    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
  });

  it("retries failures up to maxAttempts and resolves on success", async () => {
    const queue = makeQueue({ maxAttempts: 3 });
    let attempts = 0;
    const result = await queue.enqueue("chat", async () => {
      attempts += 1;
      if (attempts < 3) throw new Error(`fail-${attempts}`);
      return "ok";
    });
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
  });

  it("reports permanent failure, rejects caller and keeps processing later tasks", async () => {
    const failures: Array<{ chatKey: string; attempts: number }> = [];
    const queue = makeQueue({
      maxAttempts: 2,
      onFailure: (failure) =>
        failures.push({ chatKey: failure.chatKey, attempts: failure.attempts }),
    });
    let attempts = 0;
    const failing = queue.enqueue("chat", async () => {
      attempts += 1;
      throw new Error("permanent");
    });
    const next = queue.enqueue("chat", async () => "after");
    await expect(failing).rejects.toThrow("permanent");
    expect(await next).toBe("after");
    expect(attempts).toBe(2);
    expect(failures).toEqual([{ chatKey: "chat", attempts: 2 }]);
  });

  it("closes to new tasks and drains pending work", async () => {
    const queue = makeQueue();
    const gate = deferred<void>();
    const pending = queue.enqueue("chat", async () => {
      await gate.promise;
      return "done";
    });
    const closing = queue.close();
    await expect(queue.enqueue("chat", async () => "late")).rejects.toThrow("closed");
    gate.resolve();
    await closing;
    expect(queue.pending).toBe(0);
    expect(await pending).toBe("done");
  });
});

describe("MessageSender outbound retries", () => {
  it("retries a failed chunk without resending earlier chunks", async () => {
    const { MessageSender } = await import("../../src/qq/sender.js");
    const { FakeOneBot, makeTestConfig, makeIncomingMessage } = await import("../helpers/fakes.js");
    const config = makeTestConfig({ projectPath: "/tmp/qq-outbound" });
    config.qq.max_message_chars = 200;
    config.qq.strip_markdown = false;
    const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
    const onebot = new FakeOneBot();
    let calls = 0;
    const originalSendPrivate = onebot.sendPrivate.bind(onebot);
    onebot.sendPrivate = async (userId, segments) => {
      calls += 1;
      if (calls === 2) throw new Error("transient");
      return originalSendPrivate(userId, segments);
    };
    const sender = new MessageSender(onebot, config.qq, logger, { retryDelayMs: 0 });
    const text = `${"a".repeat(190)}\n\n${"b".repeat(190)}`;
    await sender.reply(makeIncomingMessage().chat, "100", text);
    expect(onebot.sent).toHaveLength(2);
    expect(onebot.texts().filter((chunk) => chunk.includes("aaa"))).toHaveLength(1);
    expect(onebot.texts().filter((chunk) => chunk.includes("bbb"))).toHaveLength(1);
    await sender.stop();
  });
});
