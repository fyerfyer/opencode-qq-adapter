import { cn } from "@/lib/utils";

export type StatusTone = "ok" | "warn" | "error" | "muted" | "info";

const tones: Record<StatusTone, string> = {
  ok: "bg-[var(--success)] shadow-[color-mix(in_srgb,var(--success)_45%,transparent)]",
  warn: "bg-[var(--warning)] shadow-[color-mix(in_srgb,var(--warning)_45%,transparent)]",
  error: "bg-[var(--destructive)] shadow-[color-mix(in_srgb,var(--destructive)_45%,transparent)]",
  muted: "bg-muted-foreground/60 shadow-muted-foreground/20",
  info: "bg-[var(--info)] shadow-[color-mix(in_srgb,var(--info)_45%,transparent)]",
};

export function StatusDot({
  tone = "muted",
  pulse = false,
  className,
}: {
  tone?: StatusTone;
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span className={cn("relative flex size-2.5 shrink-0", className)} aria-hidden="true">
      {pulse && (
        <span
          className={cn(
            "absolute inline-flex h-full w-full animate-ping rounded-full opacity-60",
            tones[tone],
          )}
        />
      )}
      <span
        className={cn("relative inline-flex size-2.5 rounded-full shadow-[0_0_12px]", tones[tone])}
      />
    </span>
  );
}
