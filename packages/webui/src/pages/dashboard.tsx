import {
  Activity,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock3,
  RefreshCw,
  ScrollText,
  ServerCog,
  ShieldAlert,
  Wifi,
  WifiOff,
} from "lucide-react";
import { Link } from "react-router-dom";
import type { Overview } from "@/api/types";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { Metric } from "@/components/common/metric";
import { PageHeader } from "@/components/common/page-header";
import { StatusBadge } from "@/components/common/status-badge";
import { StatusDot, type StatusTone } from "@/components/common/status-dot";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useApiQuery } from "@/hooks/use-api-query";
import { formatCurrency, formatDate, formatDuration, formatNumber, shortId } from "@/lib/utils";

export function DashboardPage() {
  const query = useApiQuery<Overview>("/overview", { intervalMs: 15_000 });
  const { data, error, loading, refresh } = query;

  if (loading && data === null) return <LoadingState rows={8} />;
  if (error !== null && data === null) {
    return (
      <ErrorState
        message={error}
        action={
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCw /> 重试
          </Button>
        }
      />
    );
  }
  if (data === null) return null;

  const usage = data.usageToday.reduce(
    (total, row) => ({
      prompts: total.prompts + row.prompts,
      tokens: total.tokens + row.inputTokens + row.outputTokens,
      cost: total.cost + row.costUsd,
    }),
    { prompts: 0, tokens: 0, cost: 0 },
  );
  const runs = dedupeRuns([...data.activeRuns, ...data.recentRuns]).slice(0, 10);
  const status = data.status;
  const healthLabel =
    status.status === "ok" ? "正常" : status.status === "degraded" ? "降级" : "异常";
  const healthTone: StatusTone =
    status.status === "ok" ? "ok" : status.status === "degraded" ? "warn" : "error";

  return (
    <div className="space-y-4">
      <PageHeader
        description="Bridge、OneBot、OpenCode 的实时概览，以及今天的运行与待审批。"
        actions={
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
          </Button>
        }
      />

      <StaleQueryBanner query={query} label="概览数据可能已过期" />

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Metric
          label="服务健康"
          value={healthLabel}
          hint={`v${data.version} · 运行 ${formatDuration(status.uptimeSec)}`}
          icon={<ServerCog />}
          tone={healthTone === "ok" ? "ok" : healthTone === "warn" ? "warn" : "error"}
        />
        <Metric
          label="OneBot"
          value={status.onebot.connected ? "已连接" : "未连接"}
          hint={
            status.onebot.selfId !== null
              ? `Bot ${status.onebot.selfId}`
              : (status.onebot.lastError ?? "等待 NapCat")
          }
          icon={status.onebot.connected ? <Wifi /> : <WifiOff />}
          tone={status.onebot.connected ? "ok" : "warn"}
        />
        <Metric
          label="今日运行"
          value={formatNumber(usage.prompts)}
          hint={`${formatNumber(usage.tokens)} tokens · ${formatCurrency(usage.cost)}`}
          icon={<Clock3 />}
        />
        <Metric
          label="待审批"
          value={formatNumber(data.counts.pendingApprovals)}
          hint={`${data.counts.activeRuns} 个活跃 run · ${data.counts.conversations} 个会话`}
          icon={<ShieldAlert />}
          tone={data.counts.pendingApprovals > 0 ? "warn" : "default"}
        />
      </div>

      <Collapsible>
        <div className="overflow-hidden rounded-[26px] border border-white/70 bg-white/80 shadow-[0_18px_45px_-28px_rgba(124,92,252,0.65)] backdrop-blur-2xl dark:border-white/10 dark:bg-card/80">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="group flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-150 hover:bg-primary/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-5"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/12 text-primary">
                <Activity className="size-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 text-sm font-semibold tracking-tight">健康详情</span>
              <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <StatusDot tone={healthTone} pulse={healthTone === "ok"} />
                <span>
                  {healthTone === "ok"
                    ? "本地服务已连接"
                    : healthTone === "warn"
                      ? "部分服务降级"
                      : "服务异常"}
                </span>
              </span>
              <ChevronDown
                className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=open]:rotate-180"
                aria-hidden="true"
              />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="grid gap-3 border-t border-border/50 px-4 py-3 sm:grid-cols-2 sm:px-5 xl:grid-cols-4">
              <HealthItem
                label="OpenCode"
                tone={status.opencode.healthy ? "ok" : "error"}
                statusLabel={status.opencode.healthy ? "正常" : "不可用"}
                detail={
                  status.opencode.healthy
                    ? `${status.opencode.version ?? "unknown"} · ${status.opencode.url ?? "discovered"}`
                    : (status.opencode.error ?? "不可用")
                }
              />
              <HealthItem
                label="事件流"
                tone={data.agentEvents.connected ? "ok" : "error"}
                statusLabel={data.agentEvents.connected ? "已连接" : "未连接"}
                detail={
                  data.agentEvents.connected
                    ? `最近事件 ${formatDate(data.agentEvents.lastEventAt)}`
                    : (data.agentEvents.lastError ?? "未连接")
                }
              />
              <HealthItem
                label="SQLite"
                tone={status.db.ok ? "ok" : "error"}
                statusLabel={status.db.ok ? "正常" : "异常"}
                detail={status.db.ok ? "可读写" : "数据库异常"}
              />
              <HealthItem
                label="队列"
                tone={status.queue.active > 0 || status.queue.depth > 0 ? "info" : "muted"}
                statusLabel={
                  status.queue.depth > 0 ? "排队中" : status.queue.active > 0 ? "处理中" : "空闲"
                }
                detail={`${status.queue.active} 活跃 · ${status.queue.depth} 排队`}
              />
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)]">
        <Card density="compact" className="min-w-0">
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div>
              <CardTitle>运行状态</CardTitle>
              <CardDescription>当前活跃与最近完成的 run。</CardDescription>
            </div>
            <Badge variant="outline">{runs.length} 条</Badge>
          </CardHeader>
          <CardContent className="px-2">
            {runs.length === 0 ? (
              <EmptyState
                compact
                title="还没有运行记录"
                description="QQ 触发一次 Agent 运行后，这里会显示状态与 session。"
                icon={<Clock3 />}
              />
            ) : (
              <Table containerClassName="max-h-[28rem] overflow-auto">
                <TableHeader className="sticky top-0 z-10 bg-card/95 backdrop-blur-xl">
                  <TableRow>
                    <TableHead>Run</TableHead>
                    <TableHead>项目</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead className="hidden md:table-cell">Session</TableHead>
                    <TableHead className="text-right">开始时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((run) => (
                    <TableRow key={run.id}>
                      <TableCell>
                        <div className="font-mono text-xs">{shortId(run.id, 12)}</div>
                        <div className="text-[11px] text-muted-foreground">{run.chatKey}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{run.projectId}</Badge>
                      </TableCell>
                      <TableCell>
                        <RunBadge status={run.status} />
                      </TableCell>
                      <TableCell className="hidden max-w-40 md:table-cell">
                        <code className="block truncate text-[11px] text-muted-foreground">
                          {run.sessionId === null ? "—" : shortId(run.sessionId, 14)}
                        </code>
                      </TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">
                        {formatDate(run.startedAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          <Card density="compact" className="min-w-0">
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <CardTitle>待审批</CardTitle>
              <Badge variant={data.pendingApprovals.length > 0 ? "default" : "outline"}>
                {data.pendingApprovals.length} 项
              </Badge>
            </CardHeader>
            <CardContent>
              {data.pendingApprovals.length === 0 ? (
                <EmptyState
                  compact
                  title="当前没有待审批请求"
                  description="审批仍在 QQ 内完成，这里只做只读展示。"
                  icon={<CheckCircle2 />}
                />
              ) : (
                <div className="space-y-1.5">
                  {data.pendingApprovals.map((approval) => (
                    <div
                      key={approval.id}
                      className="rounded-xl border border-warning/25 bg-warning/[0.06] p-2.5 transition-colors hover:bg-warning/10"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Badge variant="outline">{approval.action}</Badge>
                        <span className="text-[11px] text-muted-foreground">
                          {formatDate(approval.requestedAt)}
                        </span>
                      </div>
                      <p className="mt-1.5 line-clamp-2 text-xs leading-5">
                        {approval.resources.join(", ") || approval.message || "等待处理"}
                      </p>
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        {approval.chatKey} · {approval.projectId}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card density="compact" className="min-w-0">
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle>最近审计</CardTitle>
                <CardDescription>配置、运行与登录事件。</CardDescription>
              </div>
              <Button asChild variant="ghost" size="sm">
                <Link to="/audit">
                  全部 <ArrowRight />
                </Link>
              </Button>
            </CardHeader>
            <CardContent>
              {data.recentAudit.length === 0 ? (
                <EmptyState
                  compact
                  title="暂无审计记录"
                  description="管理操作与运行事件会记录在这里。"
                  icon={<ScrollText />}
                />
              ) : (
                <div className="space-y-0.5">
                  {data.recentAudit.slice(0, 7).map((entry) => {
                    const failed =
                      entry.action.includes("failed") || entry.action.includes("denied");
                    return (
                      <Link
                        key={entry.id}
                        to="/audit"
                        className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors duration-150 hover:bg-primary/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <StatusDot tone={failed ? "error" : "info"} />
                        <span className="sr-only">{failed ? "失败事件" : "普通事件"}</span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium">{entry.action}</p>
                          <p className="truncate text-[11px] text-muted-foreground">
                            {entry.actorQq ?? "system"} · {formatDate(entry.ts)}
                          </p>
                        </div>
                      </Link>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

function HealthItem({
  label,
  tone,
  statusLabel,
  detail,
}: {
  label: string;
  tone: StatusTone;
  statusLabel: string;
  detail: string;
}) {
  return (
    <div className="rounded-xl border border-border/70 bg-card/40 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium">{label}</p>
        <StatusBadge tone={tone} label={statusLabel} />
      </div>
      <p className="mt-1 truncate text-[11px] text-muted-foreground" title={detail}>
        {detail}
      </p>
    </div>
  );
}

function dedupeRuns<T extends { id: string }>(runs: T[]): T[] {
  const seen = new Set<string>();
  return runs.filter((run) => {
    if (seen.has(run.id)) return false;
    seen.add(run.id);
    return true;
  });
}

const runStatuses: Record<string, { label: string; tone: StatusTone }> = {
  queued: { label: "排队", tone: "muted" },
  running: { label: "运行中", tone: "info" },
  waiting_permission: { label: "等待审批", tone: "warn" },
  completed: { label: "完成", tone: "ok" },
  failed: { label: "失败", tone: "error" },
  cancelled: { label: "已取消", tone: "muted" },
  interrupted: { label: "已中断", tone: "warn" },
  rejected: { label: "被拒绝", tone: "error" },
};

export function RunBadge({ status }: { status: string }) {
  const item = runStatuses[status] ?? {
    label: status,
    tone: "muted" as StatusTone,
  };
  return <StatusBadge tone={item.tone} label={item.label} />;
}
