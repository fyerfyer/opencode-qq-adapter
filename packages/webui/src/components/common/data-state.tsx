import { AlertTriangle, LoaderCircle, PackageOpen, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn, formatDate } from "@/lib/utils";

export function LoadingState({ rows = 5 }: { rows?: number }) {
  return (
    <div className="space-y-2.5" aria-busy="true" role="status">
      <span className="sr-only">加载中</span>
      {Array.from({ length: rows }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: skeleton rows are static and never reordered.
        <Skeleton key={index} className="h-11 w-full rounded-xl" />
      ))}
    </div>
  );
}

export function ErrorState({
  message,
  action,
  title = "加载失败",
}: {
  message: string;
  action?: ReactNode;
  title?: string;
}) {
  return (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <span>{message}</span>
        {action}
      </AlertDescription>
    </Alert>
  );
}

/**
 * Persistent warning shown whenever a query has cached data but its latest
 * refresh failed. Pages must not silently present stale data as current.
 */
export function StaleBanner({
  error,
  updatedAt,
  onRetry,
  label = "数据可能已过期",
  className,
}: {
  error: string;
  updatedAt: number;
  onRetry?: () => void | Promise<void>;
  label?: string;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-foreground",
        className,
      )}
    >
      <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1 leading-5">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground">：{error}</span>
        {updatedAt > 0 && (
          <span className="text-muted-foreground"> · 上次成功 {formatDate(updatedAt)}</span>
        )}
      </div>
      {onRetry !== undefined && (
        <Button variant="outline" size="xs" onClick={() => void onRetry()}>
          <RefreshCw className="size-3" /> 重试
        </Button>
      )}
    </div>
  );
}

export function StaleQueryBanner({
  query,
  label,
  className,
}: {
  query: {
    error: string | null;
    stale: boolean;
    dataUpdatedAt: number;
    refresh: (silent?: boolean) => Promise<void>;
  };
  label?: string;
  className?: string;
}) {
  if (!query.stale || query.error === null) return null;
  return (
    <StaleBanner
      error={query.error}
      updatedAt={query.dataUpdatedAt}
      onRetry={() => query.refresh()}
      {...(label !== undefined ? { label } : {})}
      {...(className !== undefined ? { className } : {})}
    />
  );
}

export function EmptyState({
  title,
  description,
  icon,
  action,
  compact = false,
}: {
  title: string;
  description?: string;
  icon?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border bg-primary/[0.025] p-6 text-center",
        compact ? "min-h-32" : "min-h-44",
      )}
    >
      <div className="flex size-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
        {icon ?? <PackageOpen className="size-5" />}
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium">{title}</p>
        {description !== undefined && (
          <p className="max-w-md text-xs leading-5 text-muted-foreground">{description}</p>
        )}
      </div>
      {action}
    </div>
  );
}

export function InlineLoading({ label = "加载中…" }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" />
      {label}
    </span>
  );
}
