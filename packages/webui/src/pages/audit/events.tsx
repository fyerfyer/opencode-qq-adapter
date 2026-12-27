import { Activity, Copy, RefreshCw, RotateCcw, ScrollText, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import type { AuditListResponse, AuditRecord } from "@/api/types";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { PageHeader } from "@/components/common/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useApiQuery } from "@/hooks/use-api-query";
import { formatDate } from "@/lib/utils";

const LIMITS = ["25", "50", "100", "200"] as const;

export interface AuditEventsViewProps {
  onOpenTrace?: (runId: string) => void;
}

export function AuditEventsView({ onOpenTrace }: AuditEventsViewProps) {
  const [limit, setLimit] = useState("50");
  const [offset, setOffset] = useState(0);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [actorInput, setActorInput] = useState("");
  const [actorQq, setActorQq] = useState("");
  const [action, setAction] = useState("__all");
  const [selected, setSelected] = useState<AuditRecord | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = actorInput.trim();
      if (next !== actorQq) {
        setActorQq(next);
        setOffset(0);
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [actorInput, actorQq]);

  const path = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", limit);
    params.set("offset", String(offset));
    if (actorQq.length > 0) params.set("actorQq", actorQq);
    if (action !== "__all") params.set("action", action);
    if (from.length > 0) params.set("from", from);
    if (to.length > 0) params.set("to", to);
    return `/audit?${params.toString()}`;
  }, [limit, offset, actorQq, action, from, to]);

  const query = useApiQuery<AuditListResponse>(path, {
    keepPreviousData: true,
    ...(selected === null ? { intervalMs: 30_000 } : {}),
  });
  const { data, error, loading, refresh } = query;

  const resetFilters = () => {
    setFrom("");
    setTo("");
    setActorInput("");
    setActorQq("");
    setAction("__all");
    setOffset(0);
  };

  const hasFilters =
    from.length > 0 || to.length > 0 || actorInput.trim().length > 0 || action !== "__all";

  const total = data?.total ?? 0;
  const entries = data?.entries ?? [];
  const actions = data?.actions ?? [];
  const rangeInvalid = from.length > 0 && to.length > 0 && from > to;

  return (
    <div className="space-y-4">
      <PageHeader
        description="登录、审批、运行、配置修改与权限拒绝等事件；支持服务端筛选与分页。"
        actions={
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
          </Button>
        }
      />

      <StaleQueryBanner query={query} label="审计数据可能已过期" />

      <Card density="compact">
        <CardContent className="flex flex-wrap items-end gap-2 px-3 py-3">
          <div className="space-y-1">
            <label htmlFor="audit-from" className="block text-[11px] text-muted-foreground">
              开始日期
            </label>
            <Input
              id="audit-from"
              type="date"
              value={from}
              max={to.length > 0 ? to : undefined}
              onChange={(event) => {
                setFrom(event.target.value);
                setOffset(0);
              }}
              className="h-8 w-36 text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="audit-to" className="block text-[11px] text-muted-foreground">
              结束日期
            </label>
            <Input
              id="audit-to"
              type="date"
              value={to}
              min={from.length > 0 ? from : undefined}
              onChange={(event) => {
                setTo(event.target.value);
                setOffset(0);
              }}
              className="h-8 w-36 text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="audit-actor" className="block text-[11px] text-muted-foreground">
              成员 QQ
            </label>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="audit-actor"
                inputMode="numeric"
                value={actorInput}
                onChange={(event) => setActorInput(event.target.value)}
                placeholder="全部"
                className="h-8 w-32 pl-8 text-xs"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor="audit-action" className="block text-[11px] text-muted-foreground">
              动作
            </label>
            <Select
              value={action}
              onValueChange={(value) => {
                setAction(value);
                setOffset(0);
              }}
            >
              <SelectTrigger id="audit-action" className="h-8 w-48 text-xs" aria-label="动作筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">全部动作</SelectItem>
                {actions.map((item) => (
                  <SelectItem key={item} value={item}>
                    {item}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="audit-limit" className="block text-[11px] text-muted-foreground">
              每页条数
            </label>
            <Select
              value={limit}
              onValueChange={(value) => {
                setLimit(value);
                setOffset(0);
              }}
            >
              <SelectTrigger id="audit-limit" className="h-8 w-24 text-xs" aria-label="每页条数">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LIMITS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value} 条
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="ghost" size="sm" disabled={!hasFilters} onClick={resetFilters}>
              <RotateCcw /> 重置
            </Button>
            <Badge variant="outline">{total} 条</Badge>
          </div>
        </CardContent>
      </Card>

      {rangeInvalid && (
        <p role="alert" className="text-xs text-destructive">
          开始日期不能晚于结束日期。
        </p>
      )}

      {loading && data === null ? (
        <LoadingState rows={7} />
      ) : error !== null && data === null ? (
        <ErrorState
          message={error}
          action={
            <Button size="sm" onClick={() => void refresh()}>
              重试
            </Button>
          }
        />
      ) : (
        <Card density="compact">
          <CardContent className="px-2 pb-2">
            {entries.length === 0 ? (
              <EmptyState
                title={hasFilters ? "没有匹配的审计事件" : "还没有审计记录"}
                description={
                  hasFilters
                    ? "调整日期、成员或动作筛选条件后重试。"
                    : "管理与运行事件会记录在这里。"
                }
                icon={<ScrollText />}
              />
            ) : (
              <Table containerClassName="max-h-[calc(100vh-23rem)] overflow-auto">
                <TableHeader className="sticky top-0 z-10 bg-card/95">
                  <TableRow>
                    <TableHead className="w-36">时间</TableHead>
                    <TableHead>动作</TableHead>
                    <TableHead>主体</TableHead>
                    <TableHead>项目</TableHead>
                    <TableHead className="hidden lg:table-cell">Detail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((entry) => (
                    <AuditRow key={entry.id} entry={entry} onOpen={() => setSelected(entry)} />
                  ))}
                </TableBody>
              </Table>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-2 pt-2.5 text-xs text-muted-foreground">
              <span>
                {total === 0
                  ? "共 0 条"
                  : `第 ${offset + 1}–${offset + entries.length} 条 / 共 ${total} 条`}
                {query.fetching ? " · 加载中…" : ""}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - Number(limit)))}
                >
                  上一页
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data?.hasMore !== true}
                  onClick={() => setOffset(offset + Number(limit))}
                >
                  下一页
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {selected !== null && (
        <AuditDetailDialog
          entry={selected}
          onClose={() => setSelected(null)}
          {...(onOpenTrace !== undefined ? { onOpenTrace } : {})}
        />
      )}
    </div>
  );
}

function AuditRow({ entry, onOpen }: { entry: AuditRecord; onOpen: () => void }) {
  const detail = useMemo(() => JSON.stringify(entry.detail), [entry.detail]);
  const failed = entry.action.includes("failed") || entry.action.includes("denied");
  return (
    <TableRow className="cursor-pointer focus-within:bg-primary/[0.045]" onClick={onOpen}>
      <TableCell className="text-xs text-muted-foreground">{formatDate(entry.ts)}</TableCell>
      <TableCell>
        <button
          type="button"
          className="rounded-md text-left font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          aria-label={`查看审计详情：${entry.action}`}
        >
          {entry.action}
        </button>
        {failed && (
          <Badge variant="outline" className="ml-1.5">
            异常
          </Badge>
        )}
      </TableCell>
      <TableCell className="font-mono text-xs text-muted-foreground">
        {entry.actorQq ?? "system"}
        {entry.chatKey !== null && <div className="text-[11px]">{entry.chatKey}</div>}
      </TableCell>
      <TableCell>
        {entry.projectId === null ? "—" : <Badge variant="outline">{entry.projectId}</Badge>}
      </TableCell>
      <TableCell className="hidden max-w-md lg:table-cell">
        <code className="block truncate text-[11px] text-muted-foreground">{detail}</code>
      </TableCell>
    </TableRow>
  );
}

function AuditDetailDialog({
  entry,
  onClose,
  onOpenTrace,
}: {
  entry: AuditRecord;
  onClose: () => void;
  onOpenTrace?: (runId: string) => void;
}) {
  const formatted = useMemo(() => JSON.stringify(entry.detail, null, 2), [entry.detail]);
  const traceRunId = useMemo(() => extractRunId(entry.detail), [entry.detail]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(formatted);
      toast.success("审计详情 JSON 已复制");
    } catch {
      toast.error("复制失败，请手动选择内容");
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="break-all">{entry.action}</DialogTitle>
          <DialogDescription>
            {formatDate(entry.ts)} · {entry.actorQq ?? "system"} · {entry.chatKey ?? "无会话"} ·{" "}
            {entry.projectId ?? "无项目"}
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <pre className="max-h-[55vh] overflow-auto rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] p-3 pr-10 font-mono text-xs leading-5 text-[var(--code-fg)]">
            {formatted}
          </pre>
        </div>
        <DialogFooter>
          {traceRunId !== null && onOpenTrace !== undefined && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                onOpenTrace(traceRunId);
                onClose();
              }}
            >
              <Activity /> 查看对应 Trace
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void copy()}>
            <Copy /> 复制 JSON
          </Button>
          <Button size="sm" onClick={onClose}>
            <X /> 关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function extractRunId(detail: unknown): string | null {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return null;
  const value = (detail as Record<string, unknown>).runId;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
