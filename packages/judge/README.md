# @opencode-qq/judge

Small typed client for Jev-style structured decision endpoints. It never
generates text; it asks typed `boolean` / `choice` / `score` questions and
returns their probabilities, choices or scores.

```ts
import { JudgeClient } from "@opencode-qq/judge";

const judge = new JudgeClient({
  url: "https://api.typesafe.ai/v1/systemone",
  apiKey: process.env.JEV_API_KEY ?? "",
  model: "jev-1.14.0",
  timeoutMs: 2500,
});

const result = await judge.evaluate({
  state: "用户：你好\n助手：你好呀",
  questions: {
    ok: { type: "boolean", instructions: "Would a sticker fit?" },
  },
});
```

Features:

- `boolean` → `{ value, probability }`, `choice` → `{ choice, confidence, probabilities }`,
  `score` → `{ score }`;
- concurrency limit (default 2), consecutive-failure circuit breaker,
  `AbortSignal` cancellation and timeout handling;
- in-memory TTL/LRU response cache;
- strict failures: throws `JudgeError` with `code`, `status`, `endpoint`, `model`,
  `requestId`, `responseBody` and stack trace so callers can log/audit instead
  of silently swallowing upstream errors.

The library is independent from the bridge and from Roleplay. Cross-process or
multi-language deployments can wrap the same client in a loopback service later.
