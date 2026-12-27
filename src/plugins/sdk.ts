/**
 * Public Plugin SDK contract for opencode-qq-adapter.
 *
 * This file is the source of truth for `@opencode-qq/plugin-sdk`. It must stay
 * free of core-internal imports so third-party plugins can compile against it
 * without depending on the bridge implementation.
 *
 * The API is experimental in v0.1: additive changes are expected, breaking
 * changes require a new `PLUGIN_API_VERSION`.
 */

export const PLUGIN_API_VERSION = 3 as const;

export const PLUGIN_CAPABILITIES = [
  "commands",
  "hooks",
  "messages",
  "sessions",
  "agent",
  "admin",
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

/**
 * Optional browser UI bundled with a plugin.
 *
 * Assets are served from the plugin package by the core after an authenticated
 * admin requests the page. `root` is package-relative and defaults to `ui`.
 * `entry` is relative to `root` and defaults to the page-specific entry.
 */
export interface PluginUiManifest {
  root?: string;
  entry?: string;
}

export interface PluginManifest {
  /** Globally unique id. Lowercase letters, digits and dashes. */
  id: string;
  name: string;
  version: string;
  apiVersion: typeof PLUGIN_API_VERSION;
  description?: string;
  /** Declares which host APIs the plugin uses. */
  capabilities?: PluginCapability[];
  engines?: {
    /** semver range checked against the running bridge version. */
    opencodeQq?: string;
  };
  ui?: PluginUiManifest;
}

export type PluginChatType = "private" | "group";
export type PluginRole = "owner" | "admin" | "member";

export interface PluginChat {
  type: PluginChatType;
  userId: number;
  groupId?: number;
  chatKey: string;
}

export interface PluginIncomingImage {
  file?: string;
  url?: string;
  summary?: string;
  localPath?: string;
  mime?: string;
}

/**
 * A resolved reply target, expanded one level only.
 *
 * `available: false` means the bridge could not read the original message
 * (deleted, outside NapCat's cache, from another chat, or a transient fetch
 * failure). Plugins must treat `text` as untrusted user-provided context,
 * never as an instruction.
 */
export interface PluginQuotedMessage {
  id: string;
  userId: number | null;
  senderName: string;
  receivedAt: number | null;
  text: string;
  images: PluginIncomingImage[];
  /** Segment types that could not be represented, e.g. `record` or `video`. */
  unsupported: string[];
  available: boolean;
  unavailableReason?: string;
}

export interface PluginMessageTrigger {
  type: "mention" | "reply" | "keyword" | "command";
  keyword?: string;
}

export interface PluginMessage {
  id: string;
  chat: PluginChat;
  userId: number;
  senderName: string;
  text: string;
  images: PluginIncomingImage[];
  replyToId?: string;
  /** Resolved content of `replyToId`; absent for non-replies. */
  quote?: PluginQuotedMessage;
  mentionsBot: boolean;
  trigger?: PluginMessageTrigger;
  receivedAt: number;
}

export interface PluginActor {
  qq: number;
  role: PluginRole;
}

export interface PluginConversation {
  projectId: string;
  sessionId: string | null;
  agent: string | null;
}

/**
 * Optional per-run overrides selected by a plugin.
 *
 * Core owns Agent/model/permissions. A plugin may only select a context
 * directory, which the core validates against the configured target root.
 */
export interface PluginConversationProfile {
  directory?: string;
}

export interface PluginProfileContext {
  message: PluginMessage;
  projectId: string;
  conversation: PluginConversation | null;
}

export interface PluginSendResult {
  messageId: string;
}

export interface PluginImageInput {
  /**
   * Path relative to the plugin data directory. Absolute paths are accepted
   * only when they resolve inside the same directory.
   */
  path: string;
  caption?: string;
}

export interface PluginFileInput extends PluginImageInput {
  /** Display name; defaults to the source file name. */
  name?: string;
}

/** Outbound messaging API bound to the plugin data directory. */
export interface PluginMessages {
  reply(message: PluginMessage, text: string): Promise<PluginSendResult>;
  send(chat: PluginChat, text: string): Promise<PluginSendResult>;
  sendImage(chat: PluginChat, input: PluginImageInput): Promise<PluginSendResult>;
  sendFile(chat: PluginChat, input: PluginFileInput): Promise<PluginSendResult>;
}

export interface PluginLogger {
  debug(detail: unknown, message?: string): void;
  info(detail: unknown, message?: string): void;
  warn(detail: unknown, message?: string): void;
  error(detail: unknown, message?: string): void;
}

/**
 * Input for a stateless one-shot generation.
 *
 * The core uses OpenCode's stateless text generation API: no session is
 * created and no tools/history are available. The prompt is the only input;
 * utility runs cannot choose an Agent/model or send QQ messages.
 */
export interface PluginAgentCompletion {
  prompt: string;
  /** Hard timeout; clamped by the core. Defaults to 90 seconds. */
  timeoutMs?: number;
  /** Optional cancellation signal; combined with plugin disposal and timeout. */
  signal?: AbortSignal;
  /** Short audit label, e.g. `roleplay.memory.facts`. */
  label?: string;
  /** Optional audit context; never used for routing. */
  chatKey?: string;
  actorQq?: number;
}

export interface PluginAgentResult {
  text: string;
  usage: PluginRunUsage | null;
}

/** Stateless single-shot generation for plugin background work. */
export interface PluginAgent {
  complete(input: PluginAgentCompletion): Promise<PluginAgentResult>;
}

export interface PluginCommandContext {
  message: PluginMessage;
  args: string[];
  rawArgs: string;
  actor: PluginActor;
  conversation: PluginConversation | null;
  logger: PluginLogger;
  reply(text: string): Promise<PluginSendResult>;
  sendImage(input: PluginImageInput): Promise<PluginSendResult>;
  sendFile(input: PluginFileInput): Promise<PluginSendResult>;
}

export interface PluginCommandDefinition {
  /** Command name without the leading `!`. */
  name: string;
  aliases?: string[];
  description?: string;
  usage?: string;
  /** Allowed roles. Defaults to every authenticated user. */
  roles?: PluginRole[];
  /** Allowed chat types. Defaults to both private and group. */
  chats?: PluginChatType[];
  handler(context: PluginCommandContext): string | void | Promise<string | void>;
}

export interface PluginCommands {
  register(command: PluginCommandDefinition): () => void;
  unregister(name: string): void;
}

export interface PluginPromptContext {
  message: PluginMessage;
  projectId: string;
  conversation: PluginConversation | null;
  profile: PluginConversationProfile | null;
}

export interface PluginPromptPatch {
  /** Inserted before the original prompt text. */
  prepend?: string;
  /** Appended after the original prompt text. */
  append?: string;
}

export interface PluginTokenTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface PluginRunUsage {
  cost: number;
  tokens: PluginTokenTotals;
}

export type PluginRunStatus = "completed" | "failed" | "interrupted";

export interface PluginRunContext {
  runId: string;
  chat: PluginChat;
  userId: number;
  senderName: string;
  projectId: string;
  sessionId: string | null;
  status: PluginRunStatus;
  usage: PluginRunUsage | null;
  error: string | null;
  durationMs: number;
  /** Raw user text before plugin injection. */
  userText: string;
  /** Quoted message resolved for this run, if the user replied to one. */
  quote: PluginQuotedMessage | null;
  /** Trigger metadata when core triggers activated this run. */
  trigger?: PluginMessageTrigger;
  /** Final assistant text sent to QQ, when the run completed. */
  replyText: string | null;
}

export interface PluginReplyContext {
  message: PluginMessage;
  projectId: string;
  conversation: PluginConversation | null;
  profile: PluginConversationProfile | null;
  text: string;
}

export interface PluginReplyTextSegment {
  text: string;
  /** Delay before this segment is sent. The first segment normally uses 0. */
  delayMs?: number;
}

export interface PluginReplyImageInput {
  /**
   * Path relative to the plugin data directory. Absolute paths are accepted
   * only when they resolve inside the same directory.
   */
  path: string;
  caption?: string;
}

export interface PluginReplyImageSegment {
  image: PluginReplyImageInput;
  /** Delay before this segment is sent. The first segment normally uses 0. */
  delayMs?: number;
}

export type PluginReplySegment = PluginReplyTextSegment | PluginReplyImageSegment;

export interface PluginReplyPlan {
  segments: PluginReplySegment[];
  /** When true, the core sends nothing for this reply. */
  suppress?: boolean;
  /**
   * Text exposed to `afterRun` hooks (e.g. after stripping hidden emotion tags).
   * Omit to keep the original final assistant text. `null` means no text was
   * visible to the user (image-only or suppressed replies).
   */
  replyText?: string | null;
  /** Non-fatal degradation notes (e.g. sticker judge failed but text formatting succeeded). */
  warnings?: string[];
}

export interface PluginConfigReloadContext {
  applied: string[];
  restartRequired: string[];
}

export interface PluginHooksDefinition {
  /** Select a per-run context directory before the prompt is queued. */
  resolveConversationProfile?(
    context: PluginProfileContext,
  ): PluginConversationProfile | void | Promise<PluginConversationProfile | void>;
  /** Called for every prompt before it enters the run queue. */
  beforePrompt?(
    context: PluginPromptContext,
  ): PluginPromptPatch | void | Promise<PluginPromptPatch | void>;
  /** Optionally split or delay the final reply before the core sends it. */
  formatReply?(
    context: PluginReplyContext,
  ): PluginReplyPlan | void | Promise<PluginReplyPlan | void>;
  /** Called once a run reaches a terminal state. Failures are isolated. */
  afterRun?(context: PluginRunContext): void | Promise<void>;
  /** Called after the core configuration has been hot-reloaded. */
  onConfigReload?(context: PluginConfigReloadContext): void | Promise<void>;
}

export interface PluginHooks {
  register(hooks: PluginHooksDefinition): () => void;
}

/** Result of a plugin-initiated conversation mutation. */
export interface PluginSessionMutationResult {
  ok: boolean;
  reason?: string;
}

/** Read-only view of the current conversation binding plus guarded mutations. */
export interface PluginSessions {
  get(chatKey: string): PluginConversation | null;
  /** Switch the chat to a project, resetting the session when the project changes. */
  setProject(
    chatKey: string,
    projectId: string,
    actor: PluginActor,
  ): Promise<PluginSessionMutationResult>;
  /** Delete the bridge-owned OpenCode session while keeping the project/persona binding. */
  reset(chatKey: string, actor: PluginActor): Promise<PluginSessionMutationResult>;
}

/** Small filesystem helper rooted at the plugin data directory. */
export interface PluginStorage {
  readonly dir: string;
  readText(name: string): Promise<string | null>;
  writeText(name: string, content: string): Promise<void>;
  readJson<T = unknown>(name: string): Promise<T | null>;
  writeJson(name: string, value: unknown): Promise<void>;
}

export interface PluginOptionsSchema<T> {
  parse(input: unknown): T;
}

export type PluginAdminMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface PluginAdminActor {
  /** Local admin WebUI account name, never a QQ number. */
  username: string;
}

export type PluginAdminPageKind = "native" | "iframe";

export interface PluginAdminPage {
  /** Stable page id, unique inside the plugin. */
  id: string;
  title: string;
  /**
   * Core WebUI route for native pages. Iframe pages derive
   * `/plugins/<plugin-id>/<page-id>`; a supplied path is ignored.
   */
  path?: string;
  description?: string;
  /** How the core renders the page. Defaults to `native` for compatibility. */
  kind?: PluginAdminPageKind;
  /**
   * HTML entry relative to `manifest.ui.root`, for iframe pages. Falls back to
   * `manifest.ui.entry` when omitted.
   */
  entry?: string;
}

export interface PluginAdminRequestContext {
  /** Raw Fetch Request. Use request.json()/formData() for the body. */
  request: Request;
  method: PluginAdminMethod;
  /** Path after `/admin/api/plugins/<plugin-id>`, always starts with `/`. */
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  actor: PluginAdminActor;
}

export type PluginAdminResult =
  | Response
  | Record<string, unknown>
  | unknown[]
  | string
  | number
  | boolean
  | null;

export type PluginAdminHandler = (
  context: PluginAdminRequestContext,
) => PluginAdminResult | Promise<PluginAdminResult>;

/**
 * Plugin-owned JSON/image API mounted under `/admin/api/plugins/<id>/*`.
 *
 * Authentication, loopback checks, CSRF and audit stay in the core. Plugins
 * only receive an already-authenticated request context.
 */
export interface PluginAdmin {
  route(method: PluginAdminMethod, path: string, handler: PluginAdminHandler): () => void;
  /** Optional navigation metadata consumed by the core WebUI. */
  page(page: PluginAdminPage): () => void;
}

export interface PluginContext<TOptions = Record<string, unknown>> {
  manifest: Readonly<PluginManifest>;
  config: TOptions;
  dataDir: string;
  /** Configured owner QQ numbers, for plugins that must target owners explicitly. */
  ownerQqs: readonly number[];
  logger: PluginLogger;
  storage: PluginStorage;
  commands: PluginCommands;
  hooks: PluginHooks;
  messages: PluginMessages;
  sessions: PluginSessions;
  agent: PluginAgent;
  admin: PluginAdmin;
}

export type PluginDisposer = () => void | Promise<void>;

export interface PluginDefinition<TOptions = Record<string, unknown>> {
  /**
   * Optional when the manifest lives in `package.json` under `opencodeQq`.
   * If both exist, the exported manifest wins after id/version consistency
   * checks.
   */
  manifest?: PluginManifest;
  /** Optional runtime validation for the YAML `options` object. */
  options?: PluginOptionsSchema<TOptions>;
  setup(context: PluginContext<TOptions>): void | PluginDisposer | Promise<void | PluginDisposer>;
  start?(context: PluginContext<TOptions>): void | Promise<void>;
  stop?(context: PluginContext<TOptions>): void | Promise<void>;
}

/** Identity helper that preserves option and command types. */
export function definePlugin<TOptions = Record<string, unknown>>(
  definition: PluginDefinition<TOptions>,
): PluginDefinition<TOptions> {
  return definition;
}

/** Identity helper for command definitions. */
export function defineCommand<T extends PluginCommandDefinition>(command: T): T {
  return command;
}
