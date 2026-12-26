import {
  AlertTriangle,
  CheckCircle2,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ApiError, api, errorMessage } from "@/api/client";
import type { TriggerSaveResult, TriggerSnapshot } from "@/api/types";
import { ErrorState, LoadingState, StaleQueryBanner } from "@/components/common/data-state";
import { StatusBadge } from "@/components/common/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useApiInvalidate, useApiQuery } from "@/hooks/use-api-query";
import { TriggerScopeCard } from "./settings-trigger-scope-card";
import {
  draftFromTriggers,
  draftsEqual,
  firstTriggerError,
  parseScopeDraft,
  type ScopeDraft,
  type ScopeKey,
  TRIGGER_SCOPES,
  type TriggerErrors,
  type TriggersDraft,
} from "./settings-triggers-model";

export function TriggersSettings({ active }: { active: boolean }) {
  const query = useApiQuery<TriggerSnapshot>("/triggers", { enabled: active });
  const invalidate = useApiInvalidate();
  const [form, setForm] = useState<{ draft: TriggersDraft; base: TriggerSnapshot } | null>(null);
  const [errors, setErrors] = useState<TriggerErrors>({});
  const [result, setResult] = useState<TriggerSaveResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [editorEpoch, setEditorEpoch] = useState(0);

  useEffect(() => {
    const snapshot = query.data;
    if (snapshot === null) return;
    setForm((current) => {
      if (current === null) {
        return { draft: draftFromTriggers(snapshot.triggers), base: snapshot };
      }
      if (draftsEqual(current.draft, draftFromTriggers(current.base.triggers))) {
        return { draft: draftFromTriggers(snapshot.triggers), base: snapshot };
      }
      return current;
    });
  }, [query.data]);

  const baseDraft = form === null ? null : draftFromTriggers(form.base.triggers);
  const dirty = form !== null && baseDraft !== null && !draftsEqual(form.draft, baseDraft);
  const externalChange = form !== null && query.data !== null && query.data.hash !== form.base.hash;

  const updateScope = (scope: ScopeKey, next: ScopeDraft) => {
    setForm((current) =>
      current === null ? null : { ...current, draft: { ...current.draft, [scope]: next } },
    );
    setErrors((current) => {
      if (current[scope] === undefined) return current;
      const nextErrors = { ...current };
      delete nextErrors[scope];
      return nextErrors;
    });
  };

  const reset = () => {
    if (query.data === null) return;
    setForm({ draft: draftFromTriggers(query.data.triggers), base: query.data });
    setErrors({});
    setResult(null);
    setEditorEpoch((value) => value + 1);
  };

  const save = async () => {
    if (form === null || saving) return;
    const currentForm = form;
    setResult(null);
    const group = parseScopeDraft(currentForm.draft.group);
    const privateScope = parseScopeDraft(currentForm.draft.private);
    const nextErrors: TriggerErrors = {};
    if (Object.keys(group.errors).length > 0) nextErrors.group = group.errors;
    if (Object.keys(privateScope.errors).length > 0) nextErrors.private = privateScope.errors;
    if (group.value === null || privateScope.value === null) {
      setErrors(nextErrors);
      toast.error(firstTriggerError(nextErrors) ?? "请检查触发规则。");
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      const response = await api.put<TriggerSaveResult>(
        "/triggers",
        { triggers: { group: group.value, private: privateScope.value } },
        currentForm.base.hash,
      );
      const snapshot: TriggerSnapshot = {
        triggers: response.triggers,
        hash: response.hash,
        path: response.path,
        warnings: response.warnings,
      };
      setForm({ draft: draftFromTriggers(snapshot.triggers), base: snapshot });
      setResult(response);
      setEditorEpoch((value) => value + 1);
      notifyTriggerSave(response);
      await invalidate(["/triggers", "/config", "/access", "/meta", "/audit", "/overview"]);
    } catch (caught) {
      toast.error(errorMessage(caught));
      if (caught instanceof ApiError && caught.status === 409) {
        void query.refresh();
      }
    } finally {
      setSaving(false);
    }
  };

  if (query.loading && query.data === null) return <LoadingState rows={6} />;
  if (query.error !== null && query.data === null) {
    return (
      <ErrorState
        message={query.error}
        action={
          <Button size="sm" onClick={() => void query.refresh()}>
            重试
          </Button>
        }
      />
    );
  }
  if (query.data === null || form === null) return null;

  return (
    <div className="space-y-4">
      <StaleQueryBanner query={query} label="触发规则可能已过期" />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium">消息触发规则</h3>
            {dirty && <StatusBadge tone="warn" label="未保存改动" />}
            {externalChange && <StatusBadge tone="error" label="服务端已修改" />}
          </div>
          <p className="max-w-3xl text-xs leading-5 text-muted-foreground">
            关键词按大小写不敏感的子串包含匹配（不支持正则）；保存后热生效，已有冷却与每小时计数会保留。
          </p>
          <p className="break-all font-mono text-[11px] text-muted-foreground">
            {query.data.path || "当前进程没有关联配置文件"} · hash {form.base.hash.slice(0, 12)}…
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button variant="outline" size="sm" onClick={() => void query.refresh()}>
            <RefreshCw className={query.fetching ? "animate-spin" : undefined} /> 刷新
          </Button>
          <Button variant="outline" size="sm" disabled={!dirty || saving} onClick={reset}>
            <RotateCcw /> 重置
          </Button>
          <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <LoaderCircle className="animate-spin" /> : <Save />} 保存
          </Button>
        </div>
      </div>

      {externalChange && (
        <p className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs leading-5 text-amber-800 dark:text-amber-200">
          服务端触发规则已被其他位置修改。直接保存会因 hash
          冲突失败，建议先点击「重置」恢复为最新服务端值再编辑。
        </p>
      )}

      {query.data.warnings.length > 0 && (
        <Alert>
          <ShieldCheck />
          <AlertTitle>触发配置警告</AlertTitle>
          <AlertDescription>
            <ul className="list-inside list-disc space-y-1 text-xs">
              {query.data.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {result !== null && <TriggerResultAlert result={result} />}

      <div className="grid gap-4 lg:grid-cols-2">
        {TRIGGER_SCOPES.map((scope) => (
          <TriggerScopeCard
            key={`${scope}-${editorEpoch}`}
            scope={scope}
            draft={form.draft[scope]}
            errors={errors[scope] ?? {}}
            saving={saving}
            onChange={(next) => updateScope(scope, next)}
          />
        ))}
      </div>
    </div>
  );
}

function TriggerResultAlert({ result }: { result: TriggerSaveResult }) {
  const warnings = [...new Set([...result.reload.warnings, ...result.warnings])];
  return (
    <Alert variant={result.reload.ok ? "default" : "destructive"}>
      {result.reload.ok ? <CheckCircle2 /> : <AlertTriangle />}
      <AlertTitle>
        {result.reload.ok ? "触发规则已保存" : "触发规则已保存，但热加载失败"}
      </AlertTitle>
      <AlertDescription className="space-y-1 text-xs">
        {result.reload.ok ? (
          <>
            {result.applied.length > 0 && <p>立即生效：{result.applied.join(", ")}</p>}
            {result.restartRequired.length > 0 && (
              <p>需要重启：{result.restartRequired.join(", ")}</p>
            )}
            {warnings.length > 0 && <p>警告：{warnings.join("；")}</p>}
            {result.backup !== null && (
              <p className="font-mono text-[11px]">备份：{result.backup}</p>
            )}
          </>
        ) : (
          <>
            <p>{result.reload.error ?? "未知错误"}</p>
            {warnings.length > 0 && <p>警告：{warnings.join("；")}</p>}
            {result.backup !== null && (
              <p className="font-mono text-[11px]">备份：{result.backup}</p>
            )}
          </>
        )}
      </AlertDescription>
    </Alert>
  );
}

function notifyTriggerSave(result: TriggerSaveResult): void {
  if (!result.reload.ok) {
    toast.warning(`触发规则已保存，但热加载失败：${result.reload.error ?? "未知错误"}`);
    return;
  }
  const warnings = [...new Set([...result.reload.warnings, ...result.warnings])];
  if (warnings.length > 0) {
    toast.warning(`触发规则已保存并热生效；${warnings.join("；")}`);
    return;
  }
  if (result.restartRequired.length > 0) {
    toast.warning(`触发规则已保存；需要重启：${result.restartRequired.join(", ")}`);
    return;
  }
  toast.success("触发规则已保存并热生效");
}
