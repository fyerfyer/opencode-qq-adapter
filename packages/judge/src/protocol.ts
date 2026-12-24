import { JudgeError } from "./errors.js";
import type { JudgeAnswer, JudgeQuestion, JudgeRequest, JudgeUsage } from "./types.js";

export function validateRequest(request: JudgeRequest): string | null {
  if (typeof request.state !== "string") {
    return "judge state must be a string";
  }
  if (!isRecord(request.questions) || Object.keys(request.questions).length === 0) {
    return "judge questions must be a non-empty object";
  }
  for (const [name, question] of Object.entries(request.questions)) {
    if (!isRecord(question)) {
      return `question '${name}' must be an object`;
    }
    if (question.type !== "boolean" && question.type !== "choice" && question.type !== "score") {
      return `question '${name}' type must be boolean, choice or score`;
    }
    if (typeof question.instructions !== "string" || question.instructions.trim().length === 0) {
      return `question '${name}' requires instructions`;
    }
    if (question.type === "choice") {
      const criteria = (question as { criteria?: unknown }).criteria;
      if (!isRecord(criteria) || Object.keys(criteria).length === 0) {
        return `choice question '${name}' requires criteria`;
      }
    }
  }
  return null;
}

export function serializeQuestions(
  questions: Record<string, JudgeQuestion>,
): Record<string, Record<string, unknown>> {
  const serialized: Record<string, Record<string, unknown>> = {};
  for (const [name, question] of Object.entries(questions)) {
    serialized[name] = {
      type: question.type,
      instructions: question.instructions,
      ...(question.type === "score" || question.criteria === undefined
        ? {}
        : { criteria: question.criteria }),
    };
  }
  return serialized;
}

export function parseAnswers(
  questions: Record<string, JudgeQuestion>,
  payload: unknown,
): Record<string, JudgeAnswer> {
  if (!isRecord(payload) || !isRecord(payload.answers)) {
    throw new JudgeError("invalid_response", "judge response is missing answers");
  }
  const answers: Record<string, JudgeAnswer> = {};
  for (const [name, question] of Object.entries(questions)) {
    const raw = payload.answers[name];
    if (!isRecord(raw)) {
      throw new JudgeError("invalid_response", `judge response is missing answer '${name}'`);
    }
    if (question.type === "boolean") {
      const probability = finiteUnit(raw.probability);
      if (probability === null) {
        throw new JudgeError("invalid_response", `boolean answer '${name}' is missing probability`);
      }
      const explicit = typeof raw.value === "boolean" ? raw.value : null;
      answers[name] = {
        type: "boolean",
        value: explicit ?? probability >= 0.5,
        probability,
      };
    } else if (question.type === "choice") {
      const choice =
        typeof raw.choice === "string" && raw.choice.trim().length > 0 ? raw.choice.trim() : null;
      const probabilities: Record<string, number> = {};
      if (isRecord(raw.probabilities)) {
        for (const [key, value] of Object.entries(raw.probabilities)) {
          const unit = finiteUnit(value);
          if (unit !== null) probabilities[key] = unit;
        }
      }
      answers[name] = {
        type: "choice",
        choice,
        confidence: finiteUnit(raw.confidence) ?? 0,
        probabilities,
      };
    } else {
      const score = finiteNumber(raw.score);
      if (score === null) {
        throw new JudgeError("invalid_response", `score answer '${name}' is missing score`);
      }
      const min =
        typeof question.min === "number" && Number.isFinite(question.min)
          ? question.min
          : -Infinity;
      const max =
        typeof question.max === "number" && Number.isFinite(question.max) ? question.max : Infinity;
      answers[name] = {
        type: "score",
        score: Math.min(max, Math.max(min, score)),
      };
    }
  }
  return answers;
}

export function parseUsage(payload: unknown): JudgeUsage | null {
  if (!isRecord(payload) || !isRecord(payload.usage)) return null;
  const usage = payload.usage;
  const cost = typeof usage.cost === "number" && Number.isFinite(usage.cost) ? usage.cost : null;
  return {
    inputTokens: finiteNumber(usage.input_tokens) ?? 0,
    outputTokens: finiteNumber(usage.output_tokens) ?? 0,
    cost,
  };
}

export function extractUpstreamError(value: unknown): {
  message: string | null;
  requestId: string | null;
} {
  let message: string | null = null;
  let requestId: string | null = null;
  if (isRecord(value)) {
    const error = isRecord(value.error) ? value.error : null;
    if (error !== null) {
      if (typeof error.message === "string") message = error.message;
      if (typeof error.request_id === "string") requestId = error.request_id;
    }
    if (message === null && typeof value.message === "string") message = value.message;
    if (requestId === null && typeof value.request_id === "string") {
      requestId = value.request_id;
    }
  } else if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (parsed !== null) return extractUpstreamError(parsed);
    message = value.trim().slice(0, 300) || null;
  }
  if (requestId === null && message !== null) {
    const match = /request id[=:\s]+([A-Za-z0-9_-]+)/i.exec(message);
    if (match?.[1] !== undefined) requestId = match[1];
  }
  return { message, requestId };
}

export function validateUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("judge url must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("judge url must use http:// or https://");
  }
  return value;
}

export function requireText(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`${label} must not be empty`);
  return trimmed;
}

export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function finiteUnit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
