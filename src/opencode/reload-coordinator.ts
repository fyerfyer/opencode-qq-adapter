import type { Logger } from "pino";
import type { ConversationManager } from "../conversation/manager.js";
import type { AuditEntry } from "../domain/audit.js";
import type { AuditTrail } from "../observability/audit.js";
import type { AgentPort } from "../ports/agent.js";
import { OpenCodeReloadBusyError } from "./errors.js";

export { OpenCodeReloadBusyError } from "./errors.js";

export interface OpenCodeReloadResult {
  ok: boolean;
  /** True when the reload was queued because runs were active. */
  deferred?: boolean;
  warnings?: string[];
  error?: string;
  activeRuns?: number;
  queuedRuns?: number;
  /** Number of live sessions switched to the new agent default model. */
  appliedSessions?: number;
  failedSessions?: number;
}

export interface OpenCodeReloadCoordinatorOptions {
  conversations: ConversationManager;
  agent: AgentPort;
  audit: AuditTrail;
  logger: Logger;
}

/**
 * Coordinates OpenCode config reloads with the conversation maintenance gate,
 * including deferred reloads after active runs drain and agent file writes.
 */
export class OpenCodeReloadCoordinator {
  readonly #conversations: ConversationManager;
  readonly #agent: AgentPort;
  readonly #audit: AuditTrail;
  readonly #logger: Logger;
  readonly #disposeIdle: () => void;
  #pendingOpenCodeReload = false;
  #openCodeReloading = false;

  constructor(options: OpenCodeReloadCoordinatorOptions) {
    this.#conversations = options.conversations;
    this.#agent = options.agent;
    this.#audit = options.audit;
    this.#logger = options.logger;
    this.#disposeIdle = this.#conversations.onIdle(() => {
      void this.#flushDeferredOpenCodeReload();
    });
  }

  dispose(): void {
    this.#disposeIdle();
  }

  async reloadOpenCode(): Promise<OpenCodeReloadResult> {
    return this.#reloadOpenCode("manual");
  }

  async #reloadOpenCode(reason: string): Promise<OpenCodeReloadResult> {
    if (this.#openCodeReloading) {
      return {
        ok: false,
        error: "OpenCode 配置正在重载，请稍后重试。",
        activeRuns: this.#conversations.activeRuns(),
        queuedRuns: this.#conversations.queuedRuns(),
      };
    }
    if (this.#pendingOpenCodeReload) {
      return {
        ok: true,
        deferred: true,
        warnings: ["已有一个 OpenCode 重载在等待任务结束后执行。"],
        activeRuns: this.#conversations.activeRuns(),
        queuedRuns: this.#conversations.queuedRuns(),
      };
    }

    const gate = this.#conversations.beginMaintenance();
    if (!gate.ok) {
      this.#pendingOpenCodeReload = true;
      const message = "当前还有任务运行或排队，OpenCode 重载已推迟到所有任务结束后自动执行。";
      this.#logger.info(
        { reason, activeRuns: gate.activeRuns, queuedRuns: gate.queuedRuns },
        "OpenCode reload deferred until idle",
      );
      this.#record({
        action: "admin.opencode.reload_deferred",
        detail: {
          reason,
          activeRuns: gate.activeRuns,
          queuedRuns: gate.queuedRuns,
        },
      });
      return {
        ok: true,
        deferred: true,
        warnings: [message],
        activeRuns: gate.activeRuns,
        queuedRuns: gate.queuedRuns,
      };
    }

    try {
      return await this.applyOpenCodeReload(reason);
    } finally {
      this.#conversations.endMaintenance();
    }
  }

  async applyOpenCodeReload(reason: string): Promise<OpenCodeReloadResult> {
    if (this.#openCodeReloading) {
      return { ok: false, error: "OpenCode 配置正在重载，请稍后重试。" };
    }
    this.#openCodeReloading = true;
    try {
      await this.#agent.reloadConfig();
      this.#pendingOpenCodeReload = false;
      this.#record({ action: "admin.opencode.reloaded", detail: { reason } });
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#record({ action: "admin.opencode.reload_failed", detail: { reason, error: message } });
      return { ok: false, error: message };
    } finally {
      this.#openCodeReloading = false;
    }
  }

  async syncPromptModel(
    name: string,
    previousModel: string | null,
    nextModel: string | null,
    reload: OpenCodeReloadResult,
  ): Promise<OpenCodeReloadResult> {
    if (nextModel === previousModel) return reload;
    if (nextModel === null) {
      return {
        ...reload,
        warnings: [
          ...(reload.warnings ?? []),
          "取消 Agent 默认模型只影响新会话；现有会话需要 !new 或手动切换。",
        ],
        appliedSessions: 0,
        failedSessions: 0,
      };
    }
    const applied = await this.#conversations.applyAgentDefaultModel(
      promptAgentId(name),
      nextModel,
    );
    return {
      ...reload,
      warnings: [...(reload.warnings ?? []), ...applied.warnings],
      appliedSessions: applied.updated,
      failedSessions: applied.failed,
    };
  }

  async withAgentConfigGate<T>(reason: string, work: () => Promise<T>): Promise<T> {
    const gate = this.#conversations.beginMaintenance();
    if (!gate.ok) {
      this.#logger.warn(
        { reason, activeRuns: gate.activeRuns, queuedRuns: gate.queuedRuns },
        "Agent configuration change rejected while runs are active",
      );
      this.#record({
        action: "admin.agent_config.rejected",
        detail: {
          reason,
          activeRuns: gate.activeRuns,
          queuedRuns: gate.queuedRuns,
        },
      });
      throw new OpenCodeReloadBusyError(
        gate.activeRuns > 0 || gate.queuedRuns > 0
          ? `当前有 ${gate.activeRuns} 个任务运行、${gate.queuedRuns} 个任务排队。修改 Agent 配置会触发 OpenCode 热重载并中断正在执行的任务；请等任务结束后再保存。`
          : (gate.reason ?? "OpenCode 正在重载，请稍后重试。"),
      );
    }
    try {
      return await work();
    } finally {
      this.#conversations.endMaintenance();
    }
  }

  async #flushDeferredOpenCodeReload(): Promise<void> {
    if (!this.#pendingOpenCodeReload || this.#openCodeReloading) return;
    this.#pendingOpenCodeReload = false;
    const result = await this.#reloadOpenCode("deferred");
    if (result.deferred) {
      this.#pendingOpenCodeReload = true;
      return;
    }
    if (result.ok) {
      this.#logger.info("Deferred OpenCode reload applied after runs became idle");
    } else {
      this.#logger.warn({ error: result.error }, "Deferred OpenCode reload failed");
    }
  }

  #record(entry: Omit<AuditEntry, "ts" | "actorQq" | "chatKey" | "projectId">): void {
    this.#audit.record({
      ts: Date.now(),
      actorQq: null,
      chatKey: null,
      projectId: null,
      ...entry,
    });
  }
}

function promptAgentId(name: string): string {
  return name.endsWith(".md") ? name.slice(0, -3) : name;
}
