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
import { Textarea } from "@/components/ui/textarea";
import { isRecord, parseJsonObject } from "./form-utils";
import { ErrorNotice, notifyMutation } from "./shared";

export function McpImportDialog({
  hash,
  onClose,
  onSaved,
}: {
  hash: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError(null);
    let servers: Record<string, unknown>;
    try {
      const parsed = parseJsonObject(text, "配置 JSON");
      if (parsed === undefined) throw new Error("请输入要导入的 JSON。");
      if (isRecord(parsed.mcp) && isRecord(parsed.mcp.servers)) {
        servers = parsed.mcp.servers;
      } else {
        servers = parsed;
      }
      if (Object.keys(servers).length === 0) throw new Error("没有可导入的 MCP 服务器。");
      setBusy(true);
      const result = await api.post<OpenCodeResourceMutation>("/opencode/mcp/import", {
        servers,
        expectedHash: hash,
      });
      notifyMutation(`已导入 ${Object.keys(servers).length} 个 MCP 服务器`, result);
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
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>导入 MCP 服务器</DialogTitle>
          <DialogDescription>
            粘贴 {'{ "name": { ... } }'} 或 {'{ "mcp": { "servers": { ... } } }'}，同名项会被覆盖。
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          aria-label="MCP 导入 JSON"
          spellCheck={false}
          placeholder={
            '{\n  "my-server": {\n    "type": "local",\n    "command": ["node", "server.js"]\n  }\n}'
          }
          className="min-h-64 font-mono text-xs"
        />
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button disabled={busy || text.trim().length === 0} onClick={() => void submit()}>
            {busy ? "正在导入…" : "导入并保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
