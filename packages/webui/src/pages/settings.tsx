import { CheckCircle2, KeyRound, LoaderCircle, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { api, errorMessage, setCsrfToken } from "@/api/client";
import type { MetaInfo } from "@/api/types";
import { useAuth } from "@/auth/auth-provider";
import { ErrorState, LoadingState, StaleQueryBanner } from "@/components/common/data-state";
import { PageHeader } from "@/components/common/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useApiQuery } from "@/hooks/use-api-query";
import { ConfigSettings } from "./settings-config";
import { ConnectionsSettings } from "./settings-connections";
import { OpenCodeResourcesSettings } from "./settings-opencode";
import { TriggersSettings } from "./settings-triggers";

const TABS = ["config", "triggers", "connections", "opencode", "security", "runtime"] as const;
type SettingsTab = (typeof TABS)[number];

function parseTab(value: string | null): SettingsTab {
  return TABS.includes(value as SettingsTab) ? (value as SettingsTab) : "config";
}

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = parseTab(searchParams.get("tab"));
  const meta = useApiQuery<MetaInfo>("/meta");
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<SettingsTab>>(
    () => new Set([activeTab]),
  );

  useEffect(() => {
    setVisitedTabs((current) => {
      if (current.has(activeTab)) return current;
      const next = new Set(current);
      next.add(activeTab);
      return next;
    });
  }, [activeTab]);

  const mountedTabs = new Set(visitedTabs);
  mountedTabs.add(activeTab);

  const setTab = (value: string) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("tab", parseTab(value));
        return next;
      },
      { replace: true },
    );
  };

  return (
    <div className="space-y-4">
      <PageHeader
        description="YAML 配置、触发规则、外部连接、OpenCode 资源、管理员安全与运行时信息。"
        actions={
          meta.data !== null ? (
            <Badge variant="outline" className="gap-1.5">
              <ShieldCheck className="size-3" aria-hidden="true" />
              {meta.data.admin.allowRemote ? "允许远程访问" : "仅本机访问"}
            </Badge>
          ) : undefined
        }
      />

      <Tabs value={activeTab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="config">配置</TabsTrigger>
          <TabsTrigger value="triggers">触发规则</TabsTrigger>
          <TabsTrigger value="connections">连接</TabsTrigger>
          <TabsTrigger value="opencode">OpenCode 资源</TabsTrigger>
          <TabsTrigger value="security">安全</TabsTrigger>
          <TabsTrigger value="runtime">运行时</TabsTrigger>
        </TabsList>

        {mountedTabs.has("config") && (
          <TabsContent value="config" forceMount className="mt-4 data-[state=inactive]:hidden">
            <ConfigSettings active={activeTab === "config"} onOpenTab={(tab) => setTab(tab)} />
          </TabsContent>
        )}
        {mountedTabs.has("triggers") && (
          <TabsContent value="triggers" forceMount className="mt-4 data-[state=inactive]:hidden">
            <TriggersSettings active={activeTab === "triggers"} />
          </TabsContent>
        )}
        {mountedTabs.has("connections") && (
          <TabsContent value="connections" forceMount className="mt-4 data-[state=inactive]:hidden">
            <ConnectionsSettings active={activeTab === "connections"} />
          </TabsContent>
        )}
        {mountedTabs.has("opencode") && (
          <TabsContent value="opencode" forceMount className="mt-4 data-[state=inactive]:hidden">
            <OpenCodeResourcesSettings active={activeTab === "opencode"} />
          </TabsContent>
        )}
        {mountedTabs.has("security") && (
          <TabsContent value="security" forceMount className="mt-4 data-[state=inactive]:hidden">
            <div className="grid gap-4 lg:grid-cols-2">
              <ChangePasswordCard />
              <SecurityModelCard />
            </div>
          </TabsContent>
        )}
        {mountedTabs.has("runtime") && (
          <TabsContent value="runtime" forceMount className="mt-4 data-[state=inactive]:hidden">
            <RuntimeCard meta={meta} />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}

function ChangePasswordCard() {
  const { setMustChangePassword } = useAuth();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    if (newPassword !== confirmPassword) {
      toast.error("两次输入的新密码不一致");
      return;
    }
    setSubmitting(true);
    try {
      const result = await api.changePassword(currentPassword, newPassword);
      setCsrfToken(result.csrfToken);
      setMustChangePassword(false);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast.success("密码已更新，其他浏览器会话已失效");
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card density="compact">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4 text-primary" /> 修改密码
        </CardTitle>
        <CardDescription>至少 10 个字符。修改后当前会话保留，其他会话全部失效。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div>
          <Label htmlFor="current-password" className="mb-1.5 block text-xs text-muted-foreground">
            当前密码
          </Label>
          <Input
            id="current-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="new-password" className="mb-1.5 block text-xs text-muted-foreground">
            新密码
          </Label>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="confirm-password" className="mb-1.5 block text-xs text-muted-foreground">
            确认新密码
          </Label>
          <Input
            id="confirm-password"
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
          />
        </div>
        <Button
          className="w-full"
          disabled={submitting || currentPassword.length === 0 || newPassword.length < 10}
          onClick={() => void submit()}
        >
          {submitting ? <LoaderCircle className="animate-spin" /> : null} 更新密码
        </Button>
      </CardContent>
    </Card>
  );
}

function SecurityModelCard() {
  return (
    <Card density="compact">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-primary" /> 安全模型
        </CardTitle>
        <CardDescription>管理台默认只监听 loopback。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-xs leading-5 text-muted-foreground">
        <p>· 管理员密码使用 scrypt 哈希存储，浏览器只保存 HttpOnly session cookie。</p>
        <p>· 所有写操作要求 CSRF token，并校验 Origin。</p>
        <p>· 配置修改会先通过 zod + 路径校验，再备份、原子替换与热加载。</p>
        <p>· 如果确实需要局域网访问，请显式开启 `admin.allow_remote` 并放在 TLS 反向代理后。</p>
      </CardContent>
    </Card>
  );
}

function RuntimeCard({ meta }: { meta: ReturnType<typeof useApiQuery<MetaInfo>> }) {
  return (
    <div className="space-y-3">
      <StaleQueryBanner query={meta} label="运行时信息可能已过期" />
      <Card density="compact">
        <CardHeader>
          <CardTitle>运行时</CardTitle>
          <CardDescription>版本、路径与功能开关。</CardDescription>
        </CardHeader>
        <CardContent>
          {meta.loading && meta.data === null && <LoadingState rows={4} />}
          {meta.error !== null && meta.data === null && (
            <ErrorState
              message={meta.error}
              action={
                <Button size="sm" onClick={() => void meta.refresh()}>
                  重试
                </Button>
              }
            />
          )}
          {meta.data !== null && (
            <dl className="grid gap-3 sm:grid-cols-2">
              <Info label="版本" value={meta.data.version} />
              <Info label="配置文件" value={meta.data.configPath ?? "未关联"} mono />
              <Info label="OpenCode 配置目录" value={meta.data.openCodeConfigDir} mono />
              <Info label="Agents 目录" value={meta.data.promptRoot} mono />
              <Info label="默认项目" value={meta.data.defaultProject ?? "未设置"} />
              <Info label="管理员会话" value={`${meta.data.admin.sessionHours} 小时`} />
              <Info label="远程访问" value={meta.data.admin.allowRemote ? "允许" : "仅本机"} />
              <div className="sm:col-span-2">
                <p className="text-[11px] text-muted-foreground">功能开关</p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {Object.entries(meta.data.features).map(([key, enabled]) => (
                    <Badge key={key} variant={enabled ? "default" : "secondary"}>
                      {enabled ? <CheckCircle2 className="size-3" /> : null}
                      {key}: {enabled ? "开启" : "关闭"}
                    </Badge>
                  ))}
                </div>
              </div>
            </dl>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Info({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-xl border border-border/70 bg-card/40 p-3">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className={`mt-1 break-all text-sm ${mono ? "font-mono text-xs" : ""}`}>{value}</dd>
    </div>
  );
}
