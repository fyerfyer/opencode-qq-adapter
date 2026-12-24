import type { AgentPermissionRequest, ApprovalDecision } from "../domain/permission.js";
import type { AgentEvent } from "../ports/agent.js";

export interface PermissionReply {
  sessionId: string;
  requestId: string;
  decision: ApprovalDecision;
}

export function parseApprovalDecision(text: string): ApprovalDecision | null {
  const normalized = text.trim().toLowerCase();
  switch (normalized) {
    case "1":
    case "once":
      return "once";
    case "2":
    case "always":
      return "always";
    case "3":
    case "reject":
      return "reject";
    default:
      return null;
  }
}

export function parsePermissionRequest(event: AgentEvent): AgentPermissionRequest | null {
  const data = asRecord(event.data);
  const id = stringField(data, "id") ?? stringField(data, "requestID");
  const sessionId = event.sessionId ?? stringField(data, "sessionID");
  const action = stringField(data, "action");
  const resources = Array.isArray(data.resources)
    ? data.resources.filter((item): item is string => typeof item === "string")
    : [];
  if (id === null || sessionId === null || action === null) return null;
  return {
    id,
    sessionId,
    action,
    resources,
    save: Array.isArray(data.save)
      ? data.save.filter((item): item is string => typeof item === "string")
      : [],
    message: typeof data.message === "string" ? data.message : null,
    metadata: isRecord(data.metadata) ? data.metadata : null,
  };
}

export function parsePermissionReply(event: AgentEvent): PermissionReply | null {
  const data = asRecord(event.data);
  const requestId = stringField(data, "requestID") ?? stringField(data, "id");
  const sessionId = event.sessionId ?? stringField(data, "sessionID");
  if (requestId === null || sessionId === null) return null;
  const reply = stringField(data, "reply");
  const decision: ApprovalDecision =
    reply === "reject" ? "reject" : reply === "always" ? "always" : "once";
  return { sessionId, requestId, decision };
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}
