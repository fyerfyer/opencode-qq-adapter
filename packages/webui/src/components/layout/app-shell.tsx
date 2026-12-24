import {
  Activity,
  AlertTriangle,
  Blocks,
  Bot,
  CheckCircle2,
  ChevronDown,
  FolderGit2,
  Gauge,
  LoaderCircle,
  LogOut,
  Menu,
  Moon,
  ScrollText,
  ServerCog,
  Settings,
  Sun,
  UsersRound,
  Wifi,
  WifiOff,
  XCircle,
} from "lucide-react";
import { useTheme } from "next-themes";
import { useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import type { MetaInfo, Overview } from "@/api/types";
import { useAuth } from "@/auth/auth-provider";
import { StatusBadge } from "@/components/common/status-badge";
import type { StatusTone } from "@/components/common/status-dot";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { useApiQuery } from "@/hooks/use-api-query";
import { cn, formatDate } from "@/lib/utils";

const navigation = [
  {
    label: "工作台",
    items: [
      { to: "/", label: "概览", icon: Gauge, end: true },
      { to: "/projects", label: "项目", icon: FolderGit2 },
      { to: "/access", label: "成员", icon: UsersRound },
    ],
  },
  {
    label: "运行",
    items: [
      { to: "/audit", label: "审计", icon: ScrollText },
      { to: "/usage", label: "用量", icon: Activity },
    ],
  },
  {
    label: "配置",
    items: [
      { to: "/agents", label: "Agents", icon: Bot },
      { to: "/plugins", label: "插件管理", icon: Blocks, end: true },
      { to: "/settings", label: "设置", icon: Settings },
    ],
  },
];

const titles: Record<string, string> = {
  "/": "概览",
  "/projects": "项目",
  "/access": "成员",
  "/agents": "Agents",
  "/audit": "审计",
  "/usage": "用量",
  "/plugins": "插件管理",
  "/roleplay": "Roleplay",
  "/settings": "设置",
};

export function AppShell() {
  const { session, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const overview = useApiQuery<Overview>("/overview", { intervalMs: 15_000 });
  const meta = useApiQuery<MetaInfo>("/meta", { intervalMs: 60_000 });

  const pluginPages =
    meta.data?.plugins.plugins.flatMap((plugin) =>
      plugin.status === "loaded" ? plugin.admin.pages.map((page) => ({ plugin, page })) : [],
    ) ?? [];
  const pluginPageTitle = pluginPages.find(
    ({ plugin, page }) =>
      page.path === location.pathname ||
      location.pathname === `/plugins/${plugin.id}` ||
      (page.kind === "iframe" && location.pathname.startsWith(`/plugins/${plugin.id}/${page.id}`)),
  )?.page.title;
  const isFrameRoute =
    location.pathname.startsWith("/plugins/") && location.pathname !== "/plugins";
  const pageTitle =
    pluginPageTitle ?? titles[location.pathname] ?? (isFrameRoute ? "插件页面" : "OpenCode QQ");

  const nav = (
    <SidebarNavigation
      version={meta.data?.version}
      username={session?.username ?? "admin"}
      onLogout={() => void logout()}
      onNavigate={() => setMobileOpen(false)}
    />
  );

  return (
    <div className="flex h-svh w-full overflow-hidden">
      <aside className="m-3 hidden w-60 shrink-0 rounded-2xl border border-border bg-card p-3 shadow-[var(--shadow-card)] backdrop-blur-xl md:flex md:flex-col">
        {nav}
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent
          side="left"
          className="w-[17.5rem] max-w-[85vw] gap-0 border-r border-border bg-card/95 p-3"
        >
          {nav}
        </SheetContent>
      </Sheet>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="shrink-0 px-4 pt-3 md:px-6 md:pt-4 lg:px-7">
          <header className="mx-auto flex h-14 w-full max-w-[1500px] items-center gap-2 rounded-full border border-white/70 bg-white/80 px-3 shadow-[0_18px_45px_-28px_rgba(124,92,252,0.55)] backdrop-blur-2xl dark:border-white/10 dark:bg-card/80 md:px-5">
            <Button
              variant="ghost"
              size="icon-sm"
              className="md:hidden"
              aria-label="打开导航"
              onClick={() => setMobileOpen(true)}
            >
              <Menu />
            </Button>
            <h1 className="min-w-0 flex-1 truncate px-1 text-[15px] font-semibold tracking-tight">
              {pageTitle}
            </h1>
            <GlobalHealth overview={overview} onNavigate={navigate} />
            <ThemeToggle />
          </header>
        </div>
        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {isFrameRoute ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-4 pt-2 md:px-6 md:pb-6 md:pt-3 lg:px-7">
              <Outlet />
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-[1500px] px-4 pb-4 pt-3 md:px-6 md:pb-6 md:pt-4 lg:px-7 lg:pb-7">
                <Outlet />
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

function SidebarNavigation({
  version,
  username,
  onLogout,
  onNavigate,
}: {
  version: string | undefined;
  username: string;
  onLogout: () => void;
  onNavigate: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <Link
        to="/"
        onClick={onNavigate}
        className="flex items-center gap-3 rounded-xl px-1.5 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex size-10 items-center justify-center rounded-2xl bg-[linear-gradient(135deg,#7C5CFC,#EC4899)] text-base font-bold text-white shadow-[0_8px_20px_-8px_rgba(124,92,252,.75)]">
          Q
        </div>
        <div className="min-w-0 leading-tight">
          <p className="truncate text-sm font-semibold">OpenCode QQ</p>
          <p className="truncate text-[11px] text-muted-foreground">本地控制台</p>
        </div>
      </Link>

      <nav aria-label="主导航" className="min-h-0 flex-1 space-y-4 overflow-y-auto px-0.5 py-1">
        {navigation.map((section) => (
          <div key={section.label}>
            <p className="px-3 pb-1.5 text-[10px] font-semibold tracking-[0.12em] text-muted-foreground/80 uppercase">
              {section.label}
            </p>
            <div className="space-y-1">
              {section.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  onClick={onNavigate}
                  className={({ isActive }) =>
                    cn(
                      "group flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      isActive
                        ? "bg-primary/12 text-primary shadow-[inset_0_0_0_1px_rgba(124,92,252,.18)]"
                        : "text-muted-foreground hover:bg-primary/8 hover:text-foreground",
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <item.icon className="size-4 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {isActive && (
                        <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
                      )}
                    </>
                  )}
                </NavLink>
              ))}
            </div>
          </div>
        ))}
      </nav>

      <div className="space-y-2 border-t border-border/70 pt-3">
        <div className="flex items-center justify-between gap-2 px-2 text-[11px] text-muted-foreground">
          <span>版本 {version ?? "—"}</span>
          <ThemeToggle sidebar />
        </div>
        <div className="flex items-center gap-2 rounded-xl bg-primary/[0.06] p-2">
          <Avatar className="size-8">
            <AvatarFallback className="bg-primary/15 text-xs font-semibold text-primary">
              {username.slice(0, 1).toUpperCase()}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1 leading-tight">
            <p className="truncate text-xs font-medium">{username}</p>
            <p className="truncate text-[10px] text-muted-foreground">管理员</p>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="退出登录"
            title="退出登录"
            onClick={onLogout}
          >
            <LogOut />
          </Button>
        </div>
      </div>
    </div>
  );
}

function healthMeta(overview: {
  data: Overview | null;
  error: string | null;
  loading: boolean;
  fetching: boolean;
}): {
  tone: StatusTone;
  label: string;
  icon: typeof CheckCircle2;
} {
  if (overview.data === null) {
    if (overview.error !== null) {
      return { tone: "error", label: "状态获取失败", icon: XCircle };
    }
    if (overview.loading || overview.fetching) {
      return { tone: "muted", label: "状态检查中", icon: LoaderCircle };
    }
    return { tone: "muted", label: "状态未知", icon: AlertTriangle };
  }
  if (overview.error !== null) {
    return { tone: "warn", label: "状态可能过期", icon: AlertTriangle };
  }
  const status = overview.data.status.status;
  if (status === "ok") return { tone: "ok", label: "运行正常", icon: CheckCircle2 };
  if (status === "degraded") return { tone: "warn", label: "部分降级", icon: AlertTriangle };
  return { tone: "error", label: "服务异常", icon: XCircle };
}

function GlobalHealth({
  overview,
  onNavigate,
}: {
  overview: ReturnType<typeof useApiQuery<Overview>>;
  onNavigate: (path: string) => void;
}) {
  const meta = healthMeta(overview);
  const data = overview.data;
  const Icon = meta.icon;
  const onebotLabel =
    data === null ? "状态未知" : data.status.onebot.connected ? "已连接" : "未连接";
  const opencodeLabel =
    data === null ? "状态未知" : data.status.opencode.healthy ? "正常" : "不可用";
  const statusText = `全局状态：${meta.label}${data === null ? "" : `；OneBot ${onebotLabel}；OpenCode ${opencodeLabel}`}`;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={statusText}
          className={cn(
            "inline-flex h-8 max-w-[58vw] items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap transition-colors duration-150 outline-none hover:bg-primary/[0.06] focus-visible:ring-2 focus-visible:ring-ring sm:gap-2",
            meta.tone === "error" && "text-destructive",
            meta.tone === "warn" && "text-amber-700 dark:text-amber-300",
            meta.tone === "ok" && "text-foreground",
          )}
        >
          <Icon
            className={cn(
              "size-3.5 shrink-0",
              meta.tone === "muted" && overview.fetching && "animate-spin",
              meta.tone === "ok" && "text-[var(--success)]",
              meta.tone === "warn" && "text-[var(--warning)]",
              meta.tone === "error" && "text-destructive",
              meta.tone === "muted" && "text-muted-foreground",
            )}
            aria-hidden="true"
          />
          <span className="truncate">{meta.label}</span>
          {data !== null && (
            <span className="hidden items-center gap-1.5 border-l border-border/80 pl-2 text-[11px] font-normal text-muted-foreground lg:inline-flex">
              <span>OneBot {onebotLabel}</span>
              <span className="opacity-50">·</span>
              <span>OpenCode {opencodeLabel}</span>
            </span>
          )}
          <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 p-4">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold">全局状态</p>
            <StatusBadge tone={meta.tone} label={meta.label} />
          </div>
          <p className="text-[11px] text-muted-foreground">
            {overview.dataUpdatedAt > 0
              ? `上次成功更新：${formatDate(overview.dataUpdatedAt)}`
              : "尚未成功获取状态"}
            {overview.fetching ? " · 刷新中…" : ""}
          </p>
        </div>

        {overview.error !== null && (
          <p
            role="alert"
            className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-xs leading-5"
          >
            最新刷新失败：{overview.error}
            {overview.dataUpdatedAt > 0 && (
              <> · 当前显示 {formatDate(overview.dataUpdatedAt)} 的缓存数据。</>
            )}
          </p>
        )}

        <div className="space-y-2 rounded-xl border border-border/70 bg-card/50 p-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-2 font-medium">
              {data?.status.onebot.connected === true ? (
                <Wifi className="size-3.5 text-[var(--success)]" aria-hidden="true" />
              ) : (
                <WifiOff className="size-3.5 text-muted-foreground" aria-hidden="true" />
              )}
              OneBot
            </span>
            <StatusBadge
              tone={data === null ? "muted" : data.status.onebot.connected ? "ok" : "warn"}
              label={onebotLabel}
            />
          </div>
          {data?.status.onebot.selfId !== null && data?.status.onebot.selfId !== undefined && (
            <p className="pl-5 text-[11px] text-muted-foreground">
              Bot QQ {data.status.onebot.selfId}
            </p>
          )}
          {data?.status.onebot.lastError !== null &&
            data?.status.onebot.lastError !== undefined && (
              <p className="pl-5 text-[11px] break-all text-destructive">
                {data.status.onebot.lastError}
              </p>
            )}

          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs">
            <span className="inline-flex items-center gap-2 font-medium">
              <ServerCog
                className={cn(
                  "size-3.5",
                  data?.status.opencode.healthy === true
                    ? "text-[var(--success)]"
                    : "text-muted-foreground",
                )}
                aria-hidden="true"
              />
              OpenCode
            </span>
            <StatusBadge
              tone={data === null ? "muted" : data.status.opencode.healthy ? "ok" : "error"}
              label={opencodeLabel}
            />
          </div>
          {data?.status.opencode.error !== null && data?.status.opencode.error !== undefined && (
            <p className="pl-5 text-[11px] break-all text-destructive">
              {data.status.opencode.error}
            </p>
          )}
        </div>

        <div className="flex gap-2">
          <Button size="sm" variant="outline" className="flex-1" onClick={() => onNavigate("/")}>
            查看概览
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="flex-1"
            onClick={() => onNavigate("/settings?tab=connections")}
          >
            连接设置
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ThemeToggle({ sidebar = false }: { sidebar?: boolean }) {
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={sidebar ? "切换主题（侧栏）" : "切换主题"}
      title={dark ? "切换到浅色主题" : "切换到深色主题"}
      onClick={() => setTheme(dark ? "light" : "dark")}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
