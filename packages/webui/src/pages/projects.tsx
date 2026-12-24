import { Copy, FolderGit2, Pencil, Plus, RefreshCw, Search, Star, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { AccessSnapshot, MetaInfo, ProjectRecord } from "@/api/types";
import { ConfirmDelete } from "@/components/common/confirm-delete";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { IconTooltipButton } from "@/components/common/icon-tooltip";
import { PageHeader } from "@/components/common/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";

export function ProjectsPage() {
  const query = useApiQuery<AccessSnapshot>("/access");
  const meta = useApiQuery<MetaInfo>("/meta");
  const invalidate = useApiInvalidate();
  const { data, error, loading, refresh } = query;
  const [dialog, setDialog] = useState<ProjectRecord | "new" | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [keyword, setKeyword] = useState("");

  const save = async (path: string, body: unknown) => {
    try {
      await api.put(path, body, data?.configHash ?? undefined);
      toast.success("项目配置已保存");
      setDialog(null);
      await invalidate(["/access", "/meta", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const remove = async (id: string) => {
    try {
      await api.delete(`/projects/${encodeURIComponent(id)}`, data?.configHash ?? undefined);
      toast.success("项目已删除");
      await invalidate(["/access", "/meta", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const setDefaultProject = async (id: string, isDefault: boolean) => {
    try {
      await api.put(
        "/settings/default-project",
        { projectId: isDefault ? null : id },
        data?.configHash ?? undefined,
      );
      toast.success(isDefault ? `已取消默认项目 ${id}` : `已将 ${id} 设为默认项目`);
      await invalidate(["/access", "/meta", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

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

  const visible = data.projects.filter((project) => !project.hidden);
  const internal = data.projects.filter((project) => project.hidden);
  const authorizedUsers = data.users.filter(
    (user) => user.projects.includes("*") || user.projects.some((id) => !isHidden(id, data)),
  );
  const defaultProject = meta.data?.defaultProject ?? null;

  return (
    <div className="space-y-4">
      <PageHeader
        description={`注册可供 QQ 成员使用的项目目录。可见项目 ${visible.length} · 内部项目 ${internal.length} · 已授权成员 ${authorizedUsers.length}。`}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void refresh()}>
              <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
            </Button>
            <Button size="sm" onClick={() => setDialog("new")}>
              <Plus /> 添加项目
            </Button>
          </>
        }
      />

      <StaleQueryBanner query={query} label="项目与成员数据可能已过期" />

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索项目 ID、路径或描述"
            aria-label="搜索项目"
            className="pl-9"
          />
        </div>
        {internal.length > 0 && (
          <div className="inline-flex items-center gap-2 rounded-full border border-border bg-card/55 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-xl">
            <Switch
              checked={showHidden}
              onCheckedChange={setShowHidden}
              aria-label="显示内部项目"
            />
            显示内部项目（{internal.length}）
          </div>
        )}
      </div>

      <Card density="compact">
        <CardContent className="px-2">
          <ProjectsTable
            projects={data.projects}
            showHidden={showHidden}
            keyword={keyword}
            defaultProject={defaultProject}
            onEdit={setDialog}
            onDelete={remove}
            onToggleDefault={(project) =>
              void setDefaultProject(project.id, project.id === defaultProject)
            }
          />
        </CardContent>
      </Card>

      {dialog !== null && (
        <ProjectDialog
          key={dialog === "new" ? "new" : dialog.id}
          project={dialog === "new" ? undefined : dialog}
          onClose={() => setDialog(null)}
          onSave={(projectId, body) =>
            save(`/projects/${encodeURIComponent(dialog === "new" ? projectId : dialog.id)}`, body)
          }
        />
      )}
    </div>
  );
}

function ProjectsTable({
  projects,
  showHidden,
  keyword,
  defaultProject,
  onEdit,
  onDelete,
  onToggleDefault,
}: {
  projects: ProjectRecord[];
  showHidden: boolean;
  keyword: string;
  defaultProject: string | null;
  onEdit: (project: ProjectRecord) => void;
  onDelete: (id: string) => Promise<void>;
  onToggleDefault: (project: ProjectRecord) => void;
}) {
  const filtered = useMemo(() => {
    const target = keyword.trim().toLowerCase();
    return projects.filter((project) => {
      if (!showHidden && project.hidden) return false;
      if (target.length === 0) return true;
      return (
        project.id.toLowerCase().includes(target) ||
        project.path.toLowerCase().includes(target) ||
        (project.description ?? "").toLowerCase().includes(target) ||
        (project.agent ?? "").toLowerCase().includes(target) ||
        (project.model ?? "").toLowerCase().includes(target)
      );
    });
  }, [projects, keyword, showHidden]);

  if (filtered.length === 0) {
    return (
      <EmptyState
        compact
        title={keyword.trim().length > 0 ? "没有匹配的项目" : "还没有项目"}
        description={
          keyword.trim().length > 0
            ? "换个关键词，或清空搜索条件。"
            : "点击右上角「添加项目」注册第一个项目目录。"
        }
        icon={<FolderGit2 />}
      />
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>ID / 描述</TableHead>
          <TableHead>路径</TableHead>
          <TableHead>Agent / Model</TableHead>
          <TableHead className="text-right">操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {filtered.map((project) => {
          const isDefault = project.id === defaultProject;
          return (
            <TableRow key={project.id}>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{project.id}</span>
                  {project.hidden && <Badge variant="outline">内部</Badge>}
                  {isDefault && (
                    <Badge variant="default" className="gap-1">
                      <Star className="size-2.5 fill-current" /> 默认
                    </Badge>
                  )}
                  {project.managed_by !== undefined && (
                    <Badge variant="secondary" className="font-mono text-[10px]">
                      {project.managed_by}
                    </Badge>
                  )}
                </div>
                {project.description !== undefined && (
                  <div className="max-w-56 truncate text-[11px] text-muted-foreground">
                    {project.description}
                  </div>
                )}
              </TableCell>
              <TableCell className="max-w-80">
                <div className="flex items-center gap-1">
                  <code
                    className="block max-w-64 truncate rounded-md bg-muted px-2 py-1 font-mono text-[11px]"
                    title={project.path}
                  >
                    {project.path}
                  </code>
                  <IconTooltipButton
                    label={`复制 ${project.id} 路径`}
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => void copyText(project.path)}
                  >
                    <Copy />
                  </IconTooltipButton>
                </div>
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                <div>{project.agent ?? "默认 agent"}</div>
                <div>{project.model ?? "默认 model"}</div>
              </TableCell>
              <TableCell className="text-right">
                <div className="flex justify-end gap-0.5">
                  <IconTooltipButton
                    label={
                      isDefault ? `取消 ${project.id} 的默认项目` : `将 ${project.id} 设为默认项目`
                    }
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => onToggleDefault(project)}
                  >
                    <Star
                      className={isDefault ? "fill-current text-[var(--warning)]" : undefined}
                    />
                  </IconTooltipButton>
                  <IconTooltipButton
                    label={`编辑项目 ${project.id}`}
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => onEdit(project)}
                  >
                    <Pencil />
                  </IconTooltipButton>
                  <ConfirmDelete
                    title={`删除项目 ${project.id}？`}
                    description="成员配置中对它的引用会阻止保存并返回校验错误。"
                    onConfirm={() => onDelete(project.id)}
                    trigger={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`删除项目 ${project.id}`}
                        title={`删除项目 ${project.id}`}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 />
                      </Button>
                    }
                  />
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    toast.success("路径已复制");
  } catch {
    toast.error("复制失败，请手动选择路径");
  }
}

function isHidden(id: string, data: AccessSnapshot): boolean {
  return data.projects.find((project) => project.id === id)?.hidden === true;
}

function ProjectDialog({
  project,
  onClose,
  onSave,
}: {
  project?: ProjectRecord;
  onClose: () => void;
  onSave: (id: string, body: Record<string, unknown>) => void;
}) {
  const [id, setId] = useState(project?.id ?? "");
  const [path, setPath] = useState(project?.path ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const [agent, setAgent] = useState(project?.agent ?? "");
  const [model, setModel] = useState(project?.model ?? "");
  const [hidden, setHidden] = useState(project?.hidden ?? false);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{project === undefined ? "添加项目" : `编辑项目 ${project.id}`}</DialogTitle>
          <DialogDescription>
            相对路径会相对配置文件所在目录解析。内部项目不会出现在成员的项目选择中。
          </DialogDescription>
        </DialogHeader>
        <div className="grid max-h-[70vh] gap-4 overflow-y-auto py-2 sm:grid-cols-2">
          <Field label="项目 ID">
            <Input
              value={id}
              disabled={project !== undefined}
              placeholder="blog"
              aria-label="项目 ID"
              onChange={(event) => setId(event.target.value)}
            />
          </Field>
          <Field label="项目路径" className="sm:col-span-2">
            <Input
              value={path}
              placeholder="/home/me/code/blog 或 ../blog"
              aria-label="项目路径"
              onChange={(event) => setPath(event.target.value)}
            />
          </Field>
          <Field label="描述" className="sm:col-span-2">
            <Input
              value={description}
              aria-label="描述"
              onChange={(event) => setDescription(event.target.value)}
              placeholder="可选"
            />
          </Field>
          <Field label="默认 agent">
            <Input
              value={agent}
              aria-label="默认 agent"
              onChange={(event) => setAgent(event.target.value)}
              placeholder="qq-code 或留空"
            />
          </Field>
          <Field label="默认 model">
            <Input
              value={model}
              aria-label="默认 model"
              onChange={(event) => setModel(event.target.value)}
              placeholder="provider/model"
            />
          </Field>
          <div className="flex items-center justify-between rounded-xl border border-border px-3 py-2 sm:col-span-2">
            <div>
              <p className="text-sm font-medium">内部项目</p>
              <p className="text-xs text-muted-foreground">
                不显示在成员可选项目中，只允许插件内部切换
              </p>
            </div>
            <Switch checked={hidden} aria-label="内部项目" onCheckedChange={setHidden} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={id.trim().length === 0 || path.trim().length === 0}
            onClick={() =>
              onSave(id.trim(), {
                path: path.trim(),
                agent: agent.trim() === "" ? null : agent.trim(),
                model: model.trim() === "" ? null : model.trim(),
                ...(description.trim() !== "" ? { description: description.trim() } : {}),
                hidden,
              })
            }
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Field({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      <Label className="mb-2 block text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}
