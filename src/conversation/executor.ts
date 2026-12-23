import type { Logger } from "pino";
import type { AppConfig } from "../config/schema.js";
import type { AgentPort, AgentSession } from "../ports/agent.js";
import type { StorePort } from "../ports/store.js";
import type { MessageSender } from "../qq/sender.js";
import { friendlyError, isSessionMissing } from "./errors.js";
import { KeyedMutex, KeyedMutexAbortedError } from "./keyed-mutex.js";
import { ProgressReporter, type ProgressState } from "./progress-reporter.js";
import { PromptRunner } from "./prompt-runner.js";
import { ReplyDelivery } from "./reply-delivery.js";
import { collectResponse } from "./response.js";
import type { RunHooks, RunMetadata } from "./run-hooks.js";
import { type RunQueue, SqliteRunQueue } from "./run-queue.js";
import { RunRecorder } from "./run-recorder.js";
import { SessionResolver } from "./session-resolver.js";
import { type ActiveRun, RunStoppedError, type RunUsage } from "./types.js";

export type { RunHooks, RunMetadata } from "./run-hooks.js";

interface RunPhases {
  queueWaitMs: number;
  lockMs: number;
  sessionMs: number;
  promptMs: number;
  waitMs: number;
  collectMs: number;
}

/** Executes one queued run: directory lock, session, prompt, wait, response, errors. */
export class RunExecutor {
  readonly #config: AppConfig;
  readonly #store: StorePort;
  readonly #agent: AgentPort;
  readonly #sender: MessageSender;
  readonly #logger: Logger;
  readonly #hooks: RunHooks;
  readonly #sessions: SessionResolver;
  readonly #prompts: PromptRunner;
  readonly #progress: ProgressReporter;
  readonly #delivery: ReplyDelivery;
  readonly #recorder: RunRecorder;
  readonly #mutex: KeyedMutex;

  constructor(
    config: AppConfig,
    store: StorePort,
    agent: AgentPort,
    sender: MessageSender,
    logger: Logger,
    hooks: RunHooks,
    options: { queue?: RunQueue; directoryMutex?: KeyedMutex } = {},
  ) {
    this.#config = config;
    this.#store = store;
    this.#agent = agent;
    this.#sender = sender;
    this.#logger = logger;
    this.#hooks = hooks;
    this.#mutex = options.directoryMutex ?? new KeyedMutex();
    this.#sessions = new SessionResolver({ config, store, agent, sender, logger });
    this.#prompts = new PromptRunner({ agent, logger });
    this.#progress = new ProgressReporter({ config, sender, logger });
    this.#delivery = new ReplyDelivery({ sender, logger });
    this.#recorder = new RunRecorder({
      store,
      queue: options.queue ?? new SqliteRunQueue(store),
      hooks,
    });
  }

  async execute(chatKey: string, active: ActiveRun): Promise<void> {
    await this.#runLifecycle(chatKey, active, true, async (state) => {
      const { record, message } = active;
      const project = this.#config.projects[record.projectId];
      if (project === undefined) {
        throw new Error(`Project '${record.projectId}' no longer exists in configuration`);
      }
      const directory = active.profile?.directory ?? project.path;
      active.directory = directory;
      const { release, lockMs } = await this.#acquireDirectory(directory, active);
      state.release = release;
      state.phases.lockMs = lockMs;
      state.phaseStart = Date.now();

      const conversation = this.#sessions.ensureConversation(
        chatKey,
        record.projectId,
        message.userId,
      );
      const ensured = await this.#sessions.ensureSession(conversation, directory, message, active);
      const session = ensured.session;
      state.sessionAgent = session.agent ?? active.agentName ?? null;
      state.sessionModel = session.model ?? active.modelRef ?? null;
      state.storedSessionAgent = session.agent;
      this.#recorder.setSession(active, session.id);
      this.#hooks.bindSession(session.id, active);
      this.#hooks.onSession?.(active, {
        id: session.id,
        agent: state.sessionAgent,
        model: state.sessionModel,
      });
      this.#logger.info(
        {
          runId: record.id,
          chatKey,
          projectId: record.projectId,
          sessionId: session.id,
          directory,
          agent: session.agent,
          model: session.model,
        },
        "Run session ready",
      );
      state.phases.sessionMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
      if (active.stopRequested) throw new RunStoppedError();

      let receipt: { messageId: string; created: number };
      try {
        receipt = await this.#prompts.send(session.id, message);
      } catch (error) {
        if (!isSessionMissing(error)) throw error;
        this.#logger.warn(
          { err: error, sessionId: session.id },
          "Session vanished before prompt; recreating",
        );
        const recreated = await this.#sessions.createSession(conversation, directory);
        this.#hooks.unbindSession(session.id);
        state.sessionAgent = recreated.agent ?? active.agentName ?? null;
        state.sessionModel = recreated.model ?? active.modelRef ?? null;
        state.storedSessionAgent = recreated.agent;
        this.#recorder.setSession(active, recreated.id);
        this.#hooks.bindSession(recreated.id, active);
        this.#hooks.onSession?.(active, {
          id: recreated.id,
          agent: state.sessionAgent,
          model: state.sessionModel,
        });
        receipt = await this.#prompts.send(recreated.id, message);
      }
      this.#recorder.setPromptReceipt(active, receipt);
      state.receipt = receipt;
      state.phases.promptMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
      if (active.stopRequested) throw new RunStoppedError();

      const sessionId = active.record.sessionId ?? session.id;
      await this.#prompts.waitForCompletion(
        record.id,
        sessionId,
        active,
        this.#config.opencode.prompt_timeout_ms,
      );
      state.phases.waitMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
    });
  }

  /** Adopt a run that finished in OpenCode before the bridge restarted. */
  async adoptCompleted(
    chatKey: string,
    active: ActiveRun,
    session: AgentSession,
    receipt: { messageId: string; created: number },
  ): Promise<void> {
    await this.#runLifecycle(chatKey, active, false, async (state) => {
      await this.#prepareRecovered(chatKey, active, session, state);
      state.receipt = receipt;
      state.sessionAgent = session.agent ?? active.agentName ?? null;
      state.sessionModel = session.model ?? active.modelRef ?? null;
      state.storedSessionAgent = session.agent;
    });
  }

  /** Re-attach wait to a run still executing in OpenCode after restart. */
  async resume(chatKey: string, active: ActiveRun): Promise<void> {
    active.recovering = true;
    await this.#runLifecycle(chatKey, active, false, async (state) => {
      const sessionId = active.record.sessionId;
      if (sessionId === null) throw new Error("Recovered run has no session");
      const project = this.#config.projects[active.record.projectId];
      if (project === undefined)
        throw new Error(`Project '${active.record.projectId}' no longer exists`);
      const directory = active.profile?.directory ?? project.path;
      active.directory = directory;
      const { release, lockMs } = await this.#acquireDirectory(directory, active);
      state.release = release;
      state.phases.lockMs = lockMs;
      state.phaseStart = Date.now();
      this.#hooks.bindSession(sessionId, active);
      this.#hooks.onSession?.(active, {
        id: sessionId,
        agent: active.agentName ?? null,
        model: active.modelRef ?? null,
      });
      state.receipt = active.record.promptReceipt ?? {
        messageId: "",
        created: active.record.startedAt,
      };
      const conversation = this.#sessions.ensureConversation(
        chatKey,
        active.record.projectId,
        active.message.userId,
      );
      if (conversation.sessionId === null) {
        this.#store.conversations.setSession(
          chatKey,
          sessionId,
          conversation.agent,
          conversation.model,
        );
      }
      state.phases.sessionMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
      await this.#prompts.waitForCompletion(
        active.record.id,
        sessionId,
        active,
        this.#config.opencode.prompt_timeout_ms,
      );
      state.phases.waitMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
    });
  }

  /** Record a recovered run as interrupted without replaying its prompt. */
  async markInterrupted(active: ActiveRun, reason: string): Promise<void> {
    await this.#recorder.interrupted(
      active,
      { agent: active.agentName ?? null, model: active.modelRef ?? null },
      reason,
    );
  }

  async #prepareRecovered(
    chatKey: string,
    active: ActiveRun,
    session: AgentSession,
    state: RunState,
  ): Promise<void> {
    const project = this.#config.projects[active.record.projectId];
    if (project === undefined)
      throw new Error(`Project '${active.record.projectId}' no longer exists`);
    const directory = active.profile?.directory ?? project.path;
    active.directory = directory;
    const { release, lockMs } = await this.#acquireDirectory(directory, active);
    state.release = release;
    state.phases.lockMs = lockMs;
    state.phaseStart = Date.now();
    const conversation = this.#sessions.ensureConversation(
      chatKey,
      active.record.projectId,
      active.message.userId,
    );
    const sessionId = session.id;
    this.#recorder.setSession(active, sessionId);
    if (conversation.sessionId === null) {
      this.#store.conversations.setSession(
        chatKey,
        sessionId,
        conversation.agent,
        conversation.model,
      );
    }
    this.#hooks.bindSession(sessionId, active);
    this.#hooks.onSession?.(active, {
      id: sessionId,
      agent: session.agent ?? active.agentName ?? null,
      model: session.model ?? active.modelRef ?? null,
    });
    this.#logger.info(
      { runId: active.record.id, chatKey, sessionId, directory },
      "Recovered completed OpenCode run",
    );
    state.phases.sessionMs = Date.now() - state.phaseStart;
    state.phaseStart = Date.now();
    if (active.stopRequested) throw new RunStoppedError();
  }

  async #runLifecycle(
    chatKey: string,
    active: ActiveRun,
    fresh: boolean,
    prepare: (state: RunState) => Promise<void>,
  ): Promise<void> {
    const { record, message } = active;
    const started = Date.now();
    const state: RunState = {
      phases: {
        queueWaitMs: Math.max(0, started - record.startedAt),
        lockMs: 0,
        sessionMs: 0,
        promptMs: 0,
        waitMs: 0,
        collectMs: 0,
      },
      phaseStart: started,
      release: null,
      receipt: record.promptReceipt ?? null,
      sessionAgent: null,
      sessionModel: null,
      storedSessionAgent: null,
    };
    const progress = this.#progress.start(message);
    if (fresh) this.#recorder.started(active);
    const metadata = (): RunMetadata => ({
      agent: state.sessionAgent ?? active.agentName ?? null,
      model: state.sessionModel ?? active.modelRef ?? null,
    });
    try {
      await prepare(state);
      if (active.stopRequested || active.interrupted) throw new RunStoppedError();
      if (active.agentError !== null) throw new Error(active.agentError);
      const sessionId = active.record.sessionId;
      if (sessionId === null) throw new Error("Run has no OpenCode session");
      const receipt = state.receipt;
      if (receipt === null) throw new Error("Run has no prompt receipt");
      const result = await collectResponse(this.#agent, sessionId, receipt, active);
      state.phases.collectMs = Date.now() - state.phaseStart;
      if (result.error !== null) throw new Error(result.error);
      const finalText =
        result.text.trim().length > 0
          ? result.text
          : "任务已完成，但 OpenCode 没有返回可发送的文本输出。";
      active.replyText = finalText;
      const plan = await this.#hooks.formatReply?.(active, finalText);
      if (plan !== null && plan !== undefined) {
        await this.#delivery.sendPlan(message, active, plan);
      } else {
        await this.#sender.reply(message.chat, message.id, finalText);
      }
      const usage = result.usage ?? active.usage;
      const finalMetadata = {
        agent: result.agent ?? metadata().agent,
        model: result.model ?? metadata().model,
      };
      await this.#recorder.completed(active, usage, finalMetadata);
      const stored = this.#store.conversations.get(chatKey);
      this.#store.conversations.setSession(
        chatKey,
        sessionId,
        state.storedSessionAgent ?? stored?.agent ?? null,
        stored?.model ?? null,
      );
      this.#logger.info(
        {
          runId: record.id,
          chatKey,
          projectId: record.projectId,
          sessionId,
          agent: finalMetadata.agent,
          model: finalMetadata.model,
          durationMs: Date.now() - started,
          phases: state.phases,
          usage,
        },
        active.recovering ? "Recovered run completed" : "Run completed",
      );
    } catch (error) {
      await this.#handleError(active, error, metadata(), started, state.phases);
    } finally {
      if (record.sessionId !== null) this.#hooks.unbindSession(record.sessionId);
      state.release?.();
      await this.#progress.cleanup(message, progress);
    }
  }

  async #acquireDirectory(
    directory: string,
    active: ActiveRun,
  ): Promise<{ release: () => void; lockMs: number }> {
    const started = Date.now();
    const release = await this.#mutex.acquire(directory, active.abort.signal);
    return { release, lockMs: Date.now() - started };
  }

  async #handleError(
    active: ActiveRun,
    error: unknown,
    metadata: RunMetadata,
    started: number,
    phases: RunPhases,
  ): Promise<void> {
    const { record, message } = active;
    if (
      active.stopRequested ||
      active.interrupted ||
      error instanceof RunStoppedError ||
      error instanceof KeyedMutexAbortedError
    ) {
      await this.#recorder.interrupted(active, metadata);
      this.#logger.info(
        {
          runId: record.id,
          chatKey: record.chatKey,
          projectId: record.projectId,
          sessionId: record.sessionId,
          agent: metadata.agent,
          model: metadata.model,
          durationMs: Date.now() - started,
        },
        "Run interrupted by user",
      );
      return;
    }
    const friendly = friendlyError(error);
    await this.#recorder.failed(active, friendly, metadata);
    this.#logger.error(
      {
        err: error,
        runId: record.id,
        chatKey: record.chatKey,
        projectId: record.projectId,
        sessionId: record.sessionId,
        agent: metadata.agent,
        model: metadata.model,
        phases,
        durationMs: Date.now() - started,
      },
      "Run failed",
    );
    try {
      await this.#sender.reply(message.chat, message.id, `处理失败：${friendly}`);
    } catch (sendError) {
      this.#logger.error({ err: sendError, runId: record.id }, "Failed to report run error to QQ");
    }
  }
}

interface RunState {
  phases: RunPhases;
  phaseStart: number;
  release: (() => void) | null;
  receipt: { messageId: string; created: number } | null;
  sessionAgent: string | null;
  sessionModel: string | null;
  storedSessionAgent: string | null;
}

export type { ProgressState, RunUsage };
