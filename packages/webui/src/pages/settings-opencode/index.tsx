import { Copy, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { OpenCodeResourcesSnapshot } from "@/api/types";
import { ErrorState, LoadingState, StaleQueryBanner } from "@/components/common/data-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";
import { McpSection } from "./mcp-section";
import { SkillSourcesEditor } from "./skill-sources-editor";
import { SkillsSection } from "./skills-section";

async function copyValue(value: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(`${label}已复制`);
  } catch {
    toast.error("复制失败，请手动选择内容");
  }
}

export function OpenCodeResourcesSettings({ active }: { active: boolean }) {
  const query = useApiQuery<OpenCodeResourcesSnapshot>("/opencode/resources", {
    enabled: active,
  });
  const invalidate = useApiInvalidate();
  const { data, error, loading, refresh } = query;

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

  const onChanged = async () => {
    await invalidate(["/opencode/resources", "/overview", "/audit"]);
  };

  return (
    <div className="space-y-4">
      <StaleQueryBanner query={query} label="OpenCode 资源可能已过期" />

      <Card density="compact">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>OpenCode 资源</CardTitle>
            <CardDescription>
              管理 MCP 服务器与 Skills；修改会备份配置并尝试热重载 OpenCode。
            </CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
          </Button>
        </CardHeader>
        <CardContent className="grid gap-2 text-xs sm:grid-cols-3">
          <PathItem label="配置目录" value={data.configDir} />
          <PathItem label="配置文件" value={data.configFile} />
          <PathItem label="Skills 目录" value={data.skills.managedDir} />
        </CardContent>
      </Card>

      <McpSection resources={data} onChanged={onChanged} />
      <SkillsSection resources={data} onChanged={onChanged} />
      <SkillSourcesEditor
        key={data.skills.sources.join("|")}
        sources={data.skills.sources}
        hash={data.hash}
        onChanged={onChanged}
      />
    </div>
  );
}

function PathItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-border/70 bg-card/40 p-2.5">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <div className="mt-1 flex items-center gap-1">
        <code className="block min-w-0 flex-1 truncate font-mono text-[11px]" title={value}>
          {value}
        </code>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`复制${label}`}
          title={`复制${label}`}
          onClick={() => void copyValue(value, label)}
        >
          <Copy />
        </Button>
      </div>
    </div>
  );
}
