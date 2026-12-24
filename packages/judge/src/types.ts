export const DEFAULT_JUDGE_URL = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_JUDGE_MODEL = "jev-1.14.0";
export const DEFAULT_JUDGE_TIMEOUT_MS = 20_000;
export const DEFAULT_JUDGE_API_KEY_ENV = "JEV_API_KEY";

export type JudgeFetch = typeof fetch;

export interface JudgeBooleanQuestion {
  type: "boolean";
  instructions: string;
  criteria?: Record<string, string>;
}

export interface JudgeChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface JudgeScoreQuestion {
  type: "score";
  instructions: string;
  /** Optional score bounds used to clamp the returned value. */
  min?: number;
  max?: number;
}

export type JudgeQuestion = JudgeBooleanQuestion | JudgeChoiceQuestion | JudgeScoreQuestion;

export interface JudgeRequest {
  /** Context string sent as Jev `state` (System One free-form state). */
  state: string;
  /** Question name -> typed question definition. */
  questions: Record<string, JudgeQuestion>;
  /** Per-call timeout override; kept inside the client max clamp. */
  timeoutMs?: number;
  /** Optional caller cancellation. */
  signal?: AbortSignal;
}

export interface JudgeBooleanAnswer {
  type: "boolean";
  value: boolean;
  probability: number;
}

export interface JudgeChoiceAnswer {
  type: "choice";
  choice: string | null;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface JudgeScoreAnswer {
  type: "score";
  score: number;
}

export type JudgeAnswer = JudgeBooleanAnswer | JudgeChoiceAnswer | JudgeScoreAnswer;

export interface JudgeUsage {
  inputTokens: number;
  outputTokens: number;
  cost: number | null;
}

export interface JudgeResult {
  answers: Record<string, JudgeAnswer>;
  usage: JudgeUsage | null;
  cached: boolean;
  latencyMs: number;
}

export interface JudgeClientOptions {
  /** Full evaluation endpoint URL, e.g. `https://api.typesafe.ai/v1/systemone`. */
  url: string;
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  /** Maximum simultaneous HTTP requests. Defaults to 2. */
  maxConcurrent?: number;
  /** Consecutive operational failures before the circuit opens. Defaults to 3. */
  failureThreshold?: number;
  /** How long a tripped circuit stays open. Defaults to 30 seconds. */
  circuitCooldownMs?: number;
  /** Successful-response cache TTL. `0` disables caching. Defaults to 5 minutes. */
  cacheTtlMs?: number;
  /** Maximum cached responses. Defaults to 200. */
  maxCacheEntries?: number;
  fetch?: JudgeFetch;
  now?: () => number;
}

export interface JudgeCircuitState {
  open: boolean;
  consecutiveFailures: number;
  openUntil: number | null;
}
