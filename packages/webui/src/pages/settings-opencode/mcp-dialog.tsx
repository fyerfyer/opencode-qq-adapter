import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/api/client";
import type { OpenCodeResourceMutation } from "@/api/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { buildMcpConfig, isRecord } from "./form-utils";
import { ErrorNotice, Field, notifyMutation, SwitchRow } from "./shared";

export type McpDialogState =
  | { mode: "create" }
  | { mode: "edit"; name: string; config: Record<string, unknown> };

export function McpDialog({
  state,
  hash,
  onClose,
  onSaved,
}: {
  state: McpDialogState;
  hash: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const existing = state.mode === "edit" ? state.config : null;
  const initialType = existing?.type === "remote" ? "remote" : "local";
  const initialCommand = Array.isArray(existing?.command)
    ? existing.command.filter((value): value is string => typeof value === "string")
    : [];
  const [name, setName] = useState(state.mode === "edit" ? state.name : "");
  const [type, setType] = useState<"local" | "remote">(initialType);
  const [commandText, setCommandText] = useState(
    initialCommand.some((part) => /\s/.test(part))
      ? JSON.stringify(initialCommand)
      : initialCommand.join(" "),
  );
  const [cwd, setCwd] = useState(typeof existing?.cwd === "string" ? existing.cwd : "");
  const [environmentText, setEnvironmentText] = useState(
    isRecord(existing?.environment) ? JSON.stringify(existing.environment, null, 2) : "",
  );
  const [url, setUrl] = useState(typeof existing?.url === "string" ? existing.url : "");
  const [headersText, setHeadersText] = useState(
    isRecord(existing?.headers) ? JSON.stringify(existing.headers, null, 2) : "",
  );
  const [oauthMode, setOauthMode] = useState<"off" | "on" | "json">(
    existing?.oauth === true ? "on" : isRecord(existing?.oauth) ? "json" : "off",
  );
  const [oauthText, setOauthText] = useState(
    isRecord(existing?.oauth) ? JSON.stringify(existing.oauth, null, 2) : "",
  );
  const [disabled, setDisabled] = useState(existing?.disabled === true);
  const [codemode, setCodemode] = useState(existing?.codemode === true);
  const [timeoutText, setTimeoutText] = useState(
    typeof existing?.timeout === "number"
      ? String(existing.timeout)
      : isRecord(existing?.timeout)
        ? JSON.stringify(existing.timeout)
        : "",
  );
  const [protocol, setProtocol] = useState(
    typeof existing?.protocol === "string" ? existing.protocol : "default",
  );
  const [pool, setPool] = useState(existing?.pool === true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError(null);
    let config: Record<string, unknown>;
    try {
      const targetName = state.mode === "edit" ? state.name : name.trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(targetName)) {
        throw new Error("名称只能包含字母、数字、点、下划线和短横线（1–64 字符）。");
      }
      config = buildMcpConfig({
        existing: existing ?? {},
        type,
        commandText,
        cwd,
        environmentText,
        url,
        headersText,
        oauthMode,
        oauthText,
        disabled,
        codemode,
        timeoutText,
        protocol,
        pool,
      });
      setBusy(true);
      const result = await api.put<OpenCodeResourceMutation>(
        `/opencode/mcp/${encodeURIComponent(targetName)}`,
        { config, expectedHash: hash },
      );
      notifyMutation(`MCP 服务器 ${targetName} 已保存`, result);
      await onSaved();
      onClose();
    } catch (caught) {
      const message = errorMessage(caught);
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {state.mode === "edit" ? `编辑 MCP · ${state.name}` : "新增 MCP 服务器"}
          </DialogTitle>
          <DialogDescription>
            写入 opencode.json 的 mcp.servers；密钥值请使用 {"{env:VAR}"} 引用。
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          {state.mode === "create" && (
            <Field label="名称" htmlFor="mcp-name" className="sm:col-span-2">
              <Input
                id="mcp-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="filesystem"
                className="font-mono text-xs"
              />
            </Field>
          )}
          <Field label="类型" htmlFor="mcp-type">
            <Select value={type} onValueChange={(value) => setType(value as "local" | "remote")}>
              <SelectTrigger id="mcp-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="local">本地 local</SelectItem>
                <SelectItem value="remote">远程 remote</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="协议 protocol" htmlFor="mcp-protocol">
            <Select value={protocol} onValueChange={setProtocol}>
              <SelectTrigger id="mcp-protocol">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">默认（不写入）</SelectItem>
                <SelectItem value="auto">auto</SelectItem>
                <SelectItem value="legacy">legacy</SelectItem>
                <SelectItem value="2026-07-28">2026-07-28</SelectItem>
              </SelectContent>
            </Select>
          </Field>

          {type === "local" ? (
            <>
              <Field
                label="command"
                htmlFor="mcp-command"
                className="sm:col-span-2"
                hint="空格分隔参数，或 JSON 数组：[&quot;node&quot;, &quot;server.js&quot;]"
              >
                <Input
                  id="mcp-command"
                  value={commandText}
                  onChange={(event) => setCommandText(event.target.value)}
                  placeholder="node server.js 或 [&quot;npx&quot;, &quot;-y&quot;, &quot;server&quot;]"
                  className="font-mono text-xs"
                />
              </Field>
              <Field label="工作目录 cwd" htmlFor="mcp-cwd" className="sm:col-span-2">
                <Input
                  id="mcp-cwd"
                  value={cwd}
                  onChange={(event) => setCwd(event.target.value)}
                  placeholder="可选"
                  className="font-mono text-xs"
                />
              </Field>
              <Field
                label="environment (JSON)"
                htmlFor="mcp-environment"
                className="sm:col-span-2"
                hint='密钥使用 {"{env:VAR}"}，不要写入明文。'
              >
                <Textarea
                  id="mcp-environment"
                  value={environmentText}
                  onChange={(event) => setEnvironmentText(event.target.value)}
                  spellCheck={false}
                  placeholder={'{\n  "API_TOKEN": "{env:DEMO_TOKEN}"\n}'}
                  className="min-h-24 font-mono text-xs"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="URL" htmlFor="mcp-url" className="sm:col-span-2">
                <Input
                  id="mcp-url"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://example.com/mcp"
                  className="font-mono text-xs"
                />
              </Field>
              <Field
                label="headers (JSON)"
                htmlFor="mcp-headers"
                className="sm:col-span-2"
                hint='请求头中的密钥使用 {"{env:VAR}"}。'
              >
                <Textarea
                  id="mcp-headers"
                  value={headersText}
                  onChange={(event) => setHeadersText(event.target.value)}
                  spellCheck={false}
                  placeholder={'{\n  "Authorization": "Bearer {env:MCP_TOKEN}"\n}'}
                  className="min-h-24 font-mono text-xs"
                />
              </Field>
              <Field label="OAuth" htmlFor="mcp-oauth">
                <Select
                  value={oauthMode}
                  onValueChange={(value) => setOauthMode(value as "off" | "on" | "json")}
                >
                  <SelectTrigger id="mcp-oauth">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off">关闭</SelectItem>
                    <SelectItem value="on">启用</SelectItem>
                    <SelectItem value="json">自定义 JSON</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {oauthMode === "json" && (
                <Field label="OAuth JSON" htmlFor="mcp-oauth-json" className="sm:col-span-2">
                  <Textarea
                    id="mcp-oauth-json"
                    value={oauthText}
                    onChange={(event) => setOauthText(event.target.value)}
                    spellCheck={false}
                    placeholder="{}"
                    className="min-h-20 font-mono text-xs"
                  />
                </Field>
              )}
            </>
          )}

          <Field
            label="超时 timeout"
            htmlFor="mcp-timeout"
            className="sm:col-span-2"
            hint='毫秒整数，或按阶段的对象，例如 {"initialize": 30000}。'
          >
            <Input
              id="mcp-timeout"
              value={timeoutText}
              onChange={(event) => setTimeoutText(event.target.value)}
              placeholder="30000"
              className="font-mono text-xs"
            />
          </Field>

          <div className="grid gap-2 sm:col-span-2 sm:grid-cols-3">
            <SwitchRow
              id="mcp-disabled"
              label="禁用"
              checked={disabled}
              onCheckedChange={setDisabled}
            />
            <SwitchRow
              id="mcp-codemode"
              label="codemode"
              checked={codemode}
              onCheckedChange={setCodemode}
            />
            <SwitchRow id="mcp-pool" label="pool" checked={pool} onCheckedChange={setPool} />
          </div>
        </div>
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            {busy ? "正在保存…" : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
