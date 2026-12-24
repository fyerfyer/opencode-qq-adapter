import { isChatProjectId } from "../chat/project.js";
import type { IncomingMessage } from "../domain/message.js";
import { parseCommand } from "../domain/message.js";
import type { PluginRole } from "../plugins/sdk.js";
import { TriggerMatcher } from "../triggers/matcher.js";
import { createCommands } from "./commands.js";
import { errorMessage } from "./format.js";
import type { CommandContext, CommandHandler, RouterDeps } from "./types.js";

/** Authorizes messages, dispatches commands and routes plain text to OpenCode. */
export class MessageRouter {
  readonly #deps: RouterDeps;
  readonly #commands: Map<string, CommandHandler>;
  readonly #triggers: TriggerMatcher;

  constructor(deps: RouterDeps) {
    this.#deps = deps;
    this.#commands = createCommands(deps);
    this.#triggers = new TriggerMatcher(deps.config);
  }

  async handle(message: IncomingMessage): Promise<void> {
    const decision = this.#deps.policy.authorize(message);
    if (!decision.allowed || decision.actor === null) {
      this.#deps.audit.record({
        ts: Date.now(),
        actorQq: message.userId,
        chatKey: message.chat.chatKey,
        projectId: null,
        action: "access.denied",
        detail: { reason: decision.reason, textLength: message.text.length },
      });
      this.#deps.logger.debug(
        { qq: message.userId, chatKey: message.chat.chatKey, reason: decision.reason },
        "Ignoring message from unauthorized actor",
      );
      return;
    }

    // Approval replies are allowed without an @ mention in groups when they
    // quote the approval prompt; otherwise trigger rules still apply.
    if (await this.#deps.approvals.handleTextReply(message)) return;

    const command = parseCommand(message.text);
    if (command !== undefined) {
      await this.#dispatch(
        command.name,
        {
          message,
          args: command.args,
          rawArgs: command.rawArgs,
        },
        decision.actor.role,
      );
      return;
    }

    const trigger = this.#triggers.evaluate(message, {
      isBotReply: this.#deps.quotes.isKnownOutbound(message),
    });
    if (!trigger.triggered) {
      if (trigger.reason === "cooldown" || trigger.reason === "hourly_limit") {
        this.#deps.audit.record({
          ts: Date.now(),
          actorQq: message.userId,
          chatKey: message.chat.chatKey,
          projectId: null,
          action: "trigger.limited",
          detail: { reason: trigger.reason },
        });
      }
      this.#deps.logger.debug(
        {
          qq: message.userId,
          chatKey: message.chat.chatKey,
          reason: trigger.reason,
        },
        "Message did not match trigger rules",
      );
      return;
    }

    await this.#handlePrompt(
      trigger.trigger !== undefined ? { ...message, trigger: trigger.trigger } : message,
    );
  }

  async #dispatch(name: string, context: CommandContext, actorRole: PluginRole): Promise<void> {
    const handler = this.#commands.get(name);
    if (handler === undefined) {
      const handledByPlugin =
        this.#deps.plugins !== undefined &&
        (await this.#deps.plugins.dispatchCommand({
          name,
          message: context.message,
          args: context.args,
          rawArgs: context.rawArgs,
          actor: actorRole,
        }));
      if (handledByPlugin) return;
      await this.#deps.sender.reply(
        context.message.chat,
        context.message.id,
        `未知命令：!${name}\n发送 !help 查看可用命令。`,
      );
      return;
    }
    try {
      await handler(context);
    } catch (error) {
      this.#deps.logger.error({ err: error, command: name }, "Command failed");
      await this.#deps.sender
        .reply(context.message.chat, context.message.id, `命令执行失败：${errorMessage(error)}`)
        .catch(() => undefined);
    }
  }

  async #handlePrompt(message: IncomingMessage): Promise<void> {
    const { config, policy, conversations, sender, media } = this.#deps;
    const actor = policy.actor(message.userId);
    if (actor === null) return;

    if (message.text.length === 0 && message.images.length === 0 && message.replyToId === undefined)
      return;

    let images = message.images;
    if (images.length > 0) {
      if (!config.features.images) {
        images = [];
        await sender.reply(
          message.chat,
          message.id,
          "当前配置未启用图片输入，本条消息仅处理文字。",
        );
      } else {
        const prepared = await media.prepare(images);
        images = prepared.images;
        if (prepared.warnings.length > 0) {
          await sender.reply(message.chat, message.id, prepared.warnings.join("\n"));
        }
        if (images.length === 0) {
          if (message.text.length === 0) {
            await sender.reply(message.chat, message.id, "没有可处理的图片，请重试或改发文字。");
            return;
          }
        }
      }
    }

    const text =
      message.text.length > 0
        ? message.text
        : message.images.length > 0
          ? "请直接查看附件图片并描述其内容，不要使用 shell 工具。"
          : "请针对我引用的这条历史消息回应。";
    if (text.length > config.security.max_prompt_chars) {
      await sender.reply(
        message.chat,
        message.id,
        `消息过长（${text.length} 字），上限为 ${config.security.max_prompt_chars} 字。`,
      );
      return;
    }

    let projectId: string | null = null;
    const conversation = conversations.getConversation(message.chat.chatKey);
    if (conversation !== null) {
      const allowed = policy.canUseProject(actor, conversation.projectId, {
        includeHidden: true,
      });
      if (allowed.allowed) projectId = conversation.projectId;
    }

    let autoSelected = false;
    if (projectId === null) {
      const fallback = policy.defaultProject(actor);
      if (fallback === null) {
        await sender.reply(
          message.chat,
          message.id,
          policy.chatEntry() === null
            ? "还没有选择项目，或你有多个可用项目。请先发送 !projects 查看，再发送 !use <项目>。"
            : "还没有选择项目，或你有多个可用项目。请先发送 !projects 查看，再发送 !use <项目>；也可以发送 !use @chat 进入问答模式。",
        );
        return;
      }
      projectId = fallback.id;
      autoSelected = conversation === null;
    }

    const quota = this.#deps.quota.check(message.userId, projectId);
    if (!quota.allowed) {
      this.#deps.audit.record({
        ts: Date.now(),
        actorQq: message.userId,
        chatKey: message.chat.chatKey,
        projectId,
        action: "prompt.rejected",
        detail: { reason: quota.reason, textLength: message.text.length },
      });
      await sender.reply(message.chat, message.id, quota.message ?? "请求被限流，请稍后再试。");
      void this.#deps.notifier.budgetExceeded(
        message.userId,
        projectId,
        quota.reason ?? "unknown",
        quota.message ?? "请求被限流",
      );
      return;
    }

    if (autoSelected) {
      await sender.reply(
        message.chat,
        message.id,
        isChatProjectId(projectId)
          ? "已自动进入问答模式（@chat），本次对话不会读写任何项目文件。"
          : `已自动选择项目：${projectId}`,
      );
    }

    const quote = await this.#deps.quotes.resolve(message);
    const promptMessage: IncomingMessage = {
      ...message,
      text,
      images,
      ...(quote !== undefined ? { quote } : {}),
    };
    const submitted = await conversations.submit(promptMessage, projectId);
    if (!submitted.accepted) {
      if (submitted.reason !== undefined) {
        await sender.reply(message.chat, message.id, submitted.reason);
      }
      return;
    }
    if (submitted.queued) {
      await sender.reply(
        message.chat,
        message.id,
        "已排队：前面还有任务正在执行，完成后会自动处理这条消息。",
      );
    }
    this.#deps.quota.recordPrompt(message.userId, projectId);
    this.#deps.audit.record({
      ts: Date.now(),
      actorQq: message.userId,
      chatKey: message.chat.chatKey,
      projectId,
      action: "prompt.accepted",
      detail: {
        runId: submitted.runId,
        queued: submitted.queued,
        textLength: text.length,
        images: images.length,
        trigger: message.trigger ?? null,
      },
    });
  }
}
