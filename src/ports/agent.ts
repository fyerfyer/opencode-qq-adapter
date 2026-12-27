import type { AgentPermissionRequest, ApprovalDecision } from "../domain/permission.js";

export interface AgentHealth {
  healthy: boolean;
  version: string | null;
  url: string | null;
  checkedAt: number;
  error: string | null;
}

export interface AgentSessionInput {
  directory: string;
  title?: string;
  agent?: string | null;
}

export interface AgentSession {
  id: string;
  title: string | null;
  agent: string | null;
  model: string | null;
  projectId: string | null;
  created: number | null;
  updated: number | null;
  /** Timestamp when the session became idle; null/undefined while it is running. */
  idle?: number | null;
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  } | null;
}

export interface AgentPromptInput {
  sessionId: string;
  text: string;
  files?: Array<{ uri: string; name?: string; description?: string }>;
}

export interface AgentPromptReceipt {
  messageId: string;
  created: number;
}

export interface AgentToolCall {
  id: string;
  name: string;
  status: "completed" | "error" | "running" | "streaming";
  input?: unknown;
  outputPreview?: string;
  errorPreview?: string;
  created: number;
  ran?: number;
  completed?: number;
  metadata?: Record<string, unknown>;
  /** Assistant message that owns this tool part, when known. */
  assistantMessageId?: string;
}

export interface AgentMessage {
  id: string;
  type: string;
  text: string;
  created: number;
  error: string | null;
  cost: number | null;
  agent: string | null;
  model: string | null;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  } | null;
  /** Tool calls recorded in an assistant message's content parts. */
  toolCalls?: AgentToolCall[];
}

export interface AgentEvent {
  type: string;
  sessionId: string | null;
  data: unknown;
  receivedAt: number;
}

export interface AgentEventStatus {
  connected: boolean;
  lastEventAt: number | null;
  lastError: string | null;
}

export interface AgentModelCapabilities {
  tools: boolean;
  input: string[];
  output: string[];
}

export interface AgentModel {
  /** `provider/modelID`, suitable for agent frontmatter models. */
  id: string;
  providerID: string;
  modelID: string;
  name: string;
  enabled: boolean;
  variants: string[];
  capabilities: AgentModelCapabilities | null;
}

export interface AgentGenerateInput {
  prompt: string;
  signal?: AbortSignal;
}

export interface AgentGenerateResult {
  text: string;
}

export interface AgentDiffFile {
  file: string;
  status: "added" | "deleted" | "modified";
  additions: number;
  deletions: number;
  patch?: string;
}

export interface AgentSummary {
  id: string;
  name: string;
  description: string | null;
  mode: "primary" | "subagent" | "all";
  model: string | null;
  hidden: boolean;
}

export interface AgentPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  health(force?: boolean): Promise<AgentHealth>;
  createSession(input: AgentSessionInput): Promise<AgentSession>;
  getSession(sessionId: string): Promise<AgentSession | null>;
  deleteSession(sessionId: string): Promise<void>;
  prompt(input: AgentPromptInput): Promise<AgentPromptReceipt>;
  waitForCompletion(sessionId: string, signal?: AbortSignal): Promise<void>;
  interrupt(sessionId: string): Promise<boolean>;
  /** Stateless single-shot generation without creating an OpenCode session. */
  generateText(input: AgentGenerateInput): Promise<AgentGenerateResult>;
  listPermissions(sessionId: string): Promise<AgentPermissionRequest[]>;
  replyPermission(
    sessionId: string,
    requestId: string,
    decision: ApprovalDecision,
    message?: string,
  ): Promise<void>;
  listMessages(sessionId: string, limit?: number): Promise<AgentMessage[]>;
  listModels(directory?: string): Promise<AgentModel[]>;
  listAgents(directory?: string): Promise<AgentSummary[]>;
  /** Reload OpenCode configuration and agent files for the active location. */
  reloadConfig(): Promise<void>;
  listSessions(directory: string, limit?: number): Promise<AgentSession[]>;
  switchModel(sessionId: string, model: string): Promise<void>;
  switchAgent(sessionId: string, agent: string): Promise<void>;
  getDiff(sessionId: string): Promise<AgentDiffFile[]>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  eventStatus(): AgentEventStatus;
  getLastError(): string | null;
}
