// @vitest-environment jsdom
/**
 * DEFECT-0258 (2), founder ruling (b): each workflow card on the Workflows
 * screen shows its latest run, and a run that ended with gaps reads
 * "Ran with gaps: N steps did not run" with the stored error. Before, the
 * card showed no run at all, so a workflow that skipped steps looked the same
 * as one that did its work.
 *
 * This renders the REAL page against the payload `GET /api/workflows` returns
 * (each workflow carrying `latestRun`), so the line is pinned on rendered
 * output, not on the helper alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  countRunGaps,
  isGapStepStatus,
  latestRunLine,
  tallyRunStatuses,
  WORKFLOW_TURNED_OFF,
  type LatestWorkflowRun,
} from "../../shared/workflows/runGaps";
import { WORKFLOW_RUN_STATUSES } from "../../shared/schema";

vi.mock("wouter", () => ({
  useRoute: () => [false, null],
  useLocation: () => ["/workflows", () => undefined],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
// The shell (Pax rail, layout) is not under test; it renders its children.
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
}));
vi.mock("../../client/src/components/workflow-builder", () => ({ WorkflowBuilder: () => null }));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useUserPermissions: () => ({ isError: false, data: { permissions: { canCreateCampaign: true } } }),
}));

import WorkflowsPage from "../../client/src/pages/workflows";

const GAP_ERROR = "2 steps did not run: a2 (unavailable), a3 (blocked)";

function wf(id: number, latestRun: LatestWorkflowRun | null) {
  return {
    id,
    organizationId: 1,
    name: `Workflow ${id}`,
    description: null,
    trigger: { event: "lead.created" },
    actions: [{ id: "a1", type: "create_task", config: {} }],
    isActive: true,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    latestRun,
  };
}
const run = (over: Partial<LatestWorkflowRun>): LatestWorkflowRun => ({
  id: 1,
  status: "completed",
  error: null,
  startedAt: "2026-12-12T10:00:00.000Z",
  completedAt: "2026-12-12T10:00:05.000Z",
  gapCount: 0,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function renderWith(workflows: unknown[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: async () => [] } },
  });
  client.setQueryData(["/api/workflows"], workflows);
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(WorkflowsPage)));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the workflow card's last-run line", () => {
  it("a gapped run reads 'Ran with gaps: N steps did not run' with the stored error, in the warn tone", async () => {
    await renderWith([wf(11, run({ status: "completed_with_gaps", gapCount: 2, error: GAP_ERROR }))]);
    const line = q("text-last-run-11");
    expect(line?.textContent).toContain("Ran with gaps: 2 steps did not run");
    expect(line?.className).toContain("text-acr-warn");
    expect(q("text-last-run-detail-11")?.textContent).toBe(GAP_ERROR);
  });

  it("a clean run, a failed run and a never-run workflow each say what is true", async () => {
    await renderWith([
      wf(21, run({ status: "completed" })),
      wf(22, run({ status: "failed", error: "Action a1 failed: boom" })),
      wf(23, null),
    ]);
    expect(q("text-last-run-21")?.textContent).toContain("Last run completed");
    expect(q("text-last-run-detail-21")).toBeNull();
    expect(q("text-last-run-22")?.textContent).toContain("Last run failed");
    expect(q("text-last-run-detail-22")?.textContent).toBe("Action a1 failed: boom");
    expect(q("text-last-run-23")?.textContent).toContain("Not run yet");
    // A gapped run is never shown as a success.
    expect(document.body.textContent).not.toContain("Ran with gaps");
  });

  it("a run ended by turning the workflow off says so, and not as a failure", async () => {
    // 2026-12-31: turning a workflow off ends its waiting runs, and the card says so.
    await renderWith([wf(24, run({ status: "stopped", error: WORKFLOW_TURNED_OFF }))]);
    expect(q("text-last-run-24")?.textContent).toContain("Last run stopped early");
    expect(q("text-last-run-24")?.className).not.toContain("text-acr-neg");
    expect(q("text-last-run-detail-24")?.textContent).toMatch(/turned off/);
  });
});

describe("the shared rule", () => {
  it("a gap is a step that was unavailable or blocked, and nothing else", () => {
    expect(isGapStepStatus("unavailable")).toBe(true);
    expect(isGapStepStatus("blocked")).toBe(true);
    for (const s of ["completed", "failed", "skipped", "pending", "running", undefined, null]) {
      expect(isGapStepStatus(s), String(s)).toBe(false);
    }
    expect(
      countRunGaps([{ status: "completed" }, { status: "unavailable" }, { status: "blocked" }, { status: "skipped" }, null]),
    ).toBe(2);
    expect(countRunGaps(null)).toBe(0);
  });

  it("the tally gives a gapped run its own bucket, never success and never nothing", () => {
    const t = tallyRunStatuses([
      { status: "completed" },
      { status: "completed_with_gaps" },
      { status: "completed_with_gaps" },
      { status: "failed" },
      { status: "running" },
      // 2026-12-31: a run ended because its workflow was turned off is its own
      // bucket too: it neither succeeded nor failed.
      { status: "stopped" },
    ]);
    expect(t).toEqual({ total: 6, succeeded: 1, gapped: 2, failed: 1, stopped: 1 });
  });

  it("every declared run status has a line, and only a gapped run reads 'Ran with gaps'", () => {
    for (const status of WORKFLOW_RUN_STATUSES) {
      const line = latestRunLine(run({ status, gapCount: status === "completed_with_gaps" ? 1 : 0 }));
      expect(line.text, status).not.toMatch(/^Last run: /);
      expect(line.text.startsWith("Ran with gaps"), status).toBe(status === "completed_with_gaps");
    }
    expect(latestRunLine(run({ status: "completed_with_gaps", gapCount: 1 })).text).toBe("Ran with gaps: 1 step did not run");
  });
});
