import { BindingsTab } from "@rp/components/bindings-tab";
import { MemoryTab } from "@rp/components/memory-tab";
import { type MemoryTarget, PersonasTab } from "@rp/components/personas-tab";
import { SettingsTab } from "@rp/components/settings-tab";
import { StickersTab } from "@rp/components/stickers-tab";
import { useApiQuery } from "@rp/hooks/use-api-query";
import {
  BookOpen,
  CheckCircle2,
  ImageIcon,
  Link2,
  MemoryStick,
  RefreshCw,
  Users,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { RoleplaySummary } from "@/api/types";
import { ErrorState, LoadingState } from "@/components/common/data-state";
import { Metric } from "@/components/common/metric";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

function readTab(): string {
  const hash = location.hash.replace(/^#/, "");
  return hash.length > 0 ? hash : "overview";
}

export function RoleplayPage() {
  const [tab, setTabState] = useState(readTab);
  const summary = useApiQuery<RoleplaySummary>("/plugins/roleplay/summary", {
    intervalMs: 30_000,
  });
  const [memoryTarget, setMemoryTarget] = useState<MemoryTarget | null>(null);
  const [stickerPersona, setStickerPersona] = useState<string | null>(null);

  useEffect(() => {
    const onHash = () => setTabState(readTab());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const setTab = (value: string) => {
    setTabState(value);
    try {
      location.hash = value === "overview" ? "" : value;
    } catch {
      // Opaque-origin sandboxes can reject some navigation APIs; state still works.
    }
  };

  const openMemory = (target: MemoryTarget) => {
    setMemoryTarget(target);
    setTab("memory");
  };

  return (
    <div className="mx-auto w-full max-w-[1500px] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs leading-5 text-muted-foreground">
          角色卡、世界书、表情包、Markdown 记忆和 QQ 会话绑定。
        </p>
        <div className="flex items-center gap-2">
          {summary.data !== null && (
            <Badge variant="outline">
              {summary.data.personas.total} 角色 · {summary.data.bindings.total} 绑定
            </Badge>
          )}
          <Button variant="outline" size="sm" onClick={() => void summary.refresh(true)}>
            <RefreshCw /> 刷新
          </Button>
        </div>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="overview">概览</TabsTrigger>
          <TabsTrigger value="personas">角色</TabsTrigger>
          <TabsTrigger value="stickers">表情包</TabsTrigger>
          <TabsTrigger value="memory">记忆</TabsTrigger>
          <TabsTrigger value="bindings">绑定</TabsTrigger>
          <TabsTrigger value="settings">设置</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-4">
          <OverviewTab
            summary={summary}
            onOpen={(target) => {
              if (target === "personas") setTab("personas");
              if (target === "stickers") setTab("stickers");
              if (target === "memory") setTab("memory");
            }}
          />
        </TabsContent>

        <TabsContent value="personas" className="mt-4">
          <PersonasTab
            onOpenMemory={openMemory}
            onOpenStickers={(personaId) => {
              setStickerPersona(personaId);
              setTab("stickers");
            }}
          />
        </TabsContent>
        <TabsContent value="stickers" className="mt-4">
          <StickersTab initialPersonaId={stickerPersona} />
        </TabsContent>
        <TabsContent value="memory" className="mt-4">
          <MemoryTab initial={memoryTarget} />
        </TabsContent>
        <TabsContent value="bindings" className="mt-4">
          <BindingsTab />
        </TabsContent>
        <TabsContent value="settings" className="mt-4">
          <SettingsTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function OverviewTab({
  summary,
  onOpen,
}: {
  summary: ReturnType<typeof useApiQuery<RoleplaySummary>>;
  onOpen: (target: "personas" | "stickers" | "memory") => void;
}) {
  if (summary.loading && summary.data === null) return <LoadingState rows={6} />;
  if (summary.error !== null && summary.data === null) {
    return (
      <ErrorState
        message={summary.error}
        action={
          <Button size="sm" onClick={() => void summary.refresh()}>
            重试
          </Button>
        }
      />
    );
  }
  if (summary.data === null) return null;
  const data = summary.data;
  return (
    <div className="space-y-4">
      {summary.error !== null && (
        <p
          role="alert"
          className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          刷新失败：{summary.error}（当前显示上次成功的数据）
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Metric
          label="角色"
          value={data.personas.total}
          hint="角色卡目录"
          icon={<Users />}
          onClick={() => onOpen("personas")}
        />
        <Metric
          label="表情"
          value={data.stickers.total}
          hint={`角色 ${data.stickers.personas.length} 组 · 全局 ${data.stickers.global.count} 张`}
          icon={<ImageIcon />}
          onClick={() => onOpen("stickers")}
        />
        <Metric
          label="记忆"
          value={data.memory.scopes}
          hint="按角色与会话隔离"
          icon={<MemoryStick />}
          onClick={() => onOpen("memory")}
        />
        <Metric label="绑定" value={data.bindings.total} hint="QQ 会话 → 角色" icon={<Link2 />} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card density="compact">
          <CardHeader>
            <CardTitle>诊断</CardTitle>
            <CardDescription>目录和密钥检查。</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {data.checks.map((check) => (
              <div
                key={check.id}
                className="flex items-start gap-2 rounded-xl border border-border/60 bg-card/40 p-2 text-xs"
              >
                {check.ok ? (
                  <CheckCircle2
                    className="mt-0.5 size-4 shrink-0 text-[var(--success)]"
                    aria-hidden="true"
                  />
                ) : (
                  <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <p className="font-medium">
                    {check.label}
                    <span className="sr-only">{check.ok ? "（正常）" : "（异常）"}</span>
                  </p>
                  <p className="truncate text-muted-foreground">{check.detail}</p>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card density="compact">
          <CardHeader>
            <CardTitle>运行信息</CardTitle>
            <CardDescription>当前插件解析后的路径和模式。</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5 text-xs">
            <InfoRow label="Personas" value={data.paths.personas} />
            <InfoRow label="Stickers" value={data.paths.stickers} />
            <InfoRow label="Memory" value={data.paths.memory} />
            <InfoRow label="Database" value={data.paths.database} />
            <div className="flex flex-wrap gap-1 pt-1">
              <Badge variant="outline">judge: {data.jev.judge}</Badge>
              <Badge variant={data.jev.configured ? "default" : "secondary"}>
                Jev {data.jev.configured ? "已配置" : "未配置"}
              </Badge>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card density="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="size-4 text-primary" /> 快速开始
          </CardTitle>
          <CardDescription>第一次使用 Roleplay 的最短路径。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2.5 text-sm md:grid-cols-3">
          <Step index={1} title="导入角色卡" description="在「角色」页上传 CCv2/V3 JSON 或 PNG。" />
          <Step
            index={2}
            title="在 QQ 中启用"
            description="发送 !persona use 角色ID，绑定和开场白会立即生效。"
          />
          <Step
            index={3}
            title="整理表情与记忆"
            description="在「表情包」上传情绪素材，在「记忆」查看/编辑 Markdown。"
          />
        </CardContent>
      </Card>
    </div>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className="truncate font-mono" title={value}>
        {value}
      </span>
    </div>
  );
}

function Step({
  index,
  title,
  description,
}: {
  index: number;
  title: string;
  description: string;
}) {
  return (
    <div className="rounded-xl border border-border/60 bg-card/40 p-3">
      <div className="flex items-center gap-2">
        <span className="flex size-5 items-center justify-center rounded-full bg-primary/12 text-[11px] font-semibold text-primary">
          {index}
        </span>
        <p className="font-medium">{title}</p>
      </div>
      <p className="mt-1.5 text-xs leading-5 text-muted-foreground">{description}</p>
    </div>
  );
}
