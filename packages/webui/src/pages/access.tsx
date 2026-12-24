import {
  AlertTriangle,
  Info,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UsersRound,
} from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { AccessSnapshot, ProjectRecord, UserRecord } from "@/api/types";
import { ConfirmDelete } from "@/components/common/confirm-delete";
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
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";

type DialogState = { kind: "user"; user?: UserRecord } | null;
type RoleFilter = "all" | UserRecord["role"];

const ROLE_LABELS: Record<UserRecord["role"], string> = {
  owner: "所有者",
  admin: "管理员",
  member: "使用者",
};

const ROLE_HINTS: Record<UserRecord["role"], string> = {
  owner: "所有者拥有全部管理权限。",
  admin: "管理员可以管理配置、成员、插件与审计。",
  member: "使用者可以对话、切换已授权项目并使用已安装扩展。",
};

export function AccessPage() {
  const query = useApiQuery<AccessSnapshot>("/access");
  const invalidate = useApiInvalidate();
  const { data, error, loading, refresh } = query;
  const [dialog, setDialog] = useState<DialogState>(null);
  const [keyword, setKeyword] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");

  const save = async (path: string, body: unknown) => {
    try {
      await api.put(path, body, data?.configHash ?? undefined);
      toast.success("成员配置已保存并热加载");
      setDialog(null);
      await invalidate(["/access", "/meta", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const remove = async (path: string) => {
    try {
      await api.delete(path, data?.configHash ?? undefined);
      toast.success("已删除");
      await invalidate(["/access", "/meta", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const visibleProjects = useMemo(
    () => (data?.projects ?? []).filter((project) => !project.hidden),
    [data?.projects],
  );
  const filteredUsers = useMemo(() => {
    const target = keyword.trim().toLowerCase();
    return (data?.users ?? []).filter((user) => {
      if (roleFilter !== "all" && user.role !== roleFilter) return false;
      if (target.length === 0) return true;
      return (
        user.qq.includes(target) ||
        (user.note ?? "").toLowerCase().includes(target) ||
        user.projects.some((project) => project.toLowerCase().includes(target))
      );
    });
  }, [data?.users, keyword, roleFilter]);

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

  return (
    <div className="space-y-4">
      <PageHeader
        description="每个 QQ 只有一套权限：私聊和群聊都按这里配置执行；未列出的用户会被忽略。"
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void refresh()}>
              <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
            </Button>
            <Button size="sm" onClick={() => setDialog({ kind: "user" })}>
              <Plus /> 添加成员
            </Button>
          </>
        }
      />

      <StaleQueryBanner query={query} label="成员与权限数据可能已过期" />

      {data.warnings.length > 0 && (
        <p className="flex items-start gap-1.5 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-5 text-amber-800 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>配置警告：{data.warnings.join("；")}</span>
        </p>
      )}

      <p className="flex items-start gap-1.5 text-xs leading-5 text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0 text-[var(--info)]" aria-hidden="true" />
        群聊无需额外配置：已添加成员在群里各自使用独立会话；未添加的 QQ 不会响应。
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索 QQ、备注或项目"
            aria-label="搜索成员"
            className="pl-9"
          />
        </div>
        <Select value={roleFilter} onValueChange={(value) => setRoleFilter(value as RoleFilter)}>
          <SelectTrigger className="w-32" aria-label="按身份过滤">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部身份</SelectItem>
            <SelectItem value="owner">所有者</SelectItem>
            <SelectItem value="admin">管理员</SelectItem>
            <SelectItem value="member">使用者</SelectItem>
          </SelectContent>
        </Select>
        <Badge variant="outline">{filteredUsers.length} 位成员</Badge>
      </div>

      <Card density="compact">
        <CardContent className="px-2">
          {filteredUsers.length === 0 ? (
            <EmptyState
              compact
              title={data.users.length === 0 ? "还没有成员" : "没有匹配的成员"}
              description={
                data.users.length === 0
                  ? "点击右上角「添加成员」，添加你的 QQ 并授权至少一个项目。"
                  : "调整关键词或身份过滤条件。"
              }
              icon={<UsersRound />}
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>QQ</TableHead>
                  <TableHead>身份</TableHead>
                  <TableHead>可访问项目</TableHead>
                  <TableHead>限额</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredUsers.map((user) => (
                  <TableRow key={user.qq}>
                    <TableCell>
                      <div className="font-mono text-sm">{user.qq}</div>
                      {user.note !== undefined && (
                        <div className="text-[11px] text-muted-foreground">{user.note}</div>
                      )}
                    </TableCell>
                    <TableCell>
                      <RoleBadge role={user.role} />
                    </TableCell>
                    <TableCell>
                      <ProjectTags projects={user.projects} all={visibleProjects} />
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatLimits(user)}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-0.5">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`编辑成员 ${user.qq}`}
                          title={`编辑成员 ${user.qq}`}
                          onClick={() => setDialog({ kind: "user", user })}
                        >
                          <Pencil />
                        </Button>
                        <ConfirmDelete
                          title={`删除成员 ${user.qq}？`}
                          description="这不会立即中断正在运行的会话，但新请求会被拒绝。保存后配置会热加载。"
                          onConfirm={() => remove(`/users/${user.qq}`)}
                          trigger={
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`删除成员 ${user.qq}`}
                              title={`删除成员 ${user.qq}`}
                              className="text-muted-foreground hover:text-destructive"
                            >
                              <Trash2 />
                            </Button>
                          }
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {dialog?.kind === "user" && (
        <UserDialog
          key={dialog.user?.qq ?? "new-user"}
          user={dialog.user}
          projects={visibleProjects}
          defaultHourlyLimit={data.defaults.hourlyLimit}
          onClose={() => setDialog(null)}
          onSave={(qq, body) => save(`/users/${encodeURIComponent(dialog.user?.qq ?? qq)}`, body)}
        />
      )}
    </div>
  );
}

type HourlyLimitMode = "inherit" | "unlimited" | "custom";

function UserDialog({
  user,
  projects,
  defaultHourlyLimit,
  onClose,
  onSave,
}: {
  user?: UserRecord;
  projects: ProjectRecord[];
  defaultHourlyLimit: number | null;
  onClose: () => void;
  onSave: (qq: string, body: Record<string, unknown>) => void;
}) {
  const [qq, setQq] = useState(user?.qq ?? "");
  const [role, setRole] = useState<UserRecord["role"]>(user?.role ?? "member");

  const allProjectIds = projects.map((project) => project.id);
  const initialAccess = expandProjectList(user?.projects ?? [], allProjectIds);
  const [access, setAccess] = useState<Set<string>>(new Set(initialAccess));
  const [note, setNote] = useState(user?.note ?? "");
  const [hourlyMode, setHourlyMode] = useState<HourlyLimitMode>(
    user?.limits?.runs_per_hour === undefined
      ? "inherit"
      : user.limits.runs_per_hour === null
        ? "unlimited"
        : "custom",
  );
  const [runsPerHour, setRunsPerHour] = useState(user?.limits?.runs_per_hour?.toString() ?? "");
  const [dailyCost, setDailyCost] = useState(user?.limits?.daily_cost_usd?.toString() ?? "");
  const [dailyTokens, setDailyTokens] = useState(user?.limits?.daily_tokens?.toString() ?? "");

  const toggleAccess = (id: string, checked: boolean) => {
    setAccess((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const parsedHourly = Number(runsPerHour);
  const hourlyInvalid =
    hourlyMode === "custom" &&
    (!Number.isInteger(parsedHourly) || parsedHourly <= 0 || runsPerHour.trim() === "");

  const submit = () => {
    const limits: Record<string, number | null> = {};
    if (hourlyMode === "unlimited") limits.runs_per_hour = null;
    if (hourlyMode === "custom") limits.runs_per_hour = parsedHourly;
    Object.assign(
      limits,
      compactNumbers({
        daily_cost_usd: dailyCost,
        daily_tokens: dailyTokens,
      }),
    );
    const accessIds = allProjectIds.filter((id) => access.has(id));
    onSave(qq, {
      role,
      projects:
        allProjectIds.length > 0 && accessIds.length === allProjectIds.length ? ["*"] : accessIds,
      ...(note.trim().length > 0 ? { note: note.trim() } : {}),
      ...(Object.keys(limits).length > 0 ? { limits } : {}),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{user === undefined ? "添加成员" : `编辑成员 ${user.qq}`}</DialogTitle>
          <DialogDescription>私聊和群聊使用同一套权限。</DialogDescription>
        </DialogHeader>
        <div className="max-h-[70vh] space-y-5 overflow-y-auto py-2">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="QQ 号">
              <Input
                value={qq}
                disabled={user !== undefined}
                placeholder="10001"
                aria-label="QQ 号"
                onChange={(event) => setQq(event.target.value)}
              />
            </Field>
            <Field label="身份">
              <Select value={role} onValueChange={(value) => setRole(value as UserRecord["role"])}>
                <SelectTrigger aria-label="身份">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="member">使用者</SelectItem>
                  <SelectItem value="admin">管理员</SelectItem>
                  <SelectItem value="owner">所有者</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <p className="rounded-xl border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
            {ROLE_HINTS[role]}
          </p>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">项目权限</p>
              <p className="text-[11px] text-muted-foreground">
                工具与文件权限由 OpenCode agent 配置控制。
              </p>
            </div>
            {projects.length === 0 ? (
              <p className="rounded-xl border border-dashed p-4 text-center text-xs text-muted-foreground">
                还没有可见项目，请先到「项目」页添加。
              </p>
            ) : (
              <div className="overflow-hidden rounded-xl border border-border">
                <div className="grid grid-cols-[1fr_80px] gap-2 border-b border-border bg-muted/30 px-3 py-2 text-[11px] font-medium text-muted-foreground">
                  <span>项目</span>
                  <span className="text-center">可访问</span>
                </div>
                {projects.map((project) => (
                  <div
                    key={project.id}
                    className="grid grid-cols-[1fr_80px] items-center gap-2 border-b border-border/60 px-3 py-2 last:border-b-0"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm">{project.id}</p>
                      <p className="truncate font-mono text-[10px] text-muted-foreground">
                        {project.path}
                      </p>
                    </div>
                    <div className="flex justify-center">
                      <Checkbox
                        checked={access.has(project.id)}
                        aria-label={`允许访问 ${project.id}`}
                        onCheckedChange={(checked) => toggleAccess(project.id, checked === true)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <Field label="备注">
            <Input
              value={note}
              aria-label="备注"
              onChange={(event) => setNote(event.target.value)}
              placeholder="可选"
            />
          </Field>

          <div>
            <p className="text-sm font-medium">频率限制</p>
            <p className="mt-1 text-xs text-muted-foreground">
              用户级配置优先于全局默认；选择「不限制」后只解除每小时请求限制，每日预算仍然生效。
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="每小时请求上限">
                <Select
                  value={hourlyMode}
                  onValueChange={(value) => setHourlyMode(value as HourlyLimitMode)}
                >
                  <SelectTrigger aria-label="每小时请求上限模式">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">继承全局</SelectItem>
                    <SelectItem value="unlimited">不限制</SelectItem>
                    <SelectItem value="custom">自定义</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {hourlyMode === "custom" && (
                <Field label="自定义上限（次/小时）">
                  <Input
                    aria-label="每小时请求上限"
                    inputMode="numeric"
                    value={runsPerHour}
                    onChange={(event) => setRunsPerHour(event.target.value)}
                  />
                </Field>
              )}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              {hourlyMode === "unlimited"
                ? "已选择不限制每小时请求。"
                : hourlyMode === "inherit"
                  ? `继承全局：${
                      defaultHourlyLimit === null ? "不限制" : `${defaultHourlyLimit} 次/小时`
                    }。`
                  : "超过上限后会拒绝新请求，直到最早的请求滑出 1 小时窗口。"}
            </p>
          </div>

          <div>
            <p className="text-sm font-medium">每日预算（可选）</p>
            <p className="mt-1 text-xs text-muted-foreground">
              留空表示继承全局预算；每日预算与频率限制独立生效。
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="每日 cost USD">
                <Input
                  inputMode="decimal"
                  aria-label="每日 cost USD"
                  value={dailyCost}
                  onChange={(event) => setDailyCost(event.target.value)}
                />
              </Field>
              <Field label="每日 tokens">
                <Input
                  inputMode="numeric"
                  aria-label="每日 tokens"
                  value={dailyTokens}
                  onChange={(event) => setDailyTokens(event.target.value)}
                />
              </Field>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button onClick={submit} disabled={!/^\d{5,12}$/.test(qq) || hourlyInvalid}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Field({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      <Label className="mb-2 block text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}

function RoleBadge({ role }: { role: UserRecord["role"] }) {
  const variant = role === "owner" ? "default" : role === "admin" ? "secondary" : "outline";
  return <Badge variant={variant}>{ROLE_LABELS[role]}</Badge>;
}

function ProjectTags({ projects, all }: { projects: string[]; all: ProjectRecord[] }) {
  const expanded = expandProjectList(
    projects,
    all.map((project) => project.id),
  );
  if (expanded.length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  const wildcard = projects.includes("*");
  return (
    <div className="flex flex-wrap gap-1">
      {wildcard && <Badge variant="secondary">全部项目</Badge>}
      {!wildcard &&
        expanded.map((project) => (
          <Badge key={project} variant="secondary" className="font-mono text-[10px]">
            {project}
          </Badge>
        ))}
    </div>
  );
}

function expandProjectList(projects: string[], all: string[]): string[] {
  return projects.includes("*") ? [...all] : projects.filter((project) => all.includes(project));
}

function formatLimits(user: UserRecord): string {
  const hourly =
    user.hourlyLimit === null ? "不限制" : `${user.hourlyUsage}/${user.hourlyLimit} 次/小时`;
  const parts = [hourly];
  if (user.limits?.daily_cost_usd !== undefined) parts.push(`$${user.limits.daily_cost_usd}/日`);
  if (user.limits?.daily_tokens !== undefined) parts.push(`${user.limits.daily_tokens} tok/日`);
  return parts.join(" · ");
}

function compactNumbers(values: Record<string, string>): Record<string, number> | undefined {
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value.trim() === "") continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) result[key] = parsed;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}
