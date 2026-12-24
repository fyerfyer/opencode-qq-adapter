import { createHash } from "node:crypto";

export interface SourceItem {
  sourceId: string;
  externalId: string;
  title: string;
  url: string;
  /** ISO 8601 timestamp (UTC). */
  publishedAt: string;
  summary?: string;
  content?: string;
  tags?: string[];
  score?: number;
  author?: string;
}

const TRACKING_PARAMS = new Set([
  "ref",
  "ref_",
  "spm",
  "scm",
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "yclid",
  "_hsenc",
  "_hsmi",
  "mkt_tok",
  "trk",
  "trkcampaign",
  "vero_id",
  "oly_anon_id",
  "oly_enc_id",
  "s_cid",
]);

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "utm" || lower.startsWith("utm_") || TRACKING_PARAMS.has(lower);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
};

function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Strip HTML tags/entities and collapse whitespace for plain-text digest/filter input. */
export function stripHtml(input: string): string {
  const withoutTags = input
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(withoutTags).replace(/\s+/g, " ").trim();
}

export function cleanText(input: string): string {
  return stripHtml(input);
}

/**
 * Canonicalize a URL for deduplication: lowercase host, drop fragment and
 * tracking query parameters, remove trailing slashes, and sort remaining
 * query parameters.
 */
export function canonicalUrl(input: string): string {
  const raw = input.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new Error(`canonical URL: invalid URL '${input}'`, { cause: error });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`canonical URL: unsupported protocol '${url.protocol}'`);
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  if (pathname.length === 0) pathname = "/";
  const params: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (isTrackingParam(key)) continue;
    params.push([key, value]);
  }
  params.sort(([aKey, aValue], [bKey, bValue]) => {
    if (aKey !== bKey) return aKey < bKey ? -1 : 1;
    if (aValue === bValue) return 0;
    return aValue < bValue ? -1 : 1;
  });
  const search = new URLSearchParams();
  for (const [key, value] of params) search.append(key, value);
  const query = search.toString();
  return `${url.protocol}//${url.host.toLowerCase()}${pathname}${query.length > 0 ? `?${query}` : ""}`;
}

export function canonicalUrlHash(input: string): string {
  return createHash("sha256").update(canonicalUrl(input)).digest("hex");
}

export function dedupeKey(item: Pick<SourceItem, "sourceId" | "externalId">): string {
  return `${item.sourceId}:${item.externalId}`;
}

export function itemUrlHash(item: Pick<SourceItem, "url">): string | null {
  if (item.url.trim().length === 0) return null;
  try {
    return canonicalUrlHash(item.url);
  } catch {
    return null;
  }
}

export interface DedupeIdentity {
  key: string;
  urlHash: string | null;
}

/**
 * Deduplicate entries by an explicit key and canonical URL hash, optionally
 * skipping identities already recorded by a caller (e.g. persisted seen rows).
 */
export function filterDuplicateEntries<T>(
  entries: readonly T[],
  identity: (entry: T) => DedupeIdentity,
  isSeen?: (entry: DedupeIdentity) => boolean,
): T[] {
  const result: T[] = [];
  const batchKeys = new Set<string>();
  const batchHashes = new Set<string>();
  for (const entry of entries) {
    const entryIdentity = identity(entry);
    if (batchKeys.has(entryIdentity.key)) continue;
    if (entryIdentity.urlHash !== null && batchHashes.has(entryIdentity.urlHash)) continue;
    if (isSeen?.(entryIdentity) === true) continue;
    batchKeys.add(entryIdentity.key);
    if (entryIdentity.urlHash !== null) batchHashes.add(entryIdentity.urlHash);
    result.push(entry);
  }
  return result;
}

/** Deduplicate source items in a batch by sourceId+externalId and canonical URL. */
export function dedupeSourceItems(items: readonly SourceItem[]): SourceItem[] {
  return filterDuplicateEntries(items, (item) => ({
    key: dedupeKey(item),
    urlHash: itemUrlHash(item),
  }));
}

/** Parse RSS/API timestamps (ISO string, epoch seconds or epoch milliseconds) to ISO UTC. */
export function parsePublishedAt(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e11 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return new Date(0).toISOString();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) {
        const ms = numeric < 1e11 ? numeric * 1000 : numeric;
        return new Date(ms).toISOString();
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(0).toISOString();
}

export function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}
