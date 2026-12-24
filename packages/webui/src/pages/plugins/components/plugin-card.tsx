import {
  ChevronDown,
  ExternalLink,
  LoaderCircle,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Settings2,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { PluginInfo } from "@/api/types";
import { StatusBadge } from "@/components/common/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { cn, formatDate } from "@/lib/utils";

export interface PluginCardProps {
  plugin: PluginInfo;
  busy: boolean;
  configBusy: boolean;
  onToggle: (plugin: PluginInfo, enabled: boolean) => void;
  onConfigure: (plugin: PluginInfo) => void;
  onReload: (plugin: PluginInfo) => void;
  onRollback: (plugin: PluginInfo) => void;
  onUninstall: (plugin: PluginInfo) => void;
}

const GRADIENTS = [
  "from-violet-500 to-fuchsia-500",
  "from-fuchsia-500 to-rose-500",
  "from-sky-500 to-indigo-500",
  "from-emerald-500 to-teal-500",
  "from-amber-500 to-orange-500",
];

function gradientFor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return GRADIENTS[hash % GRADIENTS.length] ?? GRADIENTS[0] ?? "";
}

function PluginStatus({ status }: { status: PluginInfo["status"] }) {
  if (status === "loaded") return <StatusBadge tone="ok" label="已加载" />;
  if (status === "failed") return <StatusBadge tone="error" label="失败" />;
  if (status === "disabled") return <StatusBadge tone="muted" label="已禁用" />;
  return <StatusBadge tone="warn" label="已停止" />;
}

function sourceLabel(plugin: PluginInfo): string {
  if (plugin.managed) return "管理台托管";
  if (plugin.sourceKind === "package") return "包安装";
  return "本地目录";
}

function pagePath(plugin: PluginInfo, page: PluginInfo["admin"]["pages"][number]): string {
  return page.path ?? `/plugins/${encodeURIComponent(plugin.id)}/${encodeURIComponent(page.id)}`;
}

export function PluginCard({
  plugin,
  busy,
  configBusy,
  onToggle,
  onConfigure,
  onReload,
  onRollback,
  onUninstall,
}: PluginCardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const firstPage = plugin.admin.pages[0];

  return (
    <article
      data-slot="plugin-card"
      className="rounded-xl border border-border bg-card/55 p-3.5 shadow-[var(--shadow-soft)] backdrop-blur-xl transition-colors duration-150 hover:border-primary/25"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br text-sm font-bold text-white shadow-[var(--shadow-primary)]",
            gradientFor(plugin.id),
          )}
          aria-hidden="true"
        >
          {plugin.name.slice(0, 1).toUpperCase()}
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="truncate text-sm font-semibold">{plugin.name}</h3>
            <Badge variant="outline" className="font-mono">
              v{plugin.version}
            </Badge>
            <PluginStatus status={plugin.status} />
            <Badge variant="secondary">{sourceLabel(plugin)}</Badge>
            {busy && (
              <span
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
                role="status"
              >
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                操作进行中
              </span>
            )}
          </div>
          <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">
            {plugin.description ?? plugin.id}
          </p>
          {plugin.error !== null && (
            <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-[11px] leading-5 text-destructive">
              {plugin.error}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
          {firstPage !== undefined ? (
            <Button size="sm" asChild>
              <Link
                to={pagePath(plugin, firstPage)}
                aria-label={`打开 ${plugin.name} 页面（${firstPage.title}）`}
              >
                <ExternalLink /> 打开
              </Link>
            </Button>
          ) : null}
          <Button
            variant={firstPage === undefined ? "default" : "outline"}
            size="sm"
            disabled={configBusy || busy}
            onClick={() => onConfigure(plugin)}
          >
            <Settings2 /> 配置
          </Button>
          <Switch
            checked={plugin.status !== "disabled"}
            disabled={busy}
            aria-label={`${plugin.name} 启用开关`}
            onCheckedChange={(value) => onToggle(plugin, value)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                aria-label={`${plugin.name} 更多操作`}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem disabled={busy} onSelect={() => onReload(plugin)}>
                <RefreshCw /> 重新加载代码
              </DropdownMenuItem>
              {plugin.managed ? (
                <DropdownMenuItem disabled={busy} onSelect={() => onRollback(plugin)}>
                  <RotateCcw /> 回滚到上一版本
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={busy}
                onSelect={() => onUninstall(plugin)}
              >
                <Trash2 /> 卸载
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen} className="mt-2.5">
        <CollapsibleTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            className="group h-7 px-2 text-[11px] text-muted-foreground"
            aria-label={`查看 ${plugin.name} 技术详情`}
          >
            技术详情
            <ChevronDown className="transition-transform group-data-[state=open]:rotate-180" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-2 grid gap-x-6 gap-y-2 rounded-xl border border-border/70 bg-primary/[0.025] p-3 text-[11px] sm:grid-cols-2">
            <DetailRow label="组件" value={plugin.id} mono />
            <DetailRow label="API 版本" value={String(plugin.apiVersion || "-")} />
            <DetailRow label="来源路径" value={plugin.source} mono title={plugin.source} />
            <DetailRow
              label="加载时间"
              value={plugin.loadedAt === null ? "—" : formatDate(plugin.loadedAt)}
            />
            <DetailRow label="管理路由" value={`${plugin.admin.routes} 条`} />
            <div className="min-w-0">
              <p className="text-muted-foreground">命令与能力</p>
              <div className="mt-1 flex flex-wrap gap-1">
                {plugin.commands.length === 0 && plugin.capabilities.length === 0 && (
                  <span className="text-muted-foreground">—</span>
                )}
                {plugin.commands.map((command) => (
                  <Badge key={command} variant="secondary" className="font-mono">
                    !{command}
                  </Badge>
                ))}
                {plugin.capabilities.map((capability) => (
                  <Badge key={capability} variant="outline">
                    {capability}
                  </Badge>
                ))}
              </div>
            </div>
            {plugin.admin.pages.length > 0 && (
              <div className="sm:col-span-2">
                <p className="text-muted-foreground">管理页面</p>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {plugin.admin.pages.map((page) => (
                    <Button key={page.id} variant="outline" size="xs" asChild>
                      <Link to={pagePath(plugin, page)}>
                        <ExternalLink /> {page.title}
                      </Link>
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </article>
  );
}

function DetailRow({
  label,
  value,
  mono = false,
  title,
}: {
  label: string;
  value: string;
  mono?: boolean;
  title?: string;
}) {
  return (
    <div className="min-w-0">
      <p className="text-muted-foreground">{label}</p>
      <p
        className={cn("mt-0.5 truncate text-foreground", mono && "font-mono text-[10px]")}
        title={title ?? value}
      >
        {value}
      </p>
    </div>
  );
}
