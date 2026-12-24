import { createHash } from "node:crypto";
import {
  type AnyFeed,
  type AtomFeed,
  type JsonFeed,
  parseFeed as parseFeedsmith,
  type RdfFeed,
  type RssFeed,
} from "feedsmith";
import { cleanText, firstNonEmptyString, parsePublishedAt, type SourceItem } from "../normalize.js";

export interface FeedFetchResult {
  items: SourceItem[];
  etag: string | null;
  lastModified: string | null;
  notModified: boolean;
}

export interface FetchRssFeedOptions {
  sourceId: string;
  url: string;
  etag?: string | null;
  lastModified?: string | null;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Optional base URL used to resolve relative entry links. */
  baseUrl?: string;
}

export interface ParseFeedOptions {
  sourceId: string;
  baseUrl?: string;
}

export class FeedFetchError extends Error {
  readonly url: string;
  readonly status: number | null;

  constructor(message: string, options: { url: string; status?: number | null; cause?: unknown }) {
    super(message);
    this.name = "FeedFetchError";
    this.url = options.url;
    this.status = options.status ?? null;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

function asText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if ("value" in record) return asText(record.value);
    if ("#text" in record) return asText(record["#text"]);
  }
  return undefined;
}

function resolveUrl(raw: string | undefined, baseUrl?: string): string | undefined {
  if (raw === undefined) return undefined;
  if (!baseUrl) return raw;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return raw;
  }
}

function atomLink(
  links: readonly { href?: unknown; rel?: unknown }[] | undefined,
  baseUrl?: string,
): string | undefined {
  if (links === undefined) return undefined;
  const candidates: Array<{ href: string; rel: string | null }> = [];
  for (const link of links) {
    const href = asText(link.href);
    if (href === undefined) continue;
    const rel = asText(link.rel)?.toLowerCase() ?? null;
    candidates.push({ href, rel });
  }
  if (candidates.length === 0) return undefined;
  const alternate = candidates.find(
    (candidate) => candidate.rel === null || candidate.rel === "" || candidate.rel === "alternate",
  );
  const chosen = alternate ?? candidates[0];
  return chosen === undefined ? undefined : resolveUrl(chosen.href, baseUrl);
}

function normalizeTags(values: readonly (string | undefined)[]): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (value === undefined) continue;
    const tag = value.trim();
    if (tag.length === 0) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

function authorFromPeople(
  people: readonly { name?: unknown; email?: unknown }[] | undefined,
  fallback?: string,
): string | undefined {
  if (people !== undefined) {
    for (const person of people) {
      const name = asText(person.name) ?? asText(person.email);
      if (name !== undefined) return name;
    }
  }
  return fallback;
}

function publishedAtFrom(candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    const raw = asText(candidate);
    if (raw !== undefined) return parsePublishedAt(raw);
  }
  return parsePublishedAt(undefined);
}

function parseScoreValue(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const withoutCdata = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const plain = withoutCdata.replace(/<[^>]+>/g, " ").trim();
  if (plain.length === 0) return undefined;
  const numeric = Number(plain);
  return Number.isFinite(numeric) ? numeric : undefined;
}

/**
 * feedsmith intentionally ignores unknown XML elements. BestBlogs feeds expose
 * a non-standard `score`/`rating` element (or item attribute), so extract it
 * per item block to preserve the existing SourceItem mapping.
 */
function extractXmlScores(xml: string, format: "rss" | "atom" | "rdf"): Array<number | undefined> {
  const tag = format === "atom" ? "entry" : "item";
  const blockRegex = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)<\\/${tag}>`, "gi");
  const scores: Array<number | undefined> = [];
  let match: RegExpExecArray | null = blockRegex.exec(xml);
  while (match !== null) {
    const attributes = match[1] ?? "";
    const body = match[2] ?? "";
    const attributeMatch = /(?:^|\s)(?:score|rating)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(
      attributes,
    );
    let score = parseScoreValue(attributeMatch?.[1] ?? attributeMatch?.[2]);
    if (score === undefined) {
      const childMatch =
        /<(?:[\w.-]+:)?(?:score|rating)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?(?:score|rating)>/i.exec(
          body,
        );
      score = parseScoreValue(childMatch?.[1]);
    }
    scores.push(score);
    match = blockRegex.exec(xml);
  }
  return scores;
}

interface SourceItemFields {
  guid?: string;
  link?: string;
  url?: string;
  title?: string;
  publishedAt: string;
  summary?: string;
  content?: string;
  tags?: readonly (string | undefined)[];
  score?: number;
  author?: string;
}

function buildItem(
  sourceId: string,
  fields: SourceItemFields,
  baseUrl: string | undefined,
  fallbackIndex: number,
): SourceItem | null {
  const link = resolveUrl(fields.link, baseUrl);
  const explicitUrl = resolveUrl(fields.url, baseUrl);
  const guid = fields.guid?.trim() ?? "";
  const guidUrl = guid.startsWith("http://") || guid.startsWith("https://") ? guid : undefined;
  const url = link ?? explicitUrl ?? guidUrl;
  if (url === undefined && guid.length === 0) return null;
  const title = cleanText(fields.title ?? "") || "(untitled)";
  const publishedAt = fields.publishedAt;
  const externalId =
    firstNonEmptyString(guid, link, explicitUrl, url) ??
    createHash("sha256")
      .update(`${sourceId}:${fallbackIndex}:${title}:${publishedAt}`)
      .digest("hex");
  const summary = cleanText(fields.summary ?? "");
  const content = cleanText(fields.content ?? "");
  const tags = normalizeTags(fields.tags ?? []);
  return {
    sourceId,
    externalId,
    title,
    url: url ?? "",
    publishedAt,
    ...(summary.length > 0 ? { summary } : {}),
    ...(content.length > 0 ? { content } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(fields.score !== undefined ? { score: fields.score } : {}),
    ...(fields.author !== undefined ? { author: fields.author } : {}),
  };
}

function mapRssItem(
  item: RssFeed.Item<string>,
  sourceId: string,
  baseUrl: string | undefined,
  index: number,
  score: number | undefined,
): SourceItem | null {
  return buildItem(
    sourceId,
    {
      guid: asText(item.guid?.value),
      link: asText(item.link) ?? atomLink(item.atom?.links, baseUrl),
      title: asText(item.title),
      publishedAt: publishedAtFrom([
        item.pubDate,
        item.dc?.dates?.[0],
        item.dcterms?.issued?.[0],
        item.dcterms?.created?.[0],
        item.dcterms?.modified?.[0],
        item.atom?.published,
        item.atom?.updated,
      ]),
      summary: asText(item.description),
      content: asText(item.content?.encoded),
      tags: [
        ...(item.categories ?? []).map((category) => asText(category.name)),
        ...(item.dc?.subjects ?? []).map((subject) => asText(subject)),
        ...(item.dcterms?.subjects ?? []).map((subject) => asText(subject)),
      ],
      ...(score !== undefined ? { score } : {}),
      author: authorFromPeople(item.authors, asText(item.dc?.creators?.[0])),
    },
    baseUrl,
    index,
  );
}

function mapAtomEntry(
  entry: AtomFeed.Entry<string>,
  sourceId: string,
  baseUrl: string | undefined,
  index: number,
  score: number | undefined,
): SourceItem | null {
  return buildItem(
    sourceId,
    {
      guid: asText(entry.id),
      link: atomLink(entry.links, baseUrl),
      title: asText(entry.title),
      publishedAt: publishedAtFrom([
        entry.published,
        entry.updated,
        entry.dc?.dates?.[0],
        entry.dcterms?.created?.[0],
        entry.dcterms?.modified?.[0],
      ]),
      summary: asText(entry.summary),
      content: asText(entry.content),
      tags: [
        ...(entry.categories ?? []).map(
          (category) => asText(category.term) ?? asText(category.label),
        ),
        ...(entry.dc?.subjects ?? []).map((subject) => asText(subject)),
        ...(entry.dcterms?.subjects ?? []).map((subject) => asText(subject)),
      ],
      ...(score !== undefined ? { score } : {}),
      author: authorFromPeople(entry.authors, asText(entry.dc?.creators?.[0])),
    },
    baseUrl,
    index,
  );
}

function mapRdfItem(
  item: RdfFeed.Item<string>,
  sourceId: string,
  baseUrl: string | undefined,
  index: number,
  score: number | undefined,
): SourceItem | null {
  return buildItem(
    sourceId,
    {
      guid: asText(item.rdf?.about) ?? asText(item.atom?.id),
      link: asText(item.link) ?? atomLink(item.atom?.links, baseUrl),
      title: asText(item.title),
      publishedAt: publishedAtFrom([
        item.dc?.dates?.[0],
        item.dcterms?.issued?.[0],
        item.dcterms?.created?.[0],
        item.dcterms?.dates?.[0],
        item.atom?.published,
        item.atom?.updated,
      ]),
      summary: asText(item.description) ?? asText(item.dc?.descriptions?.[0]),
      content: asText(item.content?.encoded),
      tags: [
        ...(item.dc?.subjects ?? []).map((subject) => asText(subject)),
        ...(item.dcterms?.subjects ?? []).map((subject) => asText(subject)),
      ],
      ...(score !== undefined ? { score } : {}),
      author:
        asText(item.dc?.creators?.[0]) ??
        authorFromPeople(item.atom?.authors, asText(item.dcterms?.creators?.[0])),
    },
    baseUrl,
    index,
  );
}

function mapJsonItem(
  item: JsonFeed.Item<string>,
  sourceId: string,
  baseUrl: string | undefined,
  index: number,
): SourceItem | null {
  return buildItem(
    sourceId,
    {
      guid: asText(item.id),
      link: asText(item.url) ?? asText(item.external_url),
      title: asText(item.title),
      publishedAt: publishedAtFrom([item.date_published, item.date_modified]),
      summary: asText(item.summary),
      content: asText(item.content_text) ?? asText(item.content_html),
      tags: (item.tags ?? []).map((tag) => asText(tag)),
      author: authorFromPeople(item.authors),
    },
    baseUrl,
    index,
  );
}

/** Parse RSS 2.0 / RSS 1.0 (RDF) / Atom / JSON Feed into normalized source items. */
export function parseFeedXml(xml: string, options: ParseFeedOptions): SourceItem[] {
  if (xml.trim().length === 0) {
    throw new Error("feed XML parse failed: empty document");
  }
  let parsed: AnyFeed<string>;
  try {
    parsed = parseFeedsmith(xml);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`feed XML parse failed: ${message}`, { cause: error });
  }
  const sourceId = options.sourceId;
  const baseUrl = options.baseUrl;
  const items: SourceItem[] = [];

  if (parsed.format === "rss") {
    const entries = parsed.feed.items ?? [];
    const scores = extractXmlScores(xml, "rss");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry === undefined) continue;
      const item = mapRssItem(entry, sourceId, baseUrl, index, scores[index]);
      if (item !== null) items.push(item);
    }
    return items;
  }
  if (parsed.format === "atom") {
    const entries = parsed.feed.entries ?? [];
    const scores = extractXmlScores(xml, "atom");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry === undefined) continue;
      const item = mapAtomEntry(entry, sourceId, baseUrl, index, scores[index]);
      if (item !== null) items.push(item);
    }
    return items;
  }
  if (parsed.format === "rdf") {
    const entries = parsed.feed.items ?? [];
    const scores = extractXmlScores(xml, "rdf");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry === undefined) continue;
      const item = mapRdfItem(entry, sourceId, baseUrl, index, scores[index]);
      if (item !== null) items.push(item);
    }
    return items;
  }
  const entries = parsed.feed.items ?? [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const item = mapJsonItem(entry, sourceId, baseUrl, index);
    if (item !== null) items.push(item);
  }
  return items;
}

export const parseFeed = parseFeedXml;

function fetchFailure(
  error: unknown,
  options: {
    url: string;
    timeoutMs: number;
    timeoutSignal: AbortSignal;
    externalSignal: AbortSignal | undefined;
    status?: number;
    phase: "fetch" | "read";
  },
): FeedFetchError {
  const message = error instanceof Error ? error.message : String(error);
  const status = options.status;
  if (options.externalSignal?.aborted) {
    return new FeedFetchError(`RSS fetch aborted for ${options.url}`, {
      url: options.url,
      ...(status !== undefined ? { status } : {}),
      cause: error,
    });
  }
  if (options.timeoutSignal.aborted) {
    return new FeedFetchError(
      `RSS fetch timed out after ${options.timeoutMs}ms for ${options.url}`,
      {
        url: options.url,
        ...(status !== undefined ? { status } : {}),
        cause: error,
      },
    );
  }
  const prefix = options.phase === "fetch" ? "RSS fetch failed" : "RSS response read failed";
  return new FeedFetchError(`${prefix} for ${options.url}: ${message}`, {
    url: options.url,
    ...(status !== undefined ? { status } : {}),
    cause: error,
  });
}

/** Fetch and parse an RSS/Atom/RDF/JSON feed with ETag/Last-Modified support. */
export async function fetchRssFeed(options: FetchRssFeedOptions): Promise<FeedFetchResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new FeedFetchError("RSS fetch failed: no fetch implementation available", {
      url: options.url,
    });
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  const headers: Record<string, string> = {
    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
    ...(options.headers ?? {}),
  };
  if (options.etag !== undefined && options.etag !== null && options.etag.length > 0) {
    headers["If-None-Match"] = options.etag;
  }
  if (
    options.lastModified !== undefined &&
    options.lastModified !== null &&
    options.lastModified.length > 0
  ) {
    headers["If-Modified-Since"] = options.lastModified;
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    options.signal !== undefined ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await fetchImpl(options.url, {
      method: "GET",
      headers,
      signal,
      redirect: "follow",
    });
  } catch (error) {
    throw fetchFailure(error, {
      url: options.url,
      timeoutMs,
      timeoutSignal,
      externalSignal: options.signal,
      phase: "fetch",
    });
  }

  if (response.status === 304) {
    const etag = response.headers.get("etag") ?? options.etag ?? null;
    const lastModified = response.headers.get("last-modified") ?? options.lastModified ?? null;
    return { items: [], etag, lastModified, notModified: true };
  }
  if (!response.ok) {
    throw new FeedFetchError(`RSS fetch failed: HTTP ${response.status} for ${options.url}`, {
      url: options.url,
      status: response.status,
    });
  }
  let xml = "";
  try {
    xml = await response.text();
  } catch (error) {
    throw fetchFailure(error, {
      url: options.url,
      timeoutMs,
      timeoutSignal,
      externalSignal: options.signal,
      status: response.status,
      phase: "read",
    });
  }

  let items: SourceItem[];
  try {
    items = parseFeedXml(xml, {
      sourceId: options.sourceId,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new FeedFetchError(`RSS parse failed for ${options.url}: ${message}`, {
      url: options.url,
      status: response.status,
      cause: error,
    });
  }
  return {
    items,
    etag: response.headers.get("etag"),
    lastModified: response.headers.get("last-modified"),
    notModified: false,
  };
}
