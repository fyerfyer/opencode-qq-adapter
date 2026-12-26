import {
  keepPreviousData as keepPreviousDataFn,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import { api, errorMessage } from "@/api/client";

export interface ApiQueryOptions<T = unknown> {
  /** Disabled queries do not fetch or poll; cached data stays available for hidden views. */
  enabled?: boolean;
  /**
   * Poll interval (ms), or a callback deriving it from the latest data.
   * TanStack Query pauses polling while the tab is hidden.
   */
  intervalMs?: number | ((data: T | null) => number | false);
  /** Override the QueryClient default stale time for this query. */
  staleTime?: number;
  /** Keep the previous result visible while a new key loads (filters/pagination). */
  keepPreviousData?: boolean;
}

export interface ApiQueryResult<T> {
  data: T | null;
  error: string | null;
  /** True while the initial request for the current path has no data. */
  loading: boolean;
  /** True for any in-flight request, including background refreshes. */
  fetching: boolean;
  /** Last successful update timestamp (ms since epoch), 0 before data arrives. */
  dataUpdatedAt: number;
  /** Timestamp of the latest error, 0 if the last request succeeded. */
  errorUpdatedAt: number;
  /** True when cached data is shown while the latest refresh failed. */
  stale: boolean;
  refresh: (silent?: boolean) => Promise<void>;
  setData: (updater: T | null | ((current: T | null) => T | null)) => void;
}

export function apiQueryKey(path: string): readonly ["api", string] {
  return ["api", path] as const;
}

function matchesPrefix(key: readonly unknown[], prefix: string): boolean {
  if (key[0] !== "api" || typeof key[1] !== "string") return false;
  const path = key[1];
  return path === prefix || path.startsWith(`${prefix}?`) || path.startsWith(`${prefix}/`);
}

/**
 * Invalidate every cached API query whose path equals or extends one of the
 * supplied prefixes. `/audit` also matches `/audit?limit=...`, `/plugins`
 * matches `/plugins/roleplay/options`, and exact matches stay exact.
 */
export async function invalidateApiQueries(
  client: QueryClient,
  prefixes: string | string[],
): Promise<void> {
  const list = typeof prefixes === "string" ? [prefixes] : prefixes;
  if (list.length === 0) return;
  await client.invalidateQueries({
    predicate: (query) => list.some((prefix) => matchesPrefix(query.queryKey, prefix)),
  });
}

export function useApiInvalidate(): (prefixes: string | string[]) => Promise<void> {
  const client = useQueryClient();
  return useCallback(
    (prefixes: string | string[]) => invalidateApiQueries(client, prefixes),
    [client],
  );
}

/**
 * Shared cached API query built on TanStack Query.
 *
 * - Identical `path` values share one cache entry and deduplicate in-flight requests.
 * - Background failures keep cached `data` but expose `error`, `stale`, and `dataUpdatedAt`
 *   so callers can show a persistent stale/offline banner instead of silently showing old data.
 * - The fetch receives an AbortSignal owned by TanStack Query (unmount/key changes abort).
 */
export function useApiQuery<T>(
  path: string | null,
  options: ApiQueryOptions<T> = {},
): ApiQueryResult<T> {
  const { enabled = true, intervalMs, staleTime, keepPreviousData = false } = options;
  const client = useQueryClient();
  const active = path !== null && enabled;
  const query = useQuery<T, Error>({
    queryKey: apiQueryKey(path ?? ""),
    queryFn: ({ signal }) => api.get<T>(path as string, { signal }),
    enabled: active,
    ...(staleTime !== undefined ? { staleTime } : {}),
    retry: 1,
    refetchOnWindowFocus: false,
    refetchInterval:
      active && intervalMs !== undefined
        ? (query) => {
            if (typeof intervalMs === "function") {
              const current = query.state.data as T | undefined;
              return intervalMs(current === undefined ? null : current);
            }
            return intervalMs;
          }
        : false,
    refetchIntervalInBackground: false,
    ...(keepPreviousData ? { placeholderData: keepPreviousDataFn } : {}),
  });

  const refresh = useCallback(
    async (_silent = false) => {
      if (path === null || !enabled) return;
      await client.refetchQueries({ queryKey: apiQueryKey(path), exact: true });
    },
    [client, path, enabled],
  );

  const setData = useCallback(
    (updater: T | null | ((current: T | null) => T | null)) => {
      if (path === null) return;
      client.setQueryData<T | undefined>(apiQueryKey(path), (current) => {
        const next =
          typeof updater === "function"
            ? (updater as (value: T | null) => T | null)(current ?? null)
            : updater;
        return next === null ? undefined : next;
      });
    },
    [client, path],
  );

  const data: T | null = path !== null && query.data !== undefined ? (query.data as T) : null;
  const error = active && query.error !== null ? errorMessage(query.error) : null;
  const hasData = data !== null;
  const loading = active && query.isPending && !hasData;

  return {
    data,
    error,
    loading,
    fetching: query.isFetching,
    dataUpdatedAt: query.dataUpdatedAt,
    errorUpdatedAt: query.errorUpdatedAt,
    stale: hasData && error !== null,
    refresh,
    setData,
  };
}

export interface ApiMutationOptions<TData, TVariables> {
  mutationFn: (variables: TVariables) => Promise<TData>;
  /** API paths (or prefixes) invalidated after a successful mutation. */
  invalidate?: string[] | ((data: TData, variables: TVariables) => string[]);
  onSuccess?: (data: TData, variables: TVariables) => void | Promise<void>;
  onError?: (error: Error, variables: TVariables) => void;
}

export function useApiMutation<TData, TVariables = void>(
  options: ApiMutationOptions<TData, TVariables>,
) {
  const client = useQueryClient();
  return useMutation<TData, Error, TVariables>({
    mutationFn: options.mutationFn,
    onSuccess: async (data, variables) => {
      const prefixes =
        typeof options.invalidate === "function"
          ? options.invalidate(data, variables)
          : options.invalidate;
      if (prefixes !== undefined && prefixes.length > 0) {
        await invalidateApiQueries(client, prefixes);
      }
      await options.onSuccess?.(data, variables);
    },
    onError: options.onError,
  });
}
