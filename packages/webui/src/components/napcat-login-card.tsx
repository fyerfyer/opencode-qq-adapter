import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  QrCode,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { NapCatLoginSnapshot } from "@/api/types";
import { InlineLoading, LoadingState } from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { useApiQuery } from "@/hooks/use-api-query";
import { cn, formatDate } from "@/lib/utils";

const NAPCAT_LOGIN_PATH = "/napcat/login";
const LOGIN_POLL_MS = 3_000;
const LOGGED_IN_POLL_MS = 15_000;

export interface NapCatLoginCardProps {
  /** Disable polling (and keep shared cache) while the settings tab is hidden. */
  active?: boolean;
  compact?: boolean;
  className?: string;
}

export function NapCatLoginCard({
  active = true,
  compact = false,
  className,
}: NapCatLoginCardProps) {
  return (
    <Card density="compact" className={cn("min-w-0 overflow-hidden", className)}>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/12 text-primary">
            <QrCode className="size-4" aria-hidden="true" />
          </span>
          <div>
            <CardTitle>NapCat 登录</CardTitle>
            <CardDescription>扫码登录 QQ，或打开 NapCat WebUI 完成登录。</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <NapCatLoginPanel active={active} compact={compact} />
      </CardContent>
    </Card>
  );
}

export function NapCatLoginPanel({
  active = true,
  compact = false,
  className,
}: NapCatLoginCardProps) {
  const query = useApiQuery<NapCatLoginSnapshot>(NAPCAT_LOGIN_PATH, {
    enabled: active,
    intervalMs: (current) =>
      current?.loginOk === true && current.online !== false ? LOGGED_IN_POLL_MS : LOGIN_POLL_MS,
  });
  const [failedVersion, setFailedVersion] = useState<string | null>(null);
  const { data } = query;

  if (data === null) {
    if (query.error !== null) {
      return (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>无法读取 NapCat 登录状态</AlertTitle>
          <AlertDescription className="flex flex-col gap-2 text-xs">
            <span>{query.error}</span>
            <Button variant="outline" size="xs" onClick={() => void query.refresh()}>
              <RefreshCw className="size-3" /> 重试
            </Button>
          </AlertDescription>
        </Alert>
      );
    }
    return compact ? (
      <InlineLoading label="正在读取 NapCat 登录状态…" />
    ) : (
      <LoadingState rows={2} />
    );
  }

  if (!data.configured) {
    return (
      <Alert>
        <ShieldAlert />
        <AlertTitle>尚未配置 NapCat 数据目录</AlertTitle>
        <AlertDescription className="space-y-1 text-xs">
          <p>
            在 <span className="font-mono">config/config.yaml</span> 中设置{" "}
            <span className="font-mono">napcat.data_dir</span>（包含{" "}
            <span className="font-mono">config/webui.json</span> 与{" "}
            <span className="font-mono">cache/qrcode.png</span>）。
          </p>
          <p>Docker 部署需要把 NapCat 的 cache 目录挂载到该 data_dir 下的 cache。</p>
          {data.configuredReason !== null && (
            <p className="font-mono text-[11px] text-muted-foreground">
              原因：{data.configuredReason}
            </p>
          )}
        </AlertDescription>
      </Alert>
    );
  }

  const loggedIn = data.loginOk === true && data.online !== false;
  const offline = data.connected && data.online === false;
  const statusTone = loggedIn ? "ok" : offline ? "error" : data.loginOk === false ? "warn" : "info";
  const statusLabel = loggedIn
    ? "QQ 已登录"
    : offline
      ? "QQ 已离线"
      : data.connected && data.loginOk === false
        ? "需要扫码登录"
        : data.connected
          ? "等待登录状态"
          : "NapCat 未连接";
  const qrcodeReady = data.qrcodeAvailable && data.qrcodeVersion !== null;
  const qrcodeFailed = qrcodeReady && failedVersion === data.qrcodeVersion;
  const qrcodeSrc = qrcodeReady
    ? `/admin/api/napcat/qrcode?v=${encodeURIComponent(data.qrcodeVersion ?? "")}`
    : null;

  const copyUrl = async () => {
    if (data.webuiUrl === null) return;
    try {
      await navigator.clipboard.writeText(data.webuiUrl);
      toast.success("已复制 NapCat WebUI 地址");
    } catch {
      toast.error("复制失败，请手动选择地址复制");
    }
  };

  const qrcodeBox = (
    <div className="space-y-1.5">
      {qrcodeReady && qrcodeSrc !== null && !qrcodeFailed ? (
        <img
          key={qrcodeSrc}
          src={qrcodeSrc}
          alt="NapCat 登录二维码"
          className={cn(
            "aspect-square w-full rounded-xl border border-border bg-white object-contain p-2",
            compact ? "max-w-[160px]" : "max-w-[220px]",
          )}
          onError={() => setFailedVersion(data.qrcodeVersion)}
        />
      ) : (
        <div
          className={cn(
            "flex aspect-square w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-muted/30 p-3 text-center text-xs text-muted-foreground",
            compact ? "max-w-[160px]" : "max-w-[220px]",
          )}
        >
          <QrCode className="size-8" aria-hidden="true" />
          <span>
            {qrcodeFailed
              ? "二维码加载失败，请打开 NapCat WebUI 扫码"
              : offline
                ? "请打开 NapCat WebUI 重新登录或扫码"
                : "等待 NapCat 生成二维码…"}
          </span>
        </div>
      )}
      {data.qrcodeUpdatedAt !== null && (
        <p className="text-[11px] text-muted-foreground">
          更新于 {formatDate(data.qrcodeUpdatedAt)}
        </p>
      )}
    </div>
  );

  const webuiUrlBox =
    data.webuiUrl !== null ? (
      <div className="space-y-2">
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <Input
            readOnly
            value={data.webuiUrl}
            aria-label="NapCat WebUI 地址"
            className="font-mono text-xs"
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => void copyUrl()}>
              <Copy /> 复制地址
            </Button>
            <Button asChild variant="outline" size="sm">
              <a href={data.webuiUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink /> 打开 NapCat WebUI
              </a>
            </Button>
          </div>
        </div>
      </div>
    ) : (
      <p className="text-xs leading-5 text-muted-foreground">
        尚未读取到 NapCat WebUI token（等待 <span className="font-mono">config/webui.json</span>{" "}
        初始化）。
      </p>
    );

  const statusRow = (
    <div className="flex flex-wrap items-center gap-2">
      <StatusBadge tone={statusTone} label={statusLabel} />
      {loggedIn && (
        <span className="inline-flex items-center gap-1 text-sm font-medium">
          <CheckCircle2 className="size-4 text-[var(--success)]" aria-hidden="true" />
          {data.selfId !== null ? `QQ ${data.selfId}` : "账号待同步"}
        </span>
      )}
      {!loggedIn && data.selfId !== null && (
        <span className="text-xs text-muted-foreground">上次账号 QQ {data.selfId}</span>
      )}
    </div>
  );

  const statusMessage = loggedIn ? (
    <p className="text-xs leading-5 text-muted-foreground">
      QQ 已登录，无需扫码。仍可打开 NapCat WebUI 管理连接。
    </p>
  ) : offline ? (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>QQ 账号已离线</AlertTitle>
      <AlertDescription className="text-xs leading-5">
        OneBot 仍连接，但 QQ 账号已离线（可能因主机休眠或风控）。请打开 NapCat WebUI
        重新登录/扫码，或重启 NapCat 容器后再登录。
      </AlertDescription>
    </Alert>
  ) : data.connected ? (
    <p className="text-xs leading-5 text-muted-foreground">
      使用手机 QQ 扫描实时二维码，或打开 NapCat WebUI 完成登录。
    </p>
  ) : (
    <p className="text-xs leading-5 text-muted-foreground">
      NapCat / OneBot 尚未连接；二维码仍由 NapCat 容器生成，请确认容器已启动。
    </p>
  );

  return (
    <div className={cn("space-y-3", className)}>
      {query.error !== null && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>NapCat 登录状态刷新失败</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2 text-xs">
            <span>{query.error}</span>
            <Button variant="outline" size="xs" onClick={() => void query.refresh()}>
              <RefreshCw className="size-3" /> 重试
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {loggedIn ? (
        <div className="space-y-3">
          {statusRow}
          {statusMessage}
          {webuiUrlBox}
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                <QrCode /> 显示登录二维码
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-3">{qrcodeBox}</CollapsibleContent>
          </Collapsible>
        </div>
      ) : (
        <div
          className={cn(
            "flex flex-col gap-4",
            compact ? "sm:flex-row sm:items-start" : "md:flex-row md:items-start",
          )}
        >
          <div className="shrink-0">{qrcodeBox}</div>
          <div className="min-w-0 flex-1 space-y-3">
            {statusRow}
            {statusMessage}
            {webuiUrlBox}
          </div>
        </div>
      )}
    </div>
  );
}
