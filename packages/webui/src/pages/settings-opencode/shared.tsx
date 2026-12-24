import type { ReactNode } from "react";
import { toast } from "sonner";
import type { OpenCodeResourceMutation } from "@/api/types";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export function notifyMutation(action: string, result: OpenCodeResourceMutation): void {
  const reload = result.reload;
  if (reload.deferred === true) {
    toast.info(`${action}；OpenCode 重载已排队，将在当前任务结束后执行`);
  } else if (!reload.ok) {
    toast.warning(`${action}，但 OpenCode 重载失败：${reload.error ?? "未知错误"}`);
  } else if ((reload.warnings?.length ?? 0) > 0) {
    toast.warning(`${action}；${reload.warnings?.join("；")}`);
  } else {
    toast.success(`${action}，OpenCode 已热重载`);
  }
}

export function Field({
  label,
  htmlFor,
  hint,
  children,
  className,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={htmlFor} className="block text-xs text-muted-foreground">
        {label}
      </Label>
      {children}
      {hint !== undefined && <p className="text-[11px] leading-4 text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function SwitchRow({
  id,
  label,
  checked,
  onCheckedChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/40 px-3 py-2 text-xs"
    >
      <span>{label}</span>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </label>
  );
}

export function ErrorNotice({ error }: { error: string | null }) {
  if (error === null) return null;
  return (
    <p
      role="alert"
      className="rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
    >
      {error}
    </p>
  );
}
