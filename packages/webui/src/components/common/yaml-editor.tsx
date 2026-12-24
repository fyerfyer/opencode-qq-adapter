import { Maximize2, Minimize2, Wand2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { parseDocument } from "yaml";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function YamlEditor({
  value,
  onChange,
  readOnly = false,
  ariaLabel = "YAML 配置内容",
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lineCount = useMemo(() => Math.max(1, value.split("\n").length), [value]);
  const lineNumbers = useMemo(
    () => Array.from({ length: lineCount }, (_, index) => index + 1),
    [lineCount],
  );

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreen]);

  const format = () => {
    if (readOnly) return;
    try {
      const document = parseDocument(value);
      if (document.errors.length > 0) {
        toast.error(`YAML 解析失败：${document.errors[0]?.message ?? "无效内容"}`);
        return;
      }
      const formatted = document.toString();
      if (formatted === value) {
        toast.info("YAML 格式无需调整");
        return;
      }
      onChange(formatted);
      toast.success("YAML 已格式化，注释已保留");
    } catch (caught) {
      toast.error(`YAML 解析失败：${caught instanceof Error ? caught.message : String(caught)}`);
    }
  };

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] text-[var(--code-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,.04)]",
        fullscreen && "fixed inset-0 z-50 rounded-none border-0 p-2 sm:p-4",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-1.5">
        <span className="font-mono text-[10px] tracking-[0.16em] text-[var(--code-muted)] uppercase">
          YAML
        </span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={readOnly}
            className="text-[var(--code-fg)] hover:bg-white/10 hover:text-white"
            onClick={format}
          >
            <Wand2 /> 格式化
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={fullscreen ? "退出全屏" : "进入全屏"}
            title={fullscreen ? "退出全屏（Esc）" : "全屏编辑"}
            className="text-[var(--code-fg)] hover:bg-white/10 hover:text-white"
            onClick={() => setFullscreen((current) => !current)}
          >
            {fullscreen ? <Minimize2 /> : <Maximize2 />}
          </Button>
        </div>
      </div>
      <div className={cn("flex min-h-0", fullscreen ? "flex-1" : "h-[540px]")}>
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="w-12 shrink-0 overflow-hidden border-r border-white/10 bg-black/15 py-3 pr-2 text-right font-mono text-xs leading-6 text-[var(--code-muted)] select-none"
        >
          {lineNumbers.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onScroll={(event) => {
            if (gutterRef.current !== null) {
              gutterRef.current.scrollTop = event.currentTarget.scrollTop;
            }
          }}
          readOnly={readOnly}
          spellCheck={false}
          wrap="off"
          aria-label={ariaLabel}
          className="h-full min-h-0 w-full flex-1 resize-none overflow-auto bg-transparent px-3 py-3 font-mono text-xs leading-6 text-[var(--code-fg)] outline-none selection:bg-primary/40"
        />
      </div>
    </div>
  );
}
