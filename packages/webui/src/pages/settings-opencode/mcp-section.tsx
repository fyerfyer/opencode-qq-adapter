import { Pencil, Plus, Server, Trash2, Upload } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { OpenCodeResourceMutation, OpenCodeResourcesSnapshot } from "@/api/types";
import { ConfirmDelete } from "@/components/common/confirm-delete";
import { EmptyState } from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { McpDialog, type McpDialogState } from "./mcp-dialog";
import { McpImportDialog } from "./mcp-import-dialog";
import { notifyMutation } from "./shared";

export function McpSection({
  resources,
  onChanged,
}: {
  resources: OpenCodeResourcesSnapshot;
  onChanged: () => Promise<void>;
}) {
  const [dialog, setDialog] = useState<McpDialogState | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const entries = useMemo(() => Object.entries(resources.servers), [resources.servers]);

  const remove = async (name: string) => {
    try {
      const result = await api.delete<OpenCodeResourceMutation>(
        `/opencode/mcp/${encodeURIComponent(name)}`,
        resources.hash,
      );
      notifyMutation(`已删除 MCP 服务器 ${name}`, result);
      await onChanged();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  return (
    <Card density="compact">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Server className="size-4 text-primary" aria-hidden="true" /> MCP 服务器
          </CardTitle>
          <CardDescription>
            对应 opencode.json 的 mcp.servers；密钥请使用 <code>{"{env:VAR}"}</code> 引用。
          </CardDescription>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}>
            <Upload /> 导入 JSON
          </Button>
          <Button size="sm" onClick={() => setDialog({ mode: "create" })}>
            <Plus /> 新增 MCP
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {entries.length === 0 ? (
          <EmptyState
            compact
            title="还没有 MCP 服务器"
            description="点击「新增 MCP」或「导入 JSON」配置 mcp.servers。"
            icon={<Server />}
          />
        ) : (
          <div className="space-y-2">
            {entries.map(([name, config]) => {
              const type = config.type === "remote" ? "remote" : "local";
              const disabled = config.disabled === true;
              const target =
                type === "remote"
                  ? typeof config.url === "string"
                    ? config.url
                    : "未配置 URL"
                  : Array.isArray(config.command)
                    ? config.command.map(String).join(" ")
                    : "未配置命令";
              return (
                <div
                  key={name}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-card/40 p-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{name}</span>
                      <Badge variant="outline">{type === "remote" ? "远程" : "本地"}</Badge>
                      {disabled && <StatusBadge tone="muted" label="已禁用" />}
                    </div>
                    <code
                      className="mt-1 block max-w-2xl truncate font-mono text-[11px] text-muted-foreground"
                      title={target}
                    >
                      {target}
                    </code>
                  </div>
                  <div className="flex items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`编辑 MCP ${name}`}
                      title={`编辑 MCP ${name}`}
                      onClick={() => setDialog({ mode: "edit", name, config })}
                    >
                      <Pencil />
                    </Button>
                    <ConfirmDelete
                      title={`删除 MCP 服务器 ${name}？`}
                      description="会从 opencode.json 的 mcp.servers 移除此项，并触发热重载。"
                      onConfirm={() => remove(name)}
                      trigger={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`删除 MCP ${name}`}
                          title={`删除 MCP ${name}`}
                          className="text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 />
                        </Button>
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      {dialog !== null && (
        <McpDialog
          key={dialog.mode === "edit" ? dialog.name : "new"}
          state={dialog}
          hash={resources.hash}
          onClose={() => setDialog(null)}
          onSaved={onChanged}
        />
      )}
      {importOpen && (
        <McpImportDialog
          hash={resources.hash}
          onClose={() => setImportOpen(false)}
          onSaved={onChanged}
        />
      )}
    </Card>
  );
}
