import type { RunRecord, RunStatus } from "./conversation.js";
import type { MessageTrigger } from "./message.js";

export type TraceSpanKind =
  | "run"
  | "stage"
  | "plugin"
  | "execution"
  | "llm"
  | "tool"
  | "permission"
  | "delivery";

export type TraceSpanStatus = "pending" | "running" | "waiting" | "ok" | "error" | "cancelled";

export interface TraceUsage {
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface TraceSpanRecord {
  id: string;
  runId: string;
  parentId: string | null;
  name: string;
  kind: TraceSpanKind;
  status: TraceSpanStatus;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  attributes: Record<string, unknown>;
  seq: number;
}

export interface TraceSpanCreate {
  id: string;
  runId: string;
  parentId: string | null;
  name: string;
  kind: TraceSpanKind;
  status: TraceSpanStatus;
  startedAt: number;
  endedAt?: number | null;
  durationMs?: number | null;
  attributes: Record<string, unknown>;
  seq: number;
}

export interface TraceSpanUpdate {
  name?: string;
  status?: TraceSpanStatus;
  endedAt?: number | null;
  durationMs?: number | null;
  attributes?: Record<string, unknown>;
}

export interface TraceSummary {
  runId: string;
  chatKey: string;
  projectId: string;
  actorQq: number | null;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  agent: string | null;
  model: string | null;
  trigger: MessageTrigger | null;
  usage: TraceUsage | null;
  error: string | null;
  stopReason: string | null;
  spanCount: number;
  toolCount: number;
  contentStored: boolean;
}

export interface TraceDetail {
  run: RunRecord;
  summary: TraceSummary;
  spans: TraceSpanRecord[];
}

export interface TraceQuery {
  limit: number;
  offset?: number;
  /** Inclusive lower bound on run start time (ms). */
  from?: number;
  /** Inclusive upper bound on run start time (ms). */
  to?: number;
  status?: RunStatus;
  projectId?: string;
  actorQq?: number;
}

export interface TraceSummaryPage {
  entries: TraceSummary[];
  total: number;
  /** Projects that currently have at least one traced run. */
  projects: string[];
}
