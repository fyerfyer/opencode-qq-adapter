import { describe, expect, it } from "vitest";
import { ConsolidationScheduler } from "../../packages/memory/src/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("memory consolidation scheduler", () => {
  it("consolidates at the turn threshold and serializes per scope", async () => {
    const calls: string[] = [];
    const releases: Array<() => void> = [];
    const scheduler = new ConsolidationScheduler<{ id: string; scope: string }>({
      everyTurns: 2,
      idleDebounceMs: 0,
      handler: async (input) => {
        calls.push(`${input.scope}:${input.id}:start`);
        await new Promise<void>((resolve) => releases.push(resolve));
        calls.push(`${input.scope}:${input.id}:end`);
        return { changed: true, failed: false, summary: "ok" };
      },
    });
    scheduler.record("a", { id: "1", scope: "a" });
    expect(calls).toEqual([]);
    scheduler.record("a", { id: "2", scope: "a" });
    scheduler.record("b", { id: "3", scope: "b" });
    scheduler.record("b", { id: "4", scope: "b" });
    await Promise.resolve();
    expect(calls).toEqual(["a:2:start", "b:4:start"]);
    for (const release of releases) release();
    await scheduler.idle();
    expect(calls).toContain("a:2:end");
    expect(calls).toContain("b:4:end");
    expect(calls.filter((call) => call.startsWith("a:")).length).toBe(2);
  });

  it("runs idle debounce after the last recorded turn", async () => {
    const seen: string[] = [];
    const scheduler = new ConsolidationScheduler<{ id: string }>({
      everyTurns: 99,
      idleDebounceMs: 20,
      handler: async (input) => {
        seen.push(input.id);
        return { changed: true, failed: false, summary: "ok" };
      },
    });
    scheduler.record("chat", { id: "first" });
    scheduler.record("chat", { id: "second" });
    expect(seen).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await scheduler.idle();
    expect(seen).toEqual(["second"]);
    await scheduler.dispose();
  });

  it("backs off after failure and respects refresh cooldown", async () => {
    let now = 1000;
    let attempts = 0;
    const scheduler = new ConsolidationScheduler<Record<string, never>>({
      everyTurns: 1,
      idleDebounceMs: 0,
      refreshCooldownMs: 100,
      failureRetryMs: 500,
      now: () => now,
      handler: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("boom");
        return { changed: true, failed: false, summary: "ok" };
      },
    });
    scheduler.record("s", {});
    await scheduler.idle();
    expect(attempts).toBe(1);

    // Immediate retry is blocked by backoff and cooldown.
    const blocked = await scheduler.refresh("s", {});
    expect(blocked.failed).toBe(true);
    expect(attempts).toBe(1);

    now += 101;
    const stillBackoff = await scheduler.refresh("s", {});
    expect(stillBackoff.failed).toBe(true);
    expect(attempts).toBe(1);

    now += 500;
    const retried = await scheduler.refresh("s", {});
    expect(retried).toMatchObject({ failed: false, changed: true });
    expect(attempts).toBe(2);

    const cooldown = await scheduler.refresh("s", {});
    expect(cooldown).toEqual({
      cooldown: true,
      changed: false,
      failed: false,
      summary: "cooldown",
    });
  });

  it("cancels in-flight work with an abort signal and ignores stale results", async () => {
    const started = deferred<void>();
    let signalAborted = false;
    let currentAfterCancel: boolean | null = null;
    const scheduler = new ConsolidationScheduler<{ value: string }>({
      everyTurns: 1,
      idleDebounceMs: 0,
      handler: async (_input, context) => {
        started.resolve();
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            signalAborted = true;
            resolve();
          });
        });
        currentAfterCancel = context.isCurrent();
        return { changed: true, failed: false, summary: "should be dropped" };
      },
    });
    scheduler.record("s", { value: "x" });
    await started.promise;
    await scheduler.cancel("s");
    expect(signalAborted).toBe(true);
    expect(currentAfterCancel).toBe(false);
    await scheduler.idle();
  });

  it("recovers after a handler throws synchronously", async () => {
    let calls = 0;
    const scheduler = new ConsolidationScheduler<{ value: string }>({
      everyTurns: 1,
      idleDebounceMs: 0,
      failureRetryMs: 0,
      handler: () => {
        calls += 1;
        if (calls === 1) throw new Error("synchronous failure");
        return Promise.resolve({ changed: true, failed: false, summary: "ok" });
      },
    });
    scheduler.record("sync", { value: "first" });
    await scheduler.idle();
    expect(calls).toBe(1);
    scheduler.record("sync", { value: "second" });
    await scheduler.idle();
    expect(calls).toBe(2);
    const result = await scheduler.refresh("sync", { value: "third" });
    expect(result).toMatchObject({ failed: false, changed: true });
    expect(calls).toBe(3);
  });

  it("aborts in-flight work on dispose", async () => {
    let observed = false;
    const scheduler = new ConsolidationScheduler<{ value: string }>({
      everyTurns: 1,
      idleDebounceMs: 0,
      handler: async (_input, context) => {
        await new Promise<void>((resolve) => {
          if (context.signal.aborted) {
            observed = true;
            resolve();
            return;
          }
          context.signal.addEventListener("abort", () => {
            observed = true;
            resolve();
          });
        });
        return { changed: false, failed: false, summary: "aborted" };
      },
    });
    scheduler.record("s", { value: "x" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await scheduler.dispose();
    expect(observed).toBe(true);
    scheduler.record("s", { value: "ignored" });
    await scheduler.idle();
  });
});
