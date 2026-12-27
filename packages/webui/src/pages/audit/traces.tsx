import { Activity, RefreshCw, RotateCcw, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { RunStatus, TraceListResponse, TraceSummary } from "@/api/types";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { PageHeader } from "@/components/common/page-header";
import { StatusBadge } from "@/components/common/status-badge";
import type { StatusTone } from "@/components/common/status-dot";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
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
import { formatMs, isActiveRunStatus } from "@/lib/trace-tree";
import { cn, formatCurrency, formatDate, formatNumber, shortId } from "@/lib/utils";
import { TraceDrawer } from "./trace-drawer";

const LIMITS = ["25", "50", "100", "200"] as const;

const STATUS_OPTIONS: Array<{ value: RunStatus; label: string; tone: StatusTone }> = [
  { value: "queued", label: "排队 (queued)", tone: "muted" },
  { value: "running", label: "运行中 (running)", tone: "info" },
  { value: "waiting_permission", label: "等待审批 (waiting_permission)", tone: "warn" },
  { value: "completed", label: "完成 (completed)", tone: "ok" },
  { value: "failed", label: "失败 (failed)", tone: "error" },
  { value: "cancelled", label: "已取消 (cancelled)", tone: "muted" },
  { value: "interrupted", label: "已中断 (interrupted)", tone: "warn" },
  { value: "rejected", label: "被拒绝 (rejected)", tone: "error" },
];

const RUN_STATUS_META = new Map(STATUS_OPTIONS.map((item) => [item.value, item]));

export function AuditTracesView({
  runId,
  onSelectRun,
  onCloseRun,
}: {
  runId: string | null;
  onSelectRun: (runId: string) => void;
  onCloseRun: () => void;
}) {
  const [limit, setLimit] = useState("50");
  const [offset, setOffset] = useState(0);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [actorInput, setActorInput] = useState("");
  const [actorQq, setActorQq] = useState("");
  const [status, setStatus] = useState("__all");
  const [projectId, setProjectId] = useState("__all");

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

  const rangeInvalid = from.length > 0 && to.length > 0 && from > to;

  const path = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", limit);
    params.set("offset", String(offset));
    if (status !== "__all") params.set("status", status);
    if (projectId !== "__all") params.set("projectId", projectId);
    if (actorQq.length > 0) params.set("actorQq", actorQq);
    if (from.length > 0) params.set("from", from);
    if (to.length > 0) params.set("to", to);
    return `/traces?${params.toString()}`;
  }, [limit, offset, status, projectId, actorQq, from, to]);

  const query = useApiQuery<TraceListResponse>(path, {
    keepPreviousData: true,
    intervalMs: (current) =>
      current?.entries.some((entry) => isActiveRunStatus(entry.status)) === true ? 10_000 : false,
  });
  const { data, error, loading, refresh } = query;

  const resetFilters = () => {
    setFrom("");
    setTo("");
    setActorInput("");
    setActorQq("");
    setStatus("__all");
    setProjectId("__all");
    setOffset(0);
  };

  const hasFilters =
    from.length > 0 ||
    to.length > 0 ||
    actorInput.trim().length > 0 ||
    status !== "__all" ||
    projectId !== "__all";

  const total = data?.total ?? 0;
  const entries = data?.entries ?? [];
  const projectOptions = useMemo(() => {
    const values = new Set(data?.projects ?? []);
    if (projectId !== "__all") values.add(projectId);
    return [...values].sort((left, right) => left.localeCompare(right));
  }, [data?.projects, projectId]);

  return (
    <div className="space-y-4">
      <PageHeader
        description="按 Agent 运行查看 LLM 步骤、工具/MCP 调用、审批与回复投递耗时；点击任意运行打开详情抽屉。"
        actions={
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
          </Button>
        }
      />

      <StaleQueryBanner query={query} label="运行追踪数据可能已过期" />

      <Card density="compact">
        <CardContent className="flex flex-wrap items-end gap-2 px-3 py-3">
          <div className="space-y-1">
            <label htmlFor="trace-from" className="block text-[11px] text-muted-foreground">
              开始日期
            </label>
            <Input
              id="trace-from"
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
            <label htmlFor="trace-to" className="block text-[11px] text-muted-foreground">
              结束日期
            </label>
            <Input
              id="trace-to"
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
            <label htmlFor="trace-status" className="block text-[11px] text-muted-foreground">
              状态
            </label>
            <Select
              value={status}
              onValueChange={(value) => {
                setStatus(value);
                setOffset(0);
              }}
            >
              <SelectTrigger id="trace-status" className="h-8 w-48 text-xs" aria-label="状态筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">全部状态</SelectItem>
                {STATUS_OPTIONS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="trace-project" className="block text-[11px] text-muted-foreground">
              项目
            </label>
            <Select
              value={projectId}
              onValueChange={(value) => {
                setProjectId(value);
                setOffset(0);
              }}
            >
              <SelectTrigger id="trace-project" className="h-8 w-40 text-xs" aria-label="项目筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">全部项目</SelectItem>
                {projectOptions.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="trace-actor" className="block text-[11px] text-muted-foreground">
              成员 QQ
            </label>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="trace-actor"
                inputMode="numeric"
                value={actorInput}
                onChange={(event) => setActorInput(event.target.value)}
                placeholder="全部"
                className="h-8 w-32 pl-8 text-xs"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor="trace-limit" className="block text-[11px] text-muted-foreground">
              每页条数
            </label>
            <Select
              value={limit}
              onValueChange={(value) => {
                setLimit(value);
                setOffset(0);
              }}
            >
              <SelectTrigger id="trace-limit" className="h-8 w-24 text-xs" aria-label="每页条数">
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
                title={hasFilters ? "没有匹配的运行追踪" : "还没有 Agent 运行追踪"}
                description={
                  hasFilters
                    ? "调整日期、状态、项目或成员筛选条件后重试。"
                    : "实际开始执行的 QQ run 会在这里生成 trace。"
                }
                icon={<Activity />}
              />
            ) : (
              <Table containerClassName="max-h-[calc(100vh-23rem)] overflow-auto">
                <TableHeader className="sticky top-0 z-10 bg-card/95">
                  <TableRow>
                    <TableHead className="hidden sm:table-cell">时间</TableHead>
                    <TableHead>Run</TableHead>
                    <TableHead className="hidden md:table-cell">项目</TableHead>
                    <TableHead className="hidden lg:table-cell">触发</TableHead>
                    <TableHead className="hidden xl:table-cell">Agent / Model</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead className="hidden md:table-cell">耗时</TableHead>
                    <TableHead className="hidden lg:table-cell">Tokens / Cost</TableHead>
                    <TableHead className="hidden md:table-cell">工具</TableHead>
                    <TableHead className="hidden xl:table-cell">Span</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((entry) => (
                    <TraceRunRow
                      key={entry.runId}
                      entry={entry}
                      selected={entry.runId === runId}
                      onOpen={() => onSelectRun(entry.runId)}
                    />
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

      {runId !== null && <TraceDrawer key={runId} runId={runId} onClose={onCloseRun} />}
    </div>
  );
}

function TraceRunRow({
  entry,
  selected,
  onOpen,
}: {
  entry: TraceSummary;
  selected: boolean;
  onOpen: () => void;
}) {
  const meta = RUN_STATUS_META.get(entry.status) ?? {
    label: entry.status,
    tone: "muted" as StatusTone,
  };
  const duration =
    entry.durationMs ?? (entry.finishedAt !== null ? entry.finishedAt - entry.startedAt : null);
  const tokens = entry.usage
    ? `${formatNumber(entry.usage.tokens.input)} / ${formatNumber(entry.usage.tokens.output)}`
    : "—";
  const trigger = entry.trigger;
  return (
    <TableRow
      className={cn(
        "cursor-pointer focus-visible:bg-primary/[0.06]",
        selected && "bg-primary/[0.06]",
      )}
      tabIndex={0}
      data-state={selected ? "selected" : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <TableCell className="hidden text-xs text-muted-foreground sm:table-cell">
        {formatDate(entry.startedAt)}
      </TableCell>
      <TableCell>
        <button
          type="button"
          className="rounded-md text-left font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          aria-label={`查看运行追踪：${entry.runId}`}
        >
          {shortId(entry.runId, 20)}
        </button>
        <div className="max-w-44 truncate font-mono text-[11px] text-muted-foreground">
          {entry.chatKey}
        </div>
      </TableCell>
      <TableCell className="hidden md:table-cell">
        <Badge variant="outline">{entry.projectId}</Badge>
      </TableCell>
      <TableCell className="hidden max-w-44 lg:table-cell">
        {trigger === null ? (
          "—"
        ) : (
          <span className="text-xs">
            {trigger.type}
            {trigger.keyword !== undefined && (
              <span className="block max-w-40 truncate text-[11px] text-muted-foreground">
                {trigger.keyword}
              </span>
            )}
          </span>
        )}
      </TableCell>
      <TableCell className="hidden max-w-56 xl:table-cell">
        <div className="truncate text-xs">{entry.agent ?? "—"}</div>
        <div className="truncate font-mono text-[11px] text-muted-foreground">
          {entry.model ?? "—"}
        </div>
      </TableCell>
      <TableCell>
        <StatusBadge tone={meta.tone} label={meta.label} />
      </TableCell>
      <TableCell className="hidden text-xs text-muted-foreground md:table-cell">
        {duration !== null ? formatMs(duration) : "进行中"}
      </TableCell>
      <TableCell className="hidden text-xs lg:table-cell">
        {entry.usage ? (
          <>
            <span className="block">{tokens}</span>
            <span className="block text-[11px] text-muted-foreground">
              {formatCurrency(entry.usage.cost)}
            </span>
          </>
        ) : (
          "—"
        )}
      </TableCell>
      <TableCell className="hidden text-xs md:table-cell">{entry.toolCount}</TableCell>
      <TableCell className="hidden text-xs text-muted-foreground xl:table-cell">
        {entry.spanCount}
      </TableCell>
    </TableRow>
  );
}
