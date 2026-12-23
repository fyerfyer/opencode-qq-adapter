import { describe, expect, it } from "vitest";
import { KeyedMutex, KeyedMutexAbortedError } from "../../src/conversation/keyed-mutex.js";

describe("KeyedMutex", () => {
  it("serializes acquisitions per key and allows different keys concurrently", async () => {
    const mutex = new KeyedMutex();
    const release = await mutex.acquire("/a");
    expect(mutex.locked("/a")).toBe(true);
    expect(mutex.locked("/b")).toBe(false);

    let second = false;
    const waiting = mutex.acquire("/a").then((releaseSecond) => {
      second = true;
      return releaseSecond;
    });
    const other = await mutex.acquire("/b");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second).toBe(false);
    release();
    const releaseSecond = await waiting;
    expect(second).toBe(true);
    other();
    releaseSecond();
    expect(mutex.locked("/a")).toBe(false);
    expect(mutex.size).toBe(0);
  });

  it("aborts a waiting acquisition without consuming the lock", async () => {
    const mutex = new KeyedMutex();
    const release = await mutex.acquire("/a");
    const controller = new AbortController();
    const waiting = mutex.acquire("/a", controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(KeyedMutexAbortedError);

    let nextReleased: (() => void) | null = null;
    const next = mutex.acquire("/a").then((value) => {
      nextReleased = value;
    });
    release();
    await next;
    expect(nextReleased).not.toBeNull();
    nextReleased?.();
    expect(mutex.locked("/a")).toBe(false);
  });

  it("rejects pre-aborted signals", async () => {
    const mutex = new KeyedMutex();
    const controller = new AbortController();
    controller.abort();
    await expect(mutex.acquire("/a", controller.signal)).rejects.toBeInstanceOf(
      KeyedMutexAbortedError,
    );
  });
});
