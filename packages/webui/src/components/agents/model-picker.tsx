import { Check, ChevronDown, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentModelRecord } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

interface PickerModel {
  key: string;
  id: string;
  providerID: string;
  modelID: string;
  name: string;
  variants: string[];
}

function normalizeModelText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[-_/.\s]+/g, " ")
    .trim();
}

export function ModelPicker({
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
    const list: PickerModel[] = models.map((model, index) => ({
      key: `model:${model.id}:${model.name}:${index}`,
      id: model.id,
      providerID: model.providerID,
      modelID: model.modelID,
      name: model.name,
      variants: model.variants,
    }));
    if (fallbackModel !== null && !list.some((model) => model.id === fallbackModel)) {
      const slash = fallbackModel.indexOf("/");
      list.unshift({
        key: `fallback:${fallbackModel}`,
        id: fallbackModel,
        providerID: slash > 0 ? fallbackModel.slice(0, slash) : "",
        modelID: slash > 0 ? fallbackModel.slice(slash + 1) : fallbackModel,
        name: "当前配置",
        variants: [],
      });
    }
    return list;
  }, [models, fallbackModel]);

  const tokens = useMemo(() => {
    const normalized = normalizeModelText(search);
    return normalized.length === 0 ? [] : normalized.split(" ");
  }, [search]);

  const filtered = useMemo(() => {
    if (tokens.length === 0) return options;
    return options.filter((model) => {
      const haystack = normalizeModelText(
        [model.id, model.providerID, model.modelID, model.name, ...model.variants].join(" "),
      );
      return tokens.every((token) => haystack.includes(token));
    });
  }, [options, tokens]);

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
        <div className="sticky top-0 z-10 space-y-1.5 border-b border-border/70 bg-popover/95 p-2 backdrop-blur">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索模型 ID 或名称…"
              aria-label="搜索模型"
              className="h-8 pr-8 pl-8 text-sm"
            />
            {search.length > 0 && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setSearch("")}
                className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <div className="flex items-center justify-between px-1 text-[11px] text-muted-foreground">
            <span>
              匹配 {filtered.length} / 共 {options.length}
            </span>
            <span>空格、连字符或斜杠均可分隔</span>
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
              key={model.key}
              type="button"
              role="option"
              aria-selected={value === model.id}
              className={cn(
                "flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-primary/10",
                value === model.id && "bg-primary/5",
              )}
              onClick={() => select(model.id)}
            >
              <Check
                className={`mt-0.5 size-4 shrink-0 ${
                  value === model.id ? "opacity-100" : "opacity-0"
                }`}
              />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate font-medium text-[13px]">{model.name}</span>
                  {model.providerID.length > 0 && (
                    <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">
                      {model.providerID}
                    </Badge>
                  )}
                  {[...new Set(model.variants)].map((variant) => (
                    <Badge
                      key={`${model.key}:variant:${variant}`}
                      variant="outline"
                      className="h-4 px-1.5 text-[10px]"
                    >
                      {variant}
                    </Badge>
                  ))}
                </span>
                <span className="block truncate font-mono text-[11px] text-muted-foreground">
                  {model.id}
                </span>
              </span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
              <Search className="size-5 text-muted-foreground/60" />
              <p className="text-xs text-muted-foreground">
                {search.trim().length === 0
                  ? "没有可用模型。"
                  : `没有匹配“${search.trim()}”的模型。`}
              </p>
              {search.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-xs"
                  onClick={() => setSearch("")}
                >
                  清除搜索
                </Button>
              )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
