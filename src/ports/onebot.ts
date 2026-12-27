import type { ChatRef, OutgoingSegment } from "../domain/chat.js";
import type { IncomingImage } from "../domain/message.js";

export interface OneBotLoginInfo {
  userId: number;
  nickname: string;
  /** NapCat get_status().online; `null` when the client does not expose get_status or has not been probed. */
  online: boolean | null;
}

export interface OneBotStatus {
  mode: "forward";
  connected: boolean;
  /** QQ account online state from OneBot get_status().online; `null` = unknown/unsupported. */
  online: boolean | null;
  /** Whether login info is available and the account is not known to be offline. */
  loginOk: boolean | null;
  selfId: number | null;
  lastEventAt: number | null;
  lastConnectedAt: number | null;
  lastError: string | null;
}

export interface OneBotSendResult {
  messageId: string | null;
}

/** Message metadata returned by OneBot `get_msg`, normalised for the domain. */
export interface OneBotMessageInfo {
  messageId: string;
  messageType: "private" | "group";
  userId: number;
  groupId: number | null;
  senderName: string;
  receivedAt: number | null;
  text: string;
  images: IncomingImage[];
  unsupported: string[];
}

export interface OneBotPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  sendPrivate(userId: number, segments: OutgoingSegment[]): Promise<OneBotSendResult>;
  sendGroup(groupId: number, segments: OutgoingSegment[]): Promise<OneBotSendResult>;
  reply(chat: ChatRef, messageId: string, segments: OutgoingSegment[]): Promise<OneBotSendResult>;
  uploadPrivateFile(userId: number, file: string, name: string): Promise<void>;
  uploadGroupFile(groupId: number, file: string, name: string, folderId?: string): Promise<void>;
  deleteMessage(messageId: string): Promise<void>;
  /** Look up a historical message (best-effort; NapCat may prune it). */
  getMessage(messageId: string): Promise<OneBotMessageInfo | null>;
  /** Resolve a NapCat image reference (the `file` field of an image segment). */
  getImage(file: string): Promise<{ file: string; url: string; fileName: string }>;
  getLoginInfo?(): Promise<OneBotLoginInfo>;
  status(): OneBotStatus;
  onEvent(listener: (event: unknown) => void): () => void;
}
