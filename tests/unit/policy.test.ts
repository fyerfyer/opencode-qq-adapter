import { describe, expect, it } from "vitest";
import { configSchema } from "../../src/config/schema.js";
import { privateChat } from "../../src/domain/chat.js";
import type { IncomingMessage } from "../../src/domain/message.js";
import { PolicyEngine } from "../../src/policy/engine.js";

const config = configSchema.parse({
  version: 3,
  onebot: { url: "ws://127.0.0.1:3001", access_token: "token" },
  default_project: "blog",
  users: {
    "10001": { role: "owner", projects: ["*"] },
    "10002": { role: "member", projects: ["blog", "infra"] },
    "10003": { role: "member", projects: ["blog"] },
  },
  projects: {
    blog: { path: "/tmp/blog" },
    infra: { path: "/tmp/infra" },
    roleplay: { path: "/tmp/roleplay", hidden: true, managed_by: "roleplay" },
  },
});

const policy = new PolicyEngine(config);

function actorFor(qq: number) {
  const actor = policy.actor(qq);
  if (actor === null) throw new Error(`missing test actor ${qq}`);
  return actor;
}

function message(userId: number, groupId?: number): IncomingMessage {
  return {
    id: "1",
    chat: groupId
      ? { type: "group", userId, groupId, chatKey: `group:${groupId}:${userId}` }
      : privateChat(userId),
    userId,
    senderName: "tester",
    text: "hi",
    images: [],
    mentionsBot: false,
    receivedAt: Date.now(),
    raw: {},
  };
}

describe("policy engine", () => {
  it("denies unknown users", () => {
    expect(policy.authorize(message(99999))).toMatchObject({
      allowed: false,
      reason: "unknown_user",
    });
  });

  it("allows configured users in private chats and in any group without group config", () => {
    expect(policy.authorize(message(10002)).allowed).toBe(true);
    expect(policy.authorize(message(10002, 77777)).allowed).toBe(true);
  });

  it("restricts users to their accessible projects and hides internal projects", () => {
    const actor = actorFor(10002);
    expect(policy.availableProjects(actor).map((entry) => entry.id)).toEqual(["blog", "infra"]);
    expect(policy.canUseProject(actor, "roleplay").allowed).toBe(false);
    expect(policy.canUseProject(actor, "roleplay").reason).toBe("hidden_project");
    expect(policy.canUseProject(actor, "roleplay", { includeHidden: true }).allowed).toBe(true);
  });

  it("does not resolve inherited object properties as projects", () => {
    const owner = actorFor(10001);
    expect(policy.canUseProject(owner, "toString")).toMatchObject({
      allowed: false,
      reason: "project_not_found",
    });
  });

  it("resolves the configured default project only when it is visible", () => {
    expect(policy.defaultProject(actorFor(10002))?.id).toBe("blog");
    expect(policy.defaultProject(actorFor(10003))?.id).toBe("blog");

    const hiddenDefault = configSchema.parse({
      ...config,
      default_project: "roleplay",
    });
    expect(new PolicyEngine(hiddenDefault).defaultProject(actorFor(10002))).toBeNull();
  });

  it("requires a mention in groups according to the global switch", () => {
    expect(policy.isGroupMentionRequired()).toBe(config.security.require_mention_in_group);
  });
});
