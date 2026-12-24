import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { OpenCodeResourceMutation, OpenCodeSkillInfo } from "@/api/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { ErrorNotice, notifyMutation } from "./shared";

export function SkillEditorDialog({
  skill,
  onClose,
  onSaved,
}: {
  skill: OpenCodeSkillInfo;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [content, setContent] = useState(skill.content);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      const result = await api.put<OpenCodeResourceMutation>(
        `/opencode/skills/${encodeURIComponent(skill.id)}`,
        { content },
      );
      notifyMutation(`技能 ${skill.id} 已保存`, result);
      await onSaved();
      onClose();
    } catch (caught) {
      const message = errorMessage(caught);
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>编辑技能 · {skill.id}</DialogTitle>
          <DialogDescription>
            SKILL.md 需要以 YAML frontmatter 开头，并包含非空 description。
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={content}
          onChange={(event) => setContent(event.target.value)}
          aria-label={`技能 ${skill.id} 内容`}
          spellCheck={false}
          className="min-h-[430px] font-mono text-xs leading-6"
        />
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button disabled={busy || content === skill.content} onClick={() => void save()}>
            {busy ? "正在保存…" : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
