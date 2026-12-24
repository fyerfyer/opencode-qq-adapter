import { HelpCircle, PlugZap, ShieldAlert, Upload } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type {
  MetaInfo,
  PluginActionResult,
  PluginInfo,
  PluginOptionsSaveResult,
  PluginOptionsSnapshot,
} from "@/api/types";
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";
import { InstallPluginDialog } from "./components/install-plugin-dialog";
import { PluginCard } from "./components/plugin-card";
import { type ConfigDialogState, PluginOptionsDialog } from "./components/plugin-options-dialog";
import { UninstallDialog } from "./components/uninstall-dialog";

function actionWarnings(result: PluginActionResult): string[] {
  const warnings = new Set(result.warnings);
  for (const warning of result.reload.warnings) warnings.add(warning);
  if (!result.reload.ok && result.reload.error !== undefined) warnings.add(result.reload.error);
  return [...warnings].filter((warning) => warning !== result.plugin.error);
}

const BOUNDARY_NOTES = [
  ["可信代码", "插件代码以主进程权限运行，请只安装可信来源。"],
  ["管理员安装", "只有已登录管理员可以上传 ZIP 或注册本地目录。"],
  ["自包含包", "不执行 npm install、构建或安装脚本，依赖需自行打包。"],
  ["目录隔离", "托管代码位于 .managed/<id>，插件数据保留在 plugins_dir/<id>。"],
];

export function PluginsPage() {
  const query = useApiQuery<MetaInfo>("/meta");
  const invalidate = useApiInvalidate();
  const { data, error, loading, refresh } = query;
  const [busy, setBusy] = useState<string | null>(null);
  const [config, setConfig] = useState<ConfigDialogState | null>(null);
  const [configBusy, setConfigBusy] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [uninstallTarget, setUninstallTarget] = useState<PluginInfo | null>(null);

  const updateConfig = (patch: Partial<ConfigDialogState>) => {
    setConfig((current) => (current === null ? null : { ...current, ...patch }));
  };

  const openConfig = async (plugin: PluginInfo) => {
    setConfigBusy(true);
    try {
      const snapshot = await api.get<PluginOptionsSnapshot>(
        `/plugins/${encodeURIComponent(plugin.id)}/options`,
      );
      setConfig({
        plugin,
        text: JSON.stringify(snapshot.options ?? {}, null, 2),
        hash: snapshot.configHash ?? "",
        error: null,
        snapshotError: snapshot.error,
      });
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setConfigBusy(false);
    }
  };

  const saveConfig = async () => {
    if (config === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(config.text);
    } catch {
      updateConfig({ error: "配置必须是合法 JSON。" });
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      updateConfig({ error: "插件 options 必须是 JSON 对象。" });
      return;
    }
    setConfigBusy(true);
    try {
      const result = await api.put<PluginOptionsSaveResult>(
        `/plugins/${encodeURIComponent(config.plugin.id)}/options`,
        {
          options: parsed as Record<string, unknown>,
          expectedHash: config.hash.length > 0 ? config.hash : undefined,
        },
      );
      toast.success(
        result.reload.warnings.length > 0
          ? `已保存；${result.reload.warnings.join("；")}`
          : "插件配置已保存并热加载",
      );
      setConfig(null);
      await invalidate(["/meta", "/overview", "/config", "/audit"]);
    } catch (caught) {
      updateConfig({ error: errorMessage(caught) });
    } finally {
      setConfigBusy(false);
    }
  };

  const toggle = async (plugin: PluginInfo, enabled: boolean) => {
    setBusy(plugin.id);
    try {
      await api.put(`/plugins/${encodeURIComponent(plugin.id)}/enabled`, { enabled });
      toast.success(enabled ? `${plugin.name} 已启用` : `${plugin.name} 已禁用`);
      await invalidate(["/meta", "/overview", "/config", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  const runPluginAction = async (plugin: PluginInfo, action: "reload" | "rollback") => {
    const successText = action === "reload" ? "代码已重新加载" : "已回滚到上一版本";
    setBusy(plugin.id);
    try {
      const result = await api.post<PluginActionResult>(
        `/plugins/${encodeURIComponent(plugin.id)}/${action}`,
      );
      await invalidate(["/meta", "/overview", "/config", "/audit"]);
      const warnings = actionWarnings(result);
      const suffix = warnings.length > 0 ? `；${warnings.join("；")}` : "";
      if (result.plugin.status === "failed") {
        toast.error(
          `${plugin.name} ${successText}，但插件加载失败：${result.plugin.error ?? "未知错误"}${suffix}`,
        );
      } else if (!result.reload.ok || warnings.length > 0) {
        toast.warning(`${plugin.name} ${successText}${suffix}`);
      } else {
        toast.success(`${plugin.name} ${successText}`);
      }
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  if (loading && data === null) return <LoadingState rows={4} />;
  if (error !== null && data === null) {
    return (
      <ErrorState
        message={error}
        action={
          <Button size="sm" onClick={() => void refresh()}>
            重试
          </Button>
        }
      />
    );
  }
  if (data === null) return null;

  const pluginData = data.plugins;

  return (
    <div className="space-y-4">
      <PageHeader
        description="管理已安装扩展、配置与页面。插件失败不会影响核心服务。"
        actions={
          <>
            <Badge variant="outline">
              {pluginData.loaded}/{pluginData.total} 已加载
            </Badge>
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="插件安全说明"
                  title="插件安全说明"
                >
                  <HelpCircle />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80 p-4">
                <p className="flex items-center gap-2 text-sm font-semibold">
                  <ShieldAlert className="size-4 text-[var(--warning)]" aria-hidden="true" />
                  插件安全边界
                </p>
                <ul className="mt-2 space-y-2 text-xs leading-5 text-muted-foreground">
                  {BOUNDARY_NOTES.map(([title, description]) => (
                    <li key={title}>
                      <span className="font-medium text-foreground">{title}：</span>
                      {description}
                    </li>
                  ))}
                </ul>
              </PopoverContent>
            </Popover>
            <Button size="sm" onClick={() => setInstallOpen(true)}>
              <Upload /> 安装插件
            </Button>
          </>
        }
      />

      <StaleQueryBanner query={query} label="插件状态可能已过期" />

      <Card density="compact">
        <CardContent className="px-3 pb-3">
          {pluginData.plugins.length === 0 ? (
            <EmptyState
              title="还没有插件"
              description="点击右上角「安装插件」上传 ZIP 或注册本地插件目录。"
              icon={<PlugZap />}
            />
          ) : (
            <div className="space-y-2.5">
              {pluginData.plugins.map((plugin) => (
                <PluginCard
                  key={plugin.id}
                  plugin={plugin}
                  busy={busy === plugin.id}
                  configBusy={configBusy}
                  onToggle={(target, enabled) => void toggle(target, enabled)}
                  onConfigure={(target) => void openConfig(target)}
                  onReload={(target) => void runPluginAction(target, "reload")}
                  onRollback={(target) => void runPluginAction(target, "rollback")}
                  onUninstall={setUninstallTarget}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <PluginOptionsDialog
        state={config}
        busy={configBusy}
        onChange={updateConfig}
        onClose={() => setConfig(null)}
        onSave={() => void saveConfig()}
      />

      <InstallPluginDialog
        open={installOpen}
        onOpenChange={setInstallOpen}
        onInstalled={async () => {
          await invalidate(["/meta", "/overview", "/config", "/audit"]);
        }}
      />

      <UninstallDialog
        plugin={uninstallTarget}
        open={uninstallTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
        onUninstalled={async () => {
          setUninstallTarget(null);
          await invalidate(["/meta", "/overview", "/config", "/audit"]);
        }}
      />
    </div>
  );
}
