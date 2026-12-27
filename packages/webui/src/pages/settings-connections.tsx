import {
  AlertTriangle,
  CheckCircle2,
  LoaderCircle,
  PlugZap,
  QrCode,
  RefreshCw,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { ConnectionSaveResult, ConnectionsSnapshot } from "@/api/types";
import { ErrorState, LoadingState, StaleQueryBanner } from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import { NapCatLoginPanel } from "@/components/napcat-login-card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";
import { cn, formatDate } from "@/lib/utils";

export function ConnectionsSettings({ active }: { active: boolean }) {
  const query = useApiQuery<ConnectionsSnapshot>("/connections", {
    intervalMs: 15_000,
    enabled: active,
  });
  const invalidate = useApiInvalidate();
  const connections = query;
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [napcatBusy, setNapcatBusy] = useState(false);
  const [napcatResult, setNapcatResult] = useState<ConnectionSaveResult | null>(null);
  const urlInitialized = useRef(false);

  useEffect(() => {
    if (connections.data !== null && !urlInitialized.current) {
      setUrl(connections.data.napcat.url);
      urlInitialized.current = true;
    }
  }, [connections.data]);

  const napcat = connections.data?.napcat;
  const status = napcat?.status;
  const offline = status?.connected === true && status.online === false;
  const statusTone =
    status === undefined || !status.connected
      ? "error"
      : offline
        ? "error"
        : status.loginOk === false
          ? "warn"
          : status.loginOk === true
            ? "ok"
            : "info";
  const statusLabel =
    status === undefined || !status.connected
      ? "NapCat 未连接"
      : offline
        ? "QQ 已离线"
        : status.loginOk === false
          ? "QQ 登录态失效"
          : status.loginOk === true
            ? "已连接"
            : "连接中，等待登录探测";

  const saveNapcat = async () => {
    if (connections.data === null) return;
    setNapcatBusy(true);
    setNapcatResult(null);
    try {
      const result = await api.put<ConnectionSaveResult>("/connections/napcat", {
        url,
        ...(token.trim().length > 0 ? { accessToken: token.trim() } : {}),
        expectedEnvHash: connections.data.envHash,
      });
      setNapcatResult(result);
      setToken("");
      await invalidate(["/connections", "/overview", "/config", "/meta", "/audit"]);
      toast.success("NapCat 连接配置已保存；需要重启 bridge 后生效");
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setNapcatBusy(false);
    }
  };

  if (connections.loading && connections.data === null) return <LoadingState rows={4} />;
  if (connections.error !== null && connections.data === null) {
    return (
      <ErrorState
        message={connections.error}
        action={
          <Button size="sm" onClick={() => void connections.refresh()}>
            重试
          </Button>
        }
      />
    );
  }
  if (connections.data === null) return null;

  return (
    <div className="space-y-4">
      <StaleQueryBanner query={connections} label="连接状态可能已过期" />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium">外部连接与密钥</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            密钥只写入 <span className="font-mono">{connections.data.envPath ?? ".env"}</span>
            ，不会返回明文，也不会写入 YAML。
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void connections.refresh()}>
          <RefreshCw className={connections.fetching ? "animate-spin" : undefined} /> 刷新状态
        </Button>
      </div>

      <Card density="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <PlugZap className="size-4 text-primary" /> NapCat
          </CardTitle>
          <CardDescription>
            连接状态每 15 秒刷新；保存 URL / Token 后需要重启 bridge。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 rounded-xl border border-border/70 bg-card/40 p-3 sm:grid-cols-2">
            <div className="flex items-center gap-2">
              <StatusBadge tone={statusTone} label={statusLabel} />
            </div>
            <Info
              label="Bot QQ"
              value={
                status?.selfId === null || status?.selfId === undefined
                  ? "—"
                  : String(status.selfId)
              }
            />
            <Info label="最后连接" value={formatDate(status?.lastConnectedAt)} />
            <Info label="最后事件" value={formatDate(status?.lastEventAt)} />
            <div className="sm:col-span-2">
              <Info
                label="最后错误"
                value={status?.lastError ?? "—"}
                className={
                  status?.lastError === null || status?.lastError === undefined
                    ? undefined
                    : "text-destructive"
                }
              />
            </div>
          </div>

          {offline ? (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>QQ 账号已离线</AlertTitle>
              <AlertDescription>
                WebSocket 仍连接，但 OneBot get_status 报告 QQ 账号已离线（常见于主机休眠或风控）。
                请打开 NapCat WebUI 重新登录/扫码，或重启 NapCat 容器后再登录；bridge 无法自动恢复
                QQ 会话。
              </AlertDescription>
            </Alert>
          ) : status?.connected === true && status.loginOk === false ? (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>QQ 登录/在线状态异常</AlertTitle>
              <AlertDescription>
                WebSocket 仍连接，但 NapCat 登录或在线探测失败（get_login_info / get_status
                超时或报错）。bridge 会自动重连 WebSocket，但无法自动完成 QQ 登录；请到 NapCat WebUI
                扫码或使用快速登录。
              </AlertDescription>
            </Alert>
          ) : (
            <p className="text-xs leading-5 text-muted-foreground">
              Docker Compose 已配置 <span className="font-mono">restart: unless-stopped</span>
              ，bridge 也应使用 systemd / tmux 保持运行。QQ 会话失效时仍需要手动扫码。
            </p>
          )}

          <div className="rounded-xl border border-border/70 bg-card/40 p-3">
            <p className="mb-2 flex items-center gap-2 text-sm font-medium">
              <QrCode className="size-4 text-primary" aria-hidden="true" /> NapCat 登录
            </p>
            <NapCatLoginPanel active={active} compact />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="napcat-url" className="mb-1.5 block text-xs text-muted-foreground">
                WebSocket URL
              </Label>
              <Input
                id="napcat-url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="ws://127.0.0.1:3001"
                aria-label="NapCat WebSocket URL"
                spellCheck={false}
                className="font-mono text-xs"
              />
            </div>
            <div>
              <Label htmlFor="napcat-token" className="mb-1.5 block text-xs text-muted-foreground">
                Access Token
              </Label>
              <Input
                id="napcat-token"
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder={
                  napcat?.tokenConfigured === true
                    ? "已配置，留空保持不变"
                    : "输入 NapCat Access Token"
                }
                aria-label="NapCat Access Token"
                autoComplete="new-password"
              />
            </div>
          </div>

          <ResultAlert result={napcatResult} />

          <div className="flex justify-end">
            <Button
              disabled={napcatBusy || url.trim().length === 0}
              onClick={() => void saveNapcat()}
            >
              {napcatBusy ? <LoaderCircle className="animate-spin" /> : <PlugZap />} 保存连接配置
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function Info({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className={cn("mt-0.5 truncate font-mono text-xs", className)} title={value}>
        {value}
      </p>
    </div>
  );
}

function ResultAlert({ result }: { result: ConnectionSaveResult | null }) {
  if (result === null) return null;
  const ok = result.reload === null ? true : result.reload.ok;
  return (
    <Alert variant={ok ? "default" : "destructive"}>
      {ok ? <CheckCircle2 /> : <AlertTriangle />}
      <AlertTitle>{ok ? "已保存" : "已保存，但部分操作失败"}</AlertTitle>
      <AlertDescription className="space-y-1 text-xs">
        {result.restartRequired.length > 0 && (
          <p>需要重启 bridge：{result.restartRequired.join(", ")}</p>
        )}
        {result.backup !== null && <p className="font-mono text-[11px]">备份：{result.backup}</p>}
        {result.reload?.error !== undefined && <p>{result.reload.error}</p>}
        {result.warnings.map((warning) => (
          <p key={warning}>{warning}</p>
        ))}
      </AlertDescription>
    </Alert>
  );
}
