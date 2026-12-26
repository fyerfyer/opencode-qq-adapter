import { ArrowUpRight, LoaderCircle, RefreshCw, Save, ShieldCheck, Terminal } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { ConfigSaveResult, ConfigSnapshot } from "@/api/types";
import { ErrorState, LoadingState, StaleQueryBanner } from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import { YamlEditor } from "@/components/common/yaml-editor";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";
import { formatDate } from "@/lib/utils";

interface EditorState {
  draft: string;
  baseContent: string;
  baseHash: string;
}

export function ConfigSettings({
  active,
  onOpenTab,
}: {
  active: boolean;
  onOpenTab: (tab: "connections" | "opencode" | "triggers") => void;
}) {
  const query = useApiQuery<ConfigSnapshot>("/config", { enabled: active });
  const invalidate = useApiInvalidate();
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [result, setResult] = useState<ConfigSaveResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    const snapshot = query.data;
    if (snapshot === null) return;
    setEditor((current) => {
      if (current === null || current.draft === current.baseContent) {
        return {
          draft: snapshot.content,
          baseContent: snapshot.content,
          baseHash: snapshot.hash,
        };
      }
      return current;
    });
  }, [query.data]);

  const dirty = editor !== null && editor.draft !== editor.baseContent;
  const externalChange =
    editor !== null && query.data !== null && query.data.hash !== editor.baseHash;

  const saveConfig = useCallback(async () => {
    if (query.data === null || editor === null || saving) return;
    setSaving(true);
    setResult(null);
    try {
      const response = await api.put<ConfigSaveResult>("/config", {
        content: editor.draft,
        expectedHash: editor.baseHash,
      });
      setEditor({
        draft: response.content,
        baseContent: response.content,
        baseHash: response.hash,
      });
      setResult(response);
      toast.success("配置已保存并热加载");
      await invalidate([
        "/config",
        "/triggers",
        "/meta",
        "/overview",
        "/access",
        "/connections",
        "/opencode/resources",
        "/audit",
      ]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }, [query.data, editor, saving, invalidate]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (!dirty) return;
        event.preventDefault();
        void saveConfig();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, dirty, saveConfig]);

  const reload = async () => {
    setReloading(true);
    try {
      const response = await api.post<{
        ok: boolean;
        applied: string[];
        restartRequired: string[];
        error?: string;
      }>("/config/reload");
      if (response.ok) {
        toast.success("配置已重新加载");
        setResult(null);
        await invalidate([
          "/config",
          "/triggers",
          "/meta",
          "/overview",
          "/access",
          "/connections",
          "/opencode/resources",
          "/audit",
        ]);
      } else {
        toast.error(response.error ?? "配置重载失败");
      }
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setReloading(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button variant="outline" size="sm" asChild>
          <Link to="/access">
            成员与权限 <ArrowUpRight />
          </Link>
        </Button>
        <Button variant="outline" size="sm" asChild>
          <Link to="/projects">
            项目目录 <ArrowUpRight />
          </Link>
        </Button>
        <Button variant="outline" size="sm" onClick={() => onOpenTab("triggers")}>
          触发规则
        </Button>
        <Button variant="outline" size="sm" onClick={() => onOpenTab("connections")}>
          连接与密钥
        </Button>
        <Button variant="outline" size="sm" onClick={() => onOpenTab("opencode")}>
          OpenCode 资源
        </Button>
      </div>

      <StaleQueryBanner query={query} label="配置内容可能已过期" />

      {query.loading && query.data === null && <LoadingState rows={6} />}
      {query.error !== null && query.data === null && (
        <ErrorState
          message={query.error}
          action={
            <Button size="sm" onClick={() => void query.refresh()}>
              重试
            </Button>
          }
        />
      )}

      {query.data !== null && editor !== null && (
        <Card density="compact">
          <CardHeader className="sticky top-0 z-20 flex flex-row flex-wrap items-start justify-between gap-2 rounded-t-[20px] border-b border-border/60 bg-card/95">
            <div className="min-w-0 space-y-1">
              <CardTitle className="flex flex-wrap items-center gap-2">
                YAML 配置
                {dirty && <StatusBadge tone="warn" label="未保存" />}
                {externalChange && <StatusBadge tone="error" label="外部已修改" />}
              </CardTitle>
              <CardDescription className="break-all font-mono text-[11px]">
                {query.data.path || "当前进程没有关联配置文件"}
              </CardDescription>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                variant="outline"
                size="sm"
                disabled={reloading}
                onClick={() => void reload()}
              >
                <RefreshCw className={reloading ? "animate-spin" : undefined} /> 重载
              </Button>
              <Button
                size="sm"
                disabled={!dirty || saving || query.data === null}
                onClick={() => void saveConfig()}
                title="保存（Ctrl/Cmd+S）"
              >
                {saving ? <LoaderCircle className="animate-spin" /> : <Save />} 保存
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {externalChange && (
              <p className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs leading-5 text-amber-800 dark:text-amber-200">
                配置文件已被其他进程修改。直接保存会因 hash 冲突失败，建议先点击「重载」再编辑。
              </p>
            )}
            <YamlEditor
              value={editor.draft}
              onChange={(value) =>
                setEditor((current) => (current === null ? null : { ...current, draft: value }))
              }
            />
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
              <span className="font-mono">hash {editor.baseHash.slice(0, 12)}…</span>
              <span>·</span>
              <span>mtime {formatDate(query.data.mtime)}</span>
              <span>·</span>
              <span>保存会校验、备份并热加载；密钥请通过 .env 注入，不要写入 YAML。</span>
            </div>

            {query.data.warnings.length > 0 && (
              <Alert>
                <ShieldCheck />
                <AlertTitle>配置警告</AlertTitle>
                <AlertDescription>
                  <ul className="list-inside list-disc space-y-1 text-xs">
                    {query.data.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            {result !== null && (
              <Alert variant={result.reload.ok ? "default" : "destructive"}>
                {result.reload.ok ? <Terminal /> : <ShieldCheck />}
                <AlertTitle>{result.reload.ok ? "保存成功" : "已写入但热加载失败"}</AlertTitle>
                <AlertDescription className="space-y-1.5 text-xs">
                  {result.reload.ok ? (
                    <>
                      {result.applied.length > 0 && <p>立即生效：{result.applied.join(", ")}</p>}
                      {result.restartRequired.length > 0 && (
                        <p>需要重启：{result.restartRequired.join(", ")}</p>
                      )}
                      {result.reload.warnings.length > 0 && (
                        <p>警告：{result.reload.warnings.join("；")}</p>
                      )}
                      {result.backup !== null && (
                        <p className="font-mono text-[11px]">备份：{result.backup}</p>
                      )}
                    </>
                  ) : (
                    <p>{result.reload.error ?? "未知错误"}</p>
                  )}
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
