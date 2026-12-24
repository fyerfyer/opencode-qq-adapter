import { KeyRound, LoaderCircle, LockKeyhole, Moon, Sun, Terminal } from "lucide-react";
import { useTheme } from "next-themes";
import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router-dom";
import { errorMessage } from "@/api/client";
import { useAuth } from "@/auth/auth-provider";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (password.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await login(password);
      navigate("/", { replace: true });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-svh items-center justify-center overflow-hidden p-5 sm:p-8">
      <div
        className="pointer-events-none absolute inset-0 opacity-90"
        aria-hidden="true"
        style={{
          backgroundImage:
            "radial-gradient(at 12% 15%, rgba(236, 72, 153, 0.14), transparent 42%), radial-gradient(at 88% 10%, rgba(124, 92, 252, 0.16), transparent 45%), radial-gradient(at 78% 88%, rgba(56, 189, 248, 0.12), transparent 42%)",
        }}
      />

      <main className="relative w-full max-w-md">
        <div className="relative rounded-[28px] border border-border bg-card/80 p-7 shadow-[var(--shadow-card)] backdrop-blur-2xl sm:p-9">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="切换主题"
            title={dark ? "切换到浅色主题" : "切换到深色主题"}
            className="absolute top-4 right-4"
            onClick={() => setTheme(dark ? "light" : "dark")}
          >
            {dark ? <Sun /> : <Moon />}
          </Button>

          <div className="flex items-center gap-4">
            <div className="flex size-16 shrink-0 items-center justify-center rounded-2xl bg-[linear-gradient(135deg,#7C5CFC,#EC4899)] text-xl font-bold text-white shadow-[var(--shadow-primary)]">
              Q
            </div>
            <div className="min-w-0">
              <h1 className="text-3xl font-semibold tracking-tight">
                OpenCode{" "}
                <span className="bg-[linear-gradient(135deg,#7C5CFC,#EC4899)] bg-clip-text text-transparent">
                  QQ
                </span>
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">本机管理台登录</p>
            </div>
          </div>

          <form className="mt-8 space-y-5" onSubmit={submit}>
            <div className="space-y-2">
              <Label htmlFor="password" className="text-sm font-medium">
                管理员密码
              </Label>
              <div className="relative">
                <LockKeyhole
                  className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  className="h-12 rounded-2xl pl-10 text-sm"
                  value={password}
                  aria-describedby="password-hint"
                  aria-invalid={error !== null}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="请输入管理员密码"
                />
              </div>
              <p id="password-hint" className="text-[11px] text-muted-foreground">
                {password.length === 0
                  ? "请输入管理员密码后继续；首次启动的密码会打印在 bridge 日志中。"
                  : "按 Enter 或点击下方按钮登录。"}
              </p>
            </div>
            {error !== null && (
              <Alert variant="destructive">
                <KeyRound />
                <AlertTitle>登录失败</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button
              type="submit"
              className="h-12 w-full rounded-full text-sm font-medium"
              disabled={submitting || password.length === 0}
            >
              {submitting ? <LoaderCircle className="animate-spin" /> : null}
              进入管理台
            </Button>
          </form>

          <div className="mt-7 border-t border-border/70 pt-5 text-xs leading-6 text-muted-foreground">
            <p className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
              <Terminal className="size-3.5" aria-hidden="true" /> 第一次使用？
            </p>
            首次启动会把随机密码打印到 bridge 日志。如果错过了：
            <code className="mt-2 block rounded-xl border border-border bg-muted/50 px-3 py-2 font-mono text-[11px]">
              opencode-qq admin reset-password -c config/config.yaml
            </code>
          </div>
        </div>

        <p className="mt-4 text-center text-[11px] text-muted-foreground">
          opencode-qq-adapter · 本机管理工具，不暴露公网
        </p>
      </main>
    </div>
  );
}
