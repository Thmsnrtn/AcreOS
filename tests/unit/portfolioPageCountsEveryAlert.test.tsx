// @vitest-environment jsdom
/**
 * The Portfolio page states its alert figures from the server's counts, not
 * the length of the worst-first page it lists (DEFECT-0171).
 *
 * The "N active" badge, the four severity pills and the "And N more alerts…"
 * line were all counted from the list `GET /api/ai/portfolio/alerts` returns,
 * which holds at most 50. The real page is rendered against a served payload
 * of 50 listed alerts out of 60.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/ui/chart", () => ({ CartesianChart: () => null }));

import PortfolioPage from "../../client/src/pages/portfolio";

const ALERTS_URL = "/api/ai/portfolio/alerts?status=active&withTotal=1";

let container: HTMLDivElement;
let root: Root;
let alertsBody: unknown;
let urls: string[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  urls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url === ALERTS_URL) return new Response(JSON.stringify(alertsBody), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("/api/ai/compliance/rules")) return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    // The financial reads are not under test; an error state keeps them out of the way.
    return new Response(JSON.stringify({ error: "x" }), { status: 500, headers: { "Content-Type": "application/json" } });
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const SEVERITY_ORDER = ["critical", "high", "medium", "low"] as const;
function listed(bySeverity: Record<string, number>, cap: number) {
  const out: unknown[] = [];
  for (const sev of SEVERITY_ORDER) {
    for (let i = 0; i < (bySeverity[sev] ?? 0) && out.length < cap; i++) {
      const id = out.length + 1;
      out.push({ id, organizationId: 1, propertyId: 1, alertType: "market_change", severity: sev, title: `Alert ${id}`, description: "d", status: "active", createdAt: new Date().toISOString() });
    }
  }
  return out;
}

async function render(body: unknown) {
  alertsBody = body;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <PortfolioPage />
      </QueryClientProvider>,
    );
  });
  const section = () => container.querySelector('[data-testid="section-portfolio-alerts"]');
  for (let i = 0; i < 40 && !/active|No active alerts/.test(section()?.textContent ?? ""); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  return section() as HTMLElement;
}

describe("Portfolio page alert figures", () => {
  it("states 60 active alerts, the severity split over all 60, and 55 more, from a list of 50", async () => {
    const bySeverity = { critical: 7, high: 13, medium: 25, low: 15 };
    const section = await render({ alerts: listed(bySeverity, 50), total: 60, bySeverity });
    expect(urls).toContain(ALERTS_URL);
    const badge = section.querySelector('[data-testid="badge-portfolio-alerts-active"]');
    expect(badge?.textContent).toBe("60 active");
    expect(badge?.getAttribute("aria-label")).toBe("60 active alerts");
    const pills = Array.from(section.querySelectorAll('[aria-label="Alerts by severity"] li')).map((li) => li.textContent);
    expect(pills).toEqual(["7 critical", "13 high", "25 medium", "15 low"]);
    expect(section.querySelectorAll('[data-testid^="alert-item-"]')).toHaveLength(5);
    expect(section.querySelector('[data-testid="text-portfolio-alerts-more"]')?.textContent).toBe("And 55 more alerts…");
  });

  it("a whole list states its own length and no 'more' line", async () => {
    const bySeverity = { high: 2, low: 1 };
    const section = await render({ alerts: listed(bySeverity, 50), total: 3, bySeverity });
    expect(section.querySelector('[data-testid="badge-portfolio-alerts-active"]')?.textContent).toBe("3 active");
    expect(section.querySelector('[data-testid="text-portfolio-alerts-more"]')).toBeNull();
  });

  it("no active alerts reads as the healthy empty state", async () => {
    const section = await render({ alerts: [], total: 0, bySeverity: {} });
    expect(section.textContent).toContain("No active alerts");
    expect(section.querySelector('[data-testid="badge-portfolio-alerts-active"]')).toBeNull();
  });
});
