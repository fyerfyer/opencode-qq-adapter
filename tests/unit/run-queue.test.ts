import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteRunQueue } from "../../src/conversation/run-queue.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { makeIncomingMessage } from "../helpers/fakes.js";

describe("SqliteRunQueue", () => {
  it("claims FIFO while keeping one active run per chat", async () => {
    const store = new SqliteStore(":memory:");
    const queue = new SqliteRunQueue(store);
    const a1 = await queue.enqueue({
      chatKey: "private:1",
      projectId: "demo",
      actorQq: 1,
      message: makeIncomingMessage({ id: "a1", text: "a1" }),
      rawText: "a1",
      profile: null,
    });
    const a2 = await queue.enqueue({
      chatKey: "private:1",
      projectId: "demo",
      actorQq: 1,
      message: makeIncomingMessage({ id: "a2", text: "a2" }),
      rawText: "a2",
      profile: null,
    });
    const b1 = await queue.enqueue({
      chatKey: "private:2",
      projectId: "demo",
      actorQq: 2,
      message: makeIncomingMessage({ id: "b1", text: "b1", userId: 2 }),
      rawText: "b1",
      profile: null,
    });

    const first = await queue.claimNext();
    expect(first?.record).toMatchObject({ id: a1, status: "running" });
    expect(first?.message.text).toBe("a1");
    expect(store.runs.get(a1)?.status).toBe("running");

    const second = await queue.claimNext();
    expect(second?.record.id).toBe(b1);
    // a2 must wait for a1 to finish even though it was enqueued earlier.
    expect(await queue.claimNext()).toBeNull();

    await queue.complete(a1, { usageJson: '{"cost":1}' });
    expect(store.runs.get(a1)).toMatchObject({ status: "completed", usageJson: '{"cost":1}' });
    const third = await queue.claimNext();
    expect(third?.record.id).toBe(a2);
    await queue.fail(b1, "boom");
    expect(store.runs.get(b1)).toMatchObject({ status: "failed", error: "boom" });
    await queue.interrupt(a2, "stop_command");
    expect(store.runs.get(a2)).toMatchObject({
      status: "interrupted",
      stopReason: "stop_command",
    });
    store.close();
  });

  it("cancels only queued runs for the target chat", async () => {
    const store = new SqliteStore(":memory:");
    const queue = new SqliteRunQueue(store);
    const active = await queue.enqueue({
      chatKey: "private:1",
      projectId: "demo",
      actorQq: 1,
      message: makeIncomingMessage({ id: "1" }),
      rawText: "active",
      profile: null,
    });
    const pending = await queue.enqueue({
      chatKey: "private:1",
      projectId: "demo",
      actorQq: 1,
      message: makeIncomingMessage({ id: "2" }),
      rawText: "pending",
      profile: null,
    });
    const other = await queue.enqueue({
      chatKey: "private:2",
      projectId: "demo",
      actorQq: 2,
      message: makeIncomingMessage({ id: "3", userId: 2 }),
      rawText: "other",
      profile: null,
    });
    await queue.claimNext();
    expect(await queue.cancelPending("private:1")).toBe(1);
    expect(store.runs.get(active)?.status).toBe("running");
    expect(store.runs.get(pending)).toMatchObject({
      status: "cancelled",
      stopReason: "stop_command",
    });
    expect(store.runs.get(other)?.status).toBe("queued");
    store.close();
  });

  it("persists payload and queue order across store reopen", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-queue-"));
    const path = join(root, "queue.db");
    const store = new SqliteStore(path);
    const queue = new SqliteRunQueue(store);
    const id = await queue.enqueue({
      chatKey: "group:9:1",
      projectId: "demo",
      actorQq: 1,
      message: makeIncomingMessage({
        id: "m1",
        chat: { type: "group", userId: 1, groupId: 9, chatKey: "group:9:1" },
        text: "prepared prompt",
        quote: {
          id: "q",
          userId: 2,
          senderName: "Q",
          receivedAt: 1,
          text: "quoted",
          images: [],
          unsupported: [],
          available: true,
        },
      }),
      rawText: "raw prompt",
      profile: { directory: "/tmp/profile" },
    });
    store.close();

    const reopened = new SqliteStore(path);
    const reopenedQueue = new SqliteRunQueue(reopened);
    const claimed = await reopenedQueue.claimNext();
    expect(claimed?.record.id).toBe(id);
    expect(claimed?.message.text).toBe("prepared prompt");
    expect(claimed?.message.quote?.text).toBe("quoted");
    expect(claimed?.rawText).toBe("raw prompt");
    expect(claimed?.profile).toEqual({ directory: "/tmp/profile" });
    expect(reopened.runs.get(id)?.status).toBe("running");
    reopened.close();
  });
});
