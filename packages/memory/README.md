# @opencode-qq/memory

Reusable memory primitives for `opencode-qq-adapter` plugins:

- `TranscriptStore`: SQLite messages, FTS5 retrieval, and memory-change events.
- `MemoryDocumentStore`: atomic Markdown documents with section operations, manual sections, and bounded history.
- Retrieval helpers: exact phrase, CJK trigram OR, LIKE fallback, and document line search.
- `ConsolidationScheduler`: per-scope serialization, idle debounce, refresh cooldown, failure backoff, generation invalidation and abort/dispose cancellation. Consumers inject a stateless `complete(prompt, { timeoutMs, signal })` callback (see `MemoryComplete`) inside their consolidation handler; the scheduler passes `context.signal` so cancellation aborts the request.

The package deliberately does **not** know about roleplay personas, worldbooks, card formats, section policy, or LLM prompts. Namespace, scope, chatKey, actorQq and message ids are opaque caller-supplied identifiers/context. A plugin or core component supplies a `MemoryDocumentConfig` describing document layout and sections.

```ts
import {
  ConsolidationScheduler,
  MemoryDocumentStore,
  TranscriptStore,
} from "@opencode-qq/memory";

const transcript = new TranscriptStore("memory.db");
transcript.addMessage({
  namespace: "namespace-1",
  chatKey: "chat:10001",
  scope: "chat:10001",
  role: "user",
  speaker: "Tester",
  text: "I like rice",
  ts: Date.now(),
});

const scheduler = new ConsolidationScheduler({
  everyTurns: 8,
  idleDebounceMs: 120_000,
  handler: async (input, context) => {
    // Build the prompt/parse policy in the consumer; call injected complete
    // with context.signal so dispose/cancel aborts the request.
    return { changed: false, failed: false, summary: "no changes" };
  },
});
```

Roleplay policy lives in `@opencode-qq/roleplay`:

- persona -> namespace;
- ChatKey -> scope;
- `memory.md` / `scene.md` / `users/<qq>.md`;
- RP section names and consolidation prompt/parse rules.

This split keeps core memory infrastructure reusable without putting roleplay vocabulary into the bridge core.
