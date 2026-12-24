import { Coins, Cpu, MessageSquare, RefreshCw } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { UsageDayTotal, UsageResponse } from "@/api/types";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { Metric } from "@/components/common/metric";
import { PageHeader } from "@/components/common/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { formatCurrency, formatNumber } from "@/lib/utils";

export function UsagePage() {
  const today = useMemo(() => todayKey(), []);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [actor, setActor] = useState("__all");
  const [project, setProject] = useState("__all");

  const path = useMemo(() => {
    const params = new URLSearchParams({ from, to });
    if (actor !== "__all") params.set("actorQq", actor);
    if (project !== "__all") params.set("projectId", project);
    return `/usage?${params.toString()}`;
  }, [from, to, actor, project]);

  const query = useApiQuery<UsageResponse>(path, { keepPreviousData: true });
  const { data, error, loading, refresh } = query;
  const rangeInvalid = from.length > 0 && to.length > 0 && from > to;

  if (loading && data === null) return <LoadingState rows={6} />;
  if (error !== null && data === null) {
    return (
      <ErrorState
        message={error}
        action={
          <Button size="sm" onClick={() => void refresh()}>
            <RefreshCw /> 重试
          </Button>
        }
      />
    );
  }
  if (data === null) return null;

  const actorOptions = mergeOptions(data.actors.map(String), actor === "__all" ? [] : [actor]);
  const projectOptions = mergeOptions(
    data.projects.filter((item) => item.length > 0),
    project === "__all" ? [] : [project],
  );
  const totalCost = data.total.costUsd;
  const totalPrompts = data.total.prompts;

  return (
    <div className="space-y-4">
      <PageHeader
        description="按天聚合的 prompt、token 与成本；支持日期范围、成员和项目筛选。"
        actions={
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
          </Button>
        }
      />

      <StaleQueryBanner query={query} label="用量数据可能已过期" />

      <Card density="compact">
        <CardContent className="flex flex-wrap items-end gap-2 px-3 py-3">
          <div className="space-y-1">
            <label htmlFor="usage-from" className="block text-[11px] text-muted-foreground">
              开始日期
            </label>
            <Input
              id="usage-from"
              type="date"
              value={from}
              max={to.length > 0 ? to : undefined}
              onChange={(event) => setFrom(event.target.value)}
              className="h-8 w-36 text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="usage-to" className="block text-[11px] text-muted-foreground">
              结束日期
            </label>
            <Input
              id="usage-to"
              type="date"
              value={to}
              min={from.length > 0 ? from : undefined}
              onChange={(event) => setTo(event.target.value)}
              className="h-8 w-36 text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="usage-actor" className="block text-[11px] text-muted-foreground">
              成员
            </label>
            <Select value={actor} onValueChange={setActor}>
              <SelectTrigger id="usage-actor" className="h-8 w-36 text-xs" aria-label="成员筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">全部成员</SelectItem>
                {actorOptions.map((value) => (
                  <SelectItem key={value} value={value}>
                    成员 {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="usage-project" className="block text-[11px] text-muted-foreground">
              项目
            </label>
            <Select value={project} onValueChange={setProject}>
              <SelectTrigger id="usage-project" className="h-8 w-40 text-xs" aria-label="项目筛选">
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
          <div className="ml-auto flex items-center gap-2">
            <Badge variant="outline">
              {data.from === data.to ? data.from : `${data.from} ~ ${data.to}`}
            </Badge>
          </div>
        </CardContent>
      </Card>

      {rangeInvalid && (
        <p role="alert" className="text-xs text-destructive">
          开始日期不能晚于结束日期。
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Metric label="Prompts" value={formatNumber(data.total.prompts)} icon={<MessageSquare />} />
        <Metric label="Input tokens" value={formatNumber(data.total.inputTokens)} icon={<Cpu />} />
        <Metric
          label="Output tokens"
          value={formatNumber(data.total.outputTokens)}
          icon={<Cpu />}
        />
        <Metric label="Cost" value={formatCurrency(totalCost)} icon={<Coins />} tone="primary" />
      </div>

      <Card density="compact">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>每日趋势</CardTitle>
            <CardDescription>按日汇总；有成本时展示成本趋势，否则展示 tokens。</CardDescription>
          </div>
          <Badge variant="outline">{data.days.length} 天</Badge>
        </CardHeader>
        <CardContent>
          {data.days.length === 0 ? (
            <EmptyState
              compact
              title="日期范围内没有用量"
              description="运行一次 prompt 后会出现每日趋势。"
              icon={<Coins />}
            />
          ) : (
            <UsageTrendChart days={data.days} />
          )}
        </CardContent>
      </Card>

      <Card density="compact">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>用量明细</CardTitle>
            <CardDescription>按日期、用户与项目拆分。</CardDescription>
          </div>
          <Badge variant="outline">{data.rows.length} 行</Badge>
        </CardHeader>
        <CardContent className="px-2 pb-2">
          {data.rows.length === 0 ? (
            <EmptyState
              compact
              title="没有用量记录"
              description="调整日期或筛选条件，或等待新的 prompt 运行。"
              icon={<Coins />}
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>日期</TableHead>
                  <TableHead>用户</TableHead>
                  <TableHead>项目</TableHead>
                  <TableHead className="text-right">Prompts</TableHead>
                  <TableHead className="text-right">Input</TableHead>
                  <TableHead className="text-right">Output</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="w-40">占比</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.rows.map((row) => {
                  const share =
                    totalCost > 0
                      ? row.costUsd / totalCost
                      : totalPrompts > 0
                        ? row.prompts / totalPrompts
                        : 0;
                  const percent = Math.max(0, Math.min(100, share * 100));
                  return (
                    <TableRow key={`${row.day}-${row.actorQq ?? "all"}-${row.projectId ?? "all"}`}>
                      <TableCell className="font-mono text-xs">{row.day}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {row.actorQq === null ? "全部" : row.actorQq}
                      </TableCell>
                      <TableCell>
                        {row.projectId === null || row.projectId === "" ? (
                          <span className="text-muted-foreground">全部</span>
                        ) : (
                          row.projectId
                        )}
                      </TableCell>
                      <TableCell className="text-right">{formatNumber(row.prompts)}</TableCell>
                      <TableCell className="text-right">{formatNumber(row.inputTokens)}</TableCell>
                      <TableCell className="text-right">{formatNumber(row.outputTokens)}</TableCell>
                      <TableCell className="text-right font-medium">
                        {formatCurrency(row.costUsd)}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-[linear-gradient(90deg,var(--primary),var(--accent))]"
                              style={{ width: `${percent > 0 ? Math.max(3, percent) : 0}%` }}
                            />
                          </div>
                          <span className="w-11 text-right text-[11px] text-muted-foreground">
                            {percent.toFixed(1)}%
                          </span>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function UsageTrendChart({ days }: { days: UsageDayTotal[] }) {
  const gradientId = `usage-gradient-${useId().replace(/:/g, "")}`;
  const maxCost = Math.max(...days.map((day) => day.costUsd), 0);
  const useCost = maxCost > 0;
  const values = days.map((day) => (useCost ? day.costUsd : day.inputTokens + day.outputTokens));
  const maxValue = Math.max(...values, 0);
  const width = 720;
  const height = 180;
  const padX = 24;
  const padTop = 16;
  const padBottom = 22;
  const count = days.length;
  const pointX = (index: number) =>
    count <= 1 ? width / 2 : padX + (index / (count - 1)) * (width - padX * 2);
  const pointY = (value: number) =>
    maxValue <= 0
      ? height - padBottom
      : height - padBottom - (value / maxValue) * (height - padTop - padBottom);
  const points = days.map((day, index) => ({
    day,
    x: pointX(index),
    y: pointY(values[index] ?? 0),
    value: values[index] ?? 0,
  }));
  const linePath = points
    .map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(1)},${point.y.toFixed(1)}`)
    .join(" ");
  const first = points[0];
  const last = points[points.length - 1];
  const areaPath =
    first !== undefined && last !== undefined
      ? `${linePath} L${last.x.toFixed(1)},${height - padBottom} L${first.x.toFixed(1)},${height - padBottom} Z`
      : "";
  const summary = `每日${useCost ? "成本" : " tokens"}趋势，共 ${count} 天，最高 ${useCost ? formatCurrency(maxValue) : formatNumber(maxValue)}`;

  return (
    <div className="space-y-1.5">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={summary}
        className="h-44 w-full overflow-visible"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.35" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75, 1].map((fraction) => (
          <line
            key={fraction}
            x1={padX}
            x2={width - padX}
            y1={padTop + (height - padTop - padBottom) * fraction}
            y2={padTop + (height - padTop - padBottom) * fraction}
            stroke="var(--border)"
            strokeDasharray="4 4"
          />
        ))}
        {areaPath.length > 0 && <path d={areaPath} fill={`url(#${gradientId})`} />}
        {linePath.length > 0 && (
          <path
            d={linePath}
            fill="none"
            stroke="var(--primary)"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {points.map((point) => (
          <circle
            key={point.day.day}
            cx={point.x}
            cy={point.y}
            r="3.5"
            fill="var(--background)"
            stroke="var(--primary)"
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
          >
            <title>
              {point.day.day} · {formatCurrency(point.day.costUsd)} ·{" "}
              {formatNumber(point.day.prompts)} prompts
            </title>
          </circle>
        ))}
      </svg>
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span>{days[0]?.day}</span>
        {days.length > 2 && <span>{days[Math.floor(days.length / 2)]?.day}</span>}
        <span>{days[days.length - 1]?.day}</span>
      </div>
    </div>
  );
}

function mergeOptions(options: string[], selected: string[]): string[] {
  const result = [...options];
  for (const value of selected) {
    if (!result.includes(value)) result.push(value);
  }
  return result;
}

function todayKey(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}
