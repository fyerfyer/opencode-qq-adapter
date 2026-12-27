import type { RunStatus } from "../domain/conversation.js";
import type { StorePort } from "../ports/store.js";
import type { RunHooks, RunMetadata } from "./run-hooks.js";
import type { RunQueue } from "./run-queue.js";
import type { ActiveRun, RunUsage } from "./types.js";

/** Persist run lifecycle changes and fan them out to manager hooks. */
export class RunRecorder {
  readonly #store: StorePort;
  readonly #queue: RunQueue;
  readonly #hooks: RunHooks;

  constructor(options: { store: StorePort; queue: RunQueue; hooks: RunHooks }) {
    this.#store = options.store;
    this.#queue = options.queue;
    this.#hooks = options.hooks;
  }

  started(active: ActiveRun): void {
    active.record.status = "running";
    this.#store.runs.setStatus(active.record.id, "running");
    this.#hooks.onStarted?.(active);
  }

  setSession(active: ActiveRun, sessionId: string): void {
    active.record.sessionId = sessionId;
    this.#store.runs.setSession(active.record.id, sessionId);
  }

  setPromptReceipt(active: ActiveRun, receipt: { messageId: string; created: number }): void {
    active.record.promptReceipt = { ...receipt };
    this.#store.runs.setPromptReceipt(active.record.id, receipt);
  }

  async completed(active: ActiveRun, usage: RunUsage | null, metadata: RunMetadata): Promise<void> {
    active.record.status = "completed";
    active.record.finishedAt = Date.now();
    await this.#finish(active.record.id, "completed", {
      usageJson: usage ? JSON.stringify(usage) : undefined,
    });
    this.#hooks.onFinished?.(active, "completed", usage, null, metadata);
  }

  async interrupted(active: ActiveRun, metadata: RunMetadata, reason = "user"): Promise<void> {
    active.record.status = "interrupted";
    active.record.stopReason = reason;
    active.record.finishedAt = Date.now();
    await this.#finish(active.record.id, "interrupted", { stopReason: reason });
    this.#hooks.onFinished?.(active, "interrupted", active.usage, null, metadata);
  }

  async failed(active: ActiveRun, error: string, metadata: RunMetadata): Promise<void> {
    active.record.status = "failed";
    active.record.error = error;
    active.record.finishedAt = Date.now();
    await this.#finish(active.record.id, "failed", { error });
    this.#hooks.onFinished?.(active, "failed", active.usage, error, metadata);
    this.#hooks.onRunFailed?.(active, error);
  }

  async #finish(
    runId: string,
    status: RunStatus,
    extras: { stopReason?: string; error?: string; usageJson?: string },
  ): Promise<void> {
    if (status === "completed") {
      await this.#queue.complete(runId, { usageJson: extras.usageJson ?? null });
      return;
    }
    if (status === "failed") {
      await this.#queue.fail(runId, extras.error ?? "run failed");
      return;
    }
    if (status === "interrupted") {
      await this.#queue.interrupt(runId, extras.stopReason ?? "user");
      return;
    }
    this.#store.runs.finish(runId, {
      status,
      finishedAt: Date.now(),
      ...extras,
    });
  }
}
