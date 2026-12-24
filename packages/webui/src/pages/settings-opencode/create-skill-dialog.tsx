import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { OpenCodeResourceMutation } from "@/api/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import { Textarea } from "@/components/ui/textarea";
import { skillTemplate } from "./form-utils";
import { ErrorNotice, Field, notifyMutation } from "./shared";

export function CreateSkillDialog({
  existingIds,
  onClose,
  onSaved,
}: {
  existingIds: string[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [id, setId] = useState("");
  const [content, setContent] = useState(() => skillTemplate("new-skill"));
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const trimmedId = id.trim();
  const idValid = /^[a-z0-9]+(-[a-z0-9]+)*$/.test(trimmedId) && trimmedId.length <= 64;
  const exists = existingIds.includes(trimmedId);

  const save = async (overwrite: boolean) => {
    setError(null);
    setBusy(true);
    try {
      const result = await api.post<OpenCodeResourceMutation>("/opencode/skills", {
        id: trimmedId,
        content,
        ...(overwrite ? { overwrite: true } : {}),
      });
      notifyMutation(overwrite ? `技能 ${trimmedId} 已覆盖` : `技能 ${trimmedId} 已创建`, result);
      await onSaved();
      setConfirmOpen(false);
      onClose();
    } catch (caught) {
      const message = errorMessage(caught);
      setError(message);
      toast.error(message);
      setConfirmOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    if (!idValid || content.trim().length === 0) return;
    if (exists) setConfirmOpen(true);
    else void save(false);
  };

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>新增技能</DialogTitle>
            <DialogDescription>
              写入托管目录 skills/&lt;id&gt;/SKILL.md；ID 使用小写字母、数字和短横线。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Field label="技能 ID" htmlFor="new-skill-id">
              <Input
                id="new-skill-id"
                value={id}
                onChange={(event) => {
                  const next = event.target.value;
                  setId(next);
                  if (!touched) setContent(skillTemplate(next.trim() || "new-skill"));
                }}
                placeholder="git-release"
                className="font-mono text-xs"
              />
            </Field>
            {exists && (
              <p className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                技能 {trimmedId} 已存在，保存时会要求确认覆盖。
              </p>
            )}
            <Field label="SKILL.md 内容" htmlFor="new-skill-content">
              <Textarea
                id="new-skill-content"
                value={content}
                onChange={(event) => {
                  setTouched(true);
                  setContent(event.target.value);
                }}
                spellCheck={false}
                className="min-h-[380px] font-mono text-xs leading-6"
              />
            </Field>
          </div>
          <ErrorNotice error={error} />
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              取消
            </Button>
            <Button disabled={busy || !idValid || content.trim().length === 0} onClick={submit}>
              {busy ? "正在保存…" : exists ? "覆盖创建" : "创建"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>覆盖技能 {trimmedId}？</AlertDialogTitle>
            <AlertDialogDescription>
              现有 SKILL.md 会被备份后覆盖，OpenCode 将尝试热重载。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void save(true);
              }}
            >
              确认覆盖
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
