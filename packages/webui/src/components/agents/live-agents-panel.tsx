import { AlertTriangle, Bot, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import type { AgentsResponse, PromptSummary } from "@/api/types";
import { LoadingState, StaleQueryBanner } from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { useApiQuery } from "@/hooks/use-api-query";
import { agentIdFromPromptName } from "./create-agent-dialog";

export function LiveAgentsPanel({
  query,
  prompts,
  onSelectPrompt,
}: {
  query: ReturnType<typeof useApiQuery<AgentsResponse>>;
  prompts: PromptSummary[];
  onSelectPrompt: (name: string) => void;
}) {
  const promptByAgentId = useMemo(
    () => new Map(prompts.map((prompt) => [agentIdFromPromptName(prompt.name), prompt])),
    [prompts],
  );
  const agents = query.data?.agents ?? [];

  return (
    <Card density="compact">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <CardTitle className="flex items-center gap-2">
            <Bot className="size-4 text-primary" aria-hidden="true" /> OpenCode 实时 Agents
            {query.data !== null && <Badge variant="outline">{agents.length}</Badge>}
          </CardTitle>
          <CardDescription>
            对应全局 <code>agents/*.md</code> 文件的 Agent
            可在下方编辑；没有对应文件的为内置或仅由配置提供的只读 Agent。
          </CardDescription>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void query.refresh()}
          disabled={query.fetching}
        >
          <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
        </Button>
      </CardHeader>
      <CardContent className="space-y-2">
        <StaleQueryBanner query={query} label="实时 Agent 列表可能已过期" />
        {query.loading && query.data === null && <LoadingState rows={2} />}
        {query.error !== null && query.data === null && (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertTitle>OpenCode 不可用</AlertTitle>
            <AlertDescription className="text-xs">{query.error}</AlertDescription>
          </Alert>
        )}
        {query.data !== null && agents.length === 0 && (
          <p className="text-xs text-muted-foreground">OpenCode 没有返回任何 Agent。</p>
        )}
        {agents.length > 0 && (
          <div className="grid max-h-64 gap-2 overflow-y-auto sm:grid-cols-2 xl:grid-cols-3">
            {agents.map((agent) => {
              const prompt = promptByAgentId.get(agent.id);
              const editable = prompt?.editable === true;
              const tone = editable ? "ok" : prompt !== undefined ? "warn" : "muted";
              const label = editable
                ? "全局 .md 可编辑"
                : prompt !== undefined
                  ? "插件托管 · 只读"
                  : "内置 / 配置只读";
              return (
                <div
                  key={agent.id}
                  className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-card/40 p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-xs font-medium">{agent.id}</span>
                        <Badge variant="outline">{agent.mode}</Badge>
                        {agent.hidden && <Badge variant="secondary">隐藏</Badge>}
                      </div>
                      {agent.name.trim().length > 0 && agent.name !== agent.id && (
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                          {agent.name}
                        </p>
                      )}
                      {agent.description !== null && agent.description.trim().length > 0 && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-muted-foreground">
                          {agent.description}
                        </p>
                      )}
                    </div>
                    {prompt !== undefined && (
                      <Button
                        variant="outline"
                        size="xs"
                        className="shrink-0"
                        onClick={() => onSelectPrompt(prompt.name)}
                      >
                        {prompt.editable ? "打开文件" : "查看文件"}
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge tone={tone} label={label} />
                    {agent.model !== null && (
                      <span
                        className="min-w-0 truncate font-mono text-[10px] text-muted-foreground"
                        title={agent.model}
                      >
                        {agent.model}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
