import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { AutomationDelivery } from "../../packages/automation/src/delivery.js";
import { buildDigest, isQuietHours } from "../../packages/automation/src/digest.js";
import {
  applyFilter,
  type BooleanJudge,
  createBooleanJudge,
  JudgeBooleanAdapter,
  type JudgeBooleanInput,
  JudgeConfigurationError,
} from "../../packages/automation/src/filter.js";
import automationPlugin from "../../packages/automation/src/index.js";
import {
  canonicalUrl,
  canonicalUrlHash,
  dedupeKey,
  dedupeSourceItems,
  type SourceItem,
} from "../../packages/automation/src/normalize.js";
import {
  type AutomationOptions,
  parseAutomationOptions,
} from "../../packages/automation/src/options.js";
import {
  AutomationScheduler,
  MAX_TIMER_DELAY_MS,
  nextRunAt,
  retryDelayMs,
} from "../../packages/automation/src/scheduler.js";
import {
  buildBestBlogsFeedUrl,
  fetchBestBlogs,
} from "../../packages/automation/src/sources/bestblogs.js";
import {
  fetchRssFeed,
  parseFeed,
  parseFeedXml,
} from "../../packages/automation/src/sources/rss.js";
import { AutomationStore } from "../../packages/automation/src/store.js";
import { createPluginHarness } from "../../src/plugins/testing.js";

const tempDirs: string[] = [];
const disposers: Array<() => Promise<void> | void> = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const dispose of disposers.reverse()) {
    await dispose();
  }
  disposers.length = 0;
  for (const dir of tempDirs.reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qq-automation-test-"));
  tempDirs.push(dir);
  return dir;
}

const BASE_TIME = Date.parse("2026-01-02T00:00:00Z");

function xmlResponse(xml: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(xml, {
    status,
    headers: { "content-type": "application/xml", ...headers },
  });
}

interface RssItemFixture {
  title: string;
  link: string;
  guid?: string;
  pubDate?: string;
  description?: string;
  content?: string;
  categories?: string[];
  score?: number;
}

function rssXml(items: RssItemFixture[]): string {
  const entries = items
    .map(
      (item) => `
      <item>
        <title><![CDATA[${item.title}]]></title>
        <link>${item.link}</link>
        ${item.guid ? `<guid isPermaLink="false">${item.guid}</guid>` : ""}
        <pubDate>${item.pubDate ?? "Fri, 02 Jan 2026 00:00:00 GMT"}</pubDate>
        ${item.description ? `<description><![CDATA[${item.description}]]></description>` : ""}
        ${item.content ? `<content:encoded><![CDATA[${item.content}]]></content:encoded>` : ""}
        ${(item.categories ?? []).map((category) => `<category>${category}</category>`).join("")}
        ${item.score !== undefined ? `<score>${item.score}</score>` : ""}
      </item>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Test Feed</title>
    ${entries}
  </channel>
</rss>`;
}

function rssSourceJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "feed",
    schedule: "every 1h",
    source: { kind: "rss", url: "https://example.com/feed.xml" },
    filter: {},
    digest: {},
    ...overrides,
  };
}

function parseOptions(
  jobs: Array<Record<string, unknown>> = [],
  overrides: Record<string, unknown> = {},
): AutomationOptions {
  return parseAutomationOptions({
    owner_qq: 10001,
    timezone: "UTC",
    jobs,
    ...overrides,
  });
}

function makeFakeTimer() {
  interface TimerCall {
    callback: () => void;
    delayMs: number;
    handle: number;
    cleared: boolean;
  }
  const calls: TimerCall[] = [];
  let nextHandle = 1;
  return {
    calls,
    timer: {
      setTimeout(callback: () => void, delayMs: number): unknown {
        const call: TimerCall = { callback, delayMs, handle: nextHandle, cleared: false };
        nextHandle += 1;
        calls.push(call);
        return call.handle;
      },
      clearTimeout(handle: unknown): void {
        const call = calls.find((entry) => entry.handle === handle);
        if (call !== undefined) call.cleared = true;
      },
    },
  };
}

function fakeDelivery() {
  const sent: string[] = [];
  return {
    sent,
    delivery: {
      async send(text: string) {
        sent.push(text);
        return { messageId: `msg-${sent.length}` };
      },
    },
  };
}

function makeClock(start = BASE_TIME) {
  let value = start;
  return {
    get: () => value,
    now: () => value,
    set: (next: number) => {
      value = next;
    },
    advance: (ms: number) => {
      value += ms;
    },
  };
}

type FetchHandler = (
  url: string,
  init: RequestInit,
  callIndex: number,
) => Promise<Response> | Response;

function fakeFetch(handler: FetchHandler) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit, calls.length);
  };
  return { fn: fn as typeof globalThis.fetch, calls };
}

function makeSourceItem(overrides: Partial<SourceItem> = {}): SourceItem {
  return {
    sourceId: "job",
    externalId: "item-1",
    title: "Test Item",
    url: "https://example.com/item-1",
    publishedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

function makeJudge(fn: (input: JudgeBooleanInput) => Promise<boolean> | boolean): BooleanJudge {
  return {
    async boolean(input) {
      return fn(input);
    },
  };
}

describe("automation options", () => {
  it("parses defaults, schedule forms and source/filter/digest configs", () => {
    const options = parseAutomationOptions({
      owner_qq: 10001,
      timezone: "Asia/Shanghai",
      quiet_hours: { start: "23:00", end: "07:00" },
      jobs: [
        {
          id: "bestblogs-rss",
          schedule: "0 9 * * *",
          source: {
            kind: "bestblogs",
            category: "ai",
            type: "article",
            language: "zh",
            timeFilter: "week",
            minScore: 7,
            keyword: "agent",
            featured: true,
            qualified: false,
          },
          filter: {
            keywords: ["Agent", "agent", "LLM"],
            exclude_keywords: ["招聘"],
            categories: ["AI"],
            min_score: 6,
            judge: {
              enabled: true,
              url: "https://judge.test/v1/evaluate",
              model: "jev-test",
              api_key_env: "TEST_JEV_KEY",
              timeout_ms: 5000,
            },
          },
          digest: { max_items: 5, use_agent_summary: true, title: "AI 摘要" },
        },
        {
          id: "every-string",
          schedule: "every 30m",
          source: { kind: "rss", url: "https://example.com/rss.xml" },
        },
        {
          id: "at-string",
          schedule: "at 2026-12-31T00:00:00Z",
          source: { kind: "rss", url: "https://example.com/rss.xml" },
        },
        {
          id: "object-schedules",
          schedule: { type: "every", ms: 90000 },
          source: { kind: "bestblogs", feed_url: "https://feed.test/rss" },
        },
        {
          id: "cron-object",
          schedule: { type: "cron", expr: "15 8 * * 1-5", timezone: "UTC" },
          source: { kind: "rss", url: "https://example.com/rss.xml" },
        },
        {
          id: "at-object",
          schedule: { type: "at", at: "2026-06-01T12:00:00+08:00" },
          source: { kind: "rss", url: "https://example.com/rss.xml" },
        },
      ],
    });

    expect(options.ownerQq).toBe(10001);
    expect(options.quietHours).toEqual({ start: "23:00", end: "07:00" });
    expect(options.fetchTimeoutMs).toBe(15000);
    expect(options.maxItemsPerDigest).toBe(8);
    expect(options.digestMaxChars).toBe(1800);
    expect(options.retryBaseMs).toBe(60000);
    expect(options.retryMaxMs).toBe(1_800_000);
    expect(options.jobs).toHaveLength(6);

    const first = options.jobs[0];
    expect(first?.schedule).toEqual({ type: "cron", expr: "0 9 * * *" });
    expect(first?.source).toEqual({
      kind: "bestblogs",
      feedUrl: "https://www.bestblogs.dev/zh/feeds/rss",
      category: "ai",
      type: "article",
      language: "zh",
      timeFilter: "week",
      minScore: 7,
      keyword: "agent",
      featured: true,
      qualified: false,
    });
    expect(first?.filter).toEqual({
      keywords: ["Agent", "LLM"],
      excludeKeywords: ["招聘"],
      categories: ["AI"],
      minScore: 6,
      judge: {
        enabled: true,
        url: "https://judge.test/v1/evaluate",
        model: "jev-test",
        apiKeyEnv: "TEST_JEV_KEY",
        timeoutMs: 5000,
      },
    });
    expect(first?.digest).toEqual({
      maxItems: 5,
      useAgentSummary: true,
      title: "AI 摘要",
    });
    expect(options.jobs[1]?.schedule).toEqual({ type: "every", ms: 1_800_000 });
    expect(options.jobs[2]?.schedule).toEqual({
      type: "at",
      at: "2026-12-31T00:00:00Z",
    });
    expect(options.jobs[3]?.schedule).toEqual({ type: "every", ms: 90_000 });
    expect(options.jobs[3]?.source).toEqual({
      kind: "bestblogs",
      feedUrl: "https://feed.test/rss",
    });
    expect(options.jobs[4]?.schedule).toEqual({
      type: "cron",
      expr: "15 8 * * 1-5",
      timezone: "UTC",
    });
    expect(options.jobs[5]?.schedule).toEqual({
      type: "at",
      at: "2026-06-01T12:00:00+08:00",
    });
    expect(options.jobs[1]?.enabled).toBe(true);
    expect(options.jobs[1]?.filter).toEqual({
      keywords: [],
      excludeKeywords: [],
      categories: [],
      minScore: null,
      judge: null,
    });
  });

  it("requires a positive integer owner_qq and validates timezone, quiet hours and at offsets", () => {
    expect(() => parseAutomationOptions({})).toThrow(/owner_qq/);
    expect(() => parseAutomationOptions({ owner_qq: "10001" })).toThrow(/owner_qq/);
    expect(() => parseAutomationOptions({ owner_qq: 0 })).toThrow(/owner_qq/);
    expect(() => parseAutomationOptions({ owner_qq: 1.5 })).toThrow(/owner_qq/);
    expect(() => parseOptions([], { timezone: "Mars/Olympus" })).toThrow(/timezone/);
    expect(() => parseOptions([], { quiet_hours: { start: "25:00", end: "07:00" } })).toThrow(
      /quiet_hours/,
    );
    expect(() => parseOptions([], { quiet_hours: { start: "07:00", end: "07:00" } })).toThrow(
      /quiet_hours/,
    );
    expect(() => parseOptions([], { retry_base_ms: 2000, retry_max_ms: 1000 })).toThrow(
      /retry_max_ms/,
    );
    expect(() => parseOptions([rssSourceJob({ schedule: "at 2026-12-31T00:00:00" })])).toThrow(
      /explicit timezone offset/,
    );
    expect(() =>
      parseOptions([rssSourceJob({ schedule: { type: "at", at: "2026-06-01T12:00:00" } })]),
    ).toThrow(/explicit timezone offset/);
    expect(() =>
      parseOptions([
        rssSourceJob({
          schedule: { type: "at", at: "2026-06-01T12:00:00Z", timezone: "Asia/Shanghai" },
        }),
      ]),
    ).toThrow(/timezone/);
    expect(() =>
      parseOptions([rssSourceJob({ schedule: { type: "at", at: "2026-06-01T12:00:00+08:00" } })]),
    ).not.toThrow();
  });

  it("rejects invalid schedules, duplicate ids, malformed sources and removed API fields", () => {
    expect(() => parseOptions([rssSourceJob({ id: "Bad ID" })])).toThrow(/jobs\[0\]\.id/);
    expect(() =>
      parseOptions([rssSourceJob({ id: "same" }), rssSourceJob({ id: "same" })]),
    ).toThrow(/duplicate job id 'same'/);
    expect(() => parseOptions([rssSourceJob({ schedule: "not a cron" })])).toThrow(
      /jobs\[0\]\.schedule.*cron/,
    );
    expect(() => parseOptions([rssSourceJob({ schedule: "every 0m" })])).toThrow(
      /jobs\[0\]\.schedule/,
    );
    expect(() => parseOptions([rssSourceJob({ schedule: "every soon" })])).toThrow(
      /jobs\[0\]\.schedule/,
    );
    expect(() => parseOptions([rssSourceJob({ schedule: "at not-a-date" })])).toThrow(
      /jobs\[0\]\.schedule/,
    );
    expect(() => parseOptions([rssSourceJob({ schedule: "at 2026-01-01T00:00:00" })])).toThrow(
      /explicit timezone offset/,
    );
    expect(() =>
      parseOptions([rssSourceJob({ schedule: { type: "cron", expr: "bad cron" } })]),
    ).toThrow(/jobs\[0\]\.schedule/);
    expect(() =>
      parseOptions([rssSourceJob({ schedule: { type: "cron", expr: "* * * * *", extra: 1 } })]),
    ).toThrow(/jobs\[0\]\.schedule\.extra/);
    expect(() => parseOptions([rssSourceJob({ schedule: { type: "every", ms: -1 } })])).toThrow(
      /jobs\[0\]\.schedule/,
    );
    expect(() =>
      parseOptions([rssSourceJob({ schedule: { type: "every", ms: 1000, extra: 1 } })]),
    ).toThrow(/jobs\[0\]\.schedule\.extra/);
    expect(() => parseOptions([rssSourceJob({ schedule: { type: "magic" } })])).toThrow(
      /jobs\[0\]\.schedule/,
    );
    expect(() =>
      parseOptions([rssSourceJob({ source: { kind: "rss", url: "file:///tmp/feed" } })]),
    ).toThrow(/jobs\[0\]\.source/);
    expect(() =>
      parseOptions([
        rssSourceJob({ source: { kind: "rss", url: "https://example.com/feed.xml", extra: 1 } }),
      ]),
    ).toThrow(/jobs\[0\]\.source\.extra/);
    const removedBestBlogsFields: Array<[string, unknown]> = [
      ["mode", "api"],
      ["mode", "rss"],
      ["api_url", "https://api.bestblogs.dev/openapi/v2"],
      ["api_key_env", "BESTBLOGS_API_KEY"],
      ["time_filter", "week"],
      ["min_score", 8],
      ["feedUrl", "https://www.bestblogs.dev/zh/feeds/rss"],
    ];
    for (const [field, value] of removedBestBlogsFields) {
      expect(() =>
        parseOptions([
          rssSourceJob({
            source: { kind: "bestblogs", [field]: value },
          }),
        ]),
      ).toThrow(new RegExp(`jobs\\[0\\]\\.source\\.${field}`));
    }
    expect(() =>
      parseOptions([
        rssSourceJob({
          source: { kind: "bestblogs", featured: "yes" },
        }),
      ]),
    ).toThrow(/jobs\[0\]\.source/);
    expect(() =>
      parseOptions([
        rssSourceJob({
          source: { kind: "bestblogs", feed_url: "ftp://example.com/feeds/rss" },
        }),
      ]),
    ).toThrow(/jobs\[0\]\.source\.feed_url/);
    expect(() =>
      parseOptions([
        rssSourceJob({
          filter: { judge: { id: 1, timeout_ms: 999999 } },
        }),
      ]),
    ).toThrow(/timeout_ms/);
    expect(() => parseOptions([rssSourceJob({ digest: { use_agent_summary: "yes" } })])).toThrow(
      /use_agent_summary/,
    );
  });

  it("validates owner_qq membership during plugin setup", async () => {
    const dataDir = tempDir();
    await expect(
      createPluginHarness(automationPlugin, {
        options: { owner_qq: 10001, jobs: [] },
        ownerQqs: [20002],
        dataDir,
      }),
    ).rejects.toThrow(/owner_qq/);
    const harness = await createPluginHarness(automationPlugin, {
      options: { owner_qq: 10001, jobs: [] },
      ownerQqs: [10001, 20002],
      dataDir: tempDir(),
    });
    disposers.push(() => harness.dispose());
  });
});

describe("normalize", () => {
  it("canonicalizes URLs and hashes them stably", () => {
    const a = canonicalUrlHash(
      "HTTPS://Example.COM:443/post/?utm_source=x&utm_medium=y&ref=hn&spm=1&b=2&a=1#frag",
    );
    const b = canonicalUrlHash("https://example.com/post?a=1&b=2");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalUrl("https://Example.com/post///?utm_campaign=z#x")).toBe(
      "https://example.com/post",
    );
    expect(canonicalUrl("https://example.com/")).toBe("https://example.com/");
    expect(canonicalUrlHash("https://example.com/a?id=1")).not.toBe(
      canonicalUrlHash("https://example.com/a?id=2"),
    );
    expect(() => canonicalUrlHash("not a url")).toThrow(/invalid URL/);
    expect(dedupeKey({ sourceId: "job", externalId: "abc" })).toBe("job:abc");

    const items = [
      makeSourceItem({ externalId: "1", url: "https://example.com/a?utm_source=x" }),
      makeSourceItem({ externalId: "2", url: "https://EXAMPLE.com/a/" }),
      makeSourceItem({ externalId: "1", url: "https://example.com/other" }),
      makeSourceItem({ externalId: "3", url: "https://example.com/b" }),
    ];
    expect(dedupeSourceItems(items).map((item) => item.externalId)).toEqual(["1", "3"]);
  });
});

describe("sources", () => {
  it("parses RSS 2.0 with namespaces, CDATA, categories and author", () => {
    const xml = rssXml([
      {
        title: "Hello <b>World</b>",
        link: "https://example.com/a?utm_source=feed",
        guid: "guid-1",
        pubDate: "Fri, 02 Jan 2026 03:04:05 GMT",
        description: "Summary &amp; more",
        content: "<p>Full content here</p>",
        categories: ["AI", "Tech", "ai"],
      },
    ]).replace("</item>", "<dc:creator>Alice</dc:creator><score>8.5</score></item>");
    const items = parseFeedXml(xml, { sourceId: "src" });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sourceId: "src",
      externalId: "guid-1",
      title: "Hello World",
      url: "https://example.com/a?utm_source=feed",
      publishedAt: "2026-01-02T03:04:05.000Z",
      summary: "Summary & more",
      content: "Full content here",
      tags: ["AI", "Tech"],
      author: "Alice",
      score: 8.5,
    });
  });

  it("parses Atom entries with link href, published/updated, content, author and categories", () => {
    const atom = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom Feed</title>
        <entry>
          <title type="html">Atom Entry</title>
          <id>urn:entry:1</id>
          <link rel="self" href="https://example.com/self" />
          <link rel="alternate" href="https://example.com/atom-entry" />
          <published>2026-01-02T03:04:05Z</published>
          <updated>2026-01-03T00:00:00Z</updated>
          <summary type="html">&lt;p&gt;Short summary&lt;/p&gt;</summary>
          <content type="html">&lt;p&gt;Full body&lt;/p&gt;</content>
          <author><name>Bob</name></author>
          <category term="AI" />
          <category term="Research" />
        </entry>
      </feed>`;
    const items = parseFeedXml(atom, { sourceId: "atom" });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sourceId: "atom",
      externalId: "urn:entry:1",
      title: "Atom Entry",
      url: "https://example.com/atom-entry",
      publishedAt: "2026-01-02T03:04:05.000Z",
      summary: "Short summary",
      content: "Full body",
      author: "Bob",
      tags: ["AI", "Research"],
    });
  });

  it("resolves relative links and parses RDF and JSON Feed via feedsmith", () => {
    const relativeRss = rssXml([{ title: "Relative", link: "/posts/relative", guid: "rel-1" }]);
    const rssItems = parseFeedXml(relativeRss, {
      sourceId: "rel",
      baseUrl: "https://example.com/feed.xml",
    });
    expect(rssItems[0]).toMatchObject({
      externalId: "rel-1",
      url: "https://example.com/posts/relative",
    });
    expect(parseFeed(relativeRss, { sourceId: "rel" })).toEqual(
      parseFeedXml(relativeRss, { sourceId: "rel" }),
    );

    const rdf = `<?xml version="1.0" encoding="UTF-8"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel rdf:about="https://example.com/">
          <title>RDF Feed</title>
          <link>https://example.com/</link>
          <description>RDF Desc</description>
          <items><rdf:Seq><rdf:li rdf:resource="https://example.com/rdf-1"/></rdf:Seq></items>
        </channel>
        <item rdf:about="https://example.com/rdf-1">
          <title>RDF Item</title>
          <link>/rdf/1</link>
          <description><![CDATA[<p>RDF summary</p>]]></description>
          <content:encoded><![CDATA[<p>RDF body</p>]]></content:encoded>
          <dc:creator>Carol</dc:creator>
          <dc:date>2026-01-02T03:04:05Z</dc:date>
          <dc:subject>AI</dc:subject>
          <score>7.5</score>
        </item>
      </rdf:RDF>`;
    const rdfItems = parseFeedXml(rdf, {
      sourceId: "rdf",
      baseUrl: "https://example.com/feeds/rdf.xml",
    });
    expect(rdfItems).toHaveLength(1);
    expect(rdfItems[0]).toMatchObject({
      sourceId: "rdf",
      externalId: "https://example.com/rdf-1",
      title: "RDF Item",
      url: "https://example.com/rdf/1",
      publishedAt: "2026-01-02T03:04:05.000Z",
      summary: "RDF summary",
      content: "RDF body",
      author: "Carol",
      tags: ["AI"],
      score: 7.5,
    });

    const jsonFeed = JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      title: "JSON Feed",
      home_page_url: "https://example.com/",
      items: [
        {
          id: "json-1",
          url: "/json/1",
          title: "JSON Item",
          content_html: "<p>JSON body</p>",
          summary: "JSON summary",
          date_published: "2026-01-02T03:04:05Z",
          tags: ["AI", "ai", "Tech"],
          authors: [{ name: "Dave" }],
        },
      ],
    });
    const jsonItems = parseFeedXml(jsonFeed, {
      sourceId: "json",
      baseUrl: "https://example.com/feeds/feed.json",
    });
    expect(jsonItems).toHaveLength(1);
    expect(jsonItems[0]).toMatchObject({
      sourceId: "json",
      externalId: "json-1",
      title: "JSON Item",
      url: "https://example.com/json/1",
      publishedAt: "2026-01-02T03:04:05.000Z",
      summary: "JSON summary",
      content: "JSON body",
      tags: ["AI", "Tech"],
      author: "Dave",
    });
  });

  it("reports malformed or unrecognized feeds as parse errors", () => {
    expect(() => parseFeedXml("", { sourceId: "src" })).toThrow(/empty document/);
    expect(() => parseFeedXml("<not-a-feed/>", { sourceId: "src" })).toThrow(
      /feed XML parse failed/,
    );
  });

  it("fetches feeds with conditional headers, supports 304 and reports HTTP errors", async () => {
    const { fn, calls } = fakeFetch(async () => {
      return xmlResponse(rssXml([{ title: "One", link: "https://example.com/1" }]), 200, {
        etag: '"v1"',
        "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT",
      });
    });
    const first = await fetchRssFeed({
      sourceId: "src",
      url: "https://example.com/feed.xml",
      fetch: fn,
    });
    expect(first.notModified).toBe(false);
    expect(first.items).toHaveLength(1);
    expect(first.etag).toBe('"v1"');
    expect(first.lastModified).toBe("Thu, 01 Jan 2026 00:00:00 GMT");
    expect(calls[0]?.init.headers).toMatchObject({
      Accept: expect.stringContaining("application/rss+xml"),
    });

    const cached = fakeFetch(async (_url, init) => {
      const headers = init.headers as Record<string, string>;
      if (headers["If-None-Match"] === '"v1"') {
        return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      }
      return xmlResponse("<rss><channel></channel></rss>");
    });
    const notModified = await fetchRssFeed({
      sourceId: "src",
      url: "https://example.com/feed.xml",
      etag: '"v1"',
      lastModified: "Thu, 01 Jan 2026 00:00:00 GMT",
      fetch: cached.fn,
    });
    expect(notModified.notModified).toBe(true);
    expect(notModified.items).toEqual([]);
    expect(notModified.etag).toBe('"v1"');
    expect(notModified.lastModified).toBe("Thu, 01 Jan 2026 00:00:00 GMT");
    expect(cached.calls[0]?.init.headers).toMatchObject({
      "If-None-Match": '"v1"',
      "If-Modified-Since": "Thu, 01 Jan 2026 00:00:00 GMT",
    });

    const failing = fakeFetch(async () => new Response("nope", { status: 503 }));
    await expect(
      fetchRssFeed({
        sourceId: "src",
        url: "https://example.com/feed.xml",
        fetch: failing.fn,
      }),
    ).rejects.toMatchObject({
      name: "FeedFetchError",
      status: 503,
      url: "https://example.com/feed.xml",
      message: expect.stringContaining("503"),
    });
  });

  it("aborts feed fetch on timeout and external AbortSignal", async () => {
    const hanging = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          if (init.signal?.aborted) {
            reject(new Error("already aborted"));
            return;
          }
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    await expect(
      fetchRssFeed({
        sourceId: "src",
        url: "https://example.com/feed.xml",
        fetch: hanging.fn,
        timeoutMs: 15,
      }),
    ).rejects.toMatchObject({
      name: "FeedFetchError",
      message: expect.stringContaining("timed out after 15ms"),
    });

    const controller = new AbortController();
    const aborted = fetchRssFeed({
      sourceId: "src",
      url: "https://example.com/feed.xml",
      fetch: hanging.fn,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({
      name: "FeedFetchError",
      message: expect.stringContaining("aborted"),
    });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      fetchRssFeed({
        sourceId: "src",
        url: "https://example.com/feed.xml",
        fetch: hanging.fn,
        timeoutMs: 10_000,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/aborted/);
  });

  it("builds BestBlogs RSS URLs with only valid parameters", () => {
    expect(buildBestBlogsFeedUrl({})).toBe("https://www.bestblogs.dev/zh/feeds/rss");
    expect(
      buildBestBlogsFeedUrl({
        category: "AI",
        type: "article",
        language: "zh",
        timeFilter: "week",
        minScore: 7,
        keyword: "agent",
        featured: true,
        qualified: true,
      }),
    ).toBe(
      "https://www.bestblogs.dev/zh/feeds/rss?category=AI&type=article&language=zh&timeFilter=week&minScore=7&keyword=agent&featured=y&qualified=y",
    );
    expect(
      buildBestBlogsFeedUrl({
        feed_url: "https://custom.test/rss",
        category: "  ",
        minScore: 8,
        featured: false,
        qualified: false,
      }),
    ).toBe("https://custom.test/rss?minScore=8");
  });

  it("fetches BestBlogs through the shared RSS client with normalized parameters", async () => {
    const rssFetch = fakeFetch(async () =>
      xmlResponse(
        rssXml([
          {
            title: "BestBlogs RSS Article",
            link: "https://bestblogs.test/article",
            guid: "bb-1",
            categories: ["AI"],
          },
        ]),
        200,
        { etag: '"bb-v1"', "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT" },
      ),
    );
    const result = await fetchBestBlogs({
      sourceId: "bestblogs",
      config: {
        kind: "bestblogs",
        feedUrl: "https://www.bestblogs.dev/zh/feeds/rss",
        category: "AI",
        timeFilter: "week",
        minScore: 7,
        featured: true,
      },
      etag: '"bb-v0"',
      lastModified: "Wed, 31 Dec 2025 00:00:00 GMT",
      fetch: rssFetch.fn,
    });
    expect(rssFetch.calls[0]?.url).toBe(
      "https://www.bestblogs.dev/zh/feeds/rss?category=AI&timeFilter=week&minScore=7&featured=y",
    );
    expect(rssFetch.calls[0]?.init.headers).toMatchObject({
      "If-None-Match": '"bb-v0"',
      "If-Modified-Since": "Wed, 31 Dec 2025 00:00:00 GMT",
    });
    expect(result).toMatchObject({
      etag: '"bb-v1"',
      lastModified: "Thu, 01 Jan 2026 00:00:00 GMT",
      notModified: false,
    });
    expect(result.items[0]).toMatchObject({
      sourceId: "bestblogs",
      externalId: "bb-1",
      title: "BestBlogs RSS Article",
      url: "https://bestblogs.test/article",
      tags: ["AI"],
    });

    const notModifiedFetch = fakeFetch(
      async () => new Response(null, { status: 304, headers: { etag: '"bb-v1"' } }),
    );
    const notModified = await fetchBestBlogs({
      sourceId: "bestblogs",
      config: { kind: "bestblogs", feedUrl: "https://www.bestblogs.dev/zh/feeds/rss" },
      etag: '"bb-v1"',
      fetch: notModifiedFetch.fn,
    });
    expect(notModified).toMatchObject({ notModified: true, items: [], etag: '"bb-v1"' });
  });
});

describe("filter", () => {
  const baseFilter = {
    keywords: [],
    excludeKeywords: [],
    categories: [],
    minScore: null,
    judge: null,
  };

  it("filters by keywords, exclude keywords, categories and minimum score", async () => {
    const items = [
      makeSourceItem({
        externalId: "1",
        title: "Agent Tooling",
        tags: ["AI"],
        score: 8,
      }),
      makeSourceItem({
        externalId: "2",
        title: "Cooking",
        summary: "LLM recipes",
        tags: ["Food"],
        score: 9,
      }),
      makeSourceItem({
        externalId: "3",
        title: "AI 招聘广告",
        tags: ["AI"],
        score: 10,
      }),
      makeSourceItem({
        externalId: "4",
        title: "Low score AI",
        tags: ["AI"],
        score: 3,
      }),
      makeSourceItem({
        externalId: "5",
        title: "No score AI",
        tags: ["AI"],
      }),
    ];
    const filtered = await applyFilter(items, {
      ...baseFilter,
      keywords: ["agent", "llm"],
      excludeKeywords: ["招聘"],
      categories: ["ai"],
      minScore: 5,
    });
    expect(filtered.map((item) => item.externalId)).toEqual(["1"]);

    const byTag = await applyFilter(items, { ...baseFilter, keywords: ["AI"] });
    expect(byTag.map((item) => item.externalId)).toEqual(["1", "3", "4", "5"]);
  });

  it("prefers deterministic filtering then calls an injected judge and excludes false results", async () => {
    const inputs: JudgeBooleanInput[] = [];
    const judge = makeJudge((input) => {
      inputs.push(input);
      return input.state.includes("Keep Me");
    });
    const items = [
      makeSourceItem({ externalId: "a", title: "Keep Me", summary: "good" }),
      makeSourceItem({ externalId: "b", title: "Drop Me", summary: "good" }),
      makeSourceItem({ externalId: "c", title: "Excluded Keyword" }),
    ];
    const filtered = await applyFilter(
      items,
      {
        ...baseFilter,
        excludeKeywords: ["excluded"],
        keywords: ["good"],
        judge: {
          enabled: true,
          url: "https://judge.test/v1/systemone",
          model: "jev-test",
          apiKeyEnv: "JUDGE_TEST_KEY",
          timeoutMs: 1000,
        },
      },
      { judge, env: { JUDGE_TEST_KEY: "secret" } },
    );
    expect(filtered.map((item) => item.externalId)).toEqual(["a"]);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]?.state).toContain("Title: Keep Me");
    expect(inputs[0]?.instructions).toMatch(/relevant/i);
    expect(inputs[0]?.instructions).toContain("good");
    expect(inputs[0]?.criteria).toBeDefined();
  });

  it("throws configuration errors for missing judge keys and propagates judge failures", async () => {
    const judgeConfig = {
      enabled: true,
      url: "https://judge.test/v1/systemone",
      model: "jev-test",
      apiKeyEnv: "JUDGE_MISSING_KEY",
      timeoutMs: 1000,
    };
    const items = [makeSourceItem()];
    await expect(
      applyFilter(items, { ...baseFilter, judge: judgeConfig }, { env: {} }),
    ).rejects.toBeInstanceOf(JudgeConfigurationError);

    const disabled = await applyFilter(
      items,
      { ...baseFilter, judge: { ...judgeConfig, enabled: false } },
      { env: {} },
    );
    expect(disabled).toHaveLength(1);

    const brokenJudge: BooleanJudge = {
      async boolean() {
        throw Object.assign(new Error("judge down"), { name: "JudgeError", code: "network" });
      },
    };
    await expect(
      applyFilter(
        items,
        { ...baseFilter, judge: judgeConfig },
        {
          judge: brokenJudge,
          env: { JUDGE_MISSING_KEY: "key" },
        },
      ),
    ).rejects.toMatchObject({ name: "JudgeError", code: "network" });
  });

  it("adapts JudgeClient.evaluate to a boolean relevance question", async () => {
    const requests: unknown[] = [];
    const adapter = new JudgeBooleanAdapter({
      async evaluate(request) {
        requests.push(request);
        return {
          answers: {
            relevant: { type: "boolean", value: true, probability: 0.91 },
          },
          usage: null,
          cached: false,
          latencyMs: 1,
        };
      },
    });
    const result = await adapter.boolean({
      state: "Title: X",
      instructions: "Relevant?",
    });
    expect(result).toEqual({ value: true, probability: 0.91 });
    expect(requests[0]).toMatchObject({
      state: "Title: X",
      questions: {
        relevant: { type: "boolean", instructions: "Relevant?" },
      },
    });
    const judge = createBooleanJudge({
      url: "https://judge.test/v1/systemone",
      apiKey: "key",
      model: "jev-test",
      timeoutMs: 1000,
    });
    expect(typeof judge.boolean).toBe("function");
  });
});

describe("store", () => {
  it("persists job state and seen items in SQLite transactions", () => {
    const dir = tempDir();
    const dbPath = join(dir, "automation.db");
    const store = new AutomationStore(dbPath);
    store.upsertJob("job", 1000, 5000);
    store.updateJob(
      "job",
      {
        nextRunAt: 6000,
        lastRunAt: 1000,
        lastStatus: "success",
        lastError: null,
        failureCount: 0,
        etag: '"e1"',
        lastModified: "yesterday",
        initialized: true,
      },
      1500,
    );
    store.markMany(
      "job",
      [
        { externalId: "a", urlHash: "hash-a" },
        { externalId: "b", urlHash: null },
      ],
      2000,
    );
    expect(store.hasSeen("job", "a")).toBe(true);
    expect(store.hasSeenUrlHash("job", "hash-a")).toBe(true);
    expect(store.hasSeen("job", "missing")).toBe(false);

    const unseen = store.filterUnseen("job", [
      { externalId: "a", urlHash: "hash-a" },
      { externalId: "c", urlHash: "hash-a" },
      { externalId: "d", urlHash: "hash-d" },
      { externalId: "d", urlHash: "hash-d2" },
      { externalId: "e", urlHash: "hash-e" },
    ]);
    expect(unseen.map((item) => item.externalId)).toEqual(["d", "e"]);

    store.transaction(() => {
      store.markSeen("job", "tx", "hash-tx", 3000);
    });
    expect(store.hasSeen("job", "tx")).toBe(true);
    store.close();

    const reopened = new AutomationStore(dbPath);
    expect(reopened.loadJob("job")).toEqual({
      jobId: "job",
      nextRunAt: 6000,
      lastRunAt: 1000,
      lastStatus: "success",
      lastError: null,
      failureCount: 0,
      etag: '"e1"',
      lastModified: "yesterday",
      initialized: true,
      updatedAt: 1500,
    });
    expect((reopened as unknown as { getJob?: unknown }).getJob).toBeUndefined();
    expect(reopened.hasSeen("job", "tx")).toBe(true);
    expect(reopened.hasSeenUrlHash("job", "hash-tx")).toBe(true);
    reopened.close();
    reopened.close();
  });

  it("reads and writes states from legacy databases that still have cursor_json", () => {
    const dir = tempDir();
    const dbPath = join(dir, "legacy.db");
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE jobs (
        job_id TEXT PRIMARY KEY,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0,
        etag TEXT,
        last_modified TEXT,
        initialized INTEGER NOT NULL DEFAULT 0,
        cursor_json TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO jobs (
        job_id, next_run_at, last_run_at, last_status, last_error,
        failure_count, etag, last_modified, initialized, cursor_json, updated_at
      ) VALUES ('legacy', 5000, 1000, 'success', NULL, 0, '"e1"', 'yesterday', 1, '{"old":true}', 1500);
    `);
    legacy.close();

    const store = new AutomationStore(dbPath);
    expect(store.loadJob("legacy")).toEqual({
      jobId: "legacy",
      nextRunAt: 5000,
      lastRunAt: 1000,
      lastStatus: "success",
      lastError: null,
      failureCount: 0,
      etag: '"e1"',
      lastModified: "yesterday",
      initialized: true,
      updatedAt: 1500,
    });
    store.updateJob("legacy", { nextRunAt: 9000, etag: '"e2"' }, 2500);
    expect(store.loadJob("legacy")).toMatchObject({
      nextRunAt: 9000,
      etag: '"e2"',
      updatedAt: 2500,
    });
    store.close();
  });
});

describe("digest and quiet hours", () => {
  it("builds a deduplicated template digest with title/items and truncates to max chars", async () => {
    const items = [
      makeSourceItem({
        externalId: "1",
        title: "First Story",
        url: "https://example.com/1?utm_source=a",
        score: 9.5,
        summary: "<p>First <b>summary</b></p>",
      }),
      makeSourceItem({
        externalId: "2",
        title: "Duplicate URL",
        url: "https://EXAMPLE.com/1/",
        summary: "same url",
      }),
      makeSourceItem({
        externalId: "3",
        title: "Second Story",
        url: "https://example.com/2",
        content: "Content summary",
      }),
    ];
    const digest = await buildDigest({
      items,
      title: "每日摘要",
      maxItems: 8,
      maxChars: 1800,
    });
    expect(digest).toContain("每日摘要");
    expect(digest).toContain("1. First Story");
    expect(digest).toContain("来源：job · 分数：9.5");
    expect(digest).toContain("https://example.com/1?utm_source=a");
    expect(digest).toContain("First summary");
    expect(digest).toContain("2. Second Story");
    expect(digest).toContain("Content summary");
    expect(digest).not.toContain("Duplicate URL");

    const limited = await buildDigest(items, { title: "Two", maxItems: 1, maxChars: 1800 });
    expect(limited).toContain("First Story");
    expect(limited).not.toContain("Second Story");

    const truncated = await buildDigest({
      items,
      title: "T",
      maxChars: 80,
    });
    expect(truncated.length).toBeLessThanOrEqual(80);
    expect(truncated.endsWith("…")).toBe(true);
  });

  it("uses injected complete() for agent summaries and propagates failures", async () => {
    const calls: Array<{ prompt: string; options: { timeoutMs: number; signal?: AbortSignal } }> =
      [];
    const items = [makeSourceItem({ title: "Agent Story", url: "https://example.com/agent" })];
    const summary = await buildDigest({
      items,
      title: "AI 摘要",
      maxChars: 500,
      useAgentSummary: true,
      agentTimeoutMs: 1234,
      complete: async (prompt, options) => {
        calls.push({ prompt, options });
        return { text: "这是模型生成的摘要" };
      },
    });
    expect(summary).toBe("这是模型生成的摘要");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("Agent Story");
    expect(calls[0]?.prompt).toContain("https://example.com/agent");
    expect(calls[0]?.options.timeoutMs).toBe(1234);

    await expect(
      buildDigest({
        items,
        useAgentSummary: true,
        complete: async () => {
          throw new Error("agent exploded");
        },
      }),
    ).rejects.toThrow(/agent exploded/);
    await expect(buildDigest({ items, useAgentSummary: true })).rejects.toThrow(/complete/);
  });

  it("handles quiet hours across midnight and in a specific timezone", () => {
    const quiet = { start: "23:00", end: "07:00" };
    expect(isQuietHours(Date.parse("2026-01-02T12:00:00Z"), quiet, "UTC")).toBe(false);
    expect(isQuietHours(Date.parse("2026-01-02T23:00:00Z"), quiet, "UTC")).toBe(true);
    expect(isQuietHours(Date.parse("2026-01-02T03:00:00Z"), quiet, "UTC")).toBe(true);
    expect(isQuietHours(Date.parse("2026-01-02T07:00:00Z"), quiet, "UTC")).toBe(false);
    expect(isQuietHours(Date.parse("2026-01-02T07:01:00Z"), quiet, "UTC")).toBe(false);
    // 16:00Z is 00:00 in Asia/Shanghai.
    expect(isQuietHours(Date.parse("2026-01-02T16:00:00Z"), quiet, "Asia/Shanghai")).toBe(true);
    expect(isQuietHours(Date.parse("2026-01-02T23:00:00Z"), quiet, "Asia/Shanghai")).toBe(false);
    expect(isQuietHours(Date.parse("2026-01-02T00:00:00Z"), null, "UTC")).toBe(false);
    expect(
      isQuietHours(Date.parse("2026-01-02T09:00:00Z"), { start: "09:00", end: "17:00" }, "UTC"),
    ).toBe(true);
  });
});

describe("scheduler", () => {
  it("computes nextRunAt for cron/every/at and backs off exponentially with a cap", () => {
    expect(nextRunAt({ type: "every", ms: 60_000 }, BASE_TIME)).toBe(BASE_TIME + 60_000);
    expect(nextRunAt({ type: "cron", expr: "0 9 * * *" }, BASE_TIME, "UTC")).toBe(
      Date.parse("2026-01-02T09:00:00Z"),
    );
    expect(
      nextRunAt({ type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" }, BASE_TIME, "UTC"),
    ).toBe(Date.parse("2026-01-02T01:00:00Z"));
    expect(nextRunAt({ type: "at", at: "2026-01-03T00:00:00Z" }, BASE_TIME)).toBe(
      Date.parse("2026-01-03T00:00:00Z"),
    );
    expect(nextRunAt({ type: "at", at: "2026-01-03T00:00:00+08:00" }, BASE_TIME)).toBe(
      Date.parse("2026-01-02T16:00:00Z"),
    );
    expect(nextRunAt({ type: "at", at: "2026-01-01T00:00:00Z" }, BASE_TIME)).toBe(BASE_TIME);
    expect(() => nextRunAt({ type: "at", at: "2026-01-03T00:00:00" }, BASE_TIME)).toThrow(
      /explicit timezone offset/,
    );
    expect(retryDelayMs(1, 60_000, 1_800_000)).toBe(60_000);
    expect(retryDelayMs(2, 60_000, 1_800_000)).toBe(120_000);
    expect(retryDelayMs(10, 60_000, 1_800_000)).toBe(1_800_000);
  });

  it("clamps long timer delays to Node's 32-bit limit and re-arms without hot-looping", async () => {
    const intervalMs = 30 * 86_400_000;
    const options = parseOptions([
      rssSourceJob({ id: "monthly", schedule: { type: "every", ms: intervalMs } }),
    ]);
    const store = new AutomationStore();
    const { delivery } = fakeDelivery();
    const clock = makeClock(BASE_TIME);
    const fakeTimer = makeFakeTimer();
    const { fn, calls } = fakeFetch(async () => {
      throw new Error("must not fetch before due");
    });
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });

    scheduler.start();
    expect(fakeTimer.calls).toHaveLength(1);
    expect(fakeTimer.calls[0]?.delayMs).toBe(MAX_TIMER_DELAY_MS);
    expect(intervalMs).toBeGreaterThan(MAX_TIMER_DELAY_MS);

    // Fire the clamped timer before the job is due: it must re-arm with the
    // remaining delay instead of scheduling a 1ms timer loop.
    clock.advance(MAX_TIMER_DELAY_MS);
    fakeTimer.calls[0]?.callback();
    await Promise.resolve();
    expect(calls).toHaveLength(0);
    expect(fakeTimer.calls).toHaveLength(2);
    expect(fakeTimer.calls[1]?.delayMs).toBe(intervalMs - MAX_TIMER_DELAY_MS);
    expect(fakeTimer.calls[1]?.delayMs).toBeGreaterThan(1);
  });

  it("reports source status without removed BestBlogs API fields", () => {
    const options = parseOptions([
      rssSourceJob({ id: "rss" }),
      rssSourceJob({
        id: "bestblogs",
        source: { kind: "bestblogs", feed_url: "https://feed.test/rss", category: "AI" },
      }),
    ]);
    const store = new AutomationStore();
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery: fakeDelivery().delivery,
      now: makeClock().now,
      timer: makeFakeTimer().timer,
    });
    disposers.push(() => store.close());
    const status = scheduler.status();
    expect(status[0]).toMatchObject({
      id: "rss",
      sourceKind: "rss",
      sourceUrl: "https://example.com/feed.xml",
    });
    expect(status[0]).not.toHaveProperty("sourceMode");
    expect(status[0]).not.toHaveProperty("apiKeyEnv");
    expect(status[1]).toMatchObject({
      id: "bestblogs",
      sourceKind: "bestblogs",
      sourceUrl: "https://feed.test/rss",
    });
    expect(status[1]).not.toHaveProperty("sourceMode");
    expect(status[1]).not.toHaveProperty("apiKeyEnv");
  });

  it("upserts jobs on start, schedules the nearest timer and handles expired at jobs once", async () => {
    const options = parseOptions([
      rssSourceJob({ id: "every", schedule: "every 30m" }),
      rssSourceJob({ id: "cron", schedule: "0 9 * * *" }),
      rssSourceJob({ id: "at-future", schedule: "at 2026-01-03T00:00:00Z" }),
      rssSourceJob({ id: "at-past", schedule: "at 2026-01-01T00:00:00Z" }),
    ]);
    const store = new AutomationStore();
    const { delivery, sent } = fakeDelivery();
    const clock = makeClock(BASE_TIME);
    const fakeTimer = makeFakeTimer();
    const { fn, calls } = fakeFetch(async () =>
      xmlResponse(rssXml([{ title: "Seed", link: "https://example.com/seed" }])),
    );
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });

    scheduler.start();
    expect(store.loadJob("every")?.nextRunAt).toBe(BASE_TIME + 1_800_000);
    expect(store.loadJob("cron")?.nextRunAt).toBe(Date.parse("2026-01-02T09:00:00Z"));
    expect(store.loadJob("at-future")?.nextRunAt).toBe(Date.parse("2026-01-03T00:00:00Z"));
    expect(store.loadJob("at-past")?.nextRunAt).toBe(BASE_TIME);
    expect(fakeTimer.calls.at(-1)?.delayMs).toBe(0);
    expect(sent).toEqual([]);

    const results = await scheduler.tick();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ jobId: "at-past", status: "initialized" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://example.com/feed.xml");
    expect(sent).toEqual([]);
    expect(store.loadJob("at-past")?.nextRunAt).toBeNull();
    expect(store.hasSeen("at-past", "https://example.com/seed")).toBe(true);

    // One-shot `at` is not re-run after success.
    clock.set(BASE_TIME + 60_000);
    const again = await scheduler.tick();
    expect(again).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("seeds baseline on first pull without pushing, then delivers only new items and handles 304", async () => {
    const options = parseOptions([rssSourceJob()], { digest_max_chars: 1200 });
    const store = new AutomationStore();
    const { delivery, sent } = fakeDelivery();
    const clock = makeClock();
    const fakeTimer = makeFakeTimer();
    const { fn, calls } = fakeFetch(async (_url, _init, index) => {
      if (index === 1) {
        return xmlResponse(
          rssXml([
            { title: "Old Story", link: "https://example.com/old", guid: "old-1" },
            { title: "Old Two", link: "https://example.com/old-2", guid: "old-2" },
          ]),
          200,
          { etag: '"v1"', "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT" },
        );
      }
      if (index === 2) {
        return xmlResponse(
          rssXml([
            { title: "Old Story", link: "https://example.com/old", guid: "old-1" },
            {
              title: "New Story",
              link: "https://example.com/new?utm_source=feed",
              guid: "new-3",
              description: "Fresh content",
            },
            {
              title: "Same URL New Id",
              link: "https://EXAMPLE.com/old/",
              guid: "dup-url",
            },
          ]),
          200,
          { etag: '"v2"' },
        );
      }
      return new Response(null, { status: 304, headers: { etag: '"v2"' } });
    });
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });

    scheduler.start();
    clock.advance(3_600_000);
    const first = await scheduler.tick();
    expect(first[0]).toMatchObject({ status: "initialized", items: 2, delivered: 0 });
    expect(sent).toEqual([]);
    expect(store.hasSeen("feed", "old-1")).toBe(true);
    expect(store.hasSeen("feed", "old-2")).toBe(true);
    const afterFirst = store.loadJob("feed");
    expect(afterFirst).toMatchObject({
      initialized: true,
      etag: '"v1"',
      lastModified: "Thu, 01 Jan 2026 00:00:00 GMT",
      lastStatus: "success",
      failureCount: 0,
      nextRunAt: clock.now() + 3_600_000,
    });
    expect(afterFirst).not.toHaveProperty("cursorJson");

    clock.advance(3_600_000);
    const second = await scheduler.tick();
    expect(calls[1]?.init.headers).toMatchObject({
      "If-None-Match": '"v1"',
      "If-Modified-Since": "Thu, 01 Jan 2026 00:00:00 GMT",
    });
    expect(second[0]).toMatchObject({ status: "sent", delivered: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("New Story");
    expect(sent[0]).toContain("https://example.com/new?utm_source=feed");
    expect(sent[0]).toContain("Fresh content");
    expect(sent[0]).not.toContain("Old Story");
    expect(sent[0]).not.toContain("Same URL New Id");
    expect(store.hasSeen("feed", "new-3")).toBe(true);
    expect(store.hasSeen("feed", "dup-url")).toBe(false);
    expect(store.loadJob("feed")?.etag).toBe('"v2"');

    clock.advance(3_600_000);
    const third = await scheduler.tick();
    expect(calls[2]?.init.headers).toMatchObject({ "If-None-Match": '"v2"' });
    expect(third[0]).toMatchObject({ status: "not_modified" });
    expect(sent).toHaveLength(1);
    expect(store.loadJob("feed")).toMatchObject({
      etag: '"v2"',
      lastStatus: "success",
      failureCount: 0,
    });
  });

  it("does not push items rejected by filters or judge and records judge failures as job errors", async () => {
    const judgeConfig = {
      enabled: true,
      url: "https://judge.test/v1/systemone",
      model: "jev-test",
      api_key_env: "AUTO_JUDGE_KEY",
      timeout_ms: 1000,
    };
    const options = parseOptions([
      rssSourceJob({
        filter: { exclude_keywords: ["ad"], min_score: 5, judge: judgeConfig },
      }),
    ]);
    const store = new AutomationStore();
    const { delivery, sent } = fakeDelivery();
    const clock = makeClock();
    const fakeTimer = makeFakeTimer();
    let phase = 0;
    const { fn } = fakeFetch(async () => {
      if (phase === 0) {
        return xmlResponse(
          rssXml([{ title: "Seed", link: "https://example.com/seed", guid: "seed" }]),
        );
      }
      if (phase === 1) {
        return xmlResponse(
          rssXml([
            {
              title: "Promo ad",
              link: "https://example.com/ad",
              guid: "ad-1",
              description: "ad",
              score: 8,
            },
            {
              title: "Relevant LLM",
              link: "https://example.com/llm",
              guid: "llm-1",
              description: "great",
              score: 8,
            },
          ]),
        );
      }
      return xmlResponse(
        rssXml([
          {
            title: "Relevant LLM",
            link: "https://example.com/llm",
            guid: "llm-1",
            description: "great",
            score: 8,
          },
        ]),
      );
    });
    let judgeMode: "throw" | "accept" = "throw";
    const judge = makeJudge(() => {
      if (judgeMode === "throw") {
        throw Object.assign(new Error("judge timeout"), { name: "JudgeError", code: "timeout" });
      }
      return true;
    });
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
      judge,
      env: { AUTO_JUDGE_KEY: "key" },
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });

    scheduler.start();
    clock.advance(3_600_000);
    phase = 0;
    await scheduler.tick(); // baseline seed
    expect(store.hasSeen("feed", "seed")).toBe(true);

    clock.advance(3_600_000);
    phase = 1;
    await scheduler.tick(); // judge fails -> job failure, cursor/seen not advanced
    expect(sent).toEqual([]);
    const failed = store.loadJob("feed");
    expect(failed).toMatchObject({
      lastStatus: "error",
      failureCount: 1,
      lastError: expect.stringContaining("judge timeout"),
    });
    expect(store.hasSeen("feed", "llm-1")).toBe(false);
    expect(failed?.etag).toBeNull();
    expect(failed?.nextRunAt).toBe(clock.now() + 60_000);

    clock.set(failed?.nextRunAt ?? 0);
    phase = 2;
    judgeMode = "accept";
    await scheduler.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Relevant LLM");
    expect(sent[0]).not.toContain("Promo ad");
    expect(store.hasSeen("feed", "llm-1")).toBe(true);
    expect(store.loadJob("feed")).toMatchObject({
      lastStatus: "success",
      failureCount: 0,
      lastError: null,
      initialized: true,
    });
  });

  it("backs off on repeated failures and resets failure state after a successful retry", async () => {
    const options = parseOptions([rssSourceJob()], {
      retry_base_ms: 1000,
      retry_max_ms: 5000,
    });
    const store = new AutomationStore();
    const { delivery, sent } = fakeDelivery();
    const clock = makeClock();
    const fakeTimer = makeFakeTimer();
    let mode: "baseline" | "error" | "new" = "baseline";
    const { fn, calls } = fakeFetch(async () => {
      if (mode === "error") return new Response("down", { status: 500 });
      if (mode === "baseline") {
        return xmlResponse(
          rssXml([{ title: "Seed", link: "https://example.com/seed", guid: "seed" }]),
          200,
          { etag: '"e1"' },
        );
      }
      return xmlResponse(
        rssXml([
          { title: "Seed", link: "https://example.com/seed", guid: "seed" },
          { title: "Recovered", link: "https://example.com/recovered", guid: "recovered" },
        ]),
        200,
        { etag: '"e2"' },
      );
    });
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });

    scheduler.start();
    clock.advance(3_600_000);
    const baseline = await scheduler.tick();
    expect(baseline[0]?.status).toBe("initialized");
    expect(store.loadJob("feed")?.etag).toBe('"e1"');

    mode = "error";
    clock.advance(3_600_000);
    const firstFailure = await scheduler.tick();
    expect(firstFailure[0]).toMatchObject({ status: "error", failureCount: 1 });
    expect(store.loadJob("feed")).toMatchObject({
      lastStatus: "error",
      failureCount: 1,
      etag: '"e1"',
      nextRunAt: clock.now() + 1000,
      lastError: expect.stringContaining("500"),
    });
    const callsAfterFailure = calls.length;
    expect(await scheduler.tick()).toEqual([]);
    expect(calls.length).toBe(callsAfterFailure);

    clock.set(clock.now() + 1000);
    const secondFailure = await scheduler.tick();
    expect(secondFailure[0]).toMatchObject({ status: "error", failureCount: 2 });
    expect(store.loadJob("feed")?.nextRunAt).toBe(clock.now() + 2000);

    clock.set(store.loadJob("feed")?.nextRunAt ?? 0);
    mode = "new";
    const recovered = await scheduler.tick();
    expect(recovered[0]).toMatchObject({ status: "sent", delivered: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Recovered");
    expect(store.loadJob("feed")).toMatchObject({
      lastStatus: "success",
      failureCount: 0,
      lastError: null,
      etag: '"e2"',
      nextRunAt: clock.now() + 3_600_000,
    });
  });

  it("skips quietly without consuming cursors and runs after quiet hours end", async () => {
    const options = parseOptions(
      [
        rssSourceJob({
          schedule: "at 2026-01-01T00:00:00Z",
        }),
      ],
      {
        timezone: "Asia/Shanghai",
        quiet_hours: { start: "23:00", end: "00:02" },
      },
    );
    const store = new AutomationStore();
    const { delivery, sent } = fakeDelivery();
    // 2026-01-03 00:01 Asia/Shanghai (inside cross-midnight quiet window).
    const clock = makeClock(Date.parse("2026-01-02T16:01:00Z"));
    const fakeTimer = makeFakeTimer();
    const { fn, calls } = fakeFetch(async () =>
      xmlResponse(rssXml([{ title: "Quiet Seed", link: "https://example.com/seed" }])),
    );
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });

    scheduler.start();
    const quiet = await scheduler.tick();
    expect(quiet[0]).toMatchObject({ status: "quiet_hours", nextRunAt: clock.now() + 300_000 });
    expect(calls).toHaveLength(0);
    expect(sent).toEqual([]);
    expect(store.loadJob("feed")).toMatchObject({
      initialized: false,
      etag: null,
      lastModified: null,
      lastStatus: null,
      nextRunAt: clock.now() + 300_000,
    });
    expect(store.loadJob("feed")).not.toHaveProperty("cursorJson");

    clock.advance(300_000);
    const afterQuiet = await scheduler.tick();
    expect(afterQuiet[0]).toMatchObject({ status: "initialized", items: 1 });
    expect(calls).toHaveLength(1);
    expect(store.loadJob("feed")).toMatchObject({
      initialized: true,
      etag: null,
    });
    expect(sent).toEqual([]);
  });

  it("persists initialized/seen state across scheduler restarts", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "automation.db");
    const options = parseOptions([rssSourceJob()]);
    const clock = makeClock();
    const fakeTimer = makeFakeTimer();
    let items: RssItemFixture[] = [
      { title: "Seed", link: "https://example.com/seed", guid: "seed" },
    ];
    let etag = '"e1"';
    const { fn: fetch1, calls } = fakeFetch(async () => xmlResponse(rssXml(items), 200, { etag }));
    const store1 = new AutomationStore(dbPath);
    const delivery1 = fakeDelivery();
    const scheduler1 = new AutomationScheduler({
      options,
      store: store1,
      delivery: delivery1.delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fetch1,
    });
    scheduler1.start();
    clock.advance(3_600_000);
    await scheduler1.tick();
    expect(store1.loadJob("feed")?.initialized).toBe(true);
    expect(store1.loadJob("feed")?.nextRunAt).toBe(clock.now() + 3_600_000);
    await scheduler1.stop();
    store1.close();

    // Reopen the same SQLite file and restart: baseline is not re-run.
    const store2 = new AutomationStore(dbPath);
    const delivery2 = fakeDelivery();
    const scheduler2 = new AutomationScheduler({
      options,
      store: store2,
      delivery: delivery2.delivery,
      now: clock.now,
      timer: makeFakeTimer().timer,
      fetch: fetch1,
    });
    disposers.push(async () => {
      await scheduler2.stop();
      store2.close();
    });
    items = [
      { title: "Seed", link: "https://example.com/seed", guid: "seed" },
      { title: "After Restart", link: "https://example.com/new", guid: "new" },
    ];
    etag = '"e2"';
    scheduler2.start();
    expect(store2.loadJob("feed")?.nextRunAt).toBe(clock.now() + 3_600_000);
    clock.advance(3_600_000);
    const results = await scheduler2.tick();
    expect(results[0]).toMatchObject({ status: "sent", delivered: 1 });
    expect(delivery2.sent).toHaveLength(1);
    expect(delivery2.sent[0]).toContain("After Restart");
    expect(calls.at(-1)?.init.headers).toMatchObject({ "If-None-Match": '"e1"' });
    expect(store2.hasSeen("feed", "new")).toBe(true);
  });

  it("prevents concurrent runs of the same job and aborts/waits for in-flight work on stop", async () => {
    const options = parseOptions([rssSourceJob()]);
    const store = new AutomationStore();
    const { delivery, sent } = fakeDelivery();
    const clock = makeClock();
    const fakeTimer = makeFakeTimer();
    let capturedSignal: AbortSignal | undefined;
    let abortReject: ((error?: unknown) => void) | undefined;
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    const { fn, calls } = fakeFetch((_url, init) => {
      capturedSignal = init.signal ?? undefined;
      fetchStartedResolve();
      return new Promise<Response>((_resolve, reject) => {
        abortReject = reject;
        init.signal?.addEventListener("abort", () => {
          // Delay rejection slightly so stop() must genuinely wait for the job.
          setTimeout(() => reject(new Error("aborted")), 5);
        });
      });
    });
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });
    scheduler.start();
    clock.advance(3_600_000);

    const first = scheduler.runJob("feed");
    await fetchStarted;
    const second = scheduler.runJob("feed");
    expect(second).toBe(first);
    expect(calls).toHaveLength(1);

    let stopped = false;
    const stopPromise = scheduler.stop().then(() => {
      stopped = true;
    });
    expect(capturedSignal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1));
    expect(stopped).toBe(false);
    abortReject?.(new Error("aborted"));
    const settled = await Promise.allSettled([first]);
    expect(settled[0]?.status).toBe("rejected");
    await stopPromise;
    expect(stopped).toBe(true);
    expect(sent).toEqual([]);
  });

  it("uses agent summary when enabled and treats summary failures as job failures", async () => {
    const options = parseOptions([
      rssSourceJob({
        digest: { use_agent_summary: true, title: "AI 摘要" },
      }),
    ]);
    const store = new AutomationStore();
    const { delivery, sent } = fakeDelivery();
    const clock = makeClock();
    const fakeTimer = makeFakeTimer();
    let phase = 0;
    const { fn } = fakeFetch(async () => {
      if (phase === 0) {
        return xmlResponse(
          rssXml([{ title: "Seed", link: "https://example.com/seed", guid: "seed" }]),
        );
      }
      return xmlResponse(
        rssXml([
          { title: "Seed", link: "https://example.com/seed", guid: "seed" },
          { title: "Fresh", link: "https://example.com/fresh", guid: "fresh" },
        ]),
      );
    });
    let summaryMode: "fail" | "ok" = "fail";
    const completionInputs: string[] = [];
    const complete = async (prompt: string) => {
      completionInputs.push(prompt);
      if (summaryMode === "fail") throw new Error("summary failed");
      return "AI 生成的摘要内容";
    };
    const scheduler = new AutomationScheduler({
      options,
      store,
      delivery,
      now: clock.now,
      timer: fakeTimer.timer,
      fetch: fn,
      complete,
    });
    disposers.push(async () => {
      await scheduler.stop();
      store.close();
    });
    scheduler.start();
    clock.advance(3_600_000);
    phase = 0;
    await scheduler.tick();

    phase = 1;
    clock.advance(3_600_000);
    const failed = await scheduler.tick();
    expect(failed[0]).toMatchObject({ status: "error", failureCount: 1 });
    expect(store.loadJob("feed")?.lastError).toContain("summary failed");
    expect(sent).toEqual([]);
    expect(store.hasSeen("feed", "fresh")).toBe(false);

    summaryMode = "ok";
    clock.set(store.loadJob("feed")?.nextRunAt ?? 0);
    const ok = await scheduler.tick();
    expect(ok[0]).toMatchObject({ status: "sent", delivered: 1 });
    expect(sent).toEqual(["AI 生成的摘要内容"]);
    expect(completionInputs.at(-1)).toContain("Fresh");
    expect(store.hasSeen("feed", "fresh")).toBe(true);
  });

  it("delivers only to the configured owner private chat", async () => {
    const sent: Array<{ chat: unknown; text: string }> = [];
    const delivery = new AutomationDelivery(10001, {
      async send(chat, text) {
        sent.push({ chat, text });
        return { messageId: "m1" };
      },
    });
    await delivery.send("hello owner");
    expect(sent).toEqual([
      {
        chat: { type: "private", userId: 10001, chatKey: "private:10001" },
        text: "hello owner",
      },
    ]);
    expect(() => new AutomationDelivery(0, { send: async () => ({ messageId: "x" }) })).toThrow();
    await expect(delivery.send("  ")).rejects.toThrow(/empty/);
  });
});

describe("plugin integration with harness", () => {
  it("registers admin routes and owner-only private commands, and runs via app/command", async () => {
    const responses: Response[] = [
      xmlResponse(rssXml([{ title: "Seed Item", link: "https://example.com/seed", guid: "seed" }])),
      xmlResponse(
        rssXml([
          { title: "Seed Item", link: "https://example.com/seed", guid: "seed" },
          { title: "Plugin Item", link: "https://example.com/plugin", guid: "plugin-1" },
        ]),
      ),
      xmlResponse(
        rssXml([
          { title: "Seed Item", link: "https://example.com/seed", guid: "seed" },
          { title: "Plugin Item", link: "https://example.com/plugin", guid: "plugin-1" },
          { title: "Admin Item", link: "https://example.com/admin", guid: "admin-1" },
        ]),
      ),
    ];
    const fetchStub = fakeFetch(async () => {
      const response = responses.shift();
      if (response === undefined) throw new Error("unexpected fetch");
      return response;
    });
    globalThis.fetch = fetchStub.fn;

    const harness = await createPluginHarness(automationPlugin, {
      options: {
        owner_qq: 10001,
        timezone: "UTC",
        jobs: [
          rssSourceJob({ id: "feed", schedule: "every 1h" }),
          rssSourceJob({
            id: "bestblogs",
            enabled: false,
            schedule: "every 1d",
            source: {
              kind: "bestblogs",
              feed_url: "https://www.bestblogs.dev/zh/feeds/rss",
              category: "AI",
            },
          }),
        ],
      },
      ownerQqs: [10001],
    });
    disposers.push(() => harness.dispose());

    const command = harness.commands.get("automation");
    expect(command?.roles).toEqual(["owner"]);
    expect(command?.chats).toEqual(["private"]);

    const list = await harness.runCommand("automation", { args: ["list"] });
    expect(list).toContain("自动化任务");
    expect(list).toContain("feed");

    const status = await harness.dispatchAdmin("GET", "/status");
    expect(status).toMatchObject({ ownerQq: 10001, timezone: "UTC" });
    const statusJson = JSON.stringify(status);
    expect(statusJson).toContain('"id":"feed"');
    expect(statusJson).not.toContain('"apiKey"');
    expect(statusJson).not.toContain("sourceMode");

    const digests = () =>
      harness.sent.filter((entry) => entry.text?.includes("自动摘要：feed") === true);

    const firstRun = await harness.runCommand("automation", { args: ["run", "feed"] });
    expect(firstRun).toContain("首次拉取");
    expect(digests()).toHaveLength(0);
    expect(fetchStub.calls[0]?.url).toBe("https://example.com/feed.xml");

    const adminRun = await harness.dispatchAdmin("POST", "/jobs/feed/run");
    expect(adminRun).toMatchObject({ jobId: "feed", status: "sent", delivered: 1 });
    expect(digests()).toHaveLength(1);
    expect(digests()[0]).toMatchObject({
      kind: "text",
      chat: { type: "private", userId: 10001, chatKey: "private:10001" },
    });
    expect(digests()[0]?.text).toContain("Plugin Item");

    const secondRun = await harness.runCommand("automation", { args: ["run", "feed"] });
    expect(secondRun).toContain("推送 1 条");
    expect(digests()).toHaveLength(2);
    expect(digests()[1]?.text).toContain("Admin Item");
    for (const entry of harness.sent) {
      expect(entry.chat).toEqual({
        type: "private",
        userId: 10001,
        chatKey: "private:10001",
      });
    }

    const unknown = await harness.dispatchAdmin("POST", "/jobs/nope/run");
    expect(unknown).toBeInstanceOf(Response);
    expect((unknown as Response).status).toBe(404);
    const unknownBody = (await (unknown as Response).json()) as { error: string };
    expect(unknownBody.error).toBe("unknown_job");

    const unknownCommand = await harness.runCommand("automation", {
      args: ["run", "nope"],
    });
    expect(unknownCommand).toContain("未知");
    const badUsage = await harness.runCommand("automation", { args: ["wat"] });
    expect(badUsage).toContain("用法");
  });

  it("wires use_agent_summary to the harness stateless agent", async () => {
    const agent = {
      async complete() {
        return { text: "无状态 Agent 摘要", usage: null };
      },
    };
    const responses = [
      xmlResponse(rssXml([{ title: "Seed", link: "https://example.com/seed", guid: "seed" }])),
      xmlResponse(
        rssXml([
          { title: "Seed", link: "https://example.com/seed", guid: "seed" },
          { title: "Agent Story", link: "https://example.com/agent", guid: "agent-1" },
        ]),
      ),
    ];
    const fetchStub = fakeFetch(async () => {
      const response = responses.shift();
      if (response === undefined) throw new Error("unexpected fetch");
      return response;
    });
    globalThis.fetch = fetchStub.fn;
    const harness = await createPluginHarness(automationPlugin, {
      options: {
        owner_qq: 10001,
        jobs: [
          rssSourceJob({
            id: "summary",
            schedule: "every 1h",
            digest: { use_agent_summary: true },
          }),
        ],
      },
      ownerQqs: [10001],
      agent,
    });
    disposers.push(() => harness.dispose());

    await harness.runCommand("automation", { args: ["run", "summary"] });
    expect(harness.agentCalls).toHaveLength(0);
    await harness.runCommand("automation", { args: ["run", "summary"] });
    expect(harness.agentCalls).toHaveLength(1);
    expect(harness.agentCalls[0]?.prompt).toContain("Agent Story");
    expect(harness.agentCalls[0]?.label).toBe("automation.digest");
    expect(harness.sent.filter((entry) => entry.text === "无状态 Agent 摘要")).toHaveLength(1);
  });
});
