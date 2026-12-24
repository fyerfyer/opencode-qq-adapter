import type { AuditTrail } from "../../observability/audit.js";
import type { AgentPort } from "../../ports/agent.js";
import type { PluginAgentCompletion, PluginAgentResult } from "../sdk.js";
import { describeError, isRecord, requireCapability, withTimeout } from "./convert.js";
import type { PluginInstance } from "./types.js";

const UTILITY_TIMEOUT_MS = 90_000;
const UTILITY_MIN_TIMEOUT_MS = 5_000;
const UTILITY_MAX_TIMEOUT_MS = 300_000;
const UTILITY_MAX_PENDING = 3;
const UTILITY_PROMPT_MAX_CHARS = 50_000;
const DISPOSE_TIMEOUT_MS = 5_000;

interface NormalizedUtilityInput {
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  label: string;
  chatKey: string | null;
  actorQq: number | null;
}

export interface UtilityRunnerOptions {
  agent?: AgentPort;
  audit: AuditTrail;
  now: () => number;
}

/**
 * Runs stateless utility generations for plugins.
 *
 * Work is serialized per plugin, bounded by a small pending queue and aborted
 * when the plugin is disposed or reloaded. No OpenCode session is created.
 */
export class UtilityRunner {
  readonly #agent: AgentPort | undefined;
  readonly #audit: AuditTrail;
  readonly #now: () => number;
  readonly #chains = new Map<string, Promise<unknown>>();
  readonly #abort = new Map<string, AbortController>();
  readonly #pending = new Map<string, number>();

  constructor(options: UtilityRunnerOptions) {
    this.#agent = options.agent;
    this.#audit = options.audit;
    this.#now = options.now;
  }

  /** Install a fresh abort controller before a plugin's setup runs. */
  reset(instanceId: string): void {
    this.#abort.set(instanceId, new AbortController());
  }

  async complete(
    instance: PluginInstance,
    input: PluginAgentCompletion,
  ): Promise<PluginAgentResult> {
    requireCapability(instance, "agent");
    if (this.#agent === undefined) {
      throw new Error("utility agent is not available in this bridge");
    }
    const request = normalizeUtilityInput(input);
    const pending = (this.#pending.get(instance.id) ?? 0) + 1;
    if (pending > UTILITY_MAX_PENDING) {
      throw new Error(
        `plugin ${instance.id} already has ${UTILITY_MAX_PENDING} utility runs pending`,
      );
    }
    this.#pending.set(instance.id, pending);

    const previous = this.#chains.get(instance.id) ?? Promise.resolve();
    const task = previous.then(
      () => this.#run(instance, request),
      () => this.#run(instance, request),
    );
    let tail: Promise<void>;
    tail = task.then(
      () => {
        this.#finishPending(instance.id, tail);
      },
      () => {
        this.#finishPending(instance.id, tail);
      },
    );
    this.#chains.set(instance.id, tail);
    return task;
  }

  /** Abort in-flight runs and wait briefly for the plugin's queue to drain. */
  async dispose(instanceId: string): Promise<void> {
    this.#abort.get(instanceId)?.abort();
    const chain = this.#chains.get(instanceId);
    if (chain !== undefined) {
      await withTimeout(
        chain,
        DISPOSE_TIMEOUT_MS,
        `utility runs of ${instanceId} during dispose`,
      ).catch(() => undefined);
    }
    this.#chains.delete(instanceId);
    this.#abort.delete(instanceId);
    this.#pending.delete(instanceId);
  }

  async #run(
    instance: PluginInstance,
    request: NormalizedUtilityInput,
  ): Promise<PluginAgentResult> {
    const agent = this.#agent;
    if (agent === undefined) throw new Error("utility agent is not available in this bridge");
    const startedAt = this.#now();
    const controller = new AbortController();
    const instanceSignal = this.#abort.get(instance.id)?.signal;
    const externalSignal = request.signal;
    const abortFromInstance = (): void => controller.abort();
    const abortFromExternal = (): void => controller.abort();
    if (instanceSignal?.aborted === true) {
      controller.abort();
    } else {
      instanceSignal?.addEventListener("abort", abortFromInstance, { once: true });
    }
    if (externalSignal?.aborted === true) {
      controller.abort();
    } else {
      externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.timeoutMs);
    timer.unref?.();

    let errorMessage: string | null = null;
    try {
      const result = await withTimeout(
        agent.generateText({ prompt: request.prompt, signal: controller.signal }),
        request.timeoutMs + 1_000,
        "utility agent completion",
        controller.signal,
      );
      const text = result.text.trim();
      if (text.length === 0) {
        throw new Error("utility agent returned no text");
      }
      return { text, usage: null };
    } catch (error) {
      errorMessage = describeError(error);
      if (timedOut) {
        throw new Error(`utility agent timed out after ${request.timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      instanceSignal?.removeEventListener("abort", abortFromInstance);
      externalSignal?.removeEventListener("abort", abortFromExternal);
      this.#audit.record({
        ts: this.#now(),
        actorQq: request.actorQq,
        chatKey: request.chatKey,
        projectId: null,
        action: "plugin.agent",
        detail: {
          pluginId: instance.id,
          label: request.label,
          ok: errorMessage === null,
          ...(errorMessage !== null ? { error: errorMessage } : {}),
          durationMs: Math.max(0, this.#now() - startedAt),
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
        },
      });
    }
  }

  #finishPending(pluginId: string, tail: Promise<void>): void {
    const pending = Math.max(0, (this.#pending.get(pluginId) ?? 1) - 1);
    if (pending === 0) this.#pending.delete(pluginId);
    else this.#pending.set(pluginId, pending);
    if (this.#chains.get(pluginId) === tail) {
      this.#chains.delete(pluginId);
    }
  }
}

function normalizeUtilityInput(input: PluginAgentCompletion): NormalizedUtilityInput {
  if (!isRecord(input)) throw new Error("utility input must be an object");
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (prompt.length === 0) throw new Error("utility prompt must not be empty");
  if (prompt.length > UTILITY_PROMPT_MAX_CHARS) {
    throw new Error(`utility prompt exceeds ${UTILITY_PROMPT_MAX_CHARS} characters`);
  }
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
      ? Math.min(
          UTILITY_MAX_TIMEOUT_MS,
          Math.max(UTILITY_MIN_TIMEOUT_MS, Math.floor(input.timeoutMs)),
        )
      : UTILITY_TIMEOUT_MS;
  const label =
    (typeof input.label === "string" ? input.label : "utility")
      .replace(/[^\w.-]+/g, "-")
      .slice(0, 48) || "utility";
  const chatKey =
    typeof input.chatKey === "string" && input.chatKey.trim().length > 0
      ? input.chatKey.trim().slice(0, 160)
      : null;
  const actorQq =
    typeof input.actorQq === "number" && Number.isSafeInteger(input.actorQq) && input.actorQq > 0
      ? input.actorQq
      : null;
  if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
    throw new Error("utility signal must be an AbortSignal");
  }
  return {
    prompt,
    timeoutMs,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    label,
    chatKey,
    actorQq,
  };
}
