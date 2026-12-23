import type { Logger } from "pino";
import type { AppConfig } from "../config/schema.js";
import type { AuditTrail } from "../observability/audit.js";
import type { AgentPort } from "../ports/agent.js";
import type { StorePort } from "../ports/store.js";
import { isBridgeOwnedSessionTitle } from "./session-resolver.js";

export interface DeleteOwnedSessionResult {
  ok: boolean;
  deleted: boolean;
  reason?: string;
}

/**
 * Deletes only bridge-owned OpenCode sessions (title marker + local binding)
 * and sweeps unbound bridge sessions left behind by crashes or resets.
 */
export class SessionCleanup {
  readonly #config: AppConfig;
  readonly #store: StorePort;
  readonly #agent: AgentPort;
  readonly #audit: AuditTrail | undefined;
  readonly #logger: Logger;

  constructor(options: {
    config: AppConfig;
    store: StorePort;
    agent: AgentPort;
    logger: Logger;
    audit?: AuditTrail;
  }) {
    this.#config = options.config;
    this.#store = options.store;
    this.#agent = options.agent;
    this.#audit = options.audit;
    this.#logger = options.logger;
  }

  async deleteConversationSession(
    chatKey: string,
    sessionId: string,
    reason: string,
  ): Promise<DeleteOwnedSessionResult> {
    let session: Awaited<ReturnType<AgentPort["getSession"]>>;
    try {
      session = await this.#agent.getSession(sessionId);
    } catch (error) {
      return this.#failed(chatKey, sessionId, reason, error);
    }
    if (session === null) {
      return { ok: true, deleted: false };
    }
    if (!isBridgeOwnedSessionTitle(session.title, chatKey)) {
      this.#logger.info(
        { chatKey, sessionId, title: session.title, reason },
        "Skipping deletion of a session not created by this bridge",
      );
      return { ok: true, deleted: false };
    }
    try {
      await this.#agent.deleteSession(sessionId);
    } catch (error) {
      return this.#failed(chatKey, sessionId, reason, error);
    }
    this.#audit?.record({
      ts: Date.now(),
      actorQq: null,
      chatKey,
      projectId: this.#store.conversations.get(chatKey)?.projectId ?? null,
      action: "session.deleted",
      detail: { sessionId, reason },
    });
    this.#logger.info({ chatKey, sessionId, reason }, "Deleted bridge-owned OpenCode session");
    return { ok: true, deleted: true };
  }

  async sweepOrphans(): Promise<number> {
    const referenced = new Set<string>();
    for (const conversation of this.#store.conversations.list()) {
      if (conversation.sessionId !== null) referenced.add(conversation.sessionId);
    }
    for (const status of ["running", "waiting_permission"] as const) {
      for (const run of this.#store.runs.listByStatus(status)) {
        if (run.sessionId !== null) referenced.add(run.sessionId);
      }
    }
    const directories = new Set(
      Object.values(this.#config.projects).map((project) => project.path),
    );
    const deleted: string[] = [];
    for (const directory of directories) {
      let sessions: Awaited<ReturnType<AgentPort["listSessions"]>>;
      try {
        sessions = await this.#agent.listSessions(directory, 100);
      } catch (error) {
        this.#logger.debug({ err: error, directory }, "Could not list sessions for orphan sweep");
        continue;
      }
      for (const session of sessions) {
        if (referenced.has(session.id)) continue;
        if (!isBridgeOwnedSessionTitle(session.title)) continue;
        try {
          await this.#agent.deleteSession(session.id);
          deleted.push(session.id);
        } catch (error) {
          this.#logger.warn(
            { err: error, sessionId: session.id, directory },
            "Failed to delete orphan OpenCode session",
          );
          this.#audit?.record({
            ts: Date.now(),
            actorQq: null,
            chatKey: null,
            projectId: null,
            action: "session.delete_failed",
            detail: { sessionId: session.id, reason: "orphan_sweep" },
          });
        }
      }
    }
    if (deleted.length > 0) {
      this.#audit?.record({
        ts: Date.now(),
        actorQq: null,
        chatKey: null,
        projectId: null,
        action: "session.orphans_deleted",
        detail: { count: deleted.length, sessionIds: deleted.slice(0, 20) },
      });
      this.#logger.info({ count: deleted.length }, "Swept orphan OpenCode sessions");
    }
    return deleted.length;
  }

  #failed(
    chatKey: string,
    sessionId: string,
    reason: string,
    error: unknown,
  ): DeleteOwnedSessionResult {
    const detail = error instanceof Error ? error.message : String(error);
    this.#logger.warn({ err: error, chatKey, sessionId, reason }, "Session deletion failed");
    this.#audit?.record({
      ts: Date.now(),
      actorQq: null,
      chatKey,
      projectId: this.#store.conversations.get(chatKey)?.projectId ?? null,
      action: "session.delete_failed",
      detail: { sessionId, reason, error: detail.slice(0, 300) },
    });
    return { ok: false, deleted: false, reason: `删除旧 OpenCode 会话失败：${detail}` };
  }
}
