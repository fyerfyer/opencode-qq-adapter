import { describe, expect, it } from "vitest";
import { collectResponse } from "../../src/conversation/response.js";
import type { ActiveRun } from "../../src/conversation/types.js";
import { mapMessage } from "../../src/opencode/mappers.js";
import type { AgentMessage } from "../../src/ports/agent.js";
import { FakeAgent } from "../helpers/fakes.js";

describe("OpenCode message mapper tool calls", () => {
  it("maps completed, error, running and streaming tool parts", () => {
    const mapped = mapMessage({
      id: "assistant_1",
      type: "assistant",
      time: { created: 1_000 },
      content: [
        { type: "text", text: "before tool" },
        {
          type: "tool",
          id: "call_ok",
          name: "read",
          state: {
            status: "completed",
            input: { file: "README.md" },
            content: [
              { type: "text", text: "hello " },
              { type: "text", text: "world" },
              { type: "file", uri: "file:///tmp/a.png", mime: "image/png", name: "a.png" },
            ],
            metadata: { lines: 2 },
          },
          time: { created: 1_010, ran: 1_020, completed: 1_030 },
        },
        {
          type: "tool",
          id: "call_error",
          name: "bash",
          state: {
            status: "error",
            input: { command: "false" },
            error: { type: "tool", message: "command failed" },
            content: [{ type: "text", text: "stderr" }],
          },
          time: { created: 1_040, ran: 1_050, completed: 1_060 },
        },
        {
          type: "tool",
          id: "call_running",
          name: "edit",
          state: { status: "running", input: { file: "a.ts" }, metadata: {} },
          time: { created: 1_070, ran: 1_075 },
        },
        {
          type: "tool",
          id: "call_streaming",
          name: "write",
          state: { status: "streaming", input: '{"path":' },
          time: { created: 1_080 },
        },
        { type: "tool", id: "", name: "broken" },
        { type: "text", text: "final answer" },
      ],
    });

    expect(mapped.text).toBe("final answer");
    expect(mapped.toolCalls).toHaveLength(4);
    expect(mapped.toolCalls?.[0]).toMatchObject({
      id: "call_ok",
      name: "read",
      status: "completed",
      input: { file: "README.md" },
      outputPreview: "hello world",
      created: 1_010,
      ran: 1_020,
      completed: 1_030,
      metadata: { lines: 2 },
      assistantMessageId: "assistant_1",
    });
    expect(mapped.toolCalls?.[1]).toMatchObject({
      id: "call_error",
      status: "error",
      errorPreview: "tool: command failed",
      outputPreview: "stderr",
    });
    expect(mapped.toolCalls?.[2]).toMatchObject({
      id: "call_running",
      status: "running",
      input: { file: "a.ts" },
      ran: 1_075,
    });
    expect(mapped.toolCalls?.[3]).toMatchObject({
      id: "call_streaming",
      status: "streaming",
      input: '{"path":',
    });
    expect(mapped.toolCalls?.[3]?.completed).toBeUndefined();
    expect(mapped.toolCalls?.[3]?.outputPreview).toBeUndefined();
  });

  it("bounds output previews and keeps messages without tool parts unchanged", () => {
    const longText = "X".repeat(9_000);
    const mapped = mapMessage({
      id: "assistant_long",
      type: "assistant",
      content: [
        {
          type: "tool",
          id: "call_long",
          name: "bash",
          state: {
            status: "completed",
            input: {},
            content: [{ type: "text", text: longText }],
          },
        },
        { type: "text", text: "done" },
      ],
    });
    expect(mapped.toolCalls?.[0]?.outputPreview).toHaveLength(8_000);
    expect(mapped.text).toBe("done");

    const plain = mapMessage({
      id: "assistant_plain",
      type: "assistant",
      content: [{ type: "text", text: "only text" }],
    });
    expect(plain.text).toBe("only text");
    expect(plain.toolCalls).toBeUndefined();
  });
});

describe("collectResponse tool calls", () => {
  function activeRun(): ActiveRun {
    return {
      record: {
        id: "run",
        chatKey: "private:1",
        projectId: "demo",
        sessionId: "ses_1",
        actorQq: 1,
        status: "running",
        startedAt: 1,
        finishedAt: null,
        stopReason: null,
        error: null,
        usageJson: null,
      },
      message: {
        id: "prompt",
        chat: { type: "private", userId: 1, chatKey: "private:1" },
        userId: 1,
        senderName: "tester",
        text: "hello",
        images: [],
        mentionsBot: false,
        receivedAt: 1,
        raw: {},
      },
      rawText: "hello",
      profile: null,
      abort: new AbortController(),
      stopRequested: false,
      interrupted: false,
      agentError: null,
      partialText: "",
      usage: null,
      directory: null,
      replyText: null,
    };
  }

  it("aggregates tool calls from relevant assistant messages and defaults to empty", async () => {
    const agent = new FakeAgent();
    const session = await agent.createSession({ directory: "/tmp" });
    const base = {
      type: "assistant",
      text: "",
      created: 2,
      error: null,
      cost: null,
      agent: null,
      model: null,
      tokens: null,
    };
    const messages: AgentMessage[] = [
      {
        ...base,
        id: "a2",
        created: 4,
        text: "final",
        toolCalls: [
          {
            id: "call_2",
            name: "edit",
            status: "completed",
            input: { file: "b.ts" },
            created: 4,
          },
        ],
      },
      {
        ...base,
        id: "a1",
        created: 3,
        toolCalls: [
          {
            id: "call_1",
            name: "read",
            status: "completed",
            input: { file: "a.ts" },
            created: 3,
          },
        ],
      },
      {
        ...base,
        id: "user_1",
        type: "user",
        created: 1,
        text: "hello",
      },
    ];
    agent.messages.set(session.id, messages);
    const result = await collectResponse(
      agent,
      session.id,
      { messageId: "user_1", created: 1 },
      activeRun(),
    );
    expect(result.text).toBe("final");
    expect(result.toolCalls.map((call) => call.id)).toEqual(["call_2", "call_1"]);

    agent.messages.set(session.id, [messages[2] as AgentMessage]);
    const noAssistant = await collectResponse(
      agent,
      session.id,
      { messageId: "user_1", created: 1 },
      activeRun(),
    );
    expect(noAssistant.toolCalls).toEqual([]);
  });
});
