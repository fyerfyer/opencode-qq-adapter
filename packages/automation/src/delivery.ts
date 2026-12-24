import type { PluginChat, PluginMessages, PluginSendResult } from "@opencode-qq/plugin-sdk";

/** Digest delivery is deliberately restricted to the configured owner private chat. */
export class AutomationDelivery {
  readonly ownerQq: number;
  readonly #messages: Pick<PluginMessages, "send">;

  constructor(ownerQq: number, messages: Pick<PluginMessages, "send">) {
    if (!Number.isInteger(ownerQq) || ownerQq <= 0) {
      throw new Error("AutomationDelivery: ownerQq must be a positive integer");
    }
    this.ownerQq = ownerQq;
    this.#messages = messages;
  }

  get chat(): PluginChat {
    return {
      type: "private",
      userId: this.ownerQq,
      chatKey: `private:${this.ownerQq}`,
    };
  }

  async send(text: string): Promise<PluginSendResult> {
    if (text.trim().length === 0) {
      throw new Error("AutomationDelivery: digest text must not be empty");
    }
    return this.#messages.send(this.chat, text);
  }
}

export type DigestSender = Pick<AutomationDelivery, "send">;
