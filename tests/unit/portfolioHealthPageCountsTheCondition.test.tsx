// @vitest-environment jsdom
/**
 * DEFECT-0243 (residual) — the portfolio-health page shows how many records an
 * alert covers from the alert's `count`, not from the length of an id list.
 *
 * Alerts now carry `{ count, sampleIds }` with the sample capped
 * (`shared/portfolio-health/alertRecords.ts`). A page that still counted the
 * ids would show the cap (20) for an alert over 45 records: a smaller number
 * than the truth. The real page is rendered against a served payload.
 * Alerts written before the change (bare `leadIds` arrays) still count.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ body: null as unknown }));

vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const apiRequest = async () => new Response(JSON.stringify(h.body), { status: 200, headers: { "Content-Type": "application/json" } });
  return { ...actual, apiRequest };
});
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

import PortfolioHealthPage from "../../client/src/pages/portfolio-health";
import { alertRecords } from "../../shared/portfolio-health/alertRecords";

/** The sample cap, measured through the helper rather than read from a constant. */
const ALERT_SAMPLE_IDS = alertRecords(Array.from({ length: 1000 }, (_, i) => i)).sampleIds.length;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const alert = (metadata: unknown) => ({
  id: 7,
  type: "stale_leads",
  alertType: "pipeline_health",
  severity: "warning",
  title: "45 Leads With No Activity",
  message: "m",
  status: "new",
  relatedEntityType: "lead",
  metadata,
  createdAt: new Date().toISOString(),
});

async function render(body: unknown) {
  h.body = body;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <PortfolioHealthPage />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !container.textContent?.includes("affected record"); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  return container.textContent ?? "";
}

describe("portfolio-health page counts the condition, not the sample", () => {
  it("an alert over more records than the sample shows the full count", async () => {
    const ids = Array.from({ length: 45 }, (_, i) => 1000 + i);
    const meta = alertRecords(ids);
    expect(meta.sampleIds).toHaveLength(ALERT_SAMPLE_IDS);
    const text = await render({ alerts: [alert(meta)] });
    expect(text).toContain("45 affected records");
    expect(text).not.toContain(`${ALERT_SAMPLE_IDS} affected records`);
  });

  it("an alert written before the change (a bare id list) still counts", async () => {
    const text = await render({ alerts: [alert({ leadIds: [1, 2, 3] })] });
    expect(text).toContain("3 affected records");
  });
});

describe("alertRecords / alertRecordCount", () => {
  it("counts every id, samples the lowest ids, whatever order they arrive in", () => {
    const ids = Array.from({ length: 30 }, (_, i) => 500 - i * 7);
    const meta = alertRecords(ids);
    expect(meta.count).toBe(30);
    expect(meta.sampleIds).toEqual([...ids].sort((a, b) => a - b).slice(0, ALERT_SAMPLE_IDS));
    expect(ids[0]).toBe(500); // the input is not reordered in place
  });

  it("an empty condition counts zero and samples nothing", () => {
    expect(alertRecords([])).toEqual({ count: 0, sampleIds: [] });
  });

  it("reads count first, then a legacy id list, and never invents a number", async () => {
    const { alertRecordCount } = await import("../../shared/portfolio-health/alertRecords");
    expect(alertRecordCount({ count: 45, sampleIds: [1, 2] })).toBe(45);
    expect(alertRecordCount({ propertyIds: [1, 2] })).toBe(2);
    expect(alertRecordCount({ count: -1 })).toBe(0);
    expect(alertRecordCount({ count: "45" })).toBe(0);
    expect(alertRecordCount(null)).toBe(0);
    expect(alertRecordCount("x")).toBe(0);
  });
});
