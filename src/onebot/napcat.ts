import { NCWebsocket, type SendMessageSegment, Structs } from "node-napcat-ts";
import type { Logger } from "pino";
import type { AppConfig } from "../config/schema.js";
import { type ChatRef, type OutgoingSegment, replySegment } from "../domain/chat.js";
import type {
  OneBotLoginInfo,
  OneBotMessageInfo,
  OneBotPort,
  OneBotSendResult,
  OneBotStatus,
} from "../ports/onebot.js";
import { segmentsFromPayload, summarizeSegments } from "./segments.js";

export interface NapCatClientLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  on(event: string, handler: (context: unknown) => void): unknown;
  send_private_msg(params: {
    user_id: number;
    message: SendMessageSegment[];
  }): Promise<{ message_id: string | number }>;
  send_group_msg(params: {
    group_id: number;
    message: SendMessageSegment[];
  }): Promise<{ message_id: string | number }>;
  get_image?(params: { file: string }): Promise<{
    file: string;
    url: string;
    file_size: string;
    file_name: string;
  }>;
  upload_private_file(params: { user_id: number; file: string; name: string }): Promise<null>;
  upload_group_file(params: {
    group_id: number;
    file: string;
    name: string;
    folder_id?: string;
  }): Promise<null>;
  delete_msg?(params: { message_id: string | number }): Promise<null>;
  /**
   * NapCat accepts both string and number IDs. Keep the string form so large
   * QQ message IDs do not lose precision before the action is sent.
   */
  get_msg?(params: { message_id: string | number }): Promise<unknown>;
  get_login_info?(): Promise<{ user_id: number; nickname: string }>;
  get_status?(): Promise<{ online: boolean; good?: boolean }>;
}

/** Quote lookup is best-effort and must not delay a user prompt for the full action timeout. */
const QUOTE_GET_MSG_TIMEOUT_MS = 3000;

export class OneBotError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OneBotError";
  }
}

export class OneBotNotConnectedError extends OneBotError {
  constructor() {
    super("NapCat websocket is not connected");
    this.name = "OneBotNotConnectedError";
  }
}

type OneBotConfig = AppConfig["onebot"];

/**
 * NapCat / OneBot 11 adapter backed by node-napcat-ts.
 *
 * The SDK owns the websocket connection, action correlation and reconnection.
 * We only map its events/segments to the bridge domain and expose the stable
 * OneBotPort used by the application layer.
 */
export class NapCatOneBotAdapter implements OneBotPort {
  readonly #config: OneBotConfig;
  readonly #logger: Logger;
  readonly #clientFactory: (() => NapCatClientLike) | undefined;
  #client: NapCatClientLike | null = null;
  #listeners = new Set<(event: unknown) => void>();
  #connected = false;
  #loginOk: boolean | null = null;
  #online: boolean | null = null;
  #lastConnectedAt: number | null = null;
  #lastEventAt: number | null = null;
  #lastError: string | null = null;
  #selfId: number | null;
  /** Invalidates in-flight login probes when a newer connection/heartbeat state arrives. */
  #stateEpoch = 0;
  #refreshInFlight: Promise<void> | null = null;

  constructor(
    config: OneBotConfig,
    logger: Logger,
    options: { clientFactory?: () => NapCatClientLike } = {},
  ) {
    this.#config = config;
    this.#logger = logger;
    this.#clientFactory = options.clientFactory;
    this.#selfId = config.self_id ?? null;
  }

  async start(): Promise<void> {
    if (this.#client !== null) return;
    const client = this.#clientFactory?.() ?? this.#createClient();
    this.#client = client;
    this.#attach(client);
    try {
      await this.#connectWithTimeout(client);
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#logger.warn({ err: error }, "Initial NapCat connection failed; SDK will retry");
    }
  }

  async stop(): Promise<void> {
    const client = this.#client;
    this.#client = null;
    this.#connected = false;
    this.#loginOk = null;
    this.#online = null;
    this.#stateEpoch += 1;
    this.#refreshInFlight = null;
    if (client !== null) {
      await client.disconnect().catch((error) => {
        this.#logger.warn({ err: error }, "Failed to disconnect NapCat SDK");
      });
    }
    this.#listeners.clear();
  }

  status(): OneBotStatus {
    return {
      mode: "forward",
      connected: this.#connected,
      online: this.#online,
      loginOk: this.#loginOk,
      selfId: this.#selfId,
      lastEventAt: this.#lastEventAt,
      lastConnectedAt: this.#lastConnectedAt,
      lastError: this.#lastError,
    };
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async sendPrivate(userId: number, segments: OutgoingSegment[]): Promise<OneBotSendResult> {
    const client = this.#requireClient();
    try {
      const result = await this.#withTimeout(
        client.send_private_msg({
          user_id: userId,
          message: toSdkSegments(segments),
        }),
        this.#config.action_timeout_ms,
        "send_private_msg",
      );
      return { messageId: String(result.message_id) };
    } catch (error) {
      throw wrapActionError("send_private_msg", error);
    }
  }

  async sendGroup(groupId: number, segments: OutgoingSegment[]): Promise<OneBotSendResult> {
    const client = this.#requireClient();
    try {
      const result = await this.#withTimeout(
        client.send_group_msg({
          group_id: groupId,
          message: toSdkSegments(segments),
        }),
        this.#config.action_timeout_ms,
        "send_group_msg",
      );
      return { messageId: String(result.message_id) };
    } catch (error) {
      throw wrapActionError("send_group_msg", error);
    }
  }

  async reply(
    chat: ChatRef,
    messageId: string,
    segments: OutgoingSegment[],
  ): Promise<OneBotSendResult> {
    const withReply = [replySegment(messageId), ...segments];
    if (chat.type === "group" && chat.groupId !== undefined) {
      return this.sendGroup(chat.groupId, withReply);
    }
    return this.sendPrivate(chat.userId, withReply);
  }

  async getImage(file: string): Promise<{ file: string; url: string; fileName: string }> {
    const client = this.#requireClient();
    if (client.get_image === undefined) {
      throw new OneBotError("NapCat client does not expose get_image");
    }
    try {
      const result = await this.#withTimeout(
        client.get_image({ file }),
        this.#config.action_timeout_ms,
        "get_image",
      );
      return { file: result.file, url: result.url, fileName: result.file_name };
    } catch (error) {
      throw wrapActionError("get_image", error);
    }
  }

  async uploadPrivateFile(userId: number, file: string, name: string): Promise<void> {
    const client = this.#requireClient();
    try {
      await this.#withTimeout(
        client.upload_private_file({ user_id: userId, file, name }),
        this.#config.upload_timeout_ms,
        "upload_private_file",
      );
    } catch (error) {
      throw wrapActionError("upload_private_file", error);
    }
  }

  async uploadGroupFile(
    groupId: number,
    file: string,
    name: string,
    folderId?: string,
  ): Promise<void> {
    const client = this.#requireClient();
    try {
      await this.#withTimeout(
        client.upload_group_file({
          group_id: groupId,
          file,
          name,
          ...(folderId ? { folder_id: folderId } : {}),
        }),
        this.#config.upload_timeout_ms,
        "upload_group_file",
      );
    } catch (error) {
      throw wrapActionError("upload_group_file", error);
    }
  }

  async deleteMessage(messageId: string): Promise<void> {
    const client = this.#requireClient();
    if (client.delete_msg === undefined) {
      throw new OneBotError("NapCat client does not expose delete_msg");
    }
    try {
      await this.#withTimeout(
        client.delete_msg({ message_id: messageId }),
        this.#config.action_timeout_ms,
        "delete_msg",
      );
    } catch (error) {
      throw wrapActionError("delete_msg", error);
    }
  }

  async getMessage(messageId: string): Promise<OneBotMessageInfo | null> {
    const client = this.#requireClient();
    if (client.get_msg === undefined) {
      throw new OneBotError("NapCat client does not expose get_msg");
    }
    try {
      const raw = await this.#withTimeout(
        client.get_msg({ message_id: messageId }),
        Math.min(this.#config.action_timeout_ms, QUOTE_GET_MSG_TIMEOUT_MS),
        "get_msg",
      );
      return parseMessageInfo(raw, messageId);
    } catch (error) {
      throw wrapActionError("get_msg", error);
    }
  }

  async getLoginInfo(): Promise<OneBotLoginInfo> {
    const client = this.#requireClient();
    return this.#readLogin(client);
  }

  #createClient(): NapCatClientLike {
    const url = new URL(this.#config.url);
    // The SDK appends `?access_token=...` itself; drop any user-provided query.
    url.search = "";
    url.hash = "";
    const client = new NCWebsocket(
      {
        baseUrl: url.toString(),
        accessToken: this.#config.access_token,
        apiTimeout: Math.max(this.#config.action_timeout_ms, this.#config.upload_timeout_ms),
        reconnection: {
          enable: this.#config.reconnect.enabled,
          attempts: this.#config.reconnect.attempts,
          delay: this.#config.reconnect.delay_ms,
        },
      },
      false,
    );
    return client as unknown as NapCatClientLike;
  }

  #attach(client: NapCatClientLike): void {
    client.on("socket.open", () => {
      this.#stateEpoch += 1;
      this.#refreshInFlight = null;
      this.#connected = true;
      this.#loginOk = null;
      this.#online = null;
      this.#lastConnectedAt = Date.now();
      this.#lastError = null;
      this.#logger.info({ url: this.#config.url }, "NapCat websocket connected");
      void this.#refreshLoginInfo(client);
    });
    client.on("socket.close", (context) => {
      this.#stateEpoch += 1;
      this.#refreshInFlight = null;
      this.#connected = false;
      this.#loginOk = null;
      this.#online = null;
      const info = context as { code?: number; reason?: string };
      this.#lastError = `websocket closed (${info.code ?? "?"} ${info.reason ?? ""})`;
      this.#logger.warn(info, "NapCat websocket closed");
    });
    client.on("socket.error", (context) => {
      this.#lastError = describeSocketError(context);
      this.#logger.warn({ error: context }, "NapCat websocket error");
    });
    client.on("message", (context) => this.#emit(context));
    client.on("meta_event.heartbeat", (context) => {
      this.#touch(context);
      this.#applyHeartbeatStatus(context, client);
      this.#emit(context);
    });
    client.on("meta_event.lifecycle", (context) => {
      this.#touch(context);
      this.#emit(context);
    });
    client.on("notice", (context) => this.#emit(context));
    client.on("request", (context) => this.#emit(context));
  }

  async #readLogin(client: NapCatClientLike): Promise<OneBotLoginInfo> {
    if (client.get_login_info === undefined) {
      this.#loginOk = false;
      this.#online = null;
      throw new OneBotError("NapCat client does not expose get_login_info");
    }
    const epoch = this.#stateEpoch;
    try {
      const info = await this.#withTimeout(
        client.get_login_info(),
        this.#config.action_timeout_ms,
        "get_login_info",
      );
      const status =
        client.get_status === undefined
          ? undefined
          : await this.#withTimeout(
              client.get_status(),
              this.#config.action_timeout_ms,
              "get_status",
            );
      const online = typeof status?.online === "boolean" ? status.online : null;
      // A heartbeat, socket close or newer connection state superseded this probe.
      if (epoch !== this.#stateEpoch) {
        return { userId: info.user_id, nickname: info.nickname, online: this.#online };
      }
      const wasOffline = this.#online === false;
      this.#selfId = info.user_id;
      this.#online = online;
      this.#loginOk = online !== false;
      if (online === false) {
        if (!wasOffline) {
          this.#logger.warn({ selfId: info.user_id }, "QQ account is offline");
        }
        this.#lastError = "QQ account is offline";
      } else if (this.#lastError === "QQ account is offline") {
        this.#lastError = null;
      }
      return { userId: info.user_id, nickname: info.nickname, online };
    } catch (error) {
      if (epoch === this.#stateEpoch) {
        this.#loginOk = false;
        this.#online = null;
      }
      throw error;
    }
  }

  #refreshLoginInfo(client: NapCatClientLike): Promise<void> {
    if (client.get_login_info === undefined) return Promise.resolve();
    if (this.#refreshInFlight !== null) return this.#refreshInFlight;
    let task: Promise<void>;
    task = this.#doRefreshLoginInfo(client).finally(() => {
      if (this.#refreshInFlight === task) this.#refreshInFlight = null;
    });
    this.#refreshInFlight = task;
    return task;
  }

  async #doRefreshLoginInfo(client: NapCatClientLike): Promise<void> {
    try {
      const info = await this.#readLogin(client);
      if (info.online === false) {
        this.#logger.warn({ selfId: info.userId }, "NapCat connected but QQ account is offline");
        return;
      }
      this.#logger.info(
        { selfId: info.userId, nickname: info.nickname, online: info.online },
        "NapCat login info",
      );
    } catch (error) {
      this.#logger.debug({ err: error }, "Could not read NapCat login info");
    }
  }

  #applyHeartbeatStatus(context: unknown, client: NapCatClientLike): void {
    if (context === null || typeof context !== "object") return;
    const status = (context as { status?: unknown }).status;
    if (status === null || typeof status !== "object") return;
    const online = (status as { online?: unknown }).online;
    if (typeof online !== "boolean") return;
    const wasOffline = this.#online === false;
    const stateChanged = this.#online !== online;
    // A newer offline heartbeat must not be overwritten by an older probe, even when
    // the previous state was already offline. Same-state online heartbeats keep an
    // in-flight refresh valid.
    if (!online || stateChanged) {
      this.#stateEpoch += 1;
      this.#refreshInFlight = null;
    }
    this.#online = online;
    if (!online) {
      this.#loginOk = false;
      if (!wasOffline) {
        this.#lastError = "QQ account is offline";
        this.#logger.warn({ selfId: this.#selfId }, "QQ account is offline (heartbeat)");
      }
      return;
    }
    if (this.#loginOk !== true) {
      void this.#refreshLoginInfo(client);
    }
  }

  #touch(context: unknown): void {
    this.#lastEventAt = Date.now();
    if (context !== null && typeof context === "object") {
      const selfId = Number((context as { self_id?: unknown }).self_id);
      if (Number.isFinite(selfId) && selfId > 0) this.#selfId = selfId;
    }
  }

  #emit(context: unknown): void {
    this.#touch(context);
    for (const listener of this.#listeners) {
      try {
        listener(context);
      } catch (error) {
        this.#logger.error({ err: error }, "OneBot event listener failed");
      }
    }
  }

  #requireClient(): NapCatClientLike {
    if (this.#client === null || !this.#connected) {
      throw new OneBotNotConnectedError();
    }
    return this.#client;
  }

  async #withTimeout<T>(promise: Promise<T>, timeoutMs: number, action: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new OneBotError(`OneBot action '${action}' timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #connectWithTimeout(client: NapCatClientLike): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out connecting to NapCat websocket")),
            5_000,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export function toSdkSegments(segments: OutgoingSegment[]): SendMessageSegment[] {
  return segments.map((segment) => {
    switch (segment.type) {
      case "text":
        return Structs.text(segment.text);
      case "at":
        return Structs.at(segment.qq);
      case "reply":
        return Structs.reply(segment.messageId);
      case "image":
        return Structs.image(segment.file);
      case "file":
        return Structs.file(segment.file, segment.name);
      default:
        throw new OneBotError(
          `Unsupported outgoing segment type: ${(segment as { type: string }).type}`,
        );
    }
  });
}

function wrapActionError(action: string, error: unknown): OneBotError {
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  return new OneBotError(`OneBot action '${action}' failed: ${message}`, { cause: error });
}

function describeSocketError(context: unknown): string {
  if (context === null || typeof context !== "object") return "unknown websocket error";
  const record = context as Record<string, unknown>;
  if (typeof record.message === "string") return record.message;
  if (record.info !== undefined) return JSON.stringify(record.info);
  return JSON.stringify(record);
}

function parseMessageInfo(raw: unknown, fallbackId: string): OneBotMessageInfo | null {
  if (!isRecord(raw)) return null;
  const message =
    Array.isArray(raw.message) || typeof raw.message === "string" ? raw.message : null;
  if (message === null) return null;

  const sender = isRecord(raw.sender) ? raw.sender : {};
  const userId = toPositiveInt(raw.user_id) ?? toPositiveInt(sender.user_id);
  if (userId === null) return null;

  const groupId = toPositiveInt(raw.group_id);
  const messageType =
    raw.message_type === "private" || raw.message_type === "group"
      ? raw.message_type
      : groupId !== null
        ? "group"
        : "private";
  const summary = summarizeSegments(segmentsFromPayload(message));
  const time = toPositiveInt(raw.time);
  const senderName =
    firstString(sender.card, sender.nickname) ?? firstString(raw.sender_name) ?? String(userId);

  return {
    messageId: String(raw.message_id ?? raw.real_id ?? fallbackId),
    messageType,
    userId,
    groupId,
    senderName,
    receivedAt: time === null ? null : time * 1000,
    text: summary.text,
    images: summary.images,
    unsupported: summary.unsupportedTypes,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toPositiveInt(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.trunc(parsed);
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return null;
}
