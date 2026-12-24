export type JudgeErrorCode =
  | "invalid_request"
  | "timeout"
  | "aborted"
  | "network"
  | "http"
  | "circuit_open"
  | "invalid_response";

export interface JudgeErrorContext {
  status?: number | null;
  endpoint?: string | null;
  model?: string | null;
  requestId?: string | null;
  responseBody?: string | null;
  cause?: unknown;
}

/** Typed judge failure with enough request context for logs/audit traces. */
export class JudgeError extends Error {
  readonly code: JudgeErrorCode;
  readonly status: number | null;
  readonly endpoint: string | null;
  readonly model: string | null;
  readonly requestId: string | null;
  readonly responseBody: string | null;

  constructor(code: JudgeErrorCode, message: string, context: JudgeErrorContext = {}) {
    super(message);
    this.name = "JudgeError";
    this.code = code;
    this.status = context.status ?? null;
    this.endpoint = context.endpoint ?? null;
    this.model = context.model ?? null;
    this.requestId = context.requestId ?? null;
    this.responseBody = context.responseBody ?? null;
    if (context.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = context.cause;
    }
  }
}
