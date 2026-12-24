import type { Logger } from "pino";
import { ulid } from "ulid";
import type { AppConfig } from "../config/schema.js";
import type { ConversationRecord, RunRecord } from "../domain/conversation.js";
import type { IncomingMessage } from "../domain/message.js";
import type { AuditTrail } from "../observability/audit.js";
import type { PluginHost } from "../plugins/host.js";
import type { PluginConversationProfile } from "../plugins/sdk.js";
import type { QuotaService } from "../policy/quota.js";
import type { AgentDiffFile, AgentPort, AgentSession } from "../ports/agent.js";
import type { StorePort } from "../ports/store.js";
import type { MessageSender } from "../qq/sender.js";
import { RunExecutor } from "./executor.js";
import { KeyedMutex } from "./keyed-mutex.js";
import { ConversationMaintenance } from "./maintenance.js";
import { ConversationPreferences } from "./preferences.js";
import { formatQuotePromptWithinBudget, formatTriggerPrompt } from "./prompt-context.js";
import { RunRecovery } from "./recovery.js";
import { SqliteRunQueue } from "./run-queue.js";
import { RunScheduler } from "./scheduler.js";
import { SessionCleanup } from "./session-cleanup.js";
import type { ActiveRun, ConversationStatus, MaintenanceGate, SubmitResult } from "./types.js";

export type { ConversationStatus, SubmitResult } from "./types.js";
export { RunStoppedError } from "./types.js";

/** Public conversation facade: submission, queue control, sessions and status. */
export class ConversationManager {
  readonly #config: AppConfig;
  readonly #store: StorePort;
  readonly #agent: AgentPort;
  readonly #sender: MessageSender;
  readonly #logger: Logger;
  readonly #queue: SqliteRunQueue;
  readonly #scheduler: RunScheduler;
  readonly #executor: RunExecutor;
  readonly #recovery: RunRecovery;
  readonly #cleanup: SessionCleanup;
  readonly #unsubscribe: () => void;
  readonly #quota: QuotaService | undefined;
  readonly #audit: AuditTrail | undefined;
  readonly #plugins: PluginHost | undefined;
  readonly #maintenance: ConversationMaintenance;
  readonly #preferences: ConversationPreferences;
  #recoveredRuns = 0;
  #started = false;

  constructor(
    config: AppConfig,
    store: StorePort,
    agent: AgentPort,
    sender: MessageSender,
    logger: Logger,
    options: {
      quota?: QuotaService;
      audit?: AuditTrail;
      plugins?: PluginHost;
      onRunFailed?: (active: ActiveRun, error: string) => void;
    } = {},
  ) {
    this.#config = config;
    this.#store = store;
    this.#agent = agent;
    this.#sender = sender;
    this.#logger = logger;
    this.#quota = options.quota;
    this.#audit = options.audit;
    this.#plugins = options.plugins;
    this.#queue = new SqliteRunQueue(store);
    const directoryMutex = new KeyedMutex();
    this.#maintenance = new ConversationMaintenance({
      counts: () => ({
        activeRuns: this.#scheduler.activeCount(),
        queuedRuns: this.#store.runs.listByStatus("queued").length,
      }),
      logger,
    });
    this.#scheduler = new RunScheduler({
      queue: this.#queue,
      maxConcurrent: () => config.opencode.max_concurrent_runs,
      logger,
      hasQueued: () => this.#store.runs.listByStatus("queued").length > 0,
      execute: (chatKey, active) => this.#executor.execute(chatKey, active),
      onIdle: () => this.#maintenance.emitIdle(),
    });
    this.#preferences = new ConversationPreferences({
      config,
      store,
      agent,
      logger,
      maintenance: this.#maintenance,
      scheduler: this.#scheduler,
    });
    this.#executor = new RunExecutor(
      config,
      store,
      agent,
      sender,
      logger,
      {
        bindSession: (sessionId, active) => this.#scheduler.bindSession(sessionId, active),
        unbindSession: (sessionId) => this.#scheduler.unbindSession(sessionId),
        formatReply: async (active, text) =>
          (await this.#plugins?.formatReply(active, text)) ?? null,
        onStarted: (active) => {
          this.#audit?.record({
            ts: Date.now(),
            actorQq: active.record.actorQq,
            chatKey: active.record.chatKey,
            projectId: active.record.projectId,
            action: "run.started",
            detail: { runId: active.record.id, sessionId: active.record.sessionId },
          });
        },
        onSession: (active, session) => {
          this.#audit?.record({
            ts: Date.now(),
            actorQq: active.record.actorQq,
            chatKey: active.record.chatKey,
            projectId: active.record.projectId,
            action: "run.session",
            detail: {
              runId: active.record.id,
              sessionId: session.id,
              agent: session.agent,
              model: session.model,
            },
          });
        },
        onRunFailed: (active, error) => options.onRunFailed?.(active, error),
        onFinished: (active, status, usage, error, metadata) => {
          if (usage !== null && active.record.actorQq !== null) {
            this.#quota?.recordRunUsage(active.record.actorQq, active.record.projectId, {
              inputTokens: usage.tokens.input,
              outputTokens: usage.tokens.output,
              costUsd: usage.cost,
            });
          }
          void this.#plugins?.afterRun(active, status, usage, error).catch((hookError) => {
            this.#logger.warn(
              { err: hookError, runId: active.record.id },
              "Plugin afterRun failed",
            );
          });
          this.#audit?.record({
            ts: Date.now(),
            actorQq: active.record.actorQq,
            chatKey: active.record.chatKey,
            projectId: active.record.projectId,
            action: "run.finished",
            detail: {
              runId: active.record.id,
              status,
              agent: metadata?.agent ?? null,
              model: metadata?.model ?? null,
              sessionId: active.record.sessionId,
              costUsd: usage?.cost ?? 0,
              inputTokens: usage?.tokens.input ?? 0,
              outputTokens: usage?.tokens.output ?? 0,
              reasoningTokens: usage?.tokens.reasoning ?? 0,
              cacheReadTokens: usage?.tokens.cacheRead ?? 0,
              cacheWriteTokens: usage?.tokens.cacheWrite ?? 0,
              durationMs: Date.now() - active.record.startedAt,
            },
          });
        },
      },
      { queue: this.#queue, directoryMutex },
    );
    this.#recovery = new RunRecovery({
      store,
      agent,
      sender,
      queue: this.#queue,
      scheduler: this.#scheduler,
      executor: this.#executor,
      logger,
      ...(this.#audit !== undefined ? { audit: this.#audit } : {}),
    });
    this.#cleanup = new SessionCleanup({
      config,
      store,
      agent,
      logger,
      ...(this.#audit !== undefined ? { audit: this.#audit } : {}),
    });
    this.#unsubscribe = agent.subscribe((event) => this.#scheduler.applyAgentEvent(event));
  }

  getConversation(chatKey: string): ConversationRecord | null {
    return this.#store.conversations.get(chatKey);
  }

  get recoveredRuns(): number {
    return this.#recoveredRuns;
  }

  /** Reconcile persisted work and sweep orphan bridge sessions at startup. */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    const report = await this.#recovery.recover();
    this.#recoveredRuns = report.interrupted;
    await this.cleanupOrphanSessions().catch((error) => {
      this.#logger.warn({ err: error }, "Startup orphan session sweep failed");
    });
    this.#scheduler.wake();
  }

  async submit(inputMessage: IncomingMessage, projectId: string): Promise<SubmitResult> {
    if (this.#maintenance.active) {
      return {
        accepted: false,
        runId: "",
        queued: false,
        reason: "正在重载配置或插件，请稍后重试。",
      };
    }
    return this.#maintenance.trackSubmission(() => this.#submit(inputMessage, projectId));
  }

  async #submit(inputMessage: IncomingMessage, projectId: string): Promise<SubmitResult> {
    const now = Date.now();
    if (inputMessage.text.length > this.#config.security.max_prompt_chars) {
      const rejected: RunRecord = {
        id: ulid(now),
        chatKey: inputMessage.chat.chatKey,
        projectId,
        sessionId: null,
        actorQq: inputMessage.userId,
        status: "rejected",
        startedAt: now,
        finishedAt: now,
        stopReason: "prompt_too_long",
        error: null,
        usageJson: null,
      };
      this.#store.runs.create(rejected);
      this.#audit?.record({
        ts: now,
        actorQq: inputMessage.userId,
        chatKey: inputMessage.chat.chatKey,
        projectId,
        action: "run.rejected",
        detail: { runId: rejected.id, reason: "prompt_too_long" },
      });
      await this.#sender.reply(
        inputMessage.chat,
        inputMessage.id,
        `消息过长（${inputMessage.text.length} 字），上限为 ${this.#config.security.max_prompt_chars} 字。`,
      );
      return { accepted: false, runId: rejected.id, queued: false };
    }

    let message = inputMessage;
    let profile: PluginConversationProfile | null = null;
    const quotePrefix = formatQuotePromptWithinBudget(
      inputMessage.quote,
      inputMessage.text.length,
      this.#config.security.max_prompt_chars,
    );
    const triggerPrefix = formatTriggerPrompt(inputMessage.trigger);
    const contextPrefix = [triggerPrefix, quotePrefix]
      .filter((part) => part.length > 0)
      .join("\n\n");
    if (this.#plugins !== undefined) {
      const resolved = await this.#plugins.resolveProfile(inputMessage, projectId);
      profile = resolved.profile;
      const injected = await this.#plugins.beforePrompt(
        inputMessage,
        projectId,
        profile,
        contextPrefix,
      );
      if (injected.modified) {
        message = { ...inputMessage, text: injected.text };
        const pluginContext = injected.plugins.length > 0 || injected.truncated;
        this.#logger.debug(
          {
            chatKey: message.chat.chatKey,
            plugins: injected.plugins,
            truncated: injected.truncated,
            injectedChars: injected.injectedChars,
            coreChars: contextPrefix.length,
          },
          pluginContext ? "Plugin prompt context injected" : "Core context injected",
        );
      }
    }
    if (message === inputMessage && contextPrefix.length > 0) {
      message = {
        ...inputMessage,
        text: `${contextPrefix}\n\n${inputMessage.text}`,
      };
    }

    const chatKey = message.chat.chatKey;
    const runId = ulid(now);
    const queuedCount = this.#queuedForChat(chatKey);
    const queued = this.#scheduler.active(chatKey) !== null || queuedCount > 0;
    if (queuedCount >= this.#config.security.max_queued_prompts) {
      this.#store.runs.create({
        id: runId,
        chatKey,
        projectId,
        sessionId: null,
        actorQq: message.userId,
        status: "rejected",
        startedAt: now,
        finishedAt: now,
        stopReason: "queue_full",
        error: null,
        usageJson: null,
      });
      this.#audit?.record({
        ts: now,
        actorQq: message.userId,
        chatKey,
        projectId,
        action: "run.rejected",
        detail: { runId, reason: "queue_full" },
      });
      await this.#sender.reply(
        message.chat,
        message.id,
        `当前任务队列已满（最多 ${this.#config.security.max_queued_prompts} 条）。请等待完成或发送 !stop 清空队列。`,
      );
      return { accepted: false, runId, queued: false };
    }

    await this.#queue.enqueue({
      id: runId,
      chatKey,
      projectId,
      actorQq: message.userId,
      message,
      rawText: inputMessage.text,
      profile,
      now,
    });
    this.#scheduler.wake();
    return { accepted: true, runId, queued };
  }

  async stop(chatKey: string): Promise<{ stopped: boolean; queuedCleared: number }> {
    const queuedCleared = await this.#queue.cancelPending(chatKey);
    const active = this.#scheduler.stopActive(chatKey);
    if (active === null) {
      return { stopped: false, queuedCleared };
    }
    if (active.record.sessionId !== null) {
      try {
        await this.#agent.interrupt(active.record.sessionId);
      } catch (error) {
        this.#logger.warn(
          { err: error, runId: active.record.id },
          "Failed to interrupt OpenCode session",
        );
      }
    }
    return { stopped: true, queuedCleared };
  }

  async setProject(
    chatKey: string,
    projectId: string,
    userId: number,
  ): Promise<{ ok: boolean; reason?: string }> {
    const guard = this.#mutationGuard(chatKey);
    if (guard !== null) return guard;
    const existing = this.#store.conversations.get(chatKey);
    if (existing?.projectId === projectId) {
      return { ok: true };
    }
    if (existing?.sessionId !== null && existing?.sessionId !== undefined) {
      const deleted = await this.#cleanup.deleteConversationSession(
        chatKey,
        existing.sessionId,
        "target_changed",
      );
      if (!deleted.ok) return { ok: false, reason: deleted.reason };
    }
    const now = Date.now();
    this.#store.conversations.upsert({
      chatKey,
      projectId,
      sessionId: null,
      actorQq: userId,
      agent: null,
      model: null,
      createdAt: existing?.createdAt ?? now,
      lastActiveAt: now,
    });
    this.#logger.info({ chatKey, userId, projectId }, "Conversation project changed");
    return { ok: true };
  }

  async resetSession(chatKey: string): Promise<{ ok: boolean; reason?: string }> {
    const guard = this.#mutationGuard(chatKey);
    if (guard !== null) return guard;
    const conversation = this.#store.conversations.get(chatKey);
    if (conversation === null) {
      return { ok: false, reason: "还没有会话。请先发送 !use <项目>。" };
    }
    if (conversation.sessionId !== null) {
      const deleted = await this.#cleanup.deleteConversationSession(
        chatKey,
        conversation.sessionId,
        "session_reset",
      );
      if (!deleted.ok) return { ok: false, reason: deleted.reason };
    }
    // Keep model/agent preferences so `!new` does not silently undo choices.
    this.#store.conversations.setSession(chatKey, null, conversation.agent, conversation.model);
    this.#logger.info({ chatKey }, "Conversation session cleared");
    return { ok: true };
  }

  async setModel(chatKey: string, model: string): Promise<{ ok: boolean; reason?: string }> {
    return this.#preferences.setModel(chatKey, model);
  }

  async setAgent(chatKey: string, agent: string): Promise<{ ok: boolean; reason?: string }> {
    return this.#preferences.setAgent(chatKey, agent);
  }

  async switchSession(
    chatKey: string,
    session: AgentSession,
  ): Promise<{ ok: boolean; reason?: string }> {
    return this.#preferences.switchSession(chatKey, session);
  }

  status(chatKey: string): ConversationStatus {
    const active = this.#scheduler.active(chatKey);
    return {
      conversation: this.#store.conversations.get(chatKey),
      activeRun: active?.record ?? null,
      queued: this.#queuedForChat(chatKey),
      recentRuns: this.#store.runs.listRecent(chatKey, 3),
    };
  }

  async diff(sessionId: string): Promise<AgentDiffFile[]> {
    try {
      return await this.#agent.getDiff(sessionId);
    } catch (error) {
      this.#logger.debug({ err: error, sessionId }, "Session diff unavailable");
      return [];
    }
  }

  async cleanupOrphanSessions(): Promise<number> {
    return this.#cleanup.sweepOrphans();
  }

  async applyAgentDefaultModel(
    agentId: string,
    model: string,
  ): Promise<{ updated: number; failed: number; warnings: string[] }> {
    return this.#preferences.applyAgentDefaultModel(agentId, model);
  }

  activeRuns(): number {
    return this.#scheduler.activeCount();
  }

  queuedRuns(): number {
    return this.#store.runs.listByStatus("queued").length;
  }

  beginMaintenance(): MaintenanceGate {
    return this.#maintenance.begin();
  }

  endMaintenance(): void {
    this.#maintenance.end();
  }

  onIdle(listener: () => void): () => void {
    return this.#maintenance.onIdle(listener);
  }

  async shutdown(): Promise<void> {
    this.#unsubscribe();
    for (const run of this.#store.runs.listByStatus("queued")) {
      await this.#queue.interrupt(run.id, "bridge_shutdown");
    }
    for (const active of this.#scheduler.abortAll()) {
      if (active.record.sessionId !== null) {
        void this.#agent.interrupt(active.record.sessionId).catch(() => undefined);
      }
    }
    await this.#scheduler.waitForIdle(5000);
    this.#scheduler.close();
  }

  #queuedForChat(chatKey: string): number {
    return this.#store.runs.listByStatus("queued").filter((run) => run.chatKey === chatKey).length;
  }

  #mutationGuard(chatKey: string): { ok: false; reason: string } | null {
    if (this.#maintenance.active) {
      return { ok: false, reason: "正在重载配置，请稍后重试。" };
    }
    if (this.#scheduler.active(chatKey) !== null) {
      return { ok: false, reason: "当前有任务运行中，请先发送 !stop。" };
    }
    if (this.#queuedForChat(chatKey) > 0) {
      return { ok: false, reason: "当前还有排队任务，请先发送 !stop。" };
    }
    return null;
  }
}
