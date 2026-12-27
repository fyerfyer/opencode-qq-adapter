import {
  AlertTriangle,
  Brain,
  CheckCircle2,
  ChevronRight,
  Copy,
  Flag,
  Layers,
  Play,
  Puzzle,
  RefreshCw,
  Send,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  TraceDetailResponse,
  TraceSpanKind,
  TraceSpanRecord,
  TraceSpanStatus,
  TraceSummary,
} from "@/api/types";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import type { StatusTone } from "@/components/common/status-dot";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useApiQuery } from "@/hooks/use-api-query";
import {
  asNumber,
  asString,
  buildTraceTree,
  collectDefaultExpandedIds,
  collectExpandableIds,
  flattenTraceTree,
  formatMs,
  formatSpanTokens,
  isActiveRunStatus,
  type TraceTreeNode,
} from "@/lib/trace-tree";
import { cn, formatCurrency, formatDate, formatNumber, shortId } from "@/lib/utils";

const RUN_STATUS_META: Record<string, { label: string; tone: StatusTone }> = {
  queued: { label: "排队", tone: "muted" },
  running: { label: "运行中", tone: "info" },
  waiting_permission: { label: "等待审批", tone: "warn" },
  completed: { label: "完成", tone: "ok" },
  failed: { label: "失败", tone: "error" },
  cancelled: { label: "已取消", tone: "muted" },
  interrupted: { label: "已中断", tone: "warn" },
  rejected: { label: "被拒绝", tone: "error" },
};

const SPAN_STATUS_META: Record<TraceSpanStatus, { label: string; tone: StatusTone }> = {
  pending: { label: "等待", tone: "muted" },
  running: { label: "运行中", tone: "info" },
  waiting: { label: "等待中", tone: "warn" },
  ok: { label: "成功", tone: "ok" },
  error: { label: "失败", tone: "error" },
  cancelled: { label: "已取消", tone: "warn" },
};

const KIND_META: Record<TraceSpanKind, { icon: typeof Flag; className: string; label: string }> = {
  run: { icon: Flag, className: "bg-primary/15 text-primary", label: "Run" },
  stage: {
    icon: Layers,
    className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
    label: "阶段",
  },
  plugin: {
    icon: Puzzle,
    className: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
    label: "插件",
  },
  execution: {
    icon: Play,
    className: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
    label: "执行",
  },
  llm: {
    icon: Brain,
    className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    label: "LLM",
  },
  tool: {
    icon: Wrench,
    className: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
    label: "工具",
  },
  permission: {
    icon: ShieldCheck,
    className: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
    label: "权限",
  },
  delivery: {
    icon: Send,
    className: "bg-cyan-500/15 text-cyan-700 dark:text-cyan-200",
    label: "投递",
  },
};

const PHASE_LABELS: Array<{ key: string; label: string }> = [
  { key: "queueWaitMs", label: "队列等待" },
  { key: "lockMs", label: "目录锁" },
  { key: "sessionMs", label: "会话" },
  { key: "promptMs", label: "发送 Prompt" },
  { key: "waitMs", label: "Agent 等待" },
  { key: "collectMs", label: "收集响应" },
];

export function TraceDrawer({ runId, onClose }: { runId: string; onClose: () => void }) {
  const query = useApiQuery<TraceDetailResponse>(`/traces/${encodeURIComponent(runId)}`, {
    intervalMs: (current) =>
      current !== null && isActiveRunStatus(current.summary.status) ? 2_000 : false,
  });
  const { data, error, loading, refresh, fetching } = query;
  const roots = useMemo(() => (data !== null ? buildTraceTree(data.spans) : []), [data]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null);
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current || data === null) return;
    initializedRef.current = true;
    setExpanded(new Set(collectDefaultExpandedIds(roots)));
    setSelectedSpanId(roots[0]?.span.id ?? data.spans[0]?.id ?? null);
  }, [data, roots]);

  const toggleSpan = useCallback((spanId: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(spanId)) next.delete(spanId);
      else next.add(spanId);
      return next;
    });
  }, []);

  const copy = useCallback(async (value: string, message: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(message);
    } catch {
      toast.error("复制失败，请手动选择内容");
    }
  }, []);

  const rootSpan = useMemo(
    () => data?.spans.find((span) => span.kind === "run" && span.parentId === null) ?? null,
    [data],
  );
  const rootAttributes = rootSpan?.attributes ?? {};
  const sessionId = data?.run.sessionId ?? null;
  const summary = data?.summary ?? null;
  const selectedSpan = useMemo(
    () =>
      selectedSpanId === null
        ? null
        : (data?.spans.find((span) => span.id === selectedSpanId) ?? null),
    [data, selectedSpanId],
  );

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="flex h-full w-full flex-col gap-0 overflow-hidden border-l border-border bg-popover/95 p-0 shadow-[var(--shadow-card)] sm:max-w-[92vw] lg:max-w-[1080px]"
      >
        <SheetHeader className="shrink-0 space-y-1.5 border-b border-border/70 px-4 py-3 text-left sm:px-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <SheetTitle className="flex flex-wrap items-center gap-2 text-base">
                <span className="min-w-0 break-all">
                  Run <span className="font-mono text-sm font-semibold">{shortId(runId, 18)}</span>
                </span>
                {summary !== null && (
                  <StatusBadge
                    tone={(RUN_STATUS_META[summary.status]?.tone ?? "muted") as StatusTone}
                    label={RUN_STATUS_META[summary.status]?.label ?? summary.status}
                  />
                )}
                {rootAttributes.contentStored === true && (
                  <Badge variant="outline">内容已保存</Badge>
                )}
              </SheetTitle>
              <SheetDescription className="break-all text-xs text-muted-foreground">
                {summary !== null
                  ? `${summary.projectId} · ${summary.chatKey}${
                      summary.actorQq !== null ? ` · QQ ${summary.actorQq}` : ""
                    }`
                  : "Agent 运行调用树、LLM 步骤与投递耗时"}
              </SheetDescription>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                aria-label="复制 Run ID"
                onClick={() => void copy(runId, "Run ID 已复制")}
              >
                <Copy /> 复制 Run ID
              </Button>
              <Button
                variant="outline"
                size="sm"
                aria-label="复制 Session ID"
                disabled={sessionId === null}
                onClick={() => {
                  if (sessionId !== null) void copy(sessionId, "Session ID 已复制");
                }}
              >
                <Copy /> 复制 Session ID
              </Button>
              <Button
                variant="outline"
                size="sm"
                aria-label="刷新追踪"
                onClick={() => void refresh()}
              >
                <RefreshCw className={fetching ? "animate-spin" : undefined} /> 刷新
              </Button>
              <Button variant="ghost" size="sm" aria-label="关闭" onClick={onClose}>
                <X /> 关闭
              </Button>
            </div>
          </div>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-5 sm:py-4">
          <div className="space-y-4">
            <StaleQueryBanner query={query} label="运行追踪数据可能已过期" />
            {loading && data === null ? (
              <LoadingState rows={8} />
            ) : error !== null && data === null ? (
              <div className="space-y-3">
                <ErrorState title="无法加载运行追踪" message={error} />
                <div className="rounded-xl border border-border/70 bg-muted/30 p-3 text-xs leading-5 text-muted-foreground">
                  历史旧运行、被拒绝或取消排队的 run 不会生成 Trace
                  数据；请确认该运行已实际开始执行，或稍后重试。
                </div>
                <Button size="sm" variant="outline" onClick={() => void refresh()}>
                  <RefreshCw /> 重试
                </Button>
              </div>
            ) : data !== null && summary !== null ? (
              <>
                {summary.error !== null && summary.error.length > 0 && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
                  >
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="font-medium">运行失败</p>
                      <p className="break-all leading-5">{summary.error}</p>
                    </div>
                  </div>
                )}
                {summary.status === "interrupted" && summary.error === null && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2.5 text-xs"
                  >
                    <AlertTriangle
                      className="mt-0.5 size-4 shrink-0 text-warning"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 leading-5">
                      运行已中断{summary.stopReason !== null ? `：${summary.stopReason}` : ""}。
                    </div>
                  </div>
                )}
                <SummaryCard summary={summary} rootAttributes={rootAttributes} />
                <ContentCard summary={summary} rootAttributes={rootAttributes} />
                <PhasesCard rootAttributes={rootAttributes} />
                <TreeSection
                  roots={roots}
                  spans={data.spans}
                  expanded={expanded}
                  setExpanded={setExpanded}
                  toggleSpan={toggleSpan}
                  selectedSpan={selectedSpan}
                  onSelectSpan={setSelectedSpanId}
                />
                <div className="text-[11px] text-muted-foreground">
                  数据来源：本地 SQLite trace_spans；内容存储策略由 logging.store_prompt_content
                  控制。
                </div>
              </>
            ) : null}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function SummaryCard({
  summary,
  rootAttributes,
}: {
  summary: TraceSummary;
  rootAttributes: Record<string, unknown>;
}) {
  const trigger = summary.trigger;
  const usage = summary.usage;
  const active = isActiveRunStatus(summary.status);
  const elapsedMs =
    summary.durationMs ?? (active ? Math.max(0, Date.now() - summary.startedAt) : null);
  return (
    <Card density="compact">
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge
            tone={(RUN_STATUS_META[summary.status]?.tone ?? "muted") as StatusTone}
            label={RUN_STATUS_META[summary.status]?.label ?? summary.status}
          />
          {summary.stopReason !== null && (
            <Badge variant="outline">停止原因：{summary.stopReason}</Badge>
          )}
          {rootAttributes.truncated === true && <Badge variant="outline">属性已截断</Badge>}
        </div>
        <dl className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
          <SummaryItem label="开始时间" value={formatDate(summary.startedAt)} />
          <SummaryItem label="结束时间" value={formatDate(summary.finishedAt)} />
          <SummaryItem
            label={active ? "已运行" : "总耗时"}
            value={elapsedMs !== null ? formatMs(elapsedMs) : "—"}
          />
          <SummaryItem label="项目 / 会话" value={`${summary.projectId} · ${summary.chatKey}`} />
          <SummaryItem
            label="成员 QQ"
            value={summary.actorQq !== null ? String(summary.actorQq) : "—"}
          />
          <SummaryItem
            label="触发方式"
            value={
              trigger === null
                ? "—"
                : `${trigger.type}${trigger.keyword !== undefined ? ` · ${trigger.keyword}` : ""}`
            }
          />
          <SummaryItem label="Agent" value={summary.agent ?? "—"} />
          <SummaryItem label="Model" value={summary.model ?? "—"} />
        </dl>
        <div className="grid gap-2 text-xs sm:grid-cols-2">
          <div className="rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2">
            <p className="text-[11px] text-muted-foreground">Usage</p>
            {usage !== null ? (
              <p className="mt-0.5 break-all font-mono text-[11px]">
                {formatNumber(usage.tokens.input)} in / {formatNumber(usage.tokens.output)} out ·
                reasoning {formatNumber(usage.tokens.reasoning)} · cache{" "}
                {formatNumber(usage.tokens.cacheRead)} / {formatNumber(usage.tokens.cacheWrite)} ·{" "}
                {formatCurrency(usage.cost)}
              </p>
            ) : (
              <p className="mt-0.5 text-muted-foreground">—</p>
            )}
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2">
            <p className="text-[11px] text-muted-foreground">Run / Span / 工具</p>
            <p className="mt-0.5 break-all font-mono text-[11px]">
              {summary.runId} · {summary.spanCount} spans · {summary.toolCount} tools
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function SummaryItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-all font-medium">{value}</dd>
    </div>
  );
}

function ContentCard({
  summary,
  rootAttributes,
}: {
  summary: TraceSummary;
  rootAttributes: Record<string, unknown>;
}) {
  const contentStored = summary.contentStored || rootAttributes.contentStored === true;
  const userText = asString(rootAttributes.userText);
  const promptText = asString(rootAttributes.promptText);
  const replyText = asString(rootAttributes.replyText);
  const inputChars = asNumber(rootAttributes.inputChars);
  const promptChars = asNumber(rootAttributes.promptChars);
  const replyChars = asNumber(rootAttributes.replyChars);
  const hasPreview =
    contentStored && (userText !== null || promptText !== null || replyText !== null);
  return (
    <Card density="compact">
      <CardContent className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold">输入与最终回复</p>
          {rootAttributes.truncated === true && <Badge variant="outline">已截断</Badge>}
        </div>
        {hasPreview ? (
          <div className="space-y-2">
            {userText !== null && <PreviewBlock label="用户输入" text={userText} />}
            {promptText !== null && promptText !== userText && (
              <PreviewBlock label="注入后 Prompt" text={promptText} />
            )}
            {replyText !== null && <PreviewBlock label="最终回复" text={replyText} />}
          </div>
        ) : contentStored ? (
          <p className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            已开启内容保存，但本次运行没有可展示的文本预览。
            {inputChars !== null ? ` 输入 ${inputChars} 字` : ""}
            {replyChars !== null ? `，回复 ${replyChars} 字` : ""}。
          </p>
        ) : (
          <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5 text-xs leading-5">
            <p className="font-medium">内容未保存（logging.store_prompt_content=false）</p>
            <p className="mt-1 text-muted-foreground">
              默认只记录结构、字数、耗时、模型、工具名与错误摘要，不保存用户原文、最终回复或工具参数/结果原文。
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Badge variant="outline">输入 {inputChars ?? 0} 字</Badge>
              <Badge variant="outline">Prompt {promptChars ?? 0} 字</Badge>
              <Badge variant="outline">回复 {replyChars ?? 0} 字</Badge>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PreviewBlock({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <p className="mb-1 text-[11px] text-muted-foreground">{label}</p>
      <pre className="max-h-48 overflow-auto rounded-lg border border-[var(--code-border)] bg-[var(--code-bg)] p-2.5 font-mono text-[11px] leading-5 whitespace-pre-wrap break-words text-[var(--code-fg)]">
        {text}
      </pre>
    </div>
  );
}

function PhasesCard({ rootAttributes }: { rootAttributes: Record<string, unknown> }) {
  const phases = rootAttributes.phases;
  if (phases === null || typeof phases !== "object" || Array.isArray(phases)) return null;
  const record = phases as Record<string, unknown>;
  const items = PHASE_LABELS.map((item) => ({ ...item, value: asNumber(record[item.key]) }));
  if (!items.some((item) => item.value !== null)) return null;
  return (
    <Card density="compact">
      <CardContent className="space-y-2">
        <p className="text-xs font-semibold">阶段耗时</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {items.map((item) => (
            <div
              key={item.key}
              className="rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2 text-xs"
            >
              <p className="text-[11px] text-muted-foreground">{item.label}</p>
              <p className="mt-0.5 font-mono font-medium">
                {item.value !== null ? formatMs(item.value) : "—"}
              </p>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function TreeSection({
  roots,
  spans,
  expanded,
  setExpanded,
  toggleSpan,
  selectedSpan,
  onSelectSpan,
}: {
  roots: TraceTreeNode[];
  spans: TraceSpanRecord[];
  expanded: Set<string>;
  setExpanded: (next: Set<string>) => void;
  toggleSpan: (spanId: string) => void;
  selectedSpan: TraceSpanRecord | null;
  onSelectSpan: (spanId: string) => void;
}) {
  const flat = useMemo(() => flattenTraceTree(roots, expanded), [roots, expanded]);
  const rootStart = useMemo(() => {
    if (spans.length === 0) return 0;
    return Math.min(...spans.map((span) => span.startedAt));
  }, [spans]);
  const rootDuration = useMemo(() => {
    if (spans.length === 0) return 1;
    let latest = rootStart;
    for (const span of spans) {
      const end = span.endedAt ?? span.startedAt;
      if (end > latest) latest = end;
    }
    return Math.max(1, latest - rootStart);
  }, [spans, rootStart]);

  return (
    <Card density="compact">
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <p className="text-xs font-semibold">调用树 / 瀑布</p>
            <Badge variant="outline">{spans.length} spans</Badge>
          </div>
          {spans.length > 0 && (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="xs"
                onClick={() => setExpanded(new Set(collectExpandableIds(roots)))}
              >
                全部展开
              </Button>
              <Button variant="outline" size="xs" onClick={() => setExpanded(new Set())}>
                全部折叠
              </Button>
            </div>
          )}
        </div>
        {spans.length === 0 ? (
          <EmptyState
            compact
            title="没有可展示的 Span"
            description="该运行只有摘要信息，未记录到调用 span。"
          />
        ) : (
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_340px] xl:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0 space-y-2">
              <div
                className="rounded-xl border border-border/60 bg-card/50 p-1.5"
                role="tree"
                aria-label="运行 Span 树"
              >
                {flat.map(({ node, depth }) => (
                  <SpanTreeRow
                    key={node.span.id}
                    node={node}
                    depth={depth}
                    expanded={expanded.has(node.span.id)}
                    selected={selectedSpan?.id === node.span.id}
                    onToggle={() => toggleSpan(node.span.id)}
                    onSelect={() => onSelectSpan(node.span.id)}
                    rootStart={rootStart}
                    rootDuration={rootDuration}
                  />
                ))}
              </div>
              <p className="px-1 text-[11px] text-muted-foreground">
                点击 span 查看详情；点击箭头展开/折叠子节点。横条表示相对 Run 起始时间的耗时区间。
              </p>
            </div>
            <div className="min-w-0 lg:sticky lg:top-0 lg:self-start">
              {selectedSpan !== null ? (
                <SpanDetails span={selectedSpan} />
              ) : (
                <div className="rounded-xl border border-dashed border-border bg-muted/20 p-4 text-xs text-muted-foreground">
                  选择一个 span 查看详情与 attributes JSON。
                </div>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function SpanTreeRow({
  node,
  depth,
  expanded,
  selected,
  onToggle,
  onSelect,
  rootStart,
  rootDuration,
}: {
  node: TraceTreeNode;
  depth: number;
  expanded: boolean;
  selected: boolean;
  onToggle: () => void;
  onSelect: () => void;
  rootStart: number;
  rootDuration: number;
}) {
  const { span, children } = node;
  const hasChildren = children.length > 0;
  const kind = KIND_META[span.kind] ?? KIND_META.stage;
  const Icon = kind.icon;
  const status = SPAN_STATUS_META[span.status] ?? {
    label: span.status,
    tone: "muted" as StatusTone,
  };
  const attrs = span.attributes;
  const source = asString(attrs.source);
  const mcpServer = asString(attrs.mcpServer);
  const model = asString(attrs.model);
  const startOffset = Math.max(0, span.startedAt - rootStart);
  const endOffset = Math.max(startOffset, (span.endedAt ?? span.startedAt) - rootStart);
  const leftPct = Math.min(100, (startOffset / rootDuration) * 100);
  const widthPct = Math.max(
    1.5,
    Math.min(100 - leftPct, ((endOffset - startOffset) / rootDuration) * 100),
  );
  const subtitle = spanSubtitle(span);
  return (
    <div
      role="treeitem"
      tabIndex={-1}
      aria-level={depth + 1}
      aria-expanded={hasChildren ? expanded : undefined}
      aria-selected={selected}
      data-span-id={span.id}
      data-status={span.status}
      data-kind={span.kind}
      className={cn(
        "rounded-lg transition-colors",
        selected && "bg-primary/[0.08] ring-1 ring-primary/30",
      )}
    >
      <div
        className="flex min-w-0 items-center gap-1.5 py-1 pr-1.5"
        style={{ paddingLeft: `${depth * 14 + 4}px` }}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={`${expanded ? "折叠" : "展开"} ${span.name}`}
            aria-expanded={expanded}
            onClick={onToggle}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-primary/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight
              className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="size-6 shrink-0" aria-hidden="true" />
        )}
        <button
          type="button"
          onClick={onSelect}
          aria-label={`查看 span ${span.name}`}
          aria-pressed={selected}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-md",
              kind.className,
            )}
            title={kind.label}
          >
            <Icon className="size-3.5" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="min-w-0 truncate text-xs font-medium">{span.name}</span>
              {span.kind === "tool" && source === "mcp" && (
                <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                  MCP{mcpServer !== null ? ` · ${mcpServer}` : ""}
                </Badge>
              )}
              {span.kind === "llm" && model !== null && (
                <span className="truncate font-mono text-[10px] text-muted-foreground">
                  {model}
                </span>
              )}
              {span.kind === "permission" && (
                <span className="text-[10px] text-muted-foreground">
                  {span.status === "waiting" ? "等待审批" : spanSubtitle(span)}
                </span>
              )}
            </span>
            {subtitle.length > 0 && (
              <span className="block truncate text-[11px] text-muted-foreground">{subtitle}</span>
            )}
          </span>
          <span className="hidden w-24 shrink-0 sm:block" aria-hidden="true">
            <span className="relative block h-2 overflow-hidden rounded-full bg-muted/70">
              <span
                className={cn(
                  "absolute inset-y-0 rounded-full",
                  span.status === "error"
                    ? "bg-destructive/75"
                    : span.status === "cancelled" || span.status === "waiting"
                      ? "bg-warning/70"
                      : "bg-primary/60",
                )}
                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
              />
            </span>
          </span>
          <StatusBadge
            tone={status.tone}
            label={status.label}
            className="px-1.5 py-0 text-[10px]"
          />
          <span className="w-14 shrink-0 text-right font-mono text-[11px] text-muted-foreground">
            {formatMs(span.durationMs)}
          </span>
        </button>
      </div>
    </div>
  );
}

function spanSubtitle(span: TraceSpanRecord): string {
  const attrs = span.attributes;
  switch (span.kind) {
    case "llm": {
      const tokens = formatSpanTokens(attrs);
      const parts: string[] = [];
      if (tokens !== null) parts.push(tokens);
      const cost = asNumber(attrs.cost);
      if (cost !== null) parts.push(formatCurrency(cost));
      const finish = asString(attrs.finish);
      if (finish !== null) parts.push(`finish ${finish}`);
      return parts.join(" · ");
    }
    case "tool": {
      const parts: string[] = [];
      const source = asString(attrs.source);
      parts.push(source === "mcp" ? "MCP" : "tool");
      const inputChars = asNumber(attrs.inputChars);
      if (inputChars !== null) parts.push(`in ${inputChars}`);
      const outputChars = asNumber(attrs.outputChars);
      if (outputChars !== null) parts.push(`out ${outputChars}`);
      const executed = attrs.executed;
      if (executed === false) parts.push("未执行");
      if (asString(attrs.error) !== null) parts.push("失败");
      return parts.join(" · ");
    }
    case "permission": {
      const action = asString(attrs.action);
      const reply = asString(attrs.reply);
      const parts: string[] = [];
      if (action !== null) parts.push(action);
      if (reply !== null) parts.push(`reply ${reply}`);
      else if (span.status === "waiting") parts.push("等待审批");
      return parts.join(" · ");
    }
    case "delivery": {
      const segmentIndex = asNumber(attrs.segmentIndex);
      const parts: string[] = [];
      if (segmentIndex !== null) parts.push(`#${segmentIndex + 1}`);
      const chars = asNumber(attrs.chars);
      if (chars !== null) parts.push(`${chars} 字`);
      const bytes = asNumber(attrs.bytes);
      if (bytes !== null) parts.push(`${bytes} bytes`);
      const pluginId = asString(attrs.pluginId);
      if (pluginId !== null) parts.push(pluginId);
      const messageId = asString(attrs.messageId);
      if (messageId !== null) parts.push(`msg ${messageId}`);
      if (attrs.fallback === true) parts.push("默认发送");
      return parts.join(" · ");
    }
    case "plugin": {
      const pluginId = asString(attrs.pluginId);
      const plugins = Array.isArray(attrs.plugins)
        ? attrs.plugins.filter((item): item is string => typeof item === "string")
        : [];
      const segments = asNumber(attrs.segments);
      const parts: string[] = [];
      if (pluginId !== null) parts.push(pluginId);
      else if (plugins.length > 0) parts.push(plugins.join(", "));
      if (segments !== null) parts.push(`${segments} 段`);
      if (attrs.suppressed === true) parts.push("已抑制");
      if (asString(attrs.error) !== null) parts.push("失败");
      return parts.join(" · ");
    }
    case "execution": {
      const retries = asNumber(attrs.retries);
      return retries !== null && retries > 0 ? `retries ${retries}` : "";
    }
    case "run": {
      const parts: string[] = [];
      if (attrs.contentStored === false) parts.push("内容未保存");
      if (attrs.truncated === true) parts.push("已截断");
      return parts.join(" · ");
    }
    default: {
      const lockMs = asNumber(attrs.lockMs);
      if (lockMs !== null) return `lock ${formatMs(lockMs)}`;
      const injectedChars = asNumber(attrs.injectedChars);
      if (injectedChars !== null) return `注入 ${injectedChars} 字`;
      const sessionId = asString(attrs.sessionId);
      if (sessionId !== null) return sessionId;
      return "";
    }
  }
}

function SpanDetails({ span }: { span: TraceSpanRecord }) {
  const formatted = useMemo(() => JSON.stringify(span.attributes, null, 2), [span.attributes]);
  const status = SPAN_STATUS_META[span.status] ?? {
    label: span.status,
    tone: "muted" as StatusTone,
  };
  const error = asString(span.attributes.error);
  const previews = useMemo(() => {
    const attrs = span.attributes;
    const entries: Array<{ label: string; text: string }> = [];
    const add = (label: string, key: string): void => {
      const value = asString(attrs[key]);
      if (value !== null) entries.push({ label, text: value });
    };
    add("输入预览", "inputPreview");
    add("输出预览", "outputPreview");
    add("文本预览", "textPreview");
    add("回复预览", "replyText");
    add("用户输入预览", "userText");
    add("图片说明预览", "captionPreview");
    return entries;
  }, [span.attributes]);

  const copyJson = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(formatted);
      toast.success("Span JSON 已复制");
    } catch {
      toast.error("复制失败，请手动选择内容");
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/70 bg-card/80 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[11px] text-muted-foreground">Span 详情</p>
          <p className="mt-0.5 break-all font-mono text-xs font-semibold">{span.name}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{span.kind}</Badge>
            <StatusBadge tone={status.tone} label={status.label} />
            {span.attributes.truncated === true && <Badge variant="outline">已截断</Badge>}
            {span.attributes.contentStored === false && <Badge variant="outline">内容未保存</Badge>}
          </div>
        </div>
        <Button variant="outline" size="xs" onClick={() => void copyJson()}>
          <Copy /> 复制 JSON
        </Button>
      </div>
      {error !== null && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-2 text-xs break-all text-destructive"
        >
          错误：{error}
        </div>
      )}
      <dl className="grid grid-cols-2 gap-2 text-[11px]">
        <div className="rounded-lg border border-border/60 bg-muted/20 px-2 py-1.5">
          <dt className="text-muted-foreground">开始</dt>
          <dd className="mt-0.5 break-all font-mono">{formatDate(span.startedAt)}</dd>
        </div>
        <div className="rounded-lg border border-border/60 bg-muted/20 px-2 py-1.5">
          <dt className="text-muted-foreground">结束</dt>
          <dd className="mt-0.5 break-all font-mono">
            {span.endedAt !== null ? formatDate(span.endedAt) : "进行中"}
          </dd>
        </div>
        <div className="rounded-lg border border-border/60 bg-muted/20 px-2 py-1.5">
          <dt className="text-muted-foreground">耗时</dt>
          <dd className="mt-0.5 font-mono">{formatMs(span.durationMs)}</dd>
        </div>
        <div className="rounded-lg border border-border/60 bg-muted/20 px-2 py-1.5">
          <dt className="text-muted-foreground">Seq / Parent</dt>
          <dd className="mt-0.5 truncate font-mono">
            {span.seq} · {span.parentId !== null ? shortId(span.parentId, 12) : "root"}
          </dd>
        </div>
      </dl>
      {previews.map((item) => (
        <div key={item.label}>
          <p className="mb-1 text-[11px] text-muted-foreground">{item.label}</p>
          <pre className="max-h-48 overflow-auto rounded-lg border border-[var(--code-border)] bg-[var(--code-bg)] p-2.5 font-mono text-[11px] leading-5 whitespace-pre-wrap break-words text-[var(--code-fg)]">
            {item.text}
          </pre>
        </div>
      ))}
      <div>
        <p className="mb-1 text-[11px] text-muted-foreground">Attributes JSON</p>
        <pre className="max-h-80 overflow-auto rounded-lg border border-[var(--code-border)] bg-[var(--code-bg)] p-2.5 font-mono text-[11px] leading-5 whitespace-pre-wrap break-words text-[var(--code-fg)]">
          {formatted}
        </pre>
      </div>
      {span.attributes.contentStored === false && (
        <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          隐私模式：仅记录结构、计数、耗时与错误摘要，未写入内容原文。
        </p>
      )}
    </div>
  );
}
