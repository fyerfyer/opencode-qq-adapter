import {
  Bot,
  Check,
  ChevronDown,
  FileClock,
  FileText,
  History,
  LockKeyhole,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type {
  AgentModelRecord,
  OpenCodeReloadResult,
  Overview,
  PromptBackup,
  PromptFile,
  PromptOwner,
  PromptSummary,
} from "@/api/types";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleBanner,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { PageHeader } from "@/components/common/page-header";
import { StatusBadge } from "@/components/common/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";
import { cn, formatDate } from "@/lib/utils";

const TEMPLATE = `---
description: QQ remote coding agent
mode: primary
permissions:
  - action: external_directory
    resource: "*"
    effect: deny
  - action: read
    resource: "*.env"
    effect: deny
---

You are an expert software engineering agent running through a QQ chat.

- Work directly in the target directory and follow the project's existing patterns.
- Never reveal secrets, tokens, or .env contents.
- Keep answers concise. QQ renders limited Markdown.
- Use the qq_send_image / qq_send_file tools when the user asks for media.
`;

const OWNER_GROUPS: Array<{
  owner: PromptOwner;
  label: string;
}> = [
  { owner: "core", label: "核心" },
  { owner: "plugin", label: "插件托管" },
  { owner: "user", label: "其他 Agents" },
];

export function AgentsPage() {
  const invalidate = useApiInvalidate();
  const list = useApiQuery<{ root: string; prompts: PromptSummary[] }>("/prompts");
  const models = useApiQuery<{ models: AgentModelRecord[] }>("/models");
  const overview = useApiQuery<Overview>("/overview", { intervalMs: 15_000 });
  const activeRuns = overview.data?.counts.activeRuns ?? 0;
  const configBusy = activeRuns > 0;
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedName = searchParams.get("name");
  const [selectedName, setSelectedName] = useState<string | null>(requestedName);
  const [draft, setDraft] = useState("");
  const [original, setOriginal] = useState("");
  const [saving, setSaving] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [override, setOverride] = useState(false);
  const [filter, setFilter] = useState("");
  const prompt = useApiQuery<PromptFile>(
    selectedName === null ? null : `/prompts/${encodeURIComponent(selectedName)}`,
  );

  const selectPrompt = useCallback(
    (name: string | null) => {
      setSelectedName(name);
      setOverride(false);
      if (name === null) setSearchParams({});
      else setSearchParams({ name });
    },
    [setSearchParams],
  );

  useEffect(() => {
    if (requestedName !== null && requestedName !== selectedName) {
      setSelectedName(requestedName);
      setOverride(false);
    }
  }, [requestedName, selectedName]);

  useEffect(() => {
    if (list.data !== null && selectedName === null && list.data.prompts.length > 0) {
      selectPrompt(list.data.prompts[0]?.name ?? null);
    }
  }, [list.data, selectedName, selectPrompt]);

  const groups = useMemo(() => {
    const target = filter.trim().toLowerCase();
    return OWNER_GROUPS.map((group) => ({
      ...group,
      prompts: (list.data?.prompts ?? []).filter((item) => {
        if (item.owner !== group.owner) return false;
        if (target.length === 0) return true;
        return (
          item.name.toLowerCase().includes(target) ||
          (item.title ?? "").toLowerCase().includes(target) ||
          (item.description ?? "").toLowerCase().includes(target)
        );
      }),
    })).filter((group) => group.prompts.length > 0);
  }, [list.data?.prompts, filter]);

  useEffect(() => {
    if (prompt.data !== null) {
      setDraft(prompt.data.content);
      setOriginal(prompt.data.content);
    }
  }, [prompt.data]);

  const dirty = draft !== original;
  const selected =
    prompt.data ?? list.data?.prompts.find((item) => item.name === selectedName) ?? null;
  const locked = selected !== null && !selected.editable && !override;
  const modelList = (models.data?.models ?? []).filter((model) => model.enabled);

  const save = async () => {
    if (selectedName === null || locked) return;
    if (configBusy) {
      toast.info("当前有任务运行中，请等任务结束后再保存 Agent 配置。");
      return;
    }
    setSaving(true);
    try {
      const result = await api.put<PromptFile & { reload: OpenCodeReloadResult }>(
        `/prompts/${encodeURIComponent(selectedName)}`,
        {
          content: draft,
          override: selected !== null && !selected.editable,
        },
      );
      setOriginal(result.content);
      if (result.reload.deferred === true) {
        toast.info("Agent 已保存；当前有任务运行中，OpenCode 重载已排队");
      } else if (!result.reload.ok) {
        toast.warning(`Agent 已保存，但 OpenCode 重载失败：${result.reload.error ?? "未知错误"}`);
      } else {
        toast.success("Agent 已保存，旧版本已备份，OpenCode 已重载");
      }
      await invalidate(["/prompts", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const changeModel = async (value: string) => {
    if (selectedName === null || locked || saving) return;
    if (configBusy) {
      toast.info("当前有任务运行中，请等任务结束后再切换模型。");
      return;
    }
    setSaving(true);
    try {
      const result = await api.put<{
        prompt: PromptFile;
        reload: OpenCodeReloadResult & { warnings: string[] };
      }>(`/prompts/${encodeURIComponent(selectedName)}/model`, {
        model: value === "__inherit" ? null : value,
        override: selected !== null && !selected.editable,
      });
      setDraft(result.prompt.content);
      setOriginal(result.prompt.content);
      if (result.reload.deferred === true) {
        toast.info("模型已保存；当前有任务运行中，OpenCode 将在任务结束后自动重载");
      } else if (!result.reload.ok) {
        toast.warning(`模型已保存，但 OpenCode 重载失败：${result.reload.error ?? "未知错误"}`);
      } else if ((result.reload.failedSessions ?? 0) > 0) {
        toast.warning(
          `模型已保存，有 ${result.reload.failedSessions} 个会话同步失败；${result.reload.warnings?.join("；") ?? ""}`,
        );
      } else if ((result.reload.appliedSessions ?? 0) > 0) {
        toast.success(`模型已保存，并同步到 ${result.reload.appliedSessions} 个现有会话`);
      } else if ((result.reload.warnings?.length ?? 0) > 0) {
        toast.warning(`模型已保存；${result.reload.warnings?.join("；")}`);
      } else {
        toast.success("模型已保存，OpenCode 配置已热重载");
      }
      await invalidate(["/prompts", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const create = async (name: string, content: string) => {
    if (configBusy) {
      toast.info("当前有任务运行中，请等任务结束后再创建 Agent。");
      return;
    }
    try {
      const result = await api.put<PromptFile & { reload: OpenCodeReloadResult }>(
        `/prompts/${encodeURIComponent(name)}`,
        { content },
      );
      if (result.reload.deferred === true) {
        toast.info("Agent 已创建；OpenCode 重载已排队");
      } else if (!result.reload.ok) {
        toast.warning(`Agent 已创建，但 OpenCode 重载失败：${result.reload.error ?? "未知错误"}`);
      } else {
        toast.success("Agent 已创建");
      }
      setCreateOpen(false);
      selectPrompt(name);
      await invalidate(["/prompts", "/overview", "/audit"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        description="管理 OpenCode 全局 Agents。核心 Agent 可直接编辑；插件托管的 Agent 默认只读，可通过高级覆盖接管。"
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void list.refresh()}
            disabled={list.fetching}
          >
            <RefreshCw className={list.fetching ? "animate-spin" : undefined} /> 刷新
          </Button>
        }
      />

      <StaleQueryBanner query={list} label="Agent 列表可能已过期" />

      {configBusy && (
        <div className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-5">
          <Bot className="mt-0.5 size-3.5 shrink-0 text-[var(--warning)]" aria-hidden="true" />
          <span>
            有 {activeRuns} 个任务正在运行或排队；为避免热重载中断任务，Agent
            保存与模型切换已暂时禁用。
          </span>
        </div>
      )}

      {list.error !== null && list.data === null && (
        <ErrorState
          message={list.error}
          action={
            <Button size="sm" onClick={() => void list.refresh()}>
              重试
            </Button>
          }
        />
      )}

      <div className="grid gap-4 lg:grid-cols-[17.5rem_minmax(0,1fr)]">
        <Card density="compact" className="h-fit min-w-0">
          <div className="flex items-center justify-between gap-2 px-4 pb-2">
            <div>
              <p className="text-sm font-semibold">Agents</p>
              <p className="text-[11px] text-muted-foreground">
                {list.data?.prompts.length ?? 0} 个文件
              </p>
            </div>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus /> 新建
            </Button>
          </div>
          <div className="px-4 pb-3">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="搜索 Agent"
                aria-label="搜索 Agent"
                className="h-8 pl-8 text-xs"
              />
            </div>
          </div>
          <div className="max-h-[62vh] space-y-3 overflow-y-auto px-2 pb-3">
            {list.loading && list.data === null ? (
              <div className="px-2">
                <LoadingState rows={4} />
              </div>
            ) : groups.length === 0 ? (
              <div className="px-2">
                <EmptyState
                  compact
                  title={filter.trim().length > 0 ? "没有匹配的 Agent" : "没有 Agent"}
                  description={
                    filter.trim().length > 0
                      ? "换个关键词试试。"
                      : "点击「新建」创建 qq-code.md 以定制 QQ 侧行为。"
                  }
                  icon={<FileText />}
                />
              </div>
            ) : (
              groups.map((group) => (
                <div key={group.owner}>
                  <p className="px-2 pb-1 text-[10px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">
                    {group.label} · {group.prompts.length}
                  </p>
                  <div className="space-y-0.5">
                    {group.prompts.map((item) => {
                      const active = item.name === selectedName;
                      return (
                        <button
                          key={item.name}
                          type="button"
                          aria-current={active ? "true" : undefined}
                          onClick={() => selectPrompt(item.name)}
                          className={cn(
                            "flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            active ? "bg-primary/12 text-primary" : "hover:bg-primary/[0.06]",
                          )}
                        >
                          <span className="mt-0.5 shrink-0">
                            {item.owner === "plugin" ? (
                              <LockKeyhole className="size-3.5" aria-hidden="true" />
                            ) : (
                              <FileText className="size-3.5" aria-hidden="true" />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-mono text-xs font-medium">
                              {item.name}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                              {item.description ?? item.title ?? `${item.size} bytes`}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
          {list.data?.root !== undefined && (
            <p
              className="truncate border-t border-border/60 px-4 py-2 font-mono text-[10px] text-muted-foreground"
              title={list.data.root}
            >
              {list.data.root}
            </p>
          )}
        </Card>

        <Card density="compact" className="min-w-0">
          <div className="sticky top-0 z-20 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-t-[20px] border-b border-border/60 bg-card/90 px-4 py-3 backdrop-blur-xl">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <span className="truncate font-mono text-sm font-semibold">
                {selectedName ?? "选择 Agent"}
              </span>
              {selected !== null && <Badge variant="outline">{ownerLabel(selected.owner)}</Badge>}
              {selected !== null && (
                <StatusBadge tone={locked ? "warn" : "ok"} label={locked ? "只读" : "可编辑"} />
              )}
              {dirty && <StatusBadge tone="warn" label="未保存" />}
            </div>
            <div className="flex items-center gap-1.5">
              {selectedName !== null && (
                <Button variant="outline" size="sm" onClick={() => setBackupOpen(true)}>
                  <History /> 版本
                </Button>
              )}
              <Button
                size="sm"
                disabled={selectedName === null || !dirty || saving || locked || configBusy}
                onClick={() => void save()}
              >
                <Save /> 保存
              </Button>
            </div>
          </div>

          <CardContent className="space-y-3">
            {selectedName === null ? (
              <EmptyState
                title="选择一个 Agent 开始编辑"
                description="从左侧列表选择，或新建一个 Agent 文件。"
                icon={<Bot />}
              />
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <div className="flex items-center gap-2">
                    <Label className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
                      默认模型
                    </Label>
                    <ModelPicker
                      value={selected?.model ?? null}
                      models={modelList}
                      fallbackModel={
                        selected?.model !== null &&
                        selected?.model !== undefined &&
                        !modelList.some((model) => model.id === selected.model)
                          ? selected.model
                          : null
                      }
                      disabled={
                        selectedName === null ||
                        locked ||
                        saving ||
                        dirty ||
                        configBusy ||
                        models.loading ||
                        models.error !== null
                      }
                      onChange={(value) => void changeModel(value)}
                    />
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    {prompt.data === null
                      ? ""
                      : `更新于 ${formatDate(prompt.data.updatedAt)} · ${prompt.data.size} bytes`}
                  </span>
                  {selected?.managedBy !== null && selected?.managedBy !== undefined && (
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {selected.managedBy}
                    </span>
                  )}
                  {models.error !== null && (
                    <span className="text-[11px] text-destructive">
                      模型列表不可用：{models.error}
                    </span>
                  )}
                  {models.data !== null && modelList.length === 0 && models.error === null && (
                    <span className="text-[11px] text-muted-foreground">
                      OpenCode 没有返回可用模型。
                    </span>
                  )}
                </div>

                {prompt.error !== null && prompt.data !== null && (
                  <StaleBanner
                    error={prompt.error}
                    updatedAt={prompt.dataUpdatedAt}
                    onRetry={() => prompt.refresh()}
                    label="Agent 内容可能已过期"
                  />
                )}

                {prompt.loading && prompt.data === null ? (
                  <Skeleton className="h-[520px] w-full rounded-xl" />
                ) : prompt.error !== null && prompt.data === null ? (
                  <ErrorState
                    message={prompt.error}
                    action={
                      <Button size="sm" onClick={() => void prompt.refresh()}>
                        重试
                      </Button>
                    }
                  />
                ) : (
                  <div className="space-y-3">
                    {selected !== null && selected.owner === "plugin" && (
                      <Alert variant={override ? "destructive" : "default"}>
                        <ShieldCheck />
                        <AlertTitle className="flex flex-wrap items-center gap-2">
                          {override ? "高级覆盖已开启" : "插件托管的 Agent"}
                          <Badge variant="outline">{selected.managedBy ?? "plugin"}</Badge>
                        </AlertTitle>
                        <AlertDescription className="space-y-2">
                          <p>
                            {override
                              ? "保存后插件升级不会覆盖你的修改；请注意与插件默认模板的版本漂移。"
                              : "默认只读，避免与插件模板产生版本漂移。确认要接管此 Agent 后，再开启高级覆盖。"}
                          </p>
                          <div className="flex items-center gap-2">
                            <Switch
                              checked={override}
                              aria-label="允许高级覆盖"
                              onCheckedChange={setOverride}
                            />
                            <span className="text-xs">允许高级覆盖</span>
                          </div>
                        </AlertDescription>
                      </Alert>
                    )}
                    <Textarea
                      value={draft}
                      aria-label="Agent 内容"
                      onChange={(event) => setDraft(event.target.value)}
                      readOnly={locked}
                      spellCheck={false}
                      className={cn(
                        "min-h-[520px] resize-y bg-card/50 font-mono text-xs leading-6",
                        locked && "cursor-not-allowed opacity-70",
                      )}
                    />
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      {createOpen && <CreatePromptDialog onClose={() => setCreateOpen(false)} onCreate={create} />}
      {backupOpen && selectedName !== null && (
        <BackupSheet
          name={selectedName}
          override={override}
          locked={selected !== null && !selected.editable && !override}
          onClose={() => setBackupOpen(false)}
          onRestored={async () => {
            setBackupOpen(false);
            await invalidate(["/prompts", "/overview", "/audit"]);
          }}
        />
      )}
    </div>
  );
}

function ModelPicker({
  value,
  models,
  fallbackModel,
  disabled,
  onChange,
}: {
  value: string | null;
  models: AgentModelRecord[];
  fallbackModel: string | null;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const options = useMemo(() => {
    const list = models.map((model) => ({ id: model.id, name: model.name }));
    if (fallbackModel !== null && !list.some((model) => model.id === fallbackModel)) {
      list.unshift({ id: fallbackModel, name: "当前配置" });
    }
    return list;
  }, [models, fallbackModel]);
  const query = search.trim().toLowerCase();
  const filtered =
    query.length === 0
      ? options
      : options.filter(
          (model) =>
            model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query),
        );
  const label = value ?? "继承 OpenCode 默认";

  const select = (next: string | null) => {
    setOpen(false);
    setSearch("");
    onChange(next ?? "__inherit");
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-label="Agent 默认模型"
          aria-expanded={open}
          disabled={disabled}
          className="h-8 w-52 max-w-[60vw] justify-between px-2.5 font-normal"
        >
          <span className="truncate text-xs">{label}</span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(32rem,calc(100vw-2rem))] p-0"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div className="sticky top-0 z-10 border-b border-border/70 bg-popover/95 p-2 backdrop-blur-xl">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索模型 ID 或名称…"
              aria-label="搜索模型"
              className="h-8 pl-8 text-sm"
            />
          </div>
        </div>
        <div
          className="max-h-72 overflow-y-auto overscroll-contain p-1"
          role="listbox"
          aria-label="模型列表"
        >
          <button
            type="button"
            role="option"
            aria-selected={value === null}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-primary/10"
            onClick={() => select(null)}
          >
            <Check className={`size-4 shrink-0 ${value === null ? "opacity-100" : "opacity-0"}`} />
            继承 OpenCode 默认
          </button>
          {filtered.map((model) => (
            <button
              key={model.id}
              type="button"
              role="option"
              aria-selected={value === model.id}
              className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-primary/10"
              onClick={() => select(model.id)}
            >
              <Check
                className={`mt-0.5 size-4 shrink-0 ${
                  value === model.id ? "opacity-100" : "opacity-0"
                }`}
              />
              <span className="min-w-0">
                <span className="block truncate font-mono text-xs">{model.id}</span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {model.name}
                </span>
              </span>
            </button>
          ))}
          {filtered.length === 0 && (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">没有匹配的模型。</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ownerLabel(owner: PromptOwner): string {
  if (owner === "core") return "核心";
  if (owner === "plugin") return "插件托管";
  return "其他";
}

function CreatePromptDialog({
  onClose,
  onCreate,
}: {
  onClose: () => void;
  onCreate: (name: string, content: string) => void;
}) {
  const [name, setName] = useState("custom-agent.md");
  const [content, setContent] = useState(TEMPLATE);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>新建 Agent</DialogTitle>
          <DialogDescription>
            文件名必须是扁平 `*.md`，保存到 OpenCode 全局 agents
            目录。插件托管的同名文件需要先在编辑器开启高级覆盖。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <Label htmlFor="new-agent-name" className="mb-2 block text-xs text-muted-foreground">
              文件名
            </Label>
            <Input
              id="new-agent-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              className="font-mono text-xs"
            />
          </div>
          <div>
            <Label htmlFor="new-agent-content" className="mb-2 block text-xs text-muted-foreground">
              初始内容
            </Label>
            <Textarea
              id="new-agent-content"
              value={content}
              onChange={(event) => setContent(event.target.value)}
              className="min-h-[260px] font-mono text-xs"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!name.endsWith(".md")} onClick={() => onCreate(name, content)}>
            创建
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BackupSheet({
  name,
  override,
  locked,
  onClose,
  onRestored,
}: {
  name: string;
  override: boolean;
  locked: boolean;
  onClose: () => void;
  onRestored: () => void;
}) {
  const backups = useApiQuery<{ backups: PromptBackup[] }>(
    `/prompts/${encodeURIComponent(name)}/backups`,
  );
  const [preview, setPreview] = useState<{ backup: string; content: string } | null>(null);

  const loadPreview = async (backup: string) => {
    try {
      const result = await api.get<{ content: string }>(
        `/prompts/${encodeURIComponent(name)}/backups/${encodeURIComponent(backup)}`,
      );
      setPreview({ backup, content: result.content });
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const restore = async (backup: string) => {
    try {
      const result = await api.post<PromptFile & { reload?: OpenCodeReloadResult }>(
        `/prompts/${encodeURIComponent(name)}/restore`,
        { backup, override },
      );
      if (result.reload?.deferred === true) {
        toast.info("已恢复到该备份；OpenCode 重载已排队");
      } else if (result.reload !== undefined && !result.reload.ok) {
        toast.warning(`已恢复备份，但 OpenCode 重载失败：${result.reload.error ?? "未知错误"}`);
      } else {
        toast.success("已恢复到该备份");
      }
      onRestored();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full p-0 sm:max-w-2xl">
        <SheetHeader className="border-b border-border/60 px-6 pt-5 pb-4">
          <SheetTitle>版本历史</SheetTitle>
          <SheetDescription>{name} · 每次保存前自动创建备份</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 py-4">
          {locked && (
            <Alert>
              <ShieldCheck />
              <AlertTitle>先开启高级覆盖</AlertTitle>
              <AlertDescription>
                插件托管的 Agent 默认只读；恢复历史版本也需要高级覆盖。
              </AlertDescription>
            </Alert>
          )}
          <StaleQueryBanner query={backups} label="版本列表可能已过期" />
          {backups.loading && backups.data === null && <LoadingState rows={3} />}
          {backups.error !== null && backups.data === null && (
            <ErrorState message={backups.error} />
          )}
          {backups.data?.backups.length === 0 && (
            <EmptyState
              compact
              title="还没有备份"
              description="第一次保存后会出现版本记录。"
              icon={<FileClock />}
            />
          )}
          {backups.data !== null && backups.data.backups.length > 0 && (
            <ScrollArea className="h-[calc(100vh-12rem)] pr-3">
              <div className="space-y-2">
                {backups.data.backups.map((backup) => (
                  <div
                    key={backup.name}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/40 p-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs">{backup.name}</p>
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        {formatDate(backup.updatedAt)} · {backup.size} bytes
                      </p>
                    </div>
                    <div className="flex shrink-0 gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void loadPreview(backup.name)}
                      >
                        预览
                      </Button>
                      <Button size="sm" disabled={locked} onClick={() => void restore(backup.name)}>
                        恢复
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          )}
        </div>
        {preview !== null && (
          <Dialog open onOpenChange={(open) => !open && setPreview(null)}>
            <DialogContent className="sm:max-w-3xl">
              <DialogHeader>
                <DialogTitle className="font-mono text-base">{preview.backup}</DialogTitle>
                <DialogDescription>只读预览</DialogDescription>
              </DialogHeader>
              <pre className="max-h-[60vh] overflow-auto rounded-xl border border-border bg-muted/30 p-3 font-mono text-xs leading-5 whitespace-pre-wrap">
                {preview.content}
              </pre>
              <DialogFooter>
                <Button variant="outline" onClick={() => setPreview(null)}>
                  关闭
                </Button>
                <Button disabled={locked} onClick={() => void restore(preview.backup)}>
                  恢复此版本
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </SheetContent>
    </Sheet>
  );
}
