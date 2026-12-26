import { FileClock, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { OpenCodeReloadResult, PromptBackup, PromptFile } from "@/api/types";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  StaleQueryBanner,
} from "@/components/common/data-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useApiQuery } from "@/hooks/use-api-query";
import { formatDate } from "@/lib/utils";

export function BackupSheet({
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
