import { NuqsAdapter } from "nuqs/adapters/react-router/v7";
import { Suspense, lazy } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Shell } from "./components/layout/shell";
import { basePathname } from "./lib/base";
import { AlertsPage } from "./pages/alerts";
import { BatchPage } from "./pages/batch";
import { BatchesPage } from "./pages/batches";
import { BulkPage } from "./pages/bulk";
import { BulkActionPage } from "./pages/bulk-action";
import { MetricsPage } from "./pages/metrics";
import { QueuesPage } from "./pages/queues";
import { RunPage } from "./pages/run";
import { RunsPage } from "./pages/runs";
import { SchedulesPage } from "./pages/schedules";
import { SettingsPage } from "./pages/settings";
import { TasksPage } from "./pages/tasks";
import { TokensPage } from "./pages/tokens";

/**
 * The design prototype stays in the tree as the record of the round that
 * settled this UI, but it is not part of what ships. Two things keep it out of
 * the production bundle: the dynamic `import()` puts it in its own chunk, and
 * the `import.meta.env.DEV` gate folds to `false` at build time so the branch,
 * the chunk, and every module behind it drop out entirely. In development the
 * route is live at `/prototype` as before.
 */
const PrototypePage = import.meta.env.DEV
  ? lazy(() => import("./pages/prototype").then((m) => ({ default: m.PrototypePage })))
  : null;

export function App() {
  return (
    // The adapter wraps the whole router, so any screen can hold view state in
    // the query string. It reads the router's search params, which is why it
    // sits inside BrowserRouter rather than around it.
    <BrowserRouter basename={basePathname()}>
      <NuqsAdapter>
        <Routes>
          {/* Development only, and outside the shell so it can own the chrome. */}
          {PrototypePage ? (
            <Route
              path="prototype"
              element={
                <Suspense fallback={null}>
                  <PrototypePage />
                </Suspense>
              }
            />
          ) : null}
          <Route element={<Shell />}>
            {/* The runs list is the landing page. An overview of counts and
                recent rows sat here before the rebuild and said nothing this
                list and the metrics screen do not say better. */}
            <Route index element={<Navigate to="/runs" replace />} />
            <Route path="runs" element={<RunsPage />} />
            <Route path="runs/:runId" element={<RunPage />} />
            <Route path="tasks" element={<TasksPage />} />
            <Route path="queues" element={<QueuesPage />} />
            <Route path="schedules" element={<SchedulesPage />} />
            <Route path="batches" element={<BatchesPage />} />
            <Route path="batches/:batchId" element={<BatchPage />} />
            <Route path="bulk" element={<BulkPage />} />
            <Route path="bulk/:bulkId" element={<BulkActionPage />} />
            <Route path="tokens" element={<TokensPage />} />
            <Route path="alerts" element={<AlertsPage />} />
            <Route path="metrics" element={<MetricsPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/runs" replace />} />
          </Route>
        </Routes>
      </NuqsAdapter>
    </BrowserRouter>
  );
}
