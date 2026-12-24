import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const toneClasses = {
  default: "text-foreground",
  primary: "text-primary",
  ok: "text-[var(--success)]",
  warn: "text-[var(--warning)]",
  error: "text-destructive",
  info: "text-[var(--info)]",
} as const;

/**
 * Compact metric tile used in KPI strips (dashboard / usage / overview).
 * Keep values short; detailed explanations belong in hints or detail panels.
 */
export function Metric({
  label,
  value,
  hint,
  icon,
  tone = "default",
  onClick,
  className,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  tone?: keyof typeof toneClasses;
  onClick?: () => void;
  className?: string;
}) {
  const content = (
    <>
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        {icon !== undefined && (
          <span className="[&>svg]:size-3.5" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="truncate">{label}</span>
      </div>
      <div
        className={cn(
          "mt-1 truncate text-xl leading-7 font-semibold tracking-tight",
          toneClasses[tone],
        )}
      >
        {value}
      </div>
      {hint !== undefined && (
        <div className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground">{hint}</div>
      )}
    </>
  );
  const classes = cn(
    "min-w-0 rounded-2xl border border-border bg-card/65 px-4 py-3 text-left shadow-[var(--shadow-soft)] backdrop-blur-xl transition-colors duration-150",
    onClick !== undefined &&
      "cursor-pointer hover:border-primary/30 hover:bg-card/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    className,
  );
  if (onClick !== undefined) {
    return (
      <button type="button" className={classes} onClick={onClick}>
        {content}
      </button>
    );
  }
  return <div className={classes}>{content}</div>;
}
