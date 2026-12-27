import type { Logger } from "pino";
import { AdminService } from "./admin/admin-service.js";
import type { AdminBootstrap } from "./admin/auth.js";
import { ensureChatTarget, materializeChatProject } from "./chat/project.js";
import { loadConfig } from "./config/loader.js";
import { envFilesForConfig, loadEnvFiles } from "./config/paths.js";
import { applyHotConfig, type ConfigReloadResult } from "./config/reload.js";
import type { AppConfig } from "./config/schema.js";
import { ConversationManager } from "./conversation/manager.js";
import { SessionOwnership } from "./conversation/ownership.js";
import { QuoteCache, quoteCacheScope } from "./conversation/quote-cache.js";
import { QuoteResolver } from "./conversation/quote-resolver.js";
import type { IncomingMessage } from "./domain/message.js";
import { InternalHttpServer } from "./internal-http/server.js";
import { InboundMediaService } from "./media/inbound.js";
import { PluginMediaService } from "./media/plugin.js";
import { AuditTrail } from "./observability/audit.js";
import { HealthService } from "./observability/health.js";
import { buildLogger } from "./observability/logger.js";
import { OwnerNotifier } from "./observability/notifier.js";
import { TraceTrail } from "./observability/trace.js";
import { NapCatOneBotAdapter, OneBotError } from "./onebot/napcat.js";
import { isMessageEvent, type OneBotEvent } from "./onebot/protocol.js";
import { toIncomingMessage } from "./onebot/segments.js";
import { OpenCodeAgent } from "./opencode/agent.js";
import { PermissionBridge } from "./opencode/permission-bridge.js";
import { PluginHost, type PluginReloadReport } from "./plugins/host.js";
import { PolicyEngine } from "./policy/engine.js";
import { QuotaService } from "./policy/quota.js";
import type { AgentPort } from "./ports/agent.js";
import type { OneBotPort } from "./ports/onebot.js";
import type { StorePort } from "./ports/store.js";
import { MessageSender } from "./qq/sender.js";
import { CORE_COMMAND_NAMES } from "./router/commands.js";
import { MessageRouter } from "./router/router.js";
import { SqliteStore } from "./store/sqlite.js";
import { MaintenanceBusyError } from "./util/errors.js";
import { VERSION } from "./version.js";

export interface AppDependencies {
  logger?: Logger;
  /** Config file used by `!reload` / SIGHUP. */
  configPath?: string;
  store?: StorePort;
  onebot?: OneBotPort;
  agent?: AgentPort;
  sender?: MessageSender;
  plugins?: PluginHost;
  media?: InboundMediaService;
  pluginMedia?: PluginMediaService;
  notifier?: OwnerNotifier;
  admin?: AdminService;
  /** One-time bootstrap password for the local admin UI (tests / automation). */
  adminPassword?: string;
  /** Override the OpenCode agent prompt directory (tests). */
  promptRoot?: string;
  /** Override the OpenCode config root used by MCP/Skills management (tests). */
  openCodeConfigDir?: string;
}

export class App {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly store: StorePort;
  readonly onebot: OneBotPort;
  readonly agent: AgentPort;
  readonly quoteCache: QuoteCache;
  readonly quotes: QuoteResolver;
  readonly policy: PolicyEngine;
  readonly audit: AuditTrail;
  readonly trace: TraceTrail;
  readonly quota: QuotaService;
  readonly sender: MessageSender;
  readonly plugins: PluginHost;
  readonly ownership: SessionOwnership;
  readonly media: InboundMediaService;
  readonly pluginMedia: PluginMediaService;
  readonly notifier: OwnerNotifier;
  readonly conversations: ConversationManager;
  readonly permissionBridge: PermissionBridge;
  readonly router: MessageRouter;
  readonly health: HealthService;
  readonly admin: AdminService;
  readonly http: InternalHttpServer;

  readonly #configPath: string | null;
  #unsubscribeOneBot: (() => void) | null = null;
  #started = false;
  #stopped = false;
  #pluginMaintenanceDepth = 0;
  #lastSeenPrune = 0;
  #pruneTimer: NodeJS.Timeout | null = null;
  #loginProbeTimer: NodeJS.Timeout | null = null;

  constructor(config: AppConfig, dependencies: AppDependencies = {}) {
    materializeChatProject(config);
    this.config = config;
    this.#configPath = dependencies.configPath ?? null;
    this.logger = dependencies.logger ?? buildLogger(config);
    this.store = dependencies.store ?? new SqliteStore(config.storage.database_path);
    this.onebot = dependencies.onebot ?? new NapCatOneBotAdapter(config.onebot, this.logger);
    this.agent = dependencies.agent ?? new OpenCodeAgent(config.opencode, this.logger);
    this.quoteCache = new QuoteCache();
    this.quotes = new QuoteResolver({
      onebot: this.onebot,
      cache: this.quoteCache,
      logger: this.logger,
    });
    this.policy = new PolicyEngine(config);
    this.audit = new AuditTrail(this.store, this.logger);
    this.trace = new TraceTrail({
      config,
      store: this.store,
      logger: this.logger,
    });
    this.quota = new QuotaService({ config, store: this.store });
    let conversationsRef: ConversationManager | null = null;
    let notifierRef: OwnerNotifier | null = null;
    const sender =
      dependencies.sender ??
      new MessageSender(this.onebot, config.qq, this.logger, {
        onSent: ({ chat, messageId, text }) => {
          this.quoteCache.rememberOutbound(quoteCacheScope(chat), {
            messageId,
            text,
            userId: this.onebot.status().selfId,
            senderName: "Bot",
          });
        },
        onFailure: ({ chatKey, attempts, error }) => {
          const message = error instanceof Error ? error.message : String(error);
          this.audit.record({
            ts: Date.now(),
            actorQq: null,
            chatKey,
            projectId: null,
            action: "outbound.failed",
            detail: { chatKey, attempts, error: message.slice(0, 500) },
          });
          if (notifierRef !== null) {
            void notifierRef.notify(
              [
                "⚠️ QQ 消息发送失败",
                `会话：${chatKey}`,
                `尝试次数：${attempts}`,
                `错误：${message.slice(0, 500)}`,
              ].join("\n"),
              { key: `outbound-failed:${chatKey}`, ttlMs: 10 * 60 * 1000 },
            );
          }
        },
      });
    this.sender = sender;
    this.plugins =
      dependencies.plugins ??
      new PluginHost({
        config,
        logger: this.logger,
        audit: this.audit,
        sender,
        conversations: {
          getConversation: (chatKey) => conversationsRef?.getConversation(chatKey) ?? null,
        },
        agent: this.agent,
        withMaintenance: (task) => this.#withPluginMaintenance(task),
        sessionActions: {
          setProject: async ({ pluginId, chatKey, projectId, actorQq }) => {
            const project = Object.hasOwn(this.config.projects, projectId)
              ? this.config.projects[projectId]
              : undefined;
            if (project === undefined) {
              return { ok: false, reason: "项目不存在。" };
            }
            // Plugins may only enter their own hidden projects. Normal
            // projects still follow the actor's configured permissions.
            if (project.hidden && project.managed_by !== pluginId) {
              return { ok: false, reason: "插件不能切换到其他插件的内部项目。" };
            }
            const actor = this.policy.actor(actorQq);
            if (actor === null) return { ok: false, reason: "未授权用户。" };
            const allowed = this.policy.canUseProject(actor, projectId, { includeHidden: true });
            if (!allowed.allowed) return { ok: false, reason: "没有该项目的访问权限。" };
            return (
              (await conversationsRef?.setProject(chatKey, projectId, actorQq)) ?? {
                ok: false,
                reason: "会话管理器尚未就绪。",
              }
            );
          },
          reset: async ({ pluginId, chatKey, actorQq }) => {
            const actor = this.policy.actor(actorQq);
            if (actor === null) return { ok: false, reason: "未授权用户。" };
            const conversation = conversationsRef?.getConversation(chatKey);
            if (conversation === null || conversation === undefined) {
              return { ok: false, reason: "还没有会话。" };
            }
            const project = Object.hasOwn(this.config.projects, conversation.projectId)
              ? this.config.projects[conversation.projectId]
              : undefined;
            if (project?.hidden && project.managed_by !== pluginId) {
              return { ok: false, reason: "插件不能操作其他插件的内部项目会话。" };
            }
            const allowed = this.policy.canUseProject(actor, conversation.projectId, {
              includeHidden: true,
            });
            if (!allowed.allowed) return { ok: false, reason: "没有该项目的访问权限。" };
            return (
              (await conversationsRef?.resetSession(chatKey)) ?? {
                ok: false,
                reason: "会话管理器尚未就绪。",
              }
            );
          },
        },
        reservedCommands: CORE_COMMAND_NAMES,
        coreVersion: VERSION,
      });
    this.ownership = new SessionOwnership(this.store, this.agent, this.logger);
    this.media =
      dependencies.media ??
      new InboundMediaService({ config, onebot: this.onebot, logger: this.logger });
    this.notifier =
      dependencies.notifier ?? new OwnerNotifier({ config, sender, logger: this.logger });
    notifierRef = this.notifier;
    this.conversations = new ConversationManager(
      config,
      this.store,
      this.agent,
      sender,
      this.logger,
      {
        quota: this.quota,
        audit: this.audit,
        plugins: this.plugins,
        trace: this.trace,
        onRunFailed: (active, error) => {
          void this.notifier.runFailed(active, error);
        },
      },
    );
    conversationsRef = this.conversations;
    this.permissionBridge = new PermissionBridge({
      config,
      store: this.store,
      agent: this.agent,
      sender,
      ownership: this.ownership,
      audit: this.audit,
      logger: this.logger,
    });
    this.pluginMedia =
      dependencies.pluginMedia ??
      new PluginMediaService({
        config,
        store: this.store,
        ownership: this.ownership,
        sender,
        audit: this.audit,
        logger: this.logger,
      });
    this.router = new MessageRouter({
      config,
      policy: this.policy,
      conversations: this.conversations,
      approvals: this.permissionBridge,
      quota: this.quota,
      audit: this.audit,
      quotes: this.quotes,
      sender,
      agent: this.agent,
      onebot: this.onebot,
      media: this.media,
      notifier: this.notifier,
      plugins: this.plugins,
      logger: this.logger,
      reloadConfig: () => this.reloadConfig(),
    });
    this.health = new HealthService({
      config,
      onebot: this.onebot,
      agent: this.agent,
      store: this.store,
      conversations: this.conversations,
      logger: this.logger,
      version: VERSION,
    });
    const initialAdminPassword =
      dependencies.adminPassword ?? process.env.OPENCODE_QQ_ADMIN_PASSWORD;
    this.admin =
      dependencies.admin ??
      new AdminService({
        config,
        configPath: this.#configPath,
        version: VERSION,
        store: this.store,
        health: this.health,
        agent: this.agent,
        conversations: this.conversations,
        audit: this.audit,
        plugins: this.plugins,
        logger: this.logger,
        reloadConfig: () => this.reloadConfig(),
        withPluginMaintenance: (task) => this.#withPluginMaintenance(task),
        onebotStatus: () => this.onebot.status(),
        ...(initialAdminPassword !== undefined && initialAdminPassword.length > 0
          ? { initialPassword: initialAdminPassword }
          : {}),
        ...(dependencies.promptRoot !== undefined ? { promptRoot: dependencies.promptRoot } : {}),
        ...(dependencies.openCodeConfigDir !== undefined
          ? { openCodeConfigDir: dependencies.openCodeConfigDir }
          : {}),
      });
    this.http = new InternalHttpServer(config, this.health, this.logger, {
      pluginMedia: this.pluginMedia,
      admin: this.admin,
    });
  }

  get httpPort(): number {
    return this.http.port;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.audit.prune(this.config.logging.audit_retention_days);
    this.#pruneRetention();
    ensureChatTarget(this.config.chat.enabled ? this.config.chat.path : null);
    const prunedImages = await this.media.cleanupInbox().catch(() => 0);
    if (prunedImages > 0) this.logger.info({ prunedImages }, "Pruned expired inbox images");
    this.#unsubscribeOneBot = this.onebot.onEvent((event) => this.#onOneBotEvent(event));
    this.ownership.start();
    try {
      const adminBootstrap = this.config.admin.enabled ? await this.admin.start() : null;
      await this.http.start();
      if (adminBootstrap !== null) this.#announceAdmin(adminBootstrap);
      await this.agent.start();
      await this.plugins.start();
      await this.permissionBridge.start();
      await this.onebot.start();
      await this.conversations.start();
    } catch (error) {
      this.logger.error({ err: error }, "Failed to start bridge");
      await this.stop();
      throw error;
    }
    this.#pruneTimer = setInterval(
      () => {
        this.audit.prune(this.config.logging.audit_retention_days);
        this.#pruneRetention();
        void this.media.cleanupInbox().catch(() => 0);
        void this.conversations.cleanupOrphanSessions().catch((error) => {
          this.logger.warn({ err: error }, "Orphan session sweep failed");
        });
        this.quoteCache.prune();
      },
      60 * 60 * 1000,
    );
    this.#pruneTimer.unref?.();
    this.#startLoginProbe();
    this.#started = true;
    this.logger.info(
      {
        version: VERSION,
        httpPort: this.httpPort,
        onebotUrl: this.config.onebot.url,
        opencodeMode: this.config.opencode.service.mode,
        recoveredRuns: this.conversations.recoveredRuns,
      },
      "OpenCode QQ Adapter started",
    );
    void this.notifier.startup(this.conversations.recoveredRuns);
  }

  /**
   * Reconcile the plugin host while the conversation queue is idle.
   *
   * Disposing a plugin can close SQLite handles used by `afterRun`, so a busy
   * bridge must reject the reload instead of tearing down live plugin state.
   */
  async reloadPlugins(): Promise<PluginReloadReport> {
    return this.#withPluginMaintenance(() => this.plugins.reload());
  }

  async #withPluginMaintenance<T>(task: () => Promise<T>): Promise<T> {
    if (this.#pluginMaintenanceDepth > 0) return task();
    const pendingTasks = this.plugins.pendingTasks();
    if (pendingTasks > 0) {
      throw new MaintenanceBusyError(`还有 ${pendingTasks} 个插件任务正在执行，暂时不能重载插件。`);
    }

    const gate = this.conversations.beginMaintenance();
    if (!gate.ok) {
      throw new MaintenanceBusyError(gate.reason ?? "还有任务正在运行或排队，暂时不能重载插件。");
    }

    this.plugins.setMaintenance(true);
    this.#pluginMaintenanceDepth += 1;
    try {
      // Close the small race between the pending-task read and taking the
      // gate: once the host is marked as reloading, new commands/admin calls
      // are rejected, and anything that slipped in must drain first.
      const lateTasks = this.plugins.pendingTasks();
      if (lateTasks > 0) {
        throw new MaintenanceBusyError(`还有 ${lateTasks} 个插件任务正在执行，暂时不能重载插件。`);
      }
      return await task();
    } finally {
      this.#pluginMaintenanceDepth -= 1;
      this.plugins.setMaintenance(false);
      this.conversations.endMaintenance();
    }
  }

  /**
   * Re-read the configuration file and apply the hot-reloadable subset.
   * A validation failure never changes the running configuration.
   */
  async reloadConfig(): Promise<ConfigReloadResult> {
    if (this.#configPath === null) {
      return {
        ok: false,
        applied: [],
        restartRequired: [],
        warnings: [],
        error: "No configuration path is associated with this process.",
      };
    }
    if (this.#stopped) {
      return {
        ok: false,
        applied: [],
        restartRequired: [],
        warnings: [],
        error: "Bridge is shutting down.",
      };
    }

    let loaded: Awaited<ReturnType<typeof loadConfig>>;
    try {
      // Pick up newly added variables in .env. Existing process variables keep
      // precedence, so a running systemd EnvironmentFile is not overridden.
      loadEnvFiles(envFilesForConfig(this.#configPath));
      loaded = await loadConfig(this.#configPath, { checkPaths: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn({ err: error }, "Configuration reload failed; keeping old config");
      return {
        ok: false,
        applied: [],
        restartRequired: [],
        warnings: [],
        error: message,
      };
    }

    try {
      return await this.#withPluginMaintenance(async () => {
        const { applied, restartRequired } = applyHotConfig(this.config, loaded.config);
        ensureChatTarget(this.config.chat.enabled ? this.config.chat.path : null);
        this.admin.updateSettings();
        this.logger.level = this.config.logging.level;
        const warnings = [...loaded.warnings];
        const pluginReport = await this.plugins.reload();
        if (pluginReport.failed > 0) {
          warnings.push(`${pluginReport.failed} 个插件加载失败；发送 !plugins 查看详情`);
        }
        await this.plugins
          .configReloaded({ applied, restartRequired })
          .catch((error) => this.logger.warn({ err: error }, "Plugin config reload hooks failed"));
        this.audit.record({
          ts: Date.now(),
          actorQq: null,
          chatKey: null,
          projectId: null,
          action: "config.reloaded",
          detail: { applied, restartRequired, warnings, plugins: pluginReport },
        });
        this.logger.info(
          { applied, restartRequired, warnings, plugins: pluginReport },
          "Configuration reloaded",
        );
        return {
          ok: true,
          applied,
          restartRequired,
          warnings,
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn({ err: error }, "Configuration reload rejected; keeping old config");
      return {
        ok: false,
        applied: [],
        restartRequired: [],
        warnings: loaded.warnings,
        error: message,
      };
    }
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#pruneTimer !== null) {
      clearInterval(this.#pruneTimer);
      this.#pruneTimer = null;
    }
    if (this.#loginProbeTimer !== null) {
      clearInterval(this.#loginProbeTimer);
      this.#loginProbeTimer = null;
    }
    this.#unsubscribeOneBot?.();
    this.#unsubscribeOneBot = null;
    this.ownership.stop();
    // Close the listener first: a slow OneBot/plugin/agent cleanup must never
    // keep the admin/health port occupied while the process is shutting down.
    await this.http.stop().catch((error) => {
      this.logger.warn({ err: error }, "HTTP shutdown failed");
    });
    this.admin.dispose();
    await this.permissionBridge.stop().catch((error) => {
      this.logger.warn({ err: error }, "Permission bridge shutdown failed");
    });
    await this.conversations.shutdown().catch((error) => {
      this.logger.warn({ err: error }, "Conversation manager shutdown failed");
    });
    await this.plugins.stop().catch((error) => {
      this.logger.warn({ err: error }, "Plugin host shutdown failed");
    });
    await this.sender.stop().catch((error) => {
      this.logger.warn({ err: error }, "Outbound queue shutdown failed");
    });
    await this.onebot.stop().catch((error) => {
      this.logger.warn({ err: error }, "OneBot shutdown failed");
    });
    await this.agent.stop().catch((error) => {
      this.logger.warn({ err: error }, "OpenCode shutdown failed");
    });
    this.store.close();
    this.logger.info("OpenCode QQ Adapter stopped");
  }

  #announceAdmin(bootstrap: AdminBootstrap): void {
    const configuredHost = this.config.server.host;
    const host =
      configuredHost === "0.0.0.0" || configuredHost === "::" || configuredHost === ""
        ? "127.0.0.1"
        : configuredHost;
    const url = `http://${host}:${this.httpPort}/admin`;
    if (bootstrap.password !== undefined) {
      this.logger.warn(
        {
          url,
          username: bootstrap.username,
          password: bootstrap.password,
        },
        "Admin WebUI created its initial password. Save it now; it will not be shown again.",
      );
    } else {
      this.logger.info({ url, username: bootstrap.username }, "Admin WebUI is available");
    }
  }

  #pruneRetention(now = Date.now()): void {
    const dayMs = 24 * 60 * 60 * 1000;
    const prunedRuns = this.store.runs.prune(now - this.config.logging.run_retention_days * dayMs);
    const prunedApprovals = this.store.approvals.prune(
      now - this.config.logging.approval_retention_days * dayMs,
    );
    if (prunedRuns > 0 || prunedApprovals > 0) {
      this.logger.info({ prunedRuns, prunedApprovals }, "Pruned expired runs and approvals");
    }
  }

  #startLoginProbe(): void {
    const interval = this.config.onebot.login_probe_ms;
    if (interval <= 0 || this.onebot.getLoginInfo === undefined) return;
    this.#loginProbeTimer = setInterval(() => {
      void this.#probeNapCatLogin();
    }, interval);
    this.#loginProbeTimer.unref?.();
  }

  async #probeNapCatLogin(): Promise<void> {
    if (!this.onebot.status().connected) return;
    try {
      const info = await this.onebot.getLoginInfo?.();
      if (info?.online === false || this.onebot.status().online === false) {
        throw new OneBotError("NapCat reports QQ account offline (get_status().online=false)");
      }
    } catch (error) {
      this.logger.warn({ err: error }, "NapCat login probe failed");
      const detail =
        error instanceof Error
          ? error.message
          : error !== null && typeof error === "object" && "message" in error
            ? String((error as { message: unknown }).message)
            : String(error);
      void this.notifier.notify(
        [
          "⚠️ NapCat / QQ 登录已离线或失效",
          "OneBot WebSocket 可能仍连接，但 QQ 账号已离线（常见于主机休眠恢复/风控）。",
          "请打开 NapCat WebUI 重新登录或扫码，必要时重启 NapCat 容器；bridge 无法自动恢复 QQ 会话。",
          `当前状态：${detail.slice(0, 500)}`,
        ].join("\n"),
        { key: "napcat-login-lost", ttlMs: 30 * 60 * 1000 },
      );
    }
  }

  #onOneBotEvent(raw: unknown): void {
    const event = raw as OneBotEvent;
    if (!isMessageEvent(event)) return;
    const selfId = this.onebot.status().selfId;
    if (selfId !== null && Number(event.user_id) === selfId) return;

    const messageId = String(event.message_id);
    const now = Date.now();
    if (!this.store.seenMessages.mark(messageId, now)) {
      this.logger.debug({ messageId }, "Ignoring duplicate OneBot message");
      return;
    }
    if (now - this.#lastSeenPrune > 60_000) {
      this.#lastSeenPrune = now;
      const pruned = this.store.seenMessages.prune(now - this.config.onebot.dedupe_ttl_ms);
      if (pruned > 0) this.logger.debug({ pruned }, "Pruned seen message IDs");
    }

    let message: IncomingMessage;
    try {
      message = toIncomingMessage(event, selfId);
    } catch (error) {
      this.logger.warn({ err: error, messageId }, "Failed to parse OneBot message event");
      return;
    }
    // Cache every inbound message so a later reply can be expanded without a
    // NapCat round-trip. The cache never stores the raw event.
    this.quoteCache.remember(quoteCacheScope(message.chat), message);

    this.logger.info(
      {
        messageId,
        chatKey: message.chat.chatKey,
        userId: message.userId,
        length: message.text.length,
        images: message.images.length,
        command: message.text.startsWith("!"),
      },
      "Received QQ message",
    );

    void this.router.handle(message).catch((error) => {
      this.logger.error({ err: error, chatKey: message.chat.chatKey }, "Router failed");
    });
  }
}
