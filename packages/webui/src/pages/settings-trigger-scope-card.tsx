import { Plus, User, Users, X } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { ScopeDraft, ScopeErrors, ScopeKey } from "./settings-triggers-model";

const SCOPE_META: Record<
  ScopeKey,
  { label: string; description: string; icon: typeof Users; placeholder: string }
> = {
  group: {
    label: "群聊",
    description: "群消息的触发方式、关键词与频率限制。",
    icon: Users,
    placeholder: "例如：小助手",
  },
  private: {
    label: "私聊",
    description: "私聊的触发方式、关键词与频率限制。",
    icon: User,
    placeholder: "例如：查",
  },
};

export function TriggerScopeCard({
  scope,
  draft,
  errors,
  saving,
  onChange,
}: {
  scope: ScopeKey;
  draft: ScopeDraft;
  errors: ScopeErrors;
  saving: boolean;
  onChange: (next: ScopeDraft) => void;
}) {
  const [keywordInput, setKeywordInput] = useState("");
  const [keywordError, setKeywordError] = useState<string | null>(null);
  const meta = SCOPE_META[scope];
  const Icon = meta.icon;
  const keywordsError = errors.keywords ?? keywordError;

  const addKeyword = () => {
    if (saving) return;
    const keyword = keywordInput.trim();
    if (keyword.length === 0) {
      setKeywordError("关键词不能为空。");
      return;
    }
    const normalized = keyword.toLowerCase();
    if (draft.keywords.some((existing) => existing.trim().toLowerCase() === normalized)) {
      setKeywordError("关键词已存在（匹配不区分大小写）。");
      return;
    }
    onChange({ ...draft, keywords: [...draft.keywords, keyword] });
    setKeywordInput("");
    setKeywordError(null);
  };

  const removeKeyword = (keyword: string) => {
    if (saving) return;
    onChange({ ...draft, keywords: draft.keywords.filter((item) => item !== keyword) });
  };

  const onKeywordKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    addKeyword();
  };

  return (
    <Card density="compact">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Icon className="size-4 text-primary" aria-hidden="true" /> {meta.label}
        </CardTitle>
        <CardDescription>{meta.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-2">
          {scope === "group" ? (
            <SwitchRow
              id={`trigger-${scope}-mention`}
              label="@ 机器人触发"
              hint="群消息 @ 机器人时激活。"
              checked={draft.mention}
              disabled={saving}
              onCheckedChange={(checked) => onChange({ ...draft, mention: checked })}
            />
          ) : (
            <p className="rounded-xl border border-border/70 bg-card/40 px-3 py-2 text-[11px] leading-4 text-muted-foreground">
              私聊不适用「@ 机器人」触发；保存时会保留现有 mention 配置值。
            </p>
          )}
          <SwitchRow
            id={`trigger-${scope}-reply`}
            label="回复机器人消息触发"
            hint="回复机器人发出的消息时激活。"
            checked={draft.replyToBot}
            disabled={saving}
            onCheckedChange={(checked) => onChange({ ...draft, replyToBot: checked })}
          />
        </div>

        <div className="space-y-1.5">
          <Label
            htmlFor={`trigger-${scope}-keyword`}
            className="block text-xs text-muted-foreground"
          >
            关键词
          </Label>
          <div className="flex gap-1.5">
            <Input
              id={`trigger-${scope}-keyword`}
              aria-label={`${meta.label}关键词`}
              value={keywordInput}
              onChange={(event) => {
                setKeywordInput(event.target.value);
                if (keywordError !== null) setKeywordError(null);
              }}
              onKeyDown={onKeywordKeyDown}
              disabled={saving}
              placeholder={meta.placeholder}
              aria-invalid={keywordsError !== null || undefined}
              className="font-mono text-xs"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`添加${meta.label}关键词`}
              disabled={saving}
              onClick={addKeyword}
            >
              <Plus /> 添加
            </Button>
          </div>
          <p className="text-[11px] leading-4 text-muted-foreground">
            按大小写不敏感的子串包含匹配，不支持正则；Enter 或点击「添加」。
          </p>
          {keywordsError !== null && (
            <p role="alert" className="text-[11px] leading-4 text-destructive">
              {keywordsError}
            </p>
          )}
          {draft.keywords.length === 0 ? (
            <p className="text-[11px] leading-4 text-muted-foreground">尚未配置关键词。</p>
          ) : (
            <ul className="flex flex-wrap gap-1.5" aria-label={`${meta.label}关键词列表`}>
              {draft.keywords.map((keyword) => (
                <li
                  key={keyword}
                  className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-card/60 py-0.5 pr-1 pl-2 text-xs"
                >
                  <span>{keyword}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`删除关键词 ${keyword}`}
                    title={`删除关键词 ${keyword}`}
                    disabled={saving}
                    className="size-4 rounded-full text-muted-foreground hover:text-destructive"
                    onClick={() => removeKeyword(keyword)}
                  >
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label
              htmlFor={`trigger-${scope}-cooldown`}
              className="block text-xs text-muted-foreground"
            >
              冷却时间 cooldown_ms
            </Label>
            <Input
              id={`trigger-${scope}-cooldown`}
              aria-label={`${meta.label}冷却时间 cooldown_ms`}
              value={draft.cooldownMs}
              onChange={(event) => onChange({ ...draft, cooldownMs: event.target.value })}
              disabled={saving}
              inputMode="numeric"
              placeholder="0"
              aria-invalid={errors.cooldownMs !== undefined || undefined}
              className="font-mono text-xs"
            />
            <p className="text-[11px] leading-4 text-muted-foreground">
              非负整数毫秒；0 表示不限制。
            </p>
            {errors.cooldownMs !== undefined && (
              <p role="alert" className="text-[11px] leading-4 text-destructive">
                {errors.cooldownMs}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label
              htmlFor={`trigger-${scope}-max-per-hour`}
              className="block text-xs text-muted-foreground"
            >
              每小时上限 max_per_hour
            </Label>
            <Input
              id={`trigger-${scope}-max-per-hour`}
              aria-label={`${meta.label}每小时上限 max_per_hour`}
              value={draft.maxPerHour}
              onChange={(event) => onChange({ ...draft, maxPerHour: event.target.value })}
              disabled={saving}
              inputMode="numeric"
              placeholder="留空不限制"
              aria-invalid={errors.maxPerHour !== undefined || undefined}
              className="font-mono text-xs"
            />
            <p className="text-[11px] leading-4 text-muted-foreground">
              正整数；留空表示不限制（null）。
            </p>
            {errors.maxPerHour !== undefined && (
              <p role="alert" className="text-[11px] leading-4 text-destructive">
                {errors.maxPerHour}
              </p>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function SwitchRow({
  id,
  label,
  hint,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/40 px-3 py-2 text-xs"
    >
      <span className="min-w-0 space-y-0.5">
        <span className="block font-medium text-foreground">{label}</span>
        <span className="block text-[11px] leading-4 text-muted-foreground">{hint}</span>
      </span>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </label>
  );
}
