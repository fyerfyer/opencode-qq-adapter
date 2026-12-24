import { type BestBlogsSourceConfig, DEFAULT_BESTBLOGS_FEED_URL } from "../options.js";
import { FeedFetchError, type FeedFetchResult, fetchRssFeed } from "./rss.js";

export interface BestBlogsFeedUrlInput {
  feed_url?: string;
  category?: string;
  type?: string;
  language?: string;
  timeFilter?: string;
  minScore?: number;
  keyword?: string;
  featured?: boolean;
  qualified?: boolean;
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function numericParam(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function flagParam(value: unknown): string | undefined {
  return value === true ? "y" : undefined;
}

/** Build the BestBlogs RSS URL, appending only valid non-empty query parameters. */
export function buildBestBlogsFeedUrl(config: BestBlogsFeedUrlInput = {}): string {
  const url = new URL(nonEmpty(config.feed_url) ?? DEFAULT_BESTBLOGS_FEED_URL);
  const params: Array<[string, string | undefined]> = [
    ["category", nonEmpty(config.category)],
    ["type", nonEmpty(config.type)],
    ["language", nonEmpty(config.language)],
    ["timeFilter", nonEmpty(config.timeFilter)],
    ["minScore", numericParam(config.minScore)],
    ["keyword", nonEmpty(config.keyword)],
    ["featured", flagParam(config.featured)],
    ["qualified", flagParam(config.qualified)],
  ];
  for (const [key, value] of params) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

export interface FetchBestBlogsOptions {
  sourceId: string;
  config: BestBlogsSourceConfig;
  etag?: string | null;
  lastModified?: string | null;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function feedUrlInput(config: BestBlogsSourceConfig): BestBlogsFeedUrlInput {
  return {
    feed_url: config.feedUrl,
    ...(config.category !== undefined ? { category: config.category } : {}),
    ...(config.type !== undefined ? { type: config.type } : {}),
    ...(config.language !== undefined ? { language: config.language } : {}),
    ...(config.timeFilter !== undefined ? { timeFilter: config.timeFilter } : {}),
    ...(config.minScore !== undefined ? { minScore: config.minScore } : {}),
    ...(config.keyword !== undefined ? { keyword: config.keyword } : {}),
    ...(config.featured !== undefined ? { featured: config.featured } : {}),
    ...(config.qualified !== undefined ? { qualified: config.qualified } : {}),
  };
}

/** Fetch the BestBlogs RSS feed through the shared RSS client. */
export async function fetchBestBlogs(options: FetchBestBlogsOptions): Promise<FeedFetchResult> {
  const url = buildBestBlogsFeedUrl(feedUrlInput(options.config));
  return fetchRssFeed({
    sourceId: options.sourceId,
    url,
    ...(options.etag !== undefined ? { etag: options.etag } : {}),
    ...(options.lastModified !== undefined ? { lastModified: options.lastModified } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}

export { FeedFetchError };
