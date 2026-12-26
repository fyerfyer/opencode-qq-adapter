import { LoaderCircle } from "lucide-react";
import { type ComponentType, lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "@/auth/auth-provider";
import { LoadingState } from "@/components/common/data-state";
import { AppShell } from "@/components/layout/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { LoginPage } from "@/pages/login";

const DashboardPage = lazy(() =>
  import("@/pages/dashboard").then((module) => ({ default: module.DashboardPage })),
);
const AccessPage = lazy(() =>
  import("@/pages/access").then((module) => ({ default: module.AccessPage })),
);
const ProjectsPage = lazy(() =>
  import("@/pages/projects").then((module) => ({ default: module.ProjectsPage })),
);
const AgentsPage = lazy(() =>
  import("@/pages/agents").then((module) => ({ default: module.AgentsPage })),
);
const AuditPage = lazy(() =>
  import("@/pages/audit").then((module) => ({ default: module.AuditPage })),
);
const UsagePage = lazy(() =>
  import("@/pages/usage").then((module) => ({ default: module.UsagePage })),
);
const PluginsPage = lazy(() =>
  import("@/pages/plugins").then((module) => ({ default: module.PluginsPage })),
);
const PluginFramePage = lazy(() =>
  import("@/pages/plugin-frame").then((module) => ({ default: module.PluginFramePage })),
);
const SettingsPage = lazy(() =>
  import("@/pages/settings").then((module) => ({ default: module.SettingsPage })),
);

function Page({ component: Component }: { component: ComponentType }) {
  return (
    <Suspense
      fallback={
        <div className="py-4">
          <LoadingState rows={6} />
        </div>
      }
    >
      <Component />
    </Suspense>
  );
}

export function App() {
  const { status } = useAuth();

  if (status === "loading") {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center gap-4 bg-background">
        <div className="flex size-12 items-center justify-center rounded-xl border bg-foreground text-lg font-bold text-background">
          Q
        </div>
        <p className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" /> 正在验证管理员会话…
        </p>
      </div>
    );
  }

  if (status === "anonymous") {
    return (
      <>
        <LoginPage />
        <Toaster position="bottom-right" richColors closeButton />
      </>
    );
  }

  return (
    <>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<Page component={DashboardPage} />} />
          <Route path="access" element={<Page component={AccessPage} />} />
          <Route path="projects" element={<Page component={ProjectsPage} />} />
          <Route path="agents" element={<Page component={AgentsPage} />} />
          <Route path="prompts" element={<Navigate to="/agents" replace />} />
          <Route path="audit" element={<Page component={AuditPage} />} />
          <Route path="usage" element={<Page component={UsagePage} />} />
          <Route path="plugins" element={<Page component={PluginsPage} />} />
          <Route path="plugins/:pluginId/:pageId?" element={<Page component={PluginFramePage} />} />
          <Route path="roleplay" element={<Navigate to="/plugins/roleplay" replace />} />
          <Route path="settings" element={<Page component={SettingsPage} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
      <Toaster position="bottom-right" richColors closeButton />
    </>
  );
}
