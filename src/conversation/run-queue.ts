import { ulid } from "ulid";
import type { RunRecord } from "../domain/conversation.js";
import type { IncomingImage, IncomingMessage, QuotedMessage } from "../domain/message.js";
import type { PluginConversationProfile } from "../plugins/sdk.js";
import type { StorePort } from "../ports/store.js";

export interface EnqueueRunInput {
  id?: string;
  chatKey: string;
  projectId: string;
  actorQq: number | null;
  message: IncomingMessage;
  rawText: string;
  profile: PluginConversationProfile | null;
  now?: number;
}

export interface QueuedRun {
  record: RunRecord;
  message: IncomingMessage;
  rawText: string;
  profile: PluginConversationProfile | null;
}

export interface RunQueueCompletion {
  usageJson?: string | null;
}

/** Narrow persistence/claiming contract for accepted runs. */
export interface RunQueue {
  enqueue(input: EnqueueRunInput): Promise<string>;
  claimNext(): Promise<QueuedRun | null>;
  complete(id: string, result?: RunQueueCompletion): Promise<void>;
  fail(id: string, error: string): Promise<void>;
  interrupt(id: string, reason: string): Promise<void>;
  cancelPending(chatKey: string): Promise<number>;
}

export interface RunPayload {
  message: IncomingMessage;
  rawText: string;
  profile: PluginConversationProfile | null;
  projectModel?: string | null;
  projectAgent?: string | null;
}

export function encodeRunPayload(input: {
  message: IncomingMessage;
  rawText: string;
  profile: PluginConversationProfile | null;
  projectModel?: string | null;
  projectAgent?: string | null;
}): string {
  const message = input.message;
  const sanitized: IncomingMessage = {
    id: message.id,
    chat: message.chat,
    userId: message.userId,
    senderName: message.senderName,
    text: message.text,
    images: message.images,
    mentionsBot: message.mentionsBot,
    receivedAt: message.receivedAt,
    raw: {},
    ...(message.replyToId !== undefined ? { replyToId: message.replyToId } : {}),
    ...(message.quote !== undefined ? { quote: message.quote } : {}),
    ...(message.unsupported !== undefined ? { unsupported: message.unsupported } : {}),
    ...(message.trigger !== undefined ? { trigger: message.trigger } : {}),
  };
  return JSON.stringify({
    message: sanitized,
    rawText: input.rawText,
    profile: input.profile,
    projectModel: input.projectModel ?? null,
    projectAgent: input.projectAgent ?? null,
  });
}

export function decodeRunPayload(value: string | null): RunPayload | null {
  if (value === null || value.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.message)) return null;
  const message = parseMessage(parsed.message);
  if (message === null) return null;
  const rawText = typeof parsed.rawText === "string" ? parsed.rawText : message.text;
  const profile = parseProfile(parsed.profile);
  return {
    message,
    rawText,
    profile,
    projectModel: typeof parsed.projectModel === "string" ? parsed.projectModel : null,
    projectAgent: typeof parsed.projectAgent === "string" ? parsed.projectAgent : null,
  };
}

export class SqliteRunQueue implements RunQueue {
  readonly #store: StorePort;
  readonly #now: () => number;

  constructor(store: StorePort, options: { now?: () => number } = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
  }

  async enqueue(input: EnqueueRunInput): Promise<string> {
    const now = input.now ?? this.#now();
    const id = input.id ?? ulid(now);
    const record: RunRecord = {
      id,
      chatKey: input.chatKey,
      projectId: input.projectId,
      sessionId: null,
      actorQq: input.actorQq,
      status: "queued",
      startedAt: now,
      finishedAt: null,
      stopReason: null,
      error: null,
      usageJson: null,
    };
    const payload = encodeRunPayload({
      message: input.message,
      rawText: input.rawText,
      profile: input.profile,
    });
    this.#store.runs.enqueue(record, payload);
    return id;
  }

  async claimNext(): Promise<QueuedRun | null> {
    const claimed = this.#store.runs.claimNextQueued();
    if (claimed === null) return null;
    const payload = decodeRunPayload(claimed.payloadJson);
    if (payload === null) {
      this.#store.runs.finish(claimed.record.id, {
        status: "interrupted",
        finishedAt: this.#now(),
        stopReason: "invalid_queue_payload",
      });
      return this.claimNext();
    }
    return {
      record: claimed.record,
      message: payload.message,
      rawText: payload.rawText,
      profile: payload.profile,
    };
  }

  async complete(id: string, result: RunQueueCompletion = {}): Promise<void> {
    this.#store.runs.finish(id, {
      status: "completed",
      finishedAt: this.#now(),
      ...(result.usageJson !== undefined && result.usageJson !== null
        ? { usageJson: result.usageJson }
        : {}),
    });
  }

  async fail(id: string, error: string): Promise<void> {
    this.#store.runs.finish(id, {
      status: "failed",
      finishedAt: this.#now(),
      error,
    });
  }

  async interrupt(id: string, reason: string): Promise<void> {
    this.#store.runs.finish(id, {
      status: "interrupted",
      finishedAt: this.#now(),
      stopReason: reason,
    });
  }

  async cancelPending(chatKey: string): Promise<number> {
    const now = this.#now();
    let cancelled = 0;
    for (const run of this.#store.runs.listByStatus("queued")) {
      if (run.chatKey !== chatKey) continue;
      this.#store.runs.finish(run.id, {
        status: "cancelled",
        finishedAt: now,
        stopReason: "stop_command",
      });
      cancelled += 1;
    }
    return cancelled;
  }
}

function parseMessage(value: Record<string, unknown>): IncomingMessage | null {
  const id = value.id;
  const chat = value.chat;
  const userId = value.userId;
  const senderName = value.senderName;
  const text = value.text;
  if (
    typeof id !== "string" ||
    typeof userId !== "number" ||
    typeof senderName !== "string" ||
    typeof text !== "string" ||
    !isRecord(chat) ||
    typeof chat.type !== "string" ||
    typeof chat.userId !== "number" ||
    typeof chat.chatKey !== "string"
  ) {
    return null;
  }
  const images = Array.isArray(value.images)
    ? value.images.filter((item): item is IncomingImage => isRecord(item))
    : [];
  const message: IncomingMessage = {
    id,
    chat: {
      type: chat.type === "group" ? "group" : "private",
      userId: chat.userId,
      chatKey: chat.chatKey,
      ...(typeof chat.groupId === "number" ? { groupId: chat.groupId } : {}),
    },
    userId,
    senderName,
    text,
    images,
    mentionsBot: value.mentionsBot === true,
    receivedAt: typeof value.receivedAt === "number" ? value.receivedAt : Date.now(),
    raw: {},
  };
  if (typeof value.replyToId === "string") message.replyToId = value.replyToId;
  if (isRecord(value.quote)) message.quote = parseQuote(value.quote);
  if (Array.isArray(value.unsupported)) {
    message.unsupported = value.unsupported.filter(
      (item): item is string => typeof item === "string",
    );
  }
  if (isRecord(value.trigger)) {
    const type = value.trigger.type;
    if (type === "mention" || type === "reply" || type === "keyword" || type === "command") {
      message.trigger = {
        type,
        ...(typeof value.trigger.keyword === "string" ? { keyword: value.trigger.keyword } : {}),
      };
    }
  }
  return message;
}

function parseQuote(value: Record<string, unknown>): QuotedMessage {
  return {
    id: typeof value.id === "string" ? value.id : "",
    userId: typeof value.userId === "number" ? value.userId : null,
    senderName: typeof value.senderName === "string" ? value.senderName : "",
    receivedAt: typeof value.receivedAt === "number" ? value.receivedAt : null,
    text: typeof value.text === "string" ? value.text : "",
    images: Array.isArray(value.images)
      ? value.images.filter((item): item is IncomingImage => isRecord(item))
      : [],
    unsupported: Array.isArray(value.unsupported)
      ? value.unsupported.filter((item): item is string => typeof item === "string")
      : [],
    available: value.available !== false,
    ...(typeof value.unavailableReason === "string"
      ? { unavailableReason: value.unavailableReason as QuotedMessage["unavailableReason"] }
      : {}),
  };
}

function parseProfile(value: unknown): PluginConversationProfile | null {
  if (!isRecord(value)) return null;
  return typeof value.directory === "string" ? { directory: value.directory } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
