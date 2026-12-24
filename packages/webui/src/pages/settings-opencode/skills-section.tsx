import { FileText, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type {
  OpenCodeResourceMutation,
  OpenCodeResourcesSnapshot,
  OpenCodeSkillInfo,
} from "@/api/types";
import { ConfirmDelete } from "@/components/common/confirm-delete";
import { EmptyState } from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { formatDate } from "@/lib/utils";
import { CreateSkillDialog } from "./create-skill-dialog";
import { notifyMutation } from "./shared";
import { SkillEditorDialog } from "./skill-editor-dialog";

export function SkillsSection({
  resources,
  onChanged,
}: {
  resources: OpenCodeResourcesSnapshot;
  onChanged: () => Promise<void>;
}) {
  const [editing, setEditing] = useState<OpenCodeSkillInfo | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const toggle = async (skill: OpenCodeSkillInfo, enabled: boolean) => {
    if (!skill.valid) {
      toast.error("技能内容无效，请先编辑修复后再启用。");
      return;
    }
    try {
      const result = await api.put<OpenCodeResourceMutation>(
        `/opencode/skills/${encodeURIComponent(skill.id)}/enabled`,
        { enabled },
      );
      notifyMutation(enabled ? `已启用技能 ${skill.id}` : `已禁用技能 ${skill.id}`, result);
      await onChanged();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const remove = async (skill: OpenCodeSkillInfo) => {
    try {
      const result = await api.delete<OpenCodeResourceMutation>(
        `/opencode/skills/${encodeURIComponent(skill.id)}`,
      );
      notifyMutation(`已删除技能 ${skill.id}`, result);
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
            <FileText className="size-4 text-primary" aria-hidden="true" /> Skills
          </CardTitle>
          <CardDescription>
            托管目录：<code>{resources.skills.managedDir}</code>
          </CardDescription>
        </div>
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <Plus /> 新增技能
        </Button>
      </CardHeader>
      <CardContent>
        {resources.skills.installed.length === 0 ? (
          <EmptyState
            compact
            title="还没有已安装技能"
            description="点击「新增技能」创建 SKILL.md，或把技能放入托管目录后刷新。"
            icon={<FileText />}
          />
        ) : (
          <div className="space-y-2">
            {resources.skills.installed.map((skill) => (
              <div
                key={skill.id}
                className="flex flex-wrap items-start gap-3 rounded-xl border border-border/70 bg-card/40 p-2.5"
              >
                <div className="min-w-0 flex-1 basis-56">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{skill.name}</span>
                    <Badge variant="outline" className="font-mono">
                      {skill.id}
                    </Badge>
                    <StatusBadge
                      tone={skill.valid ? (skill.enabled ? "ok" : "muted") : "error"}
                      label={skill.valid ? (skill.enabled ? "已启用" : "已禁用") : "无效"}
                    />
                  </div>
                  {skill.description.length > 0 && (
                    <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                      {skill.description}
                    </p>
                  )}
                  {skill.error !== null && (
                    <p className="mt-1 text-[11px] leading-4 text-destructive">{skill.error}</p>
                  )}
                  <p
                    className="mt-1 truncate font-mono text-[10px] text-muted-foreground"
                    title={skill.path}
                  >
                    {skill.relativePath} · {formatDate(skill.updatedAt)} · {skill.size} bytes
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <Switch
                    checked={skill.enabled}
                    disabled={!skill.valid}
                    aria-label={`${skill.name} 启用`}
                    title={skill.valid ? undefined : "技能内容无效，请先修复"}
                    onCheckedChange={(value) => void toggle(skill, value)}
                  />
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`编辑技能 ${skill.id}`}
                    title={`编辑技能 ${skill.id}`}
                    onClick={() => setEditing(skill)}
                  >
                    <Pencil />
                  </Button>
                  <ConfirmDelete
                    title={`删除技能 ${skill.id}？`}
                    description="会删除托管目录中的技能文件，且无法通过界面恢复。"
                    onConfirm={() => remove(skill)}
                    trigger={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`删除技能 ${skill.id}`}
                        title={`删除技能 ${skill.id}`}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 />
                      </Button>
                    }
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      {editing !== null && (
        <SkillEditorDialog
          key={editing.id}
          skill={editing}
          onClose={() => setEditing(null)}
          onSaved={onChanged}
        />
      )}
      {createOpen && (
        <CreateSkillDialog
          existingIds={resources.skills.installed.map((skill) => skill.id)}
          onClose={() => setCreateOpen(false)}
          onSaved={onChanged}
        />
      )}
    </Card>
  );
}
