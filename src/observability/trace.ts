import { Buffer } from "node:buffer";
import type { Logger } from "pino";
import { ulid } from "ulid";
import type { AppConfig } from "../config/schema.js";
import type { RunRecord, RunStatus } from "../domain/conversation.js";
import type { MessageTrigger } from "../domain/message.js";
import type {
  TraceSpanCreate,
  TraceSpanKind,
  TraceSpanRecord,
  TraceSpanStatus,
  TraceSpanUpdate,
  TraceUsage,
} from "../domain/trace.js";
import type { AgentEvent, AgentToolCall } from "../ports/agent.js";
import type { StorePort } from "../ports/store.js";

const MAX_SPANS_PER_RUN = 500;
const MAX_ATTRIBUTES_BYTES = 32 * 1024;
const MAX_STRING_LENGTH = 4_000;
const MAX_PREVIEW_LENGTH = 8_000;
const MAX_ERROR_LENGTH = 500;
const MAX_ARRAY_LENGTH = 100;
const MAX_OBJECT_KEYS = 100;
const MAX_DEPTH = 8;
const MAX_PENDING_SUBMISSIONS = 500;
const MAX_SESSION_LINKS = 2_000;

const CONTENT_KEYS = new Set([
  "userText",
  "promptText",
  "rawText",
  "replyText",
  "inputPreview",
  "outputPreview",
  "textPreview",
  "captionPreview",
  "resultFiles",
  "input",
  "output",
  "content",
]);

const PREVIEW_KEYS = new Set([
  "inputPreview",
  "outputPreview",
  "textPreview",
  "captionPreview",
  "replyText",
  "userText",
  "promptText",
]);

/** Minimal active-run shape needed by the trace recorder (structurally ActiveRun). */
export interface TraceActiveRun {
  record: RunRecord;
  message: { text: string; images?: unknown[] };
  profile: { directory?: string } | null;
  recovering?: boolean;
  replyText: string | null;
  agentName?: string | null;
  modelRef?: string | null;
}

export interface PendingProfileStage {
  plugins: string[];
  startedAt: number;
  endedAt: number;
  durationMs: number;
}

export interface PendingBeforePromptStage {
  plugins: string[];
  injectedChars: number;
  originalInjectedChars?: number;
  truncated: boolean;
  startedAt: number;
  endedAt: number;
  durationMs: number;
}

export interface PendingSubmission {
  trigger: MessageTrigger | null;
  queued: boolean;
  inputChars: number;
  inputImages: number;
  promptChars: number;
  userText?: string;
  promptText?: string;
  profileResolve?: PendingProfileStage;
  beforePrompt?: PendingBeforePromptStage;
}

export interface TraceSpanInput {
  name: string;
  kind: TraceSpanKind;
  parentId?: string | null;
  attributes?: Record<string, unknown>;
  status?: TraceSpanStatus;
  startedAt?: number;
}

export interface TraceWithSpanInput<T> extends TraceSpanInput {
  finishAttributes?: (result: T) => Record<string, unknown> | undefined;
  finishStatus?: (result: T) => TraceSpanStatus | undefined;
}

export interface FinishRunInput {
  runId: string;
  status: RunStatus;
  finishedAt?: number;
  usage?: TraceUsage | null;
  error?: string | null;
  stopReason?: string | null;
  metadata?: { agent: string | null; model: string | null } | null;
  phases?: Record<string, number> | null;
  replyText?: string | null;
}

interface SpanState {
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

interface RunTraceState {
  runId: string;
  rootId: string;
  rootAttrs: Record<string, unknown>;
  seq: number;
  spanCount: number;
  truncatedWarned: boolean;
  waitSpanId: string | null;
  sessions: Set<string>;
  spans: Map<string, SpanState>;
  executionBySession: Map<string, string>;
  stepByKey: Map<string, string>;
  toolByCallId: Map<string, string>;
  permissionByKey: Map<string, string>;
}

interface NewSpanInput extends TraceSpanInput {
  parentId: string | null;
  endedAt?: number | null;
  durationMs?: number | null;
}

interface SanitizeContext {
  truncated: boolean;
}

interface SanitizeOptions {
  contentStored: boolean;
  redactKeys: Set<string>;
  envSecrets: string[];
}

type JsonRecord = Record<string, unknown>;

/** Best-effort span recorder backed by SQLite; failures only log warnings. */
export class TraceTrail {
  readonly #config: AppConfig;
  readonly #store: StorePort;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #pending = new Map<string, PendingSubmission>();
  readonly #runs = new Map<string, RunTraceState>();
  readonly #sessionToRun = new Map<string, string>();
  readonly #childToParent = new Map<string, string>();

  constructor(options: {
    config: AppConfig;
    store: StorePort;
    logger: Logger;
    now?: () => number;
  }) {
    this.#config = options.config;
    this.#store = options.store;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
  }

  /** Remember pre-queue plugin timing until the run actually starts. */
  prepareSubmission(runId: string, pending: PendingSubmission): void {
    try {
      this.#pending.set(runId, pending);
      while (this.#pending.size > MAX_PENDING_SUBMISSIONS) {
        const oldest = this.#pending.keys().next().value;
        if (typeof oldest !== "string") break;
        this.#pending.delete(oldest);
      }
    } catch (error) {
      this.#warn(error, { runId });
    }
  }

  startRun(active: TraceActiveRun): void {
    const runId = active.record.id;
    try {
      if (this.#runs.has(runId)) return;
      const pending = this.#pending.get(runId);
      this.#pending.delete(runId);
      const recovered = active.recovering === true;
      const existing = this.#loadExistingState(runId);
      if (existing !== null) {
        this.#runs.set(runId, existing);
        const patch: JsonRecord = {
          recovered: true,
          contentStored: this.#contentStored(),
        };
        if (pending !== undefined) {
          const base = this.#rootBaseAttributes(active, pending, true);
          for (const [key, value] of Object.entries(base)) {
            if (value === null) continue;
            if (Array.isArray(value) && value.length === 0) continue;
            patch[key] = value;
          }
          if (base.trigger !== null) patch.trigger = base.trigger;
        }
        if (active.agentName !== undefined && active.agentName !== null) {
          patch.agent = active.agentName;
        }
        if (active.modelRef !== undefined && active.modelRef !== null) {
          patch.model = active.modelRef;
        }
        this.#mergeRootAttributes(existing, patch);
        const rootSpan = existing.spans.get(existing.rootId);
        if (
          rootSpan !== undefined &&
          (rootSpan.status !== "running" || rootSpan.endedAt !== null)
        ) {
          this.#updateSpanRecord(existing, rootSpan, {
            status: "running",
            endedAt: null,
            durationMs: null,
          });
        }
        if (pending !== undefined) this.#createPendingPluginSpans(existing, pending);
        return;
      }
      const state = this.#emptyState(runId, ulid());
      this.#runs.set(runId, state);
      const startedAt = active.record.startedAt;
      const rootAttrs = this.#rootBaseAttributes(active, pending, recovered);
      const root = this.#createSpan(state, {
        name: "run",
        kind: "run",
        parentId: null,
        status: "running",
        startedAt,
        attributes: rootAttrs,
      });
      if (root === null) {
        this.#runs.delete(runId);
        return;
      }
      state.rootId = root.id;
      state.rootAttrs = root.attributes;
      const startedNow = Math.max(startedAt, this.#now());
      this.#createSpan(state, {
        name: "stage.queue.wait",
        kind: "stage",
        parentId: root.id,
        status: "ok",
        startedAt,
        endedAt: startedNow,
        durationMs: Math.max(0, startedNow - startedAt),
        attributes: {
          queued: pending?.queued ?? false,
          ...(recovered ? { recovered: true } : {}),
        },
      });
      if (pending !== undefined) this.#createPendingPluginSpans(state, pending);
    } catch (error) {
      this.#warn(error, { runId });
    }
  }

  finishRun(input: FinishRunInput): void {
    const runId = input.runId;
    const finishedAt = input.finishedAt ?? this.#now();
    const rootStatus = rootStatusForRun(input.status);
    try {
      const state = this.#runs.get(runId);
      if (state !== undefined) {
        const patch: JsonRecord = {
          contentStored: this.#contentStored(),
          ...(input.metadata !== undefined && input.metadata !== null
            ? {
                ...(input.metadata.agent !== null ? { agent: input.metadata.agent } : {}),
                ...(input.metadata.model !== null ? { model: input.metadata.model } : {}),
              }
            : {}),
          ...(input.usage !== undefined && input.usage !== null
            ? { usage: normalizeUsage(input.usage) }
            : {}),
          ...(input.error !== undefined && input.error !== null && input.error.length > 0
            ? { error: this.#errorSummary(input.error) }
            : {}),
          ...(input.stopReason !== undefined &&
          input.stopReason !== null &&
          input.stopReason.length > 0
            ? { stopReason: input.stopReason }
            : {}),
          ...(input.phases !== undefined && input.phases !== null
            ? { phases: normalizePhases(input.phases) }
            : {}),
        };
        if (typeof input.replyText === "string") {
          patch.replyChars = input.replyText.length;
          patch.replyText = input.replyText;
        }
        const root = state.spans.get(state.rootId);
        if (root !== undefined) {
          try {
            const merged = this.#buildAttributes({ ...root.attributes, ...patch });
            const durationMs = Math.max(0, finishedAt - root.startedAt);
            const update: TraceSpanUpdate = {
              status: rootStatus,
              endedAt: finishedAt,
              durationMs,
              attributes: merged,
            };
            this.#store.traces.updateSpan(root.id, update);
            root.status = rootStatus;
            root.endedAt = finishedAt;
            root.durationMs = durationMs;
            root.attributes = merged;
            state.rootAttrs = merged;
          } catch (error) {
            this.#warn(error, { runId });
          }
        }
      }
      try {
        this.#store.traces.closeOpenSpans(runId, finishedAt, rootStatus, "run_end");
      } catch (error) {
        this.#warn(error, { runId });
      }
    } catch (error) {
      this.#warn(error, { runId });
    } finally {
      this.#cleanupRun(runId);
    }
  }

  async withSpan<T>(
    runId: string,
    input: TraceWithSpanInput<T>,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    let span: SpanState | null = null;
    let state: RunTraceState | null = null;
    let isWait = false;
    try {
      state = this.#runs.get(runId) ?? null;
      if (state !== null) {
        span = this.#createSpan(state, {
          name: input.name,
          kind: input.kind,
          ...(input.parentId !== undefined
            ? { parentId: input.parentId }
            : { parentId: state.rootId }),
          ...(input.status !== undefined ? { status: input.status } : {}),
          startedAt: input.startedAt ?? this.#now(),
          attributes: input.attributes ?? {},
        });
        if (span !== null && input.name === "stage.agent.wait") {
          isWait = true;
          state.waitSpanId = span.id;
        }
      }
    } catch (error) {
      this.#warn(error, { runId });
      span = null;
    }
    try {
      const result = await fn();
      if (span !== null && state !== null) {
        try {
          const finishAttrs = input.finishAttributes?.(result);
          const finishStatus = input.finishStatus?.(result) ?? "ok";
          this.#endSpan(state, span.id, finishStatus, this.#now(), finishAttrs);
        } catch (error) {
          this.#warn(error, { runId });
        }
      }
      return result;
    } catch (error) {
      if (span !== null && state !== null) {
        try {
          const status = isCancellationError(error) ? "cancelled" : "error";
          this.#endSpan(state, span.id, status, this.#now(), {
            error: this.#errorSummary(error),
          });
        } catch (traceError) {
          this.#warn(traceError, { runId });
        }
      }
      throw error;
    } finally {
      if (isWait && state !== null && span !== null && state.waitSpanId === span.id) {
        state.waitSpanId = null;
      }
    }
  }

  bindSession(runId: string, sessionId: string): void {
    try {
      const state = this.#runs.get(runId);
      if (state === undefined) return;
      this.#sessionToRun.set(sessionId, runId);
      state.sessions.add(sessionId);
      this.#trimMap(this.#sessionToRun, MAX_SESSION_LINKS);
    } catch (error) {
      this.#warn(error, { runId });
    }
  }

  unbindRun(runId: string): void {
    try {
      this.#cleanupRun(runId);
    } catch (error) {
      this.#warn(error, { runId });
    }
  }

  observeAgentEvent(event: AgentEvent): void {
    try {
      this.#handleAgentEvent(event);
    } catch (error) {
      this.#warn(error, { eventType: typeof event?.type === "string" ? event.type : undefined });
    }
  }

  recordToolReconciliation(runId: string, toolCalls: AgentToolCall[]): void {
    try {
      if (toolCalls.length === 0) return;
      const state = this.#runs.get(runId);
      if (state === undefined) return;
      const knownCallIds = new Map<string, string>();
      for (const [callId, spanId] of state.toolByCallId) knownCallIds.set(callId, spanId);
      let dbSpans: TraceSpanRecord[] | null = null;
      for (const call of toolCalls) {
        if (typeof call.id !== "string" || call.id.length === 0) continue;
        if (typeof call.name !== "string" || call.name.length === 0) continue;
        let existingId = knownCallIds.get(call.id);
        if (existingId === undefined) {
          dbSpans ??= this.#store.traces.listSpans(runId);
          const found = dbSpans.find(
            (span) =>
              span.kind === "tool" &&
              typeof span.attributes.callId === "string" &&
              span.attributes.callId === call.id,
          );
          if (found !== undefined) {
            existingId = found.id;
            knownCallIds.set(call.id, found.id);
            state.toolByCallId.set(call.id, found.id);
            if (!state.spans.has(found.id)) {
              state.spans.set(found.id, toSpanState(found));
            }
          }
        }
        if (existingId !== undefined) {
          this.#reconcileExistingToolSpan(state, existingId, call);
        } else {
          const created = this.#createReconciledToolSpan(state, call);
          if (created !== null) {
            state.toolByCallId.set(call.id, created.id);
            knownCallIds.set(call.id, created.id);
          }
        }
      }
    } catch (error) {
      this.#warn(error, { runId });
    }
  }

  closeOrphanSpans(): number {
    try {
      const runIds = this.#store.traces.listOpenRunIds();
      let closed = 0;
      for (const runId of runIds) {
        if (this.#runs.has(runId)) continue;
        try {
          const run = this.#store.runs.get(runId);
          if (run === null) continue;
          const status = isTerminalStatus(run.status) ? rootStatusForRun(run.status) : "cancelled";
          closed += this.#store.traces.closeOpenSpans(runId, this.#now(), status, "recovery");
        } catch (error) {
          this.#warn(error, { runId });
        }
      }
      return closed;
    } catch (error) {
      this.#warn(error, {});
      return 0;
    }
  }

  #handleAgentEvent(event: AgentEvent): void {
    if (event === null || typeof event !== "object" || typeof event.type !== "string") return;
    const data = isRecord(event.data) ? event.data : {};
    const eventSessionId =
      typeof event.sessionId === "string" && event.sessionId.length > 0
        ? event.sessionId
        : (stringField(data, "sessionID") ?? stringField(data, "sessionId"));
    if (eventSessionId === null) return;
    const sessionId = eventSessionId;
    if (
      typeof data.parentID === "string" &&
      data.parentID.length > 0 &&
      data.parentID !== sessionId
    ) {
      this.#trackChildSession(sessionId, data.parentID);
    }
    const runId = this.#resolveRunIdForSession(sessionId);
    if (runId === null) return;
    const state = this.#runs.get(runId);
    if (state === undefined) return;
    const at = finiteNumber(event.receivedAt) ?? this.#now();
    switch (event.type) {
      case "session.execution.started":
        this.#onExecutionStarted(state, sessionId, at);
        break;
      case "session.execution.succeeded":
        this.#closeExecution(state, sessionId, "ok", at, {});
        break;
      case "session.execution.failed":
        this.#closeExecution(state, sessionId, "error", at, {
          error: this.#errorSummary(data.error),
        });
        break;
      case "session.execution.interrupted": {
        const reason = typeof data.reason === "string" ? data.reason : "interrupted";
        this.#closeExecution(state, sessionId, "cancelled", at, { reason });
        break;
      }
      case "session.step.started":
        this.#onStepStarted(state, sessionId, data, at);
        break;
      case "session.step.ended":
        this.#onStepEnded(state, sessionId, data, at, "ok");
        break;
      case "session.step.failed":
        this.#onStepEnded(state, sessionId, data, at, "error");
        break;
      case "session.tool.input.started":
        this.#onToolInputStarted(state, sessionId, data, at);
        break;
      case "session.tool.input.ended":
        this.#onToolInputEnded(state, sessionId, data);
        break;
      case "session.tool.called":
        this.#onToolCalled(state, sessionId, data);
        break;
      case "session.tool.progress":
        this.#onToolProgress(state, data);
        break;
      case "session.tool.success":
        this.#onToolFinished(state, sessionId, data, at, "ok");
        break;
      case "session.tool.failed":
        this.#onToolFinished(state, sessionId, data, at, "error");
        break;
      case "permission.asked":
        this.#onPermissionAsked(state, sessionId, data, at);
        break;
      case "permission.replied":
        this.#onPermissionReplied(state, sessionId, data, at);
        break;
      case "session.retry.scheduled":
        this.#onRetryScheduled(state, sessionId, data, at);
        break;
      default:
        break;
    }
  }

  #onExecutionStarted(state: RunTraceState, sessionId: string, at: number): void {
    const existingId = state.executionBySession.get(sessionId);
    if (existingId !== undefined) {
      const existing = state.spans.get(existingId);
      if (existing !== undefined && existing.endedAt === null) {
        this.#endSpan(state, existingId, "cancelled", at, { superseded: true });
      }
    }
    const parentId = state.waitSpanId ?? state.rootId;
    const span = this.#createSpan(state, {
      name: "execution",
      kind: "execution",
      parentId,
      status: "running",
      startedAt: at,
      attributes: { sessionId },
    });
    if (span !== null) state.executionBySession.set(sessionId, span.id);
  }

  #closeExecution(
    state: RunTraceState,
    sessionId: string,
    status: TraceSpanStatus,
    at: number,
    attrs: JsonRecord,
  ): void {
    const spanId = state.executionBySession.get(sessionId);
    if (spanId === undefined) return;
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    this.#endSpan(state, spanId, status, at, attrs);
  }

  #onStepStarted(state: RunTraceState, sessionId: string, data: JsonRecord, at: number): void {
    const assistantMessageId = stringField(data, "assistantMessageID");
    if (assistantMessageId === null) {
      this.#debugMalformed(state, "session.step.started");
      return;
    }
    const key = `${sessionId}:${assistantMessageId}`;
    const existingId = state.stepByKey.get(key);
    if (existingId !== undefined) {
      const existing = state.spans.get(existingId);
      if (existing !== undefined && existing.endedAt === null) return;
    }
    const execution = state.executionBySession.get(sessionId);
    const executionSpan = execution !== undefined ? state.spans.get(execution) : undefined;
    const parentId =
      execution !== undefined && executionSpan !== undefined && executionSpan.endedAt === null
        ? execution
        : (state.waitSpanId ?? state.rootId);
    const agent = stringField(data, "agent");
    const modelRef = parseEventModel(data.model);
    const attrs: JsonRecord = {
      assistantMessageId,
      sessionId,
      ...(agent !== null ? { agent } : {}),
      ...(modelRef !== null
        ? {
            model: modelRef.ref,
            ...(modelRef.providerId !== null ? { providerId: modelRef.providerId } : {}),
            ...(modelRef.modelId !== null ? { modelId: modelRef.modelId } : {}),
          }
        : {}),
    };
    const span = this.#createSpan(state, {
      name: "llm.step",
      kind: "llm",
      parentId,
      status: "running",
      startedAt: at,
      attributes: attrs,
    });
    if (span === null) return;
    state.stepByKey.set(key, span.id);
    const rootPatch: JsonRecord = {};
    if (agent !== null && state.rootAttrs.agent !== agent) rootPatch.agent = agent;
    if (modelRef !== null && state.rootAttrs.model !== modelRef.ref) rootPatch.model = modelRef.ref;
    if (Object.keys(rootPatch).length > 0) this.#mergeRootAttributes(state, rootPatch);
  }

  #onStepEnded(
    state: RunTraceState,
    sessionId: string,
    data: JsonRecord,
    at: number,
    status: TraceSpanStatus,
  ): void {
    const assistantMessageId = stringField(data, "assistantMessageID");
    if (assistantMessageId === null) {
      this.#debugMalformed(state, "session.step.ended");
      return;
    }
    const spanId = state.stepByKey.get(`${sessionId}:${assistantMessageId}`);
    if (spanId === undefined) {
      this.#debugMalformed(state, "session.step.ended");
      return;
    }
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    const attrs: JsonRecord = {};
    const finish = stringField(data, "finish");
    if (finish !== null) attrs.finish = finish;
    const cost = finiteNumber(data.cost);
    if (cost !== null) attrs.cost = cost;
    const tokens = parseUsageTokens(data.tokens);
    if (tokens !== null) attrs.tokens = tokens;
    if (Array.isArray(data.files)) {
      attrs.files = data.files
        .filter((item): item is string => typeof item === "string")
        .slice(0, 50)
        .map((item) => item.slice(0, 500));
    }
    if (status === "error") attrs.error = this.#errorSummary(data.error);
    this.#endSpan(state, spanId, status, at, attrs);
  }

  #onToolInputStarted(state: RunTraceState, sessionId: string, data: JsonRecord, at: number): void {
    const callId = stringField(data, "id");
    const toolName = stringField(data, "name");
    if (callId === null || toolName === null) {
      this.#debugMalformed(state, "session.tool.input.started");
      return;
    }
    const existingId = state.toolByCallId.get(callId);
    if (existingId !== undefined) {
      const existing = state.spans.get(existingId);
      if (existing !== undefined && existing.endedAt === null) return;
    }
    const assistantMessageId = stringField(data, "assistantMessageID");
    const parentId = this.#toolParent(state, sessionId, assistantMessageId);
    const metadata = extractToolMetadata(data);
    const mcp = classifyToolSource(toolName, metadata);
    const attrs: JsonRecord = {
      toolName,
      callId,
      sessionId,
      executed: false,
      source: mcp.source,
      ...(mcp.mcpServer !== undefined ? { mcpServer: mcp.mcpServer } : {}),
      ...(assistantMessageId !== null ? { assistantMessageId } : {}),
    };
    const span = this.#createSpan(state, {
      name: spanToolName(toolName),
      kind: "tool",
      parentId,
      status: "running",
      startedAt: at,
      attributes: attrs,
    });
    if (span !== null) state.toolByCallId.set(callId, span.id);
  }

  #onToolInputEnded(state: RunTraceState, sessionId: string, data: JsonRecord): void {
    const callId = stringField(data, "id");
    const text = typeof data.text === "string" ? data.text : null;
    if (callId === null || text === null) {
      this.#debugMalformed(state, "session.tool.input.ended");
      return;
    }
    const spanId = state.toolByCallId.get(callId);
    if (spanId === undefined) return;
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    const parsed = tryParseJson(text);
    const attrs: JsonRecord = {
      inputChars: text.length,
      inputPreview: isRecord(parsed) ? parsed : text,
    };
    if (isRecord(parsed)) {
      attrs.inputKeys = Object.keys(parsed)
        .slice(0, 50)
        .map((key) => key.slice(0, 100));
    }
    void sessionId;
    this.#mergeSpanAttributes(state, spanId, attrs);
  }

  #onToolCalled(state: RunTraceState, sessionId: string, data: JsonRecord): void {
    const callId = stringField(data, "id");
    if (callId === null) {
      this.#debugMalformed(state, "session.tool.called");
      return;
    }
    const spanId = state.toolByCallId.get(callId);
    if (spanId === undefined) return;
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    const input = data.input;
    const attrs: JsonRecord = {
      executed: data.executed === true,
      ...(input !== undefined
        ? {
            inputChars: stringifyLength(input),
            inputPreview: input,
            ...(isRecord(input)
              ? {
                  inputKeys: Object.keys(input)
                    .slice(0, 50)
                    .map((key) => key.slice(0, 100)),
                }
              : {}),
          }
        : {}),
    };
    const metadata = extractToolMetadata(data);
    const toolName = stringField(span.attributes, "toolName") ?? "";
    const mcp = classifyToolSource(toolName, metadata);
    if (mcp.source === "mcp") {
      attrs.source = "mcp";
      if (mcp.mcpServer !== undefined) attrs.mcpServer = mcp.mcpServer;
    }
    if (metadata !== undefined) attrs.metadataKeys = listMetadataKeys(metadata);
    void sessionId;
    this.#mergeSpanAttributes(state, spanId, attrs);
  }

  #onToolProgress(state: RunTraceState, data: JsonRecord): void {
    const callId = stringField(data, "id");
    if (callId === null) return;
    const spanId = state.toolByCallId.get(callId);
    if (spanId === undefined) return;
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    const current =
      typeof span.attributes.progressEvents === "number" ? span.attributes.progressEvents : 0;
    span.attributes = { ...span.attributes, progressEvents: current + 1 };
  }

  #onToolFinished(
    state: RunTraceState,
    sessionId: string,
    data: JsonRecord,
    at: number,
    status: TraceSpanStatus,
  ): void {
    const callId = stringField(data, "id");
    if (callId === null) {
      this.#debugMalformed(state, status === "ok" ? "session.tool.success" : "session.tool.failed");
      return;
    }
    const spanId = state.toolByCallId.get(callId);
    if (spanId === undefined) {
      this.#debugMalformed(state, status === "ok" ? "session.tool.success" : "session.tool.failed");
      return;
    }
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    const content = Array.isArray(data.content) ? data.content : [];
    let textChars = 0;
    const texts: string[] = [];
    const partTypes = new Set<string>();
    const files: Array<{ uri: string; mime: string; name?: string }> = [];
    let fileCount = 0;
    for (const part of content) {
      if (!isRecord(part)) continue;
      const type = typeof part.type === "string" ? part.type : "unknown";
      if (partTypes.size < 10) partTypes.add(type);
      if (type === "text" && typeof part.text === "string") {
        texts.push(part.text);
        textChars += part.text.length;
      } else if (type === "file") {
        fileCount += 1;
        if (files.length < 20) {
          const uri = typeof part.uri === "string" ? part.uri.slice(0, 500) : "";
          const mime = typeof part.mime === "string" ? part.mime.slice(0, 120) : "";
          const name = typeof part.name === "string" ? part.name.slice(0, 200) : undefined;
          files.push({ uri, mime, ...(name !== undefined ? { name } : {}) });
        }
      }
    }
    const metadata = extractToolMetadata(data);
    const toolName = stringField(span.attributes, "toolName") ?? "";
    const mcp = classifyToolSource(toolName, metadata);
    const attrs: JsonRecord = {
      executed: data.executed === undefined ? true : data.executed === true,
      outputChars: textChars,
      resultPartTypes: [...partTypes],
      resultFileCount: fileCount,
      ...(texts.length > 0 ? { outputPreview: texts.join("") } : {}),
      ...(this.#contentStored() && files.length > 0 ? { resultFiles: files } : {}),
      ...(metadata !== undefined ? { metadataKeys: listMetadataKeys(metadata) } : {}),
      ...(mcp.source === "mcp"
        ? {
            source: "mcp",
            ...(mcp.mcpServer !== undefined ? { mcpServer: mcp.mcpServer } : {}),
          }
        : {}),
    };
    if (status === "error") {
      attrs.error = this.#errorSummary(data.error);
    }
    void sessionId;
    this.#endSpan(state, spanId, status, at, attrs);
  }

  #onPermissionAsked(state: RunTraceState, sessionId: string, data: JsonRecord, at: number): void {
    const requestId = stringField(data, "id") ?? stringField(data, "requestID");
    const action = stringField(data, "action");
    if (requestId === null || action === null) {
      this.#debugMalformed(state, "permission.asked");
      return;
    }
    const key = `${sessionId}:${requestId}`;
    const existingId = state.permissionByKey.get(key);
    if (existingId !== undefined) {
      const existing = state.spans.get(existingId);
      if (existing !== undefined && existing.endedAt === null) return;
    }
    const execution = state.executionBySession.get(sessionId);
    const executionSpan = execution !== undefined ? state.spans.get(execution) : undefined;
    const parentId =
      execution !== undefined && executionSpan !== undefined && executionSpan.endedAt === null
        ? execution
        : (state.waitSpanId ?? state.rootId);
    const contentStored = this.#contentStored();
    const resources =
      contentStored && Array.isArray(data.resources)
        ? data.resources
            .filter((item): item is string => typeof item === "string")
            .slice(0, 20)
            .map((item) => item.slice(0, 500))
        : [];
    const resourceCount = Array.isArray(data.resources) ? data.resources.length : 0;
    const message =
      contentStored && typeof data.message === "string" ? data.message.slice(0, 500) : undefined;
    let source: JsonRecord | undefined;
    if (isRecord(data.source)) {
      const type = typeof data.source.type === "string" ? data.source.type : null;
      const messageId =
        typeof data.source.messageID === "string"
          ? data.source.messageID
          : typeof data.source.messageId === "string"
            ? data.source.messageId
            : null;
      const id = typeof data.source.id === "string" ? data.source.id : null;
      if (type !== null || messageId !== null || id !== null) {
        source = {
          ...(type !== null ? { type } : {}),
          ...(messageId !== null ? { messageId } : {}),
          ...(id !== null ? { id } : {}),
        };
      }
    }
    const attrs: JsonRecord = {
      approvalRequestId: requestId,
      action,
      sessionId,
      resourceCount,
      ...(contentStored && resources.length > 0 ? { resources } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(source !== undefined ? { source } : {}),
    };
    const span = this.#createSpan(state, {
      name: `permission.${action.slice(0, 100)}`,
      kind: "permission",
      parentId,
      status: "waiting",
      startedAt: at,
      attributes: attrs,
    });
    if (span !== null) state.permissionByKey.set(key, span.id);
  }

  #onPermissionReplied(
    state: RunTraceState,
    sessionId: string,
    data: JsonRecord,
    at: number,
  ): void {
    const requestId = stringField(data, "requestID") ?? stringField(data, "id");
    if (requestId === null) {
      this.#debugMalformed(state, "permission.replied");
      return;
    }
    const spanId = state.permissionByKey.get(`${sessionId}:${requestId}`);
    if (spanId === undefined) return;
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    const reply = stringField(data, "reply") ?? "unknown";
    const status: TraceSpanStatus = reply === "reject" ? "cancelled" : "ok";
    this.#endSpan(state, spanId, status, at, { reply });
  }

  #onRetryScheduled(state: RunTraceState, sessionId: string, data: JsonRecord, at: number): void {
    const executionId = state.executionBySession.get(sessionId);
    if (executionId === undefined) return;
    const execution = state.spans.get(executionId);
    if (execution === undefined || execution.endedAt !== null) return;
    const retries =
      typeof execution.attributes.retries === "number" ? execution.attributes.retries : 0;
    this.#mergeSpanAttributes(state, executionId, {
      retries: retries + 1,
      lastRetryError: this.#errorSummary(data.error),
      lastRetryAt: finiteNumber(data.at) ?? at,
      ...(typeof data.attempt === "number" ? { lastRetryAttempt: data.attempt } : {}),
    });
  }

  #toolParent(state: RunTraceState, sessionId: string, assistantMessageId: string | null): string {
    if (assistantMessageId !== null) {
      const stepId = state.stepByKey.get(`${sessionId}:${assistantMessageId}`);
      if (stepId !== undefined) {
        const step = state.spans.get(stepId);
        if (step !== undefined) return stepId;
      }
    }
    const executionId = state.executionBySession.get(sessionId);
    if (executionId !== undefined) {
      const execution = state.spans.get(executionId);
      if (execution !== undefined) return executionId;
    }
    return state.waitSpanId ?? state.rootId;
  }

  #reconcileExistingToolSpan(state: RunTraceState, spanId: string, call: AgentToolCall): void {
    const span = state.spans.get(spanId);
    if (span === undefined) return;
    const attrs: JsonRecord = {};
    if (call.input !== undefined && span.attributes.inputChars === undefined) {
      attrs.inputChars = stringifyLength(call.input);
      attrs.inputPreview = call.input;
      if (isRecord(call.input)) {
        attrs.inputKeys = Object.keys(call.input)
          .slice(0, 50)
          .map((key) => key.slice(0, 100));
      }
    }
    if (call.outputPreview !== undefined && span.attributes.outputChars === undefined) {
      attrs.outputChars = call.outputPreview.length;
      attrs.outputPreview = call.outputPreview;
    }
    if (
      call.errorPreview !== undefined &&
      span.attributes.error === undefined &&
      (span.endedAt === null || span.status === "error")
    ) {
      attrs.error = this.#errorSummary(call.errorPreview);
    }
    if (call.metadata !== undefined && span.attributes.metadataKeys === undefined) {
      attrs.metadataKeys = listMetadataKeys(call.metadata);
    }
    const mcp = classifyToolSource(
      stringField(span.attributes, "toolName") ?? call.name,
      call.metadata,
    );
    if (mcp.source === "mcp" && span.attributes.source !== "mcp") {
      attrs.source = "mcp";
      if (mcp.mcpServer !== undefined) attrs.mcpServer = mcp.mcpServer;
    }
    if (span.endedAt === null) {
      const status = statusForToolCall(call);
      const endedAt =
        call.completed ?? call.ran ?? (status === "ok" || status === "error" ? call.created : null);
      attrs.reconciled = true;
      if (endedAt !== null && endedAt >= span.startedAt) {
        this.#endSpan(state, spanId, status, endedAt, attrs);
      } else {
        this.#mergeSpanAttributes(state, spanId, attrs);
      }
      return;
    }
    if (Object.keys(attrs).length > 0) this.#mergeSpanAttributes(state, spanId, attrs);
  }

  #createReconciledToolSpan(state: RunTraceState, call: AgentToolCall): SpanState | null {
    const assistantMessageId = call.assistantMessageId;
    // Match the step across all sessions: a session may have been recreated
    // during the run, so state.sessions insertion order is not authoritative.
    let stepId: string | null = null;
    if (assistantMessageId !== undefined) {
      for (const [key, candidate] of state.stepByKey) {
        if (!key.endsWith(`:${assistantMessageId}`)) continue;
        if (state.spans.has(candidate)) {
          stepId = candidate;
          break;
        }
      }
    }
    const parentId = stepId ?? state.waitSpanId ?? state.rootId;
    const status = statusForToolCall(call);
    const startedAt = call.ran ?? call.created;
    const endedAt =
      call.completed ??
      (status === "ok" || status === "error" ? Math.max(startedAt, call.created) : null);
    const mcp = classifyToolSource(call.name, call.metadata);
    const attrs: JsonRecord = {
      toolName: call.name,
      callId: call.id,
      executed: call.status !== "streaming",
      source: mcp.source,
      ...(mcp.mcpServer !== undefined ? { mcpServer: mcp.mcpServer } : {}),
      reconciled: true,
      ...(assistantMessageId !== undefined ? { assistantMessageId } : {}),
      ...(call.input !== undefined
        ? {
            inputChars: stringifyLength(call.input),
            inputPreview: call.input,
            ...(isRecord(call.input)
              ? {
                  inputKeys: Object.keys(call.input)
                    .slice(0, 50)
                    .map((key) => key.slice(0, 100)),
                }
              : {}),
          }
        : {}),
      ...(call.outputPreview !== undefined
        ? { outputChars: call.outputPreview.length, outputPreview: call.outputPreview }
        : {}),
      ...(call.errorPreview !== undefined ? { error: this.#errorSummary(call.errorPreview) } : {}),
      ...(call.metadata !== undefined ? { metadataKeys: listMetadataKeys(call.metadata) } : {}),
    };
    const durationMs = endedAt !== null ? Math.max(0, endedAt - startedAt) : null;
    return this.#createSpan(state, {
      name: spanToolName(call.name),
      kind: "tool",
      parentId,
      status,
      startedAt,
      ...(endedAt !== null ? { endedAt } : {}),
      ...(durationMs !== null ? { durationMs } : {}),
      attributes: attrs,
    });
  }

  #emptyState(runId: string, rootId: string): RunTraceState {
    return {
      runId,
      rootId,
      rootAttrs: {},
      seq: 1,
      spanCount: 0,
      truncatedWarned: false,
      waitSpanId: null,
      sessions: new Set(),
      spans: new Map(),
      executionBySession: new Map(),
      stepByKey: new Map(),
      toolByCallId: new Map(),
      permissionByKey: new Map(),
    };
  }

  #loadExistingState(runId: string): RunTraceState | null {
    const spans = this.#store.traces.listSpans(runId);
    if (spans.length === 0) return null;
    const root = spans.find((span) => span.kind === "run" && span.parentId === null);
    if (root === undefined) return null;
    let maxSeq = 0;
    const state = this.#emptyState(runId, root.id);
    state.rootAttrs = root.attributes;
    state.spanCount = spans.length;
    for (const span of spans) {
      maxSeq = Math.max(maxSeq, span.seq);
      const copy = toSpanState(span);
      state.spans.set(copy.id, copy);
      if (copy.endedAt !== null) continue;
      const sid = stringField(copy.attributes, "sessionId");
      if (copy.kind === "execution" && sid !== null) state.executionBySession.set(sid, copy.id);
      if (copy.kind === "llm") {
        const msgId = stringField(copy.attributes, "assistantMessageId");
        if (sid !== null && msgId !== null) state.stepByKey.set(`${sid}:${msgId}`, copy.id);
      }
      if (copy.kind === "tool") {
        const callId = stringField(copy.attributes, "callId");
        if (callId !== null) state.toolByCallId.set(callId, copy.id);
      }
      if (copy.kind === "permission") {
        const reqId = stringField(copy.attributes, "approvalRequestId");
        if (sid !== null && reqId !== null) state.permissionByKey.set(`${sid}:${reqId}`, copy.id);
      }
    }
    state.seq = maxSeq + 1;
    return state;
  }

  #createPendingPluginSpans(state: RunTraceState, pending: PendingSubmission): void {
    if (pending.profileResolve !== undefined) {
      const stage = pending.profileResolve;
      this.#createSpan(state, {
        name: "plugin.resolveProfile",
        kind: "plugin",
        parentId: state.rootId,
        status: "ok",
        startedAt: stage.startedAt,
        endedAt: stage.endedAt,
        durationMs: Math.max(0, stage.endedAt - stage.startedAt),
        attributes: {
          plugins: stage.plugins,
          pluginIds: stage.plugins,
          durationMs: stage.durationMs,
        },
      });
    }
    if (pending.beforePrompt !== undefined) {
      const stage = pending.beforePrompt;
      this.#createSpan(state, {
        name: "plugin.beforePrompt",
        kind: "plugin",
        parentId: state.rootId,
        status: "ok",
        startedAt: stage.startedAt,
        endedAt: stage.endedAt,
        durationMs: Math.max(0, stage.endedAt - stage.startedAt),
        attributes: {
          plugins: stage.plugins,
          pluginIds: stage.plugins,
          injectedChars: stage.injectedChars,
          originalInjectedChars: stage.originalInjectedChars ?? stage.injectedChars,
          truncated: stage.truncated,
          durationMs: stage.durationMs,
        },
      });
    }
  }

  #rootBaseAttributes(
    active: TraceActiveRun,
    pending: PendingSubmission | undefined,
    recovered: boolean,
  ): JsonRecord {
    const contentStored = this.#contentStored();
    const now = this.#now();
    const attrs: JsonRecord = {
      trigger: normalizeTrigger(pending?.trigger ?? null),
      contentStored,
      inputChars: pending?.inputChars ?? active.message.text.length,
      inputImages: pending?.inputImages ?? active.message.images?.length ?? 0,
      promptChars: pending?.promptChars ?? active.message.text.length,
      profilePlugins: pending?.profileResolve?.plugins ?? [],
      pluginProfile: pending?.profileResolve?.plugins?.[0] ?? null,
      injectedPlugins: pending?.beforePrompt?.plugins ?? [],
      injectedChars: pending?.beforePrompt?.injectedChars ?? 0,
      originalInjectedChars:
        pending?.beforePrompt?.originalInjectedChars ?? pending?.beforePrompt?.injectedChars ?? 0,
      contextTruncated: pending?.beforePrompt?.truncated ?? false,
      queued: pending?.queued ?? false,
      agent: active.agentName ?? null,
      model: active.modelRef ?? null,
      phases: { queueWaitMs: Math.max(0, now - active.record.startedAt) },
      ...(recovered ? { recovered: true } : {}),
    };
    if (contentStored && pending?.userText !== undefined) attrs.userText = pending.userText;
    if (contentStored && pending?.promptText !== undefined) attrs.promptText = pending.promptText;
    return attrs;
  }

  #createSpan(state: RunTraceState, input: NewSpanInput): SpanState | null {
    if (state.spanCount >= MAX_SPANS_PER_RUN) {
      this.#markTruncated(state);
      return null;
    }
    const startedAt = input.startedAt ?? this.#now();
    const endedAt = input.endedAt ?? null;
    const durationMs =
      input.durationMs !== undefined && input.durationMs !== null
        ? Math.max(0, input.durationMs)
        : endedAt !== null
          ? Math.max(0, endedAt - startedAt)
          : null;
    const attributes = this.#buildAttributes(input.attributes ?? {});
    const seq = state.seq;
    const id = ulid();
    const record: TraceSpanCreate = {
      id,
      runId: state.runId,
      parentId: input.parentId,
      name: input.name,
      kind: input.kind,
      status: input.status ?? "running",
      startedAt,
      endedAt,
      durationMs,
      attributes,
      seq,
    };
    this.#store.traces.createSpan(record);
    const span: SpanState = {
      id,
      runId: state.runId,
      parentId: input.parentId,
      name: input.name,
      kind: input.kind,
      status: record.status,
      startedAt,
      endedAt,
      durationMs,
      attributes,
      seq,
    };
    state.seq += 1;
    state.spanCount += 1;
    state.spans.set(id, span);
    return span;
  }

  #endSpan(
    state: RunTraceState,
    spanId: string,
    status: TraceSpanStatus,
    at: number,
    extra?: JsonRecord,
  ): void {
    const span = state.spans.get(spanId);
    if (span === undefined || span.endedAt !== null) return;
    const merged = this.#buildAttributes(
      extra !== undefined ? { ...span.attributes, ...extra } : span.attributes,
    );
    const durationMs = Math.max(0, at - span.startedAt);
    this.#store.traces.updateSpan(span.id, {
      status,
      endedAt: at,
      durationMs,
      attributes: merged,
    });
    span.status = status;
    span.endedAt = at;
    span.durationMs = durationMs;
    span.attributes = merged;
  }

  #mergeSpanAttributes(state: RunTraceState, spanId: string, patch: JsonRecord): void {
    const span = state.spans.get(spanId);
    if (span === undefined) return;
    const merged = this.#buildAttributes({ ...span.attributes, ...patch });
    this.#store.traces.updateSpan(span.id, { attributes: merged });
    span.attributes = merged;
  }

  #mergeRootAttributes(state: RunTraceState, patch: JsonRecord): void {
    const root = state.spans.get(state.rootId);
    if (root === undefined) {
      state.rootAttrs = this.#buildAttributes({ ...state.rootAttrs, ...patch });
      return;
    }
    const merged = this.#buildAttributes({ ...root.attributes, ...patch });
    this.#store.traces.updateSpan(root.id, { attributes: merged });
    root.attributes = merged;
    state.rootAttrs = merged;
  }

  #updateSpanRecord(
    state: RunTraceState,
    span: SpanState,
    patch: {
      name?: string;
      status?: TraceSpanStatus;
      endedAt?: number | null;
      durationMs?: number | null;
      attributes?: Record<string, unknown>;
    },
  ): void {
    const update: TraceSpanUpdate = {};
    if (patch.name !== undefined) {
      span.name = patch.name;
      update.name = patch.name;
    }
    if (patch.status !== undefined) {
      span.status = patch.status;
      update.status = patch.status;
    }
    if (patch.endedAt !== undefined) {
      span.endedAt = patch.endedAt;
      update.endedAt = patch.endedAt;
    }
    if (patch.durationMs !== undefined) {
      span.durationMs = patch.durationMs;
      update.durationMs = patch.durationMs;
    }
    if (patch.attributes !== undefined) {
      const built = this.#buildAttributes(patch.attributes);
      span.attributes = built;
      update.attributes = built;
      if (span.id === state.rootId) state.rootAttrs = built;
    }
    this.#store.traces.updateSpan(span.id, update);
  }

  #markTruncated(state: RunTraceState): void {
    if (!state.truncatedWarned) {
      state.truncatedWarned = true;
      this.#logger.warn(
        { runId: state.runId, limit: MAX_SPANS_PER_RUN },
        "Trace span limit reached; further spans are ignored",
      );
    }
    if (state.rootAttrs.truncated !== true) {
      this.#mergeRootAttributes(state, { truncated: true });
    }
  }

  #cleanupRun(runId: string): void {
    const state = this.#runs.get(runId);
    this.#runs.delete(runId);
    this.#pending.delete(runId);
    if (state === undefined) return;
    for (const sessionId of state.sessions) {
      if (this.#sessionToRun.get(sessionId) === runId) this.#sessionToRun.delete(sessionId);
    }
    state.sessions.clear();
    state.spans.clear();
    state.executionBySession.clear();
    state.stepByKey.clear();
    state.toolByCallId.clear();
    state.permissionByKey.clear();
  }

  #trackChildSession(sessionId: string, parentId: string): void {
    let current = parentId;
    const seen = new Set<string>();
    for (let depth = 0; depth < 16; depth += 1) {
      if (current === sessionId) return;
      if (seen.has(current)) return;
      seen.add(current);
      const next = this.#childToParent.get(current);
      if (next === undefined) break;
      current = next;
    }
    this.#childToParent.set(sessionId, parentId);
    this.#trimMap(this.#childToParent, MAX_SESSION_LINKS);
  }

  #resolveRunIdForSession(sessionId: string): string | null {
    let current: string | undefined = sessionId;
    const seen = new Set<string>();
    for (let depth = 0; depth < 16; depth += 1) {
      if (current === undefined) return null;
      if (seen.has(current)) return null;
      seen.add(current);
      const runId = this.#sessionToRun.get(current);
      if (runId !== undefined) return runId;
      current = this.#childToParent.get(current);
    }
    return null;
  }

  #trimMap(map: Map<string, string>, limit: number): void {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (typeof oldest !== "string") break;
      map.delete(oldest);
    }
  }

  #contentStored(): boolean {
    return this.#config.logging.store_prompt_content === true;
  }

  #buildAttributes(raw: JsonRecord): JsonRecord {
    const contentStored = this.#contentStored();
    const redact = this.#config.logging.redact;
    const options: SanitizeOptions = {
      contentStored,
      redactKeys: collectRedactKeys(redact),
      envSecrets: collectEnvSecrets(redact),
    };
    const ctx: SanitizeContext = { truncated: false };
    const sanitized = sanitizeTraceValue(
      raw,
      options,
      ctx,
      0,
      new WeakSet<object>(),
      undefined,
      false,
    );
    const attrs: JsonRecord = isRecord(sanitized) ? sanitized : {};
    stringifyPreviewObjects(attrs, ctx);
    attrs.contentStored = contentStored;
    if (ctx.truncated) attrs.truncated = true;
    boundAttributesSize(attrs, ctx);
    if (ctx.truncated) attrs.truncated = true;
    attrs.contentStored = contentStored;
    return attrs;
  }

  #errorSummary(value: unknown): string {
    const secretValues = collectEnvSecrets(this.#config.logging.redact);
    let message: string;
    if (value instanceof Error) {
      message = value.message.length > 0 ? value.message : value.name;
    } else if (isRecord(value)) {
      const type = typeof value.type === "string" ? value.type : null;
      const text = typeof value.message === "string" ? value.message : null;
      message =
        type !== null && text !== null
          ? `${type}: ${text}`
          : (text ?? safeStringify(value).slice(0, MAX_ERROR_LENGTH));
    } else if (typeof value === "string") {
      message = value;
    } else {
      message = value === null || value === undefined ? "unknown error" : String(value);
    }
    const redacted = redactSecrets(message, secretValues);
    return redacted.length > MAX_ERROR_LENGTH ? redacted.slice(0, MAX_ERROR_LENGTH) : redacted;
  }

  #debugMalformed(state: RunTraceState, eventType: string): void {
    this.#logger.debug({ runId: state.runId, eventType }, "Ignoring malformed trace event");
  }

  #warn(error: unknown, context: { runId?: string; eventType?: string }): void {
    this.#logger.warn({ err: error, ...context }, "Trace recording failed");
  }
}

function toSpanState(span: TraceSpanRecord): SpanState {
  return {
    id: span.id,
    runId: span.runId,
    parentId: span.parentId,
    name: span.name,
    kind: span.kind,
    status: span.status,
    startedAt: span.startedAt,
    endedAt: span.endedAt,
    durationMs: span.durationMs,
    attributes: { ...span.attributes },
    seq: span.seq,
  };
}

function rootStatusForRun(status: RunStatus): TraceSpanStatus {
  if (status === "completed") return "ok";
  if (status === "failed") return "error";
  if (status === "running" || status === "waiting_permission" || status === "queued") {
    return "running";
  }
  return "cancelled";
}

function statusForToolCall(call: AgentToolCall): TraceSpanStatus {
  if (call.status === "completed") return "ok";
  if (call.status === "error") return "error";
  return "cancelled";
}

function isTerminalStatus(status: RunStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "rejected"
  );
}

function normalizeUsage(usage: TraceUsage): TraceUsage {
  return {
    cost: finiteNumber(usage.cost) ?? 0,
    tokens: {
      input: finiteNumber(usage.tokens?.input) ?? 0,
      output: finiteNumber(usage.tokens?.output) ?? 0,
      reasoning: finiteNumber(usage.tokens?.reasoning) ?? 0,
      cacheRead: finiteNumber(usage.tokens?.cacheRead) ?? 0,
      cacheWrite: finiteNumber(usage.tokens?.cacheWrite) ?? 0,
    },
  };
}

function normalizePhases(phases: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(phases)) {
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(key)) continue;
    const numeric = finiteNumber(value);
    if (numeric !== null) out[key] = Math.max(0, Math.round(numeric));
  }
  return out;
}

function normalizeTrigger(trigger: MessageTrigger | null): MessageTrigger | null {
  if (trigger === null) return null;
  return {
    type: trigger.type,
    ...(typeof trigger.keyword === "string" ? { keyword: trigger.keyword.slice(0, 200) } : {}),
  };
}

function parseEventModel(value: unknown): {
  ref: string;
  providerId: string | null;
  modelId: string | null;
} | null {
  if (!isRecord(value)) return null;
  const providerID = stringField(value, "providerID");
  const id = stringField(value, "id");
  if (providerID === null || id === null) return null;
  return { ref: `${providerID}/${id}`, providerId: providerID, modelId: id };
}

function parseUsageTokens(value: unknown): {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
} | null {
  if (!isRecord(value)) return null;
  const cache = isRecord(value.cache) ? value.cache : {};
  return {
    input: finiteNumber(value.input) ?? 0,
    output: finiteNumber(value.output) ?? 0,
    reasoning: finiteNumber(value.reasoning) ?? 0,
    cacheRead: finiteNumber(cache.read) ?? 0,
    cacheWrite: finiteNumber(cache.write) ?? 0,
  };
}

function extractToolMetadata(data: JsonRecord): JsonRecord | undefined {
  if (isRecord(data.metadata)) return data.metadata;
  if (isRecord(data.state) && isRecord(data.state.metadata)) return data.state.metadata;
  return undefined;
}

function listMetadataKeys(metadata: JsonRecord): string[] {
  return Object.keys(metadata)
    .slice(0, 50)
    .map((key) => key.slice(0, 100));
}

function classifyToolSource(
  toolName: string,
  metadata: JsonRecord | undefined,
): { source: "tool" | "mcp"; mcpServer?: string } {
  if (metadata !== undefined) {
    const mcp = metadata.mcp;
    if (isRecord(mcp)) {
      const server =
        stringField(mcp, "server") ??
        stringField(mcp, "serverName") ??
        stringField(mcp, "name") ??
        stringField(mcp, "id");
      return { source: "mcp", ...(server !== null ? { mcpServer: server } : {}) };
    }
    const server =
      stringField(metadata, "mcpServer") ??
      stringField(metadata, "serverName") ??
      stringField(metadata, "server");
    const flagged = metadata.mcp === true || metadata.source === "mcp" || metadata.type === "mcp";
    if (server !== null || flagged) {
      return { source: "mcp", ...(server !== null ? { mcpServer: server } : {}) };
    }
  }
  const doubleUnderscore = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (doubleUnderscore !== null) {
    return { source: "mcp", mcpServer: doubleUnderscore[1] };
  }
  const prefixed = /^mcp[:._-](.+)$/i.exec(toolName);
  if (prefixed !== null) {
    return { source: "mcp" };
  }
  return { source: "tool" };
}

function spanToolName(name: string): string {
  return `tool.${name.slice(0, 200)}`;
}

function isCancellationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "RunStoppedError" ||
    error.name === "KeyedMutexAbortedError" ||
    error.name === "AbortError"
  );
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringField(record: JsonRecord, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function safeStringify(value: unknown): string {
  try {
    const seen = new WeakSet<object>();
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return String(item);
      if (typeof item === "object" && item !== null) {
        if (ArrayBuffer.isView(item)) return { type: "binary", bytes: item.byteLength };
        if (seen.has(item)) return "[circular]";
        seen.add(item);
      }
      return item;
    });
    return typeof json === "string" ? json : "";
  } catch {
    return "";
  }
}

function stringifyLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  return safeStringify(value).length;
}

function collectRedactKeys(redact: string[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of redact) {
    const lower = entry.trim().toLowerCase();
    if (lower.length === 0) continue;
    keys.add(lower);
    const last = lower.split(".").pop();
    if (last !== undefined && last.length > 0) keys.add(last);
  }
  return keys;
}

function collectEnvSecrets(redact: string[]): string[] {
  const secrets: string[] = [];
  for (const entry of redact) {
    const value = process.env[entry];
    if (typeof value === "string" && value.length > 0) secrets.push(value);
  }
  return [...new Set(secrets)].sort((left, right) => right.length - left.length);
}

function isSensitiveKey(key: string, redactKeys: Set<string>): boolean {
  const lower = key.toLowerCase();
  if (redactKeys.has(lower)) return true;
  const collapsed = lower.replace(/[-_]/g, "");
  if (
    collapsed.includes("password") ||
    collapsed.includes("passwd") ||
    collapsed.includes("secret") ||
    collapsed.includes("authorization") ||
    collapsed.includes("apikey")
  ) {
    return true;
  }
  if (collapsed === "token") return true;
  if (collapsed.endsWith("token") && !collapsed.endsWith("tokens")) return true;
  return false;
}

function redactSecrets(value: string, envSecrets: string[]): string {
  let result = value;
  for (const secret of envSecrets) {
    if (secret.length === 0) continue;
    result = result.split(secret).join("[redacted]");
  }
  return result;
}

function sanitizeTraceValue(
  value: unknown,
  options: SanitizeOptions,
  ctx: SanitizeContext,
  depth: number,
  ancestors: WeakSet<object>,
  keyForLimit?: string,
  insideTokens = false,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let redacted = redactSecrets(value, options.envSecrets);
    const limit =
      keyForLimit !== undefined && PREVIEW_KEYS.has(keyForLimit)
        ? MAX_PREVIEW_LENGTH
        : MAX_STRING_LENGTH;
    if (redacted.length > limit) {
      redacted = redacted.slice(0, limit);
      ctx.truncated = true;
    }
    return redacted;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (ArrayBuffer.isView(value)) {
    return { type: "binary", bytes: value.byteLength };
  }
  if (typeof value !== "object") return String(value);
  if (depth > MAX_DEPTH) {
    ctx.truncated = true;
    return "[max depth]";
  }
  if (ancestors.has(value)) {
    ctx.truncated = true;
    return "[circular]";
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      const limit = Math.min(value.length, MAX_ARRAY_LENGTH);
      if (value.length > limit) ctx.truncated = true;
      for (let index = 0; index < limit; index += 1) {
        const item = sanitizeTraceValue(
          value[index],
          options,
          ctx,
          depth + 1,
          ancestors,
          undefined,
          insideTokens,
        );
        result.push(item === undefined ? null : item);
      }
      return result;
    }
    const record = value as JsonRecord;
    const result: JsonRecord = {};
    const keys = Object.keys(record);
    if (keys.length > MAX_OBJECT_KEYS) ctx.truncated = true;
    for (const key of keys.slice(0, MAX_OBJECT_KEYS)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (!options.contentStored && CONTENT_KEYS.has(key)) {
        const tokenCountField = insideTokens && (key === "input" || key === "output");
        if (!tokenCountField) continue;
      }
      if (isSensitiveKey(key, options.redactKeys)) {
        result[key] = "[redacted]";
        continue;
      }
      const sanitized = sanitizeTraceValue(
        record[key],
        options,
        ctx,
        depth + 1,
        ancestors,
        key,
        insideTokens || key === "tokens",
      );
      if (sanitized !== undefined) result[key] = sanitized;
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function stringifyPreviewObjects(attrs: JsonRecord, ctx: SanitizeContext): void {
  for (const key of PREVIEW_KEYS) {
    const value = attrs[key];
    if (value === null || value === undefined || typeof value !== "object") continue;
    let text = safeJson(value);
    if (text.length > MAX_PREVIEW_LENGTH) {
      text = text.slice(0, MAX_PREVIEW_LENGTH);
      ctx.truncated = true;
    }
    attrs[key] = text;
  }
}

function boundAttributesSize(attrs: JsonRecord, ctx: SanitizeContext): void {
  let json = safeJson(attrs);
  let guard = 0;
  while (Buffer.byteLength(json, "utf8") > MAX_ATTRIBUTES_BYTES && guard < 64) {
    guard += 1;
    if (!shrinkLargestStrings(attrs, 8)) break;
    ctx.truncated = true;
    json = safeJson(attrs);
  }
  if (Buffer.byteLength(json, "utf8") > MAX_ATTRIBUTES_BYTES) {
    for (const key of Object.keys(attrs)) {
      if (key !== "contentStored" && key !== "truncated") delete attrs[key];
    }
    ctx.truncated = true;
    attrs.truncated = true;
  }
}

interface StringLeaf {
  parent: unknown;
  key: string | number;
  value: string;
}

function collectStringLeaves(value: unknown): StringLeaf[] {
  const leaves: StringLeaf[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string") return;
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) {
        const child = node[index];
        if (typeof child === "string") {
          leaves.push({ parent: node, key: index, value: child });
        } else {
          visit(child);
        }
      }
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (typeof child === "string") {
        leaves.push({ parent: node, key, value: child });
      } else {
        visit(child);
      }
    }
  };
  visit(value);
  // The root itself is an object, so scalar root values never reach here.
  if (typeof value === "string") {
    return [];
  }
  return leaves;
}

function shrinkLargestStrings(value: unknown, count: number): boolean {
  const leaves = collectStringLeaves(value)
    .filter((leaf) => leaf.value.length > 32)
    .sort((left, right) => right.value.length - left.value.length)
    .slice(0, count);
  if (leaves.length === 0) return false;
  for (const leaf of leaves) {
    const next = leaf.value.slice(0, Math.max(32, Math.floor(leaf.value.length / 2)));
    setChild(leaf.parent, leaf.key, next);
  }
  return true;
}

function setChild(node: unknown, key: string | number, value: unknown): void {
  if (Array.isArray(node) && typeof key === "number") {
    node[key] = value;
    return;
  }
  if (node !== null && typeof node === "object") {
    (node as JsonRecord)[String(key)] = value;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "{}";
  }
}
