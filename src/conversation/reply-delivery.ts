import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { IncomingMessage } from "../domain/message.js";
import type { TraceTrail } from "../observability/trace.js";
import type { MessageSender } from "../qq/sender.js";
import type { ResolvedReplyPlan } from "./reply-plan.js";
import { type ActiveRun, RunStoppedError } from "./types.js";

/** Deliver a plugin-shaped reply plan without letting one bad image abort later segments. */
export class ReplyDelivery {
  readonly #sender: MessageSender;
  readonly #logger: Logger;
  readonly #trace: TraceTrail | undefined;

  constructor(options: { sender: MessageSender; logger: Logger; trace?: TraceTrail }) {
    this.#sender = options.sender;
    this.#logger = options.logger;
    this.#trace = options.trace;
  }

  async sendPlan(
    message: IncomingMessage,
    active: ActiveRun,
    plan: ResolvedReplyPlan,
  ): Promise<void> {
    if (plan.suppress === true) {
      active.replyText = plan.replyText ?? null;
      return;
    }
    let sentAny = false;
    for (const [index, segment] of plan.segments.entries()) {
      if (active.stopRequested) throw new RunStoppedError();
      if (index > 0 && segment.delayMs !== undefined && segment.delayMs > 0) {
        try {
          await delay(segment.delayMs, undefined, { signal: active.abort.signal });
        } catch {
          throw new RunStoppedError();
        }
        if (active.stopRequested) throw new RunStoppedError();
      }
      if (segment.kind === "text") {
        const sendText = () =>
          sentAny
            ? this.#sender.send(message.chat, segment.text, { mention: false })
            : this.#sender.reply(message.chat, message.id, segment.text);
        if (this.#trace !== undefined) {
          await this.#trace.withSpan(
            active.record.id,
            {
              name: "delivery.text",
              kind: "delivery",
              attributes: {
                segmentIndex: index,
                kind: "text",
                chars: segment.text.length,
                delayMs: segment.delayMs ?? 0,
                textPreview: segment.text,
              },
              finishAttributes: (result) => ({ messageId: result.messageId }),
            },
            sendText,
          );
        } else {
          await sendText();
        }
        sentAny = true;
      } else {
        const sendImage = () =>
          this.#sender.sendImage(
            message.chat,
            segment.dataUri,
            segment.caption ?? "",
            sentAny ? { mention: false } : { messageId: message.id },
          );
        try {
          if (this.#trace !== undefined) {
            await this.#trace.withSpan(
              active.record.id,
              {
                name: "delivery.image",
                kind: "delivery",
                attributes: {
                  segmentIndex: index,
                  kind: "image",
                  pluginId: segment.pluginId,
                  bytes: segment.bytes,
                  mime: segment.mime,
                  delayMs: segment.delayMs ?? 0,
                  captionChars: (segment.caption ?? "").length,
                  captionPreview: segment.caption ?? "",
                },
                finishAttributes: (result) => ({ messageId: result.messageId }),
              },
              sendImage,
            );
          } else {
            await sendImage();
          }
          sentAny = true;
        } catch (error) {
          this.#logger.warn(
            {
              err: error,
              runId: active.record.id,
              pluginId: segment.pluginId,
              bytes: segment.bytes,
            },
            "Failed to send plugin reply image; continuing",
          );
        }
      }
    }
    if (plan.replyText !== undefined) active.replyText = plan.replyText;
  }
}
