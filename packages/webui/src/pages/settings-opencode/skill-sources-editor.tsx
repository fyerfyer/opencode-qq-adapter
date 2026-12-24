import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { OpenCodeResourceMutation } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Field, notifyMutation } from "./shared";

export function SkillSourcesEditor({
  sources,
  hash,
  onChanged,
}: {
  sources: string[];
  hash: string;
  onChanged: () => Promise<void>;
}) {
  const [text, setText] = useState(sources.join("\n"));
  const [busy, setBusy] = useState(false);
  const normalized = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const dirty = text !== sources.join("\n");

  const save = async () => {
    setBusy(true);
    try {
      const result = await api.put<OpenCodeResourceMutation>("/opencode/skills/sources", {
        sources: normalized,
        expectedHash: hash,
      });
      setText(normalized.join("\n"));
      notifyMutation("技能源已保存", result);
      await onChanged();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card density="compact">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle>技能源</CardTitle>
          <CardDescription>
            每行一个本地目录或 http(s) URL，对应 OpenCode 配置的 skills 数组。
          </CardDescription>
        </div>
        <Button size="sm" disabled={busy || !dirty} onClick={() => void save()}>
          {busy ? "正在保存…" : "保存技能源"}
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {sources.length > 0 && (
          <ul className="space-y-1 rounded-xl border border-border/70 bg-card/40 p-2.5">
            {sources.map((source) => (
              <li key={source} className="truncate font-mono text-[11px] text-muted-foreground">
                {source}
              </li>
            ))}
          </ul>
        )}
        <Field label="编辑技能源（每行一个路径或 URL）" htmlFor="skill-sources">
          <Textarea
            id="skill-sources"
            value={text}
            onChange={(event) => setText(event.target.value)}
            spellCheck={false}
            placeholder={"~/skills\nhttps://example.com/skills-catalog"}
            className="min-h-24 font-mono text-xs"
          />
        </Field>
      </CardContent>
    </Card>
  );
}
