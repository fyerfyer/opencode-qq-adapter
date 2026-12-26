import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { OpenCodeReloadResult, PromptFile } from "@/api/types";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import { useApiInvalidate } from "@/hooks/use-api-query";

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

export function agentIdFromPromptName(name: string): string {
  return name.endsWith(".md") ? name.slice(0, -3) : name;
}

export function CreateAgentDialog({
  onClose,
  onCreated,
  blockedReason,
}: {
  onClose: () => void;
  onCreated?: (name: string) => void | Promise<void>;
  blockedReason?: string | null;
}) {
  const invalidate = useApiInvalidate();
  const [name, setName] = useState("custom-agent.md");
  const [content, setContent] = useState(TEMPLATE);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = name.trim();
  const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/.test(trimmedName);
  const blocked = blockedReason !== undefined && blockedReason !== null;

  const create = async () => {
    if (!validName || submitting || blocked) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await api.put<PromptFile & { reload: OpenCodeReloadResult }>(
        `/prompts/${encodeURIComponent(trimmedName)}`,
        { content },
      );
      if (result.reload.deferred === true) {
        toast.info("Agent 已创建；OpenCode 重载已排队");
      } else if (!result.reload.ok) {
        toast.warning(`Agent 已创建，但 OpenCode 重载失败：${result.reload.error ?? "未知错误"}`);
      } else {
        toast.success("Agent 已创建");
      }
      await invalidate(["/prompts", "/agents", "/overview", "/audit"]);
      await onCreated?.(trimmedName);
      onClose();
    } catch (caught) {
      const message = errorMessage(caught);
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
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
              spellCheck={false}
            />
            <p className="mt-1 text-[11px] text-muted-foreground">
              仅允许字母、数字、点、下划线和连字符，且以 .md 结尾；Agent ID 为去掉 .md 后的文件名。
            </p>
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
              spellCheck={false}
            />
          </div>
          {error !== null && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          {blocked && <p className="text-xs text-warning">{blockedReason}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button disabled={!validName || submitting || blocked} onClick={() => void create()}>
            {submitting ? <LoaderCircle className="animate-spin" /> : null} 创建
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
