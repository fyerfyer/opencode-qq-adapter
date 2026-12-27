import { useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AuditEventsView } from "./audit/events";
import { AuditTracesView } from "./audit/traces";

type AuditTab = "events" | "traces";

export function AuditPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const activeTab: AuditTab = tabParam === "traces" ? "traces" : "events";
  const runParam = searchParams.get("run");
  const runId =
    activeTab === "traces" && runParam !== null && runParam.trim().length > 0 ? runParam : null;

  const updateQuery = useCallback(
    (mutate: (params: URLSearchParams) => void, options?: { replace?: boolean }) => {
      const next = new URLSearchParams(searchParams);
      mutate(next);
      setSearchParams(next, options);
    },
    [searchParams, setSearchParams],
  );

  const handleTabChange = useCallback(
    (value: string) => {
      updateQuery((params) => {
        params.delete("run");
        if (value === "traces") params.set("tab", "traces");
        else params.delete("tab");
      });
    },
    [updateQuery],
  );

  const handleOpenTrace = useCallback(
    (nextRunId: string) => {
      updateQuery((params) => {
        params.set("tab", "traces");
        params.set("run", nextRunId);
      });
    },
    [updateQuery],
  );

  const handleSelectRun = useCallback(
    (nextRunId: string) => {
      updateQuery((params) => {
        params.set("tab", "traces");
        params.set("run", nextRunId);
      });
    },
    [updateQuery],
  );

  const handleCloseRun = useCallback(() => {
    updateQuery(
      (params) => {
        params.set("tab", "traces");
        params.delete("run");
      },
      { replace: true },
    );
  }, [updateQuery]);

  const events = useMemo(
    () => <AuditEventsView onOpenTrace={handleOpenTrace} />,
    [handleOpenTrace],
  );

  return (
    <div className="space-y-4">
      <Tabs value={activeTab} onValueChange={handleTabChange} className="gap-3">
        <TabsList aria-label="审计视图">
          <TabsTrigger value="events">事件日志</TabsTrigger>
          <TabsTrigger value="traces">Agent 运行</TabsTrigger>
        </TabsList>
        <TabsContent value="events" className="mt-0">
          {activeTab === "events" ? events : null}
        </TabsContent>
        <TabsContent value="traces" className="mt-0">
          {activeTab === "traces" ? (
            <AuditTracesView
              runId={runId}
              onSelectRun={handleSelectRun}
              onCloseRun={handleCloseRun}
            />
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}
