import type { Logger } from "pino";
import { chatFromKey } from "../domain/chat.js";
import type { RunRecord } from "../domain/conversation.js";
import type { AuditTrail } from "../observability/audit.js";
import type { AgentMessage, AgentPort } from "../ports/agent.js";
import type { StorePort } from "../ports/store.js";
import type { MessageSender } from "../qq/sender.js";
import type { RunExecutor } from "./executor.js";
import { decodeRunPayload, type RunQueue } from "./run-queue.js";
import type { RunScheduler } from "./scheduler.js";
import type { ActiveRun } from "./types.js";

export interface RecoveryReport {
  interrupted: number;
  resumed: number;
  adopted: number;
  requeued: number;
}

/**
 * Reconciles runs left active by a previous bridge process. Queued runs are
 * resumed by the scheduler; running runs are attached/adopted from OpenCode or
 * marked interrupted. Prompts are never replayed blindly.
 */
export class RunRecovery {
  readonly #store: StorePort;
  readonly #agent: AgentPort;
  readonly #sender: MessageSender;
  readonly #queue: RunQueue;
  readonly #scheduler: RunScheduler;
  readonly #executor: RunExecutor;
  readonly #audit: AuditTrail | undefined;
  readonly #logger: Logger;

  constructor(options: {
    store: StorePort;
    agent: AgentPort;
    sender: MessageSender;
    queue: RunQueue;
    scheduler: RunScheduler;
    executor: RunExecutor;
    logger: Logger;
    audit?: AuditTrail;
  }) {
    this.#store = options.store;
    this.#agent = options.agent;
    this.#sender = options.sender;
    this.#queue = options.queue;
    this.#scheduler = options.scheduler;
    this.#executor = options.executor;
    this.#logger = options.logger;
    this.#audit = options.audit;
  }

  async recover(): Promise<RecoveryReport> {
    const report: RecoveryReport = { interrupted: 0, resumed: 0, adopted: 0, requeued: 0 };
    for (const run of this.#store.runs.listByStatus("queued")) {
      const payload = decodeRunPayload(this.#store.runs.getPayload(run.id));
      if (payload === null) {
        await this.#interrupt(run, null, "invalid_queue_payload");
        report.interrupted += 1;
      } else {
        report.requeued += 1;
      }
    }
    const active = [
      ...this.#store.runs.listByStatus("running"),
      ...this.#store.runs.listByStatus("waiting_permission"),
    ];
    for (const run of active) {
      const payload = decodeRunPayload(this.#store.runs.getPayload(run.id));
      if (payload === null) {
        await this.#interrupt(run, null, "bridge_restart_missing_payload");
        report.interrupted += 1;
        continue;
      }
      const outcome = await this.#reconcile(run, payload);
      if (outcome === "interrupted") report.interrupted += 1;
      else if (outcome === "resumed") report.resumed += 1;
      else if (outcome === "adopted") report.adopted += 1;
    }
    if (report.interrupted + report.resumed + report.adopted + report.requeued > 0) {
      this.#logger.warn(report, "Reconciled runs left active by previous process");
      this.#audit?.record({
        ts: Date.now(),
        actorQq: null,
        chatKey: null,
        projectId: null,
        action: "runs.reconciled",
        detail: report,
      });
    }
    return report;
  }

  async #reconcile(
    run: RunRecord,
    payload: NonNullable<ReturnType<typeof decodeRunPayload>>,
  ): Promise<"interrupted" | "resumed" | "adopted"> {
    const active = buildActive(run, payload);
    if (run.sessionId === null) {
      await this.#interrupt(run, active, "bridge_restart_no_session");
      return "interrupted";
    }
    let session: Awaited<ReturnType<AgentPort["getSession"]>>;
    try {
      session = await this.#agent.getSession(run.sessionId);
    } catch (error) {
      this.#logger.warn({ err: error, runId: run.id }, "Failed to query session during recovery");
      await this.#interrupt(run, active, "bridge_restart_session_error");
      return "interrupted";
    }
    if (session === null) {
      await this.#interrupt(run, active, "bridge_restart_session_missing");
      return "interrupted";
    }
    active.agentName = session.agent;
    active.modelRef = session.model;
    active.record.sessionId = session.id;
    let messages: AgentMessage[];
    try {
      messages = await this.#agent.listMessages(session.id, 100);
    } catch (error) {
      this.#logger.warn({ err: error, runId: run.id }, "Failed to read messages during recovery");
      await this.#interrupt(run, active, "bridge_restart_history_error");
      return "interrupted";
    }
    const receipt = run.promptReceipt ?? null;
    const promptSent = promptEvidence(messages, receipt, run.startedAt);
    if (session.idle === null) {
      if (!promptSent && receipt === null) {
        await this.#interrupt(run, active, "bridge_restart_not_delivered");
        return "interrupted";
      }
      this.#scheduler.adopt(run.chatKey, active, (key, runState) =>
        this.#executor.resume(key, runState),
      );
      return "resumed";
    }
    const assistants = relevantAssistants(messages, receipt, run.startedAt);
    if (assistants.length === 0) {
      await this.#interrupt(run, active, "bridge_restart_no_result");
      return "interrupted";
    }
    const effectiveReceipt = receipt ?? { messageId: "", created: run.startedAt };
    await this.#executor.adoptCompleted(run.chatKey, active, session, effectiveReceipt);
    return "adopted";
  }

  async #interrupt(run: RunRecord, active: ActiveRun | null, reason: string): Promise<void> {
    if (active !== null) {
      await this.#executor.markInterrupted(active, reason);
    } else {
      await this.#queue.interrupt(run.id, reason);
    }
    this.#audit?.record({
      ts: Date.now(),
      actorQq: run.actorQq,
      chatKey: run.chatKey,
      projectId: run.projectId,
      action: "run.recovery_interrupted",
      detail: { runId: run.id, reason },
    });
    const chat = active?.message.chat ?? chatFromKey(run.chatKey, run.actorQq ?? 0);
    if (chat === null) return;
    const text =
      "Bridge 重启时发现上次任务已中断。为避免重复执行，未自动重发；如仍需处理请重新发送消息。";
    try {
      if (active !== null) {
        await this.#sender.reply(chat, active.message.id, text);
      } else {
        await this.#sender.send(chat, text);
      }
    } catch (error) {
      this.#logger.warn({ err: error, runId: run.id }, "Failed to notify interrupted run");
    }
  }
}

function buildActive(
  run: RunRecord,
  payload: NonNullable<ReturnType<typeof decodeRunPayload>>,
): ActiveRun {
  return {
    record: {
      ...run,
      status: run.status === "waiting_permission" ? "waiting_permission" : "running",
    },
    message: payload.message,
    rawText: payload.rawText,
    profile: payload.profile,
    abort: new AbortController(),
    stopRequested: false,
    interrupted: false,
    agentError: null,
    agentName: null,
    modelRef: null,
    partialText: "",
    usage: null,
    directory: null,
    recovering: true,
    replyText: null,
  };
}

function promptEvidence(
  messages: AgentMessage[],
  receipt: RunRecord["promptReceipt"],
  startedAt: number,
): boolean {
  if (receipt !== null && receipt !== undefined) {
    if (receipt.messageId.length > 0) {
      if (messages.some((message) => message.type === "user" && message.id === receipt.messageId)) {
        return true;
      }
    }
    return messages.some(
      (message) => message.type === "user" && message.created >= receipt.created,
    );
  }
  return messages.some((message) => message.type === "user" && message.created >= startedAt);
}

function relevantAssistants(
  messages: AgentMessage[],
  receipt: RunRecord["promptReceipt"],
  startedAt: number,
): AgentMessage[] {
  let relevant: AgentMessage[];
  if (receipt !== null && receipt !== undefined) {
    const userIndex =
      receipt.messageId.length > 0
        ? messages.findIndex(
            (message) => message.type === "user" && message.id === receipt.messageId,
          )
        : -1;
    relevant =
      userIndex >= 0
        ? messages.slice(0, userIndex)
        : messages.filter((message) => message.created >= receipt.created);
  } else {
    relevant = messages.filter((message) => message.created >= startedAt);
  }
  return relevant.filter((message) => message.type === "assistant");
}
