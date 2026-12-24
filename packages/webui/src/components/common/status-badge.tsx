import { AlertTriangle, CheckCircle2, Circle, Info, XCircle } from "lucide-react";
import { StatusDot, type StatusTone } from "@/components/common/status-dot";
import { cn } from "@/lib/utils";

const badgeTones: Record<StatusTone, string> = {
  ok: "border-[var(--success)]/25 bg-[var(--success)]/10 text-emerald-700 dark:text-emerald-300",
  warn: "border-[var(--warning)]/30 bg-[var(--warning)]/10 text-amber-700 dark:text-amber-300",
  error:
    "border-[var(--destructive)]/25 bg-[var(--destructive)]/10 text-rose-600 dark:text-rose-300",
  info: "border-[var(--info)]/30 bg-[var(--info)]/10 text-sky-700 dark:text-sky-300",
  muted: "border-border bg-muted/60 text-muted-foreground",
};

const badgeIcons: Record<StatusTone, typeof CheckCircle2> = {
  ok: CheckCircle2,
  warn: AlertTriangle,
  error: XCircle,
  info: Info,
  muted: Circle,
};

export function StatusBadge({
  tone = "muted",
  label,
  className,
  showIcon = true,
}: {
  tone?: StatusTone;
  label: string;
  className?: string;
  showIcon?: boolean;
}) {
  const Icon = badgeIcons[tone];
  return (
    <span
      data-tone={tone}
      className={cn(
        "inline-flex w-fit shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        badgeTones[tone],
        className,
      )}
    >
      {showIcon ? (
        <Icon className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <StatusDot tone={tone} className="size-1.5" />
      )}
      {label}
    </span>
  );
}
