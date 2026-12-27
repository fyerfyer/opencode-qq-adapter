import type { AdminSessionInput, AdminSessionRecord, AdminUserRecord } from "../domain/admin.js";
import type { ApprovalRecord, ApprovalUpdate } from "../domain/approval.js";
import type { AuditEntry, AuditRecord, DailyUsage } from "../domain/audit.js";
import type {
  ConversationRecord,
  RunFinish,
  RunPromptReceipt,
  RunRecord,
  RunStatus,
} from "../domain/conversation.js";
import type {
  TraceDetail,
  TraceQuery,
  TraceSpanCreate,
  TraceSpanRecord,
  TraceSpanStatus,
  TraceSpanUpdate,
  TraceSummaryPage,
} from "../domain/trace.js";

export interface UsageDelta {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface ClaimedRun {
  record: RunRecord;
  payloadJson: string;
}

export interface AuditQuery {
  limit: number;
  offset?: number;
  actorQq?: number;
  action?: string;
  /** Inclusive lower timestamp bound (ms). */
  from?: number;
  /** Inclusive upper timestamp bound (ms). */
  to?: number;
}

export interface AuditQueryResult {
  entries: AuditRecord[];
  total: number;
  actions: string[];
}

export interface UsageRangeQuery {
  from: string;
  to: string;
  actorQq?: number;
  projectId?: string;
}

export interface UsageDayTotal {
  day: string;
  prompts: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface UsageRangeResult {
  rows: DailyUsage[];
  days: UsageDayTotal[];
  total: Omit<UsageDayTotal, "day">;
  actors: number[];
  projects: string[];
}

export interface StorePort {
  conversations: {
    get(chatKey: string): ConversationRecord | null;
    findBySession(sessionId: string): ConversationRecord | null;
    upsert(record: ConversationRecord): void;
    setSession(chatKey: string, sessionId: string | null, agent: string | null): void;
    list(): ConversationRecord[];
    count(): number;
  };
  runs: {
    create(record: RunRecord): void;
    /** Persist an accepted run and its queue payload atomically. */
    enqueue(record: RunRecord, payloadJson: string): void;
    /** Claim the oldest queued run whose chat has no active run. */
    claimNextQueued(): ClaimedRun | null;
    getPayload(id: string): string | null;
    setSession(id: string, sessionId: string): void;
    setPromptReceipt(id: string, receipt: RunPromptReceipt): void;
    setStatus(id: string, status: RunStatus): void;
    finish(id: string, finish: RunFinish): void;
    get(id: string): RunRecord | null;
    activeForChat(chatKey: string): RunRecord | null;
    activeForSession(sessionId: string): RunRecord | null;
    listRecent(chatKey: string, limit: number): RunRecord[];
    listRecentAll(limit: number): RunRecord[];
    listByStatus(status: RunStatus): RunRecord[];
    /** Delete terminal runs older than `before`; returns the deleted count. */
    prune(before: number): number;
  };
  approvals: {
    create(record: ApprovalRecord): void;
    get(id: string): ApprovalRecord | null;
    getByPermission(sessionId: string, permissionId: string): ApprovalRecord | null;
    findPendingByChat(chatKey: string): ApprovalRecord[];
    findPendingBySession(sessionId: string): ApprovalRecord[];
    findPendingByMessage(chatKey: string, qqMessageId: string): ApprovalRecord | null;
    listPending(chatKey?: string): ApprovalRecord[];
    listRecent(chatKey: string, limit: number): ApprovalRecord[];
    update(id: string, update: ApprovalUpdate): void;
    /** Delete non-pending approvals requested before `before`; returns the deleted count. */
    prune(before: number): number;
  };
  audit: {
    record(entry: AuditEntry): void;
    listRecent(limit: number): AuditRecord[];
    query(input: AuditQuery): AuditQueryResult;
    prune(before: number): number;
  };
  traces: {
    createSpan(span: TraceSpanCreate): void;
    updateSpan(id: string, patch: TraceSpanUpdate): void;
    /** Returns the traced run with all spans, or null when the run has no trace. */
    get(runId: string): TraceDetail | null;
    listSpans(runId: string): TraceSpanRecord[];
    listSummaries(input: TraceQuery): TraceSummaryPage;
    /** Close every open span of a run; returns the number of spans updated. */
    closeOpenSpans(
      runId: string,
      at: number,
      status: TraceSpanStatus,
      closedBy?: "run_end" | "recovery",
    ): number;
    /** Run IDs that still own at least one open span. */
    listOpenRunIds(): string[];
  };
  usage: {
    recordPrompt(day: string, actorQq: number, projectId: string): void;
    addRunUsage(day: string, actorQq: number, projectId: string, usage: UsageDelta): void;
    getDaily(day: string, actorQq: number, projectId: string): DailyUsage;
    getActorDaily(day: string, actorQq: number): DailyUsage;
    getProjectDaily(day: string, projectId: string): DailyUsage;
    listDaily(day: string): DailyUsage[];
    queryRange(input: UsageRangeQuery): UsageRangeResult;
    recordEvent(ts: number, actorQq: number, projectId: string, kind: string): void;
    countEvents(actorQq: number, kind: string, since: number): number;
    pruneEvents(before: number): number;
  };
  seenMessages: {
    /** Returns true when the message has not been seen before. */
    mark(messageId: string, now: number): boolean;
    prune(before: number): number;
  };
  admin: {
    getUser(username: string): AdminUserRecord | null;
    createUser(record: AdminUserRecord): void;
    updatePassword(username: string, passwordHash: string, mustChange: boolean, now: number): void;
    createSession(record: AdminSessionInput): void;
    getSession(tokenHash: string): AdminSessionRecord | null;
    touchSession(tokenHash: string, lastSeenAt: number, expiresAt: number): void;
    deleteSession(tokenHash: string): void;
    deleteSessions(username?: string): number;
    pruneSessions(now: number): number;
  };
  ping(): boolean;
  close(): void;
}
