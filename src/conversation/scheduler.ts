import type { Logger } from "pino";
import type { AgentEvent } from "../ports/agent.js";
import { applyAgentEvent } from "./events.js";
import type { QueuedRun, RunQueue } from "./run-queue.js";
import { type ActiveRun, RunStoppedError } from "./types.js";

/**
 * Claims persisted runs from RunQueue and enforces per-chat FIFO plus the
 * global active-run concurrency limit. Active runs live in memory only.
 */
export class RunScheduler {
  readonly #queue: RunQueue;
  readonly #execute: (chatKey: string, active: ActiveRun) => Promise<void>;
  readonly #maxConcurrent: () => number;
  readonly #logger: Logger;
  readonly #onIdle: (() => void) | undefined;
  readonly #hasQueued: () => boolean;
  readonly #activeByChat = new Map<string, ActiveRun>();
  readonly #activeByRun = new Map<string, ActiveRun>();
  readonly #activeBySession = new Map<string, ActiveRun>();
  readonly #inflight = new Set<Promise<void>>();
  #pumping = false;
  #wakeRequested = false;
  #closed = false;

  constructor(options: {
    queue: RunQueue;
    maxConcurrent: number | (() => number);
    execute: (chatKey: string, active: ActiveRun) => Promise<void>;
    logger: Logger;
    hasQueued: () => boolean;
    onIdle?: () => void;
  }) {
    this.#queue = options.queue;
    this.#maxConcurrent = () =>
      Math.max(
        1,
        typeof options.maxConcurrent === "function"
          ? options.maxConcurrent()
          : options.maxConcurrent,
      );
    this.#execute = options.execute;
    this.#logger = options.logger;
    this.#hasQueued = options.hasQueued;
    this.#onIdle = options.onIdle;
  }

  wake(): void {
    if (this.#closed) return;
    if (this.#pumping) {
      this.#wakeRequested = true;
      return;
    }
    void this.#pump();
  }

  /** Track a run already executing in OpenCode after restart reconciliation. */
  adopt(
    chatKey: string,
    active: ActiveRun,
    execute: (chatKey: string, active: ActiveRun) => Promise<void> = this.#execute,
  ): void {
    if (this.#closed) return;
    if (this.#activeByChat.has(chatKey)) {
      this.#logger.warn({ chatKey, runId: active.record.id }, "Chat already has an active run");
      return;
    }
    this.#start(chatKey, active, execute);
  }

  active(chatKey: string): ActiveRun | null {
    return this.#activeByChat.get(chatKey) ?? null;
  }

  activeRuns(): ActiveRun[] {
    return [...this.#activeByRun.values()];
  }

  activeCount(): number {
    return this.#activeByRun.size;
  }

  stopActive(chatKey: string): ActiveRun | null {
    const active = this.active(chatKey);
    if (active === null) return null;
    active.stopRequested = true;
    active.abort.abort(new RunStoppedError());
    return active;
  }

  abortAll(): ActiveRun[] {
    const active = this.activeRuns();
    for (const run of active) {
      run.stopRequested = true;
      run.abort.abort(new RunStoppedError());
    }
    return active;
  }

  bindSession(sessionId: string, active: ActiveRun): void {
    this.#activeBySession.set(sessionId, active);
  }

  unbindSession(sessionId: string): void {
    this.#activeBySession.delete(sessionId);
  }

  applyAgentEvent(event: AgentEvent): void {
    if (event.sessionId === null) return;
    const active = this.#activeBySession.get(event.sessionId);
    if (active === undefined) return;
    applyAgentEvent(active, event);
  }

  async waitForIdle(timeoutMs = 5000): Promise<void> {
    const inflight = [...this.#inflight];
    if (inflight.length === 0) return;
    await Promise.race([
      Promise.allSettled(inflight),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  close(): void {
    this.#closed = true;
    this.#activeByChat.clear();
    this.#activeByRun.clear();
    this.#activeBySession.clear();
  }

  async #pump(): Promise<void> {
    this.#pumping = true;
    try {
      do {
        this.#wakeRequested = false;
        while (!this.#closed && this.#activeByRun.size < this.#maxConcurrent()) {
          const next = await this.#queue.claimNext();
          if (next === null) break;
          if (this.#closed) {
            await this.#queue.interrupt(next.record.id, "bridge_shutdown");
            break;
          }
          if (this.#activeByChat.has(next.record.chatKey)) {
            await this.#queue.interrupt(next.record.id, "chat_already_active");
            continue;
          }
          this.#start(next.record.chatKey, createActiveRun(next));
        }
      } while (this.#wakeRequested && !this.#closed);
    } catch (error) {
      this.#logger.error({ err: error }, "Run queue pump failed");
    } finally {
      this.#pumping = false;
    }
    if (this.#wakeRequested && !this.#closed) {
      this.#wakeRequested = false;
      this.wake();
    }
  }

  #start(
    chatKey: string,
    active: ActiveRun,
    execute: (chatKey: string, active: ActiveRun) => Promise<void> = this.#execute,
  ): void {
    this.#activeByChat.set(chatKey, active);
    this.#activeByRun.set(active.record.id, active);
    const promise = execute(chatKey, active)
      .catch((error) => {
        this.#logger.error({ err: error, runId: active.record.id }, "Unhandled run failure");
      })
      .finally(() => {
        this.#activeByChat.delete(chatKey);
        this.#activeByRun.delete(active.record.id);
        this.#inflight.delete(promise);
        this.wake();
        this.#emitIdleIfIdle();
      });
    this.#inflight.add(promise);
  }

  #emitIdleIfIdle(): void {
    if (this.#activeByRun.size > 0 || this.#hasQueued()) return;
    try {
      this.#onIdle?.();
    } catch (error) {
      this.#logger.error({ err: error }, "Run queue idle callback failed");
    }
  }
}

function createActiveRun(queued: QueuedRun): ActiveRun {
  return {
    record: { ...queued.record, status: "running" },
    message: queued.message,
    rawText: queued.rawText,
    profile: queued.profile,
    abort: new AbortController(),
    stopRequested: false,
    interrupted: false,
    agentError: null,
    agentName: null,
    modelRef: null,
    partialText: "",
    usage: null,
    directory: null,
    replyText: null,
  };
}
