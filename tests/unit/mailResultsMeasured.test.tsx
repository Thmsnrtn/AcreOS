// @vitest-environment jsdom
/**
 * 2027-01-01: the Results tab as the customer meets it. Mail with no code to
 * scan read "0.0%", every month read "0 calls" although nothing counts calls,
 * and the daily curve drew two flat lines for them.
 *
 * The real tab is rendered; `fetch` is the only thing answered here.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { queryClient } from "../../client/src/lib/queryClient";
import ResultsTab from "../../client/src/pages/outreach/mail/results";

let coded: boolean;
let scans: number;
let container: HTMLDivElement;
let root: Root;
const text = () => document.body.textContent ?? "";
const $ = (id: string) => document.querySelector(`[data-testid="${id}"]`);

const respond = (url: string): unknown => {
  if (url.includes("/results/funnel/"))
    return {
      sent: 2, delivered: 0, qrScans: scans, callsReceived: 0, callsAnswered: 0, dealsOpened: 0, dealsClosed: 0, costCentsTotal: 150,
      costPerSentCents: 75, costPerDeliveredCents: 0, costPerQrScanCents: 0, costPerCallCents: 0, costPerDealCents: 0,
      measurement: { qrTrackingEnabled: coded, piecesInstrumented: coded ? 2 : 0, deliveryEventsReceived: 0, inboundCallTracking: false, callsAnsweredTracked: false, dealAttributionTracked: false },
    };
  if (url.includes("/results/response-timeline/")) return [{ day: "2027-01-01", qrScans: 0, cumulativeQr: 0 }, { day: "2027-01-02", qrScans: scans, cumulativeQr: scans }];
  if (url.includes("/results/compare-templates"))
    return [{ templateId: 1, name: "Template #1", shipments: 1, totalSent: 2, totalResponses: coded ? scans : null, responseRatePct: coded ? scans * 50 : null }];
  if (url.includes("/results/cohort-by-month")) return [{ month: "2027-01", shipments: 1, sent: 2, delivered: null, qrScans: coded ? scans : null, spendCents: 150 }];
  if (url.includes("/mail/shipments")) return { shipments: [{ id: 7, label: "June owners", status: "sent", stageCounts: {} }] };
  return {};
};
const show = async () => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><ResultsTab /></QueryClientProvider>));
  for (let i = 0; i < 100 && !(text().includes("2027-01") && $("funnel-bars")); i++) await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
  expect(text()).toContain("2027-01");
};
/** The words of every table cell and phone row that shows a template or a month. */
const rows = (name: string) => [...document.querySelectorAll("tr, li")].map((r) => r.textContent ?? "").filter((t) => t.includes(name));

beforeAll(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  coded = true;
  scans = 1;
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(respond(String(input)))));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("the Results tab", () => {
  it("says what was not measured, and never shows it as a zero", async () => {
    coded = false;
    scans = 0;
    await show();
    expect(text()).toContain("This mailing carried no code to scan, so responses weren't measured.");
    expect($("timeline-chart")).toBeNull();
    const template = rows("Template #1");
    expect(template).toHaveLength(2);
    for (const row of template) {
      expect(row).toContain("Not measured");
      expect(row).not.toContain("%");
    }
    const [table, phone] = rows("2027-01");
    expect(table).toBe("2027-0112Not measuredNot measured$1.50");
    expect(phone).toContain("scans not measured");
  });

  it("gives no count of calls for a month", async () => {
    await show();
    for (const row of rows("2027-01")) expect(row).not.toMatch(/call/i);
    expect([...document.querySelectorAll("th")].map((h) => h.textContent)).not.toContain("Calls");
    expect($("funnel-unmeasured-calls")?.textContent).toBe("Calls to a mailing aren't counted yet");
  });

  it("shows the figures when they were measured", async () => {
    await show();
    for (const row of rows("Template #1")) expect(row).toContain("50.0%");
    expect(rows("2027-01")[0]).toBe("2027-0112Not measured1$1.50");
    expect($("timeline-chart")).not.toBeNull();
    expect($("timeline-chart")!.textContent).not.toMatch(/call/i);
  });

  it("a measured mailing nobody scanned is a real zero", async () => {
    scans = 0;
    await show();
    expect(text()).toContain("No scans yet.");
    for (const row of rows("Template #1")) expect(row).toContain("0.0%");
  });
});
