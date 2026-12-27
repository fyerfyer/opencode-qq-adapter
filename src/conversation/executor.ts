import type { Logger } from "pino";
import type { AppConfig } from "../config/schema.js";
import { TraceTrail } from "../observability/trace.js";
import type { AgentPort, AgentSession } from "../ports/agent.js";
import type { StorePort } from "../ports/store.js";
import type { MessageSender } from "../qq/sender.js";
import { friendlyError, isSessionMissing } from "./errors.js";
import { KeyedMutex, KeyedMutexAbortedError } from "./keyed-mutex.js";
import { ProgressReporter, type ProgressState } from "./progress-reporter.js";
import { PromptRunner } from "./prompt-runner.js";
import { ReplyDelivery } from "./reply-delivery.js";
import type { ReplyFormatOutcome, ResolvedReplyPlan } from "./reply-plan.js";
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
  readonly #trace: TraceTrail;

  constructor(
    config: AppConfig,
    store: StorePort,
    agent: AgentPort,
    sender: MessageSender,
    logger: Logger,
    hooks: RunHooks,
    options: { queue?: RunQueue; directoryMutex?: KeyedMutex; trace?: TraceTrail } = {},
  ) {
    this.#config = config;
    this.#store = store;
    this.#agent = agent;
    this.#sender = sender;
    this.#logger = logger;
    this.#hooks = hooks;
    this.#mutex = options.directoryMutex ?? new KeyedMutex();
    this.#trace = options.trace ?? new TraceTrail({ config, store, logger });
    this.#sessions = new SessionResolver({ config, store, agent, sender });
    this.#prompts = new PromptRunner({ agent, logger });
    this.#progress = new ProgressReporter({ config, sender, logger });
    this.#delivery = new ReplyDelivery({ sender, logger, trace: this.#trace });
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
      const lock = await this.#trace.withSpan(
        record.id,
        {
          name: "stage.lock",
          kind: "stage",
          finishAttributes: (result) => ({ lockMs: result.lockMs }),
        },
        () => this.#acquireDirectory(directory, active),
      );
      state.release = lock.release;
      state.phases.lockMs = lock.lockMs;
      state.phaseStart = Date.now();

      const prepared = await this.#trace.withSpan(
        record.id,
        {
          name: "stage.session",
          kind: "stage",
          finishAttributes: (result) => ({
            sessionId: result.session.id,
            ...(state.sessionAgent !== null ? { agent: state.sessionAgent } : {}),
            ...(state.sessionModel !== null ? { model: state.sessionModel } : {}),
          }),
        },
        async () => {
          const conversation = this.#sessions.ensureConversation(
            chatKey,
            record.projectId,
            message.userId,
          );
          const ensured = await this.#sessions.ensureSession(
            conversation,
            directory,
            message,
            active,
          );
          const session = ensured.session;
          state.sessionAgent = session.agent ?? active.agentName ?? null;
          state.sessionModel = session.model ?? active.modelRef ?? null;
          state.storedSessionAgent = session.agent;
          this.#recorder.setSession(active, session.id);
          this.#hooks.bindSession(session.id, active);
          this.#trace.bindSession(record.id, session.id);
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
          return { conversation, session };
        },
      );
      const { conversation } = prepared;
      let session = prepared.session;
      state.phases.sessionMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
      if (active.stopRequested) throw new RunStoppedError();

      const sendPrompt = (sessionId: string) =>
        this.#trace.withSpan(
          record.id,
          {
            name: "stage.prompt",
            kind: "stage",
            attributes: { sessionId },
            finishAttributes: (receipt) => ({
              messageId: receipt.messageId,
              created: receipt.created,
            }),
          },
          () => this.#prompts.send(sessionId, message),
        );

      let receipt: { messageId: string; created: number };
      try {
        receipt = await sendPrompt(session.id);
      } catch (error) {
        if (!isSessionMissing(error)) throw error;
        this.#logger.warn(
          { err: error, sessionId: session.id },
          "Session vanished before prompt; recreating",
        );
        const oldSessionId = session.id;
        const recreated = await this.#trace.withSpan(
          record.id,
          {
            name: "stage.session.recreate",
            kind: "stage",
            attributes: { previousSessionId: oldSessionId },
            finishAttributes: (result) => ({ sessionId: result.id }),
          },
          () => this.#sessions.createSession(conversation, directory),
        );
        this.#hooks.unbindSession(oldSessionId);
        session = recreated;
        state.sessionAgent = recreated.agent ?? active.agentName ?? null;
        state.sessionModel = recreated.model ?? active.modelRef ?? null;
        state.storedSessionAgent = recreated.agent;
        this.#recorder.setSession(active, recreated.id);
        this.#hooks.bindSession(recreated.id, active);
        this.#trace.bindSession(record.id, recreated.id);
        this.#hooks.onSession?.(active, {
          id: recreated.id,
          agent: state.sessionAgent,
          model: state.sessionModel,
        });
        receipt = await sendPrompt(recreated.id);
      }
      this.#recorder.setPromptReceipt(active, receipt);
      state.receipt = receipt;
      state.phases.promptMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
      if (active.stopRequested) throw new RunStoppedError();

      const sessionId = active.record.sessionId ?? session.id;
      await this.#trace.withSpan(
        record.id,
        {
          name: "stage.agent.wait",
          kind: "stage",
          attributes: {
            sessionId,
            timeoutMs: this.#config.opencode.prompt_timeout_ms,
          },
        },
        () =>
          this.#prompts.waitForCompletion(
            record.id,
            sessionId,
            active,
            this.#config.opencode.prompt_timeout_ms,
          ),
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
      const lock = await this.#trace.withSpan(
        active.record.id,
        {
          name: "stage.lock",
          kind: "stage",
          finishAttributes: (result) => ({ lockMs: result.lockMs }),
        },
        () => this.#acquireDirectory(directory, active),
      );
      state.release = lock.release;
      state.phases.lockMs = lock.lockMs;
      state.phaseStart = Date.now();
      this.#hooks.bindSession(sessionId, active);
      this.#trace.bindSession(active.record.id, sessionId);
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
        this.#store.conversations.setSession(chatKey, sessionId, conversation.agent);
      }
      state.phases.sessionMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
      await this.#trace.withSpan(
        active.record.id,
        {
          name: "stage.agent.wait",
          kind: "stage",
          attributes: {
            sessionId,
            timeoutMs: this.#config.opencode.prompt_timeout_ms,
            recovered: true,
          },
        },
        () =>
          this.#prompts.waitForCompletion(
            active.record.id,
            sessionId,
            active,
            this.#config.opencode.prompt_timeout_ms,
          ),
      );
      state.phases.waitMs = Date.now() - state.phaseStart;
      state.phaseStart = Date.now();
    });
  }

  /** Record a recovered run as interrupted without replaying its prompt. */
  async markInterrupted(active: ActiveRun, reason: string): Promise<void> {
    this.#trace.startRun(active);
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
    const lock = await this.#trace.withSpan(
      active.record.id,
      {
        name: "stage.lock",
        kind: "stage",
        finishAttributes: (result) => ({ lockMs: result.lockMs }),
      },
      () => this.#acquireDirectory(directory, active),
    );
    state.release = lock.release;
    state.phases.lockMs = lock.lockMs;
    state.phaseStart = Date.now();
    const sessionId = session.id;
    await this.#trace.withSpan(
      active.record.id,
      {
        name: "stage.session",
        kind: "stage",
        attributes: { recovered: true },
        finishAttributes: () => ({
          sessionId,
          ...(state.sessionAgent !== null ? { agent: state.sessionAgent } : {}),
          ...(state.sessionModel !== null ? { model: state.sessionModel } : {}),
        }),
      },
      async () => {
        const conversation = this.#sessions.ensureConversation(
          chatKey,
          active.record.projectId,
          active.message.userId,
        );
        this.#recorder.setSession(active, sessionId);
        if (conversation.sessionId === null) {
          this.#store.conversations.setSession(chatKey, sessionId, conversation.agent);
        }
        state.sessionAgent = session.agent ?? active.agentName ?? null;
        state.sessionModel = session.model ?? active.modelRef ?? null;
        state.storedSessionAgent = session.agent;
        this.#hooks.bindSession(sessionId, active);
        this.#trace.bindSession(active.record.id, sessionId);
        this.#hooks.onSession?.(active, {
          id: sessionId,
          agent: state.sessionAgent,
          model: state.sessionModel,
        });
        this.#logger.info(
          { runId: active.record.id, chatKey, sessionId, directory },
          "Recovered completed OpenCode run",
        );
      },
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
    this.#trace.startRun(active);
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
      phases: { ...state.phases },
    });
    try {
      await prepare(state);
      if (active.stopRequested || active.interrupted) throw new RunStoppedError();
      if (active.agentError !== null) throw new Error(active.agentError);
      const sessionId = active.record.sessionId;
      if (sessionId === null) throw new Error("Run has no OpenCode session");
      const receipt = state.receipt;
      if (receipt === null) throw new Error("Run has no prompt receipt");
      const result = await this.#trace.withSpan(
        record.id,
        {
          name: "stage.collect",
          kind: "stage",
          finishAttributes: (response) => ({
            textChars: response.text.length,
            toolCalls: response.toolCalls.length,
            ...(response.agent !== null ? { agent: response.agent } : {}),
            ...(response.model !== null ? { model: response.model } : {}),
          }),
        },
        async () => {
          const response = await collectResponse(this.#agent, sessionId, receipt, active);
          this.#trace.recordToolReconciliation(record.id, response.toolCalls);
          if (response.error !== null) throw new Error(response.error);
          return response;
        },
      );
      state.phases.collectMs = Date.now() - state.phaseStart;
      if (result.error !== null) throw new Error(result.error);
      const finalText =
        result.text.trim().length > 0
          ? result.text
          : "任务已完成，但 OpenCode 没有返回可发送的文本输出。";
      active.replyText = finalText;
      const formatReply = this.#hooks.formatReply;
      const formatOutcome =
        formatReply === undefined
          ? null
          : await this.#trace.withSpan(
              record.id,
              {
                name: "plugin.formatReply",
                kind: "plugin",
                finishStatus: (value) =>
                  value.error !== null && value.plan === null ? "error" : "ok",
                finishAttributes: (value) => {
                  const replyPlan = value.plan;
                  return {
                    ...(value.pluginId !== null
                      ? { pluginId: value.pluginId, plugins: [value.pluginId] }
                      : {}),
                    segments: replyPlan?.segments.length ?? 0,
                    suppressed: replyPlan?.suppress === true,
                    imageSegments:
                      replyPlan?.segments.filter((segment) => segment.kind === "image").length ?? 0,
                    ...(replyPlan === null ? { fallback: true } : {}),
                    ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
                    ...(value.error !== null ? { error: value.error.slice(0, 500) } : {}),
                    replyChars: replyPlan?.replyText?.length ?? 0,
                  };
                },
              },
              async () => normalizeFormatOutcome(await formatReply(active, finalText)),
            );
      const plan = formatOutcome?.plan ?? null;
      if (plan !== null) {
        await this.#delivery.sendPlan(message, active, plan);
      } else {
        await this.#trace.withSpan(
          record.id,
          {
            name: "delivery.text",
            kind: "delivery",
            attributes: {
              fallback: true,
              segmentIndex: 0,
              kind: "text",
              chars: finalText.length,
              textPreview: finalText,
            },
            finishAttributes: (sent) => ({ messageId: sent.messageId }),
          },
          () => this.#sender.reply(message.chat, message.id, finalText),
        );
      }
      const usage = result.usage ?? active.usage;
      const finalMetadata: RunMetadata = {
        agent: result.agent ?? metadata().agent,
        model: result.model ?? metadata().model,
        phases: { ...state.phases },
      };
      await this.#recorder.completed(active, usage, finalMetadata);
      const stored = this.#store.conversations.get(chatKey);
      this.#store.conversations.setSession(
        chatKey,
        sessionId,
        state.storedSessionAgent ?? stored?.agent ?? null,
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

function normalizeFormatOutcome(
  value: ResolvedReplyPlan | ReplyFormatOutcome | null,
): ReplyFormatOutcome {
  if (value !== null && typeof value === "object" && "plan" in value) {
    return value;
  }
  return {
    plan: value,
    pluginId: null,
    warnings: value?.warnings ?? [],
    error: null,
  };
}

export type { ProgressState, RunUsage };
