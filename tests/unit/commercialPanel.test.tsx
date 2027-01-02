// @vitest-environment jsdom
/**
 * W2-COMMERCIAL — the Commercial tab on /leases (client/src/components/rentals/
 * commercial-panel.tsx). Rendered for real against a mocked network, so "no
 * client caller" cannot silently return: every assertion about a path is about a
 * request the rendered panel actually made.
 *
 *   - loading / error / empty states use Skeleton / QueryErrorState / EmptyState;
 *   - with a lease chosen it READS the real endpoints (per-sqft, rent-schedule,
 *     cam-pools, reconciliations) and shows the server's figures, not its own;
 *   - "Reconcile this lease" POSTs to the real generate path with the landlord's
 *     stated total (blank → null, never 0), and a refusal is shown verbatim;
 *   - "Save terms" PATCHes the real commercial-terms path; blank → null;
 *   - the tab exists only for a commercial org.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Radix Select does not open in jsdom — a native <select> with the same contract.
vi.mock("../../client/src/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: any) =>
    React.createElement("select", { "data-select": "1", value, onChange: (e: any) => onValueChange(e.target.value) },
      React.createElement("option", { value: "" }, "—"), children),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => React.createElement(React.Fragment, null, children),
  SelectItem: ({ value, children }: any) => React.createElement("option", { value }, children),
}));

const h = vi.hoisted(() => ({ businessType: "commercial" as string }));
vi.mock("wouter", () => ({
  useSearch: () => "",
  Link: ({ href, children }: any) => React.createElement("a", { href }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: any) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useOrganization: () => ({ data: { onboardingData: { businessType: h.businessType } } }),
}));
for (const p of ["units-panel", "expenses-panel", "t12-workspace", "bookings-panel"]) {
  vi.doMock(`../../client/src/components/rentals/${p}`, () => ({
    UnitsPanel: () => null, ExpensesPanel: () => null, T12Workspace: () => null, BookingsPanel: () => null,
  }));
}

import { getQueryFn, queryClient } from "../../client/src/lib/queryClient";
import { CommercialPanel } from "../../client/src/components/rentals/commercial-panel";

const LEASE = {
  id: "lease-1", propertyId: 11, unitLabel: "Suite 200", status: "active", monthlyRentCents: 1_000_000,
  rentableSqft: 2_000, leaseType: "nnn", camProRataBps: null, camEstimateMonthlyCents: 150_000, camBaseYearStopCents: null,
};
const POOL = {
  id: "pool-1", poolKind: "cam", periodStart: "2026-01-01", periodEnd: "2026-12-31",
  recoverableCategories: ["repairs"], totalRentableSqft: 10_000, adminFeeBps: null, grossUpPct: null,
};

type Reply = { status: number; body: unknown } | "pending";
let routes: Record<string, Reply>;
const calls: Array<{ method: string; url: string; body: any }> = [];

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let container: HTMLDivElement;
let root: Root;
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function settle() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
}
async function render(el: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) }, mutations: { retry: false } } });
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client }, el)); });
  await settle();
}
function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
async function pickLease() {
  setValue(container.querySelector("select") as HTMLSelectElement, LEASE.id);
  await settle();
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls.length = 0;
  h.businessType = "commercial";
  routes = {
    "GET /api/leases": { status: 200, body: { leases: [LEASE] } },
    "GET /api/leases/lease-1/per-sqft": { status: 200, body: { perSqft: {
      baseRentPerSqftAnnualCents: 6_180, occupancyCostPerSqftAnnualCents: 7_080, monthlyRentCentsUsed: 1_030_000,
      asOfMonth: "2026-11", unavailable: false, occupancyCostBasis: "base_plus_cam_estimate", rentableSqft: 2_000 } } },
    "GET /api/leases/lease-1/rent-schedule": { status: 200, body: { steps: [{ id: "s1", effectiveMonth: "2026-01-01", stepType: "fixed_pct", amountCents: null, pctBps: 300, cpiIndexBase: null, cpiIndexCurrent: null, floorPctBps: null, ceilingPctBps: null }], count: 1 } },
    "GET /api/properties/11/cam-pools": { status: 200, body: { pools: [POOL], count: 1 } },
    "GET /api/cam-pools/pool-1/reconciliations": { status: 200, body: { reconciliations: [], count: 0 } },
  };
  globalThis.fetch = vi.fn(async (url: any, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const u = String(url);
    calls.push({ method, url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const r = routes[`${method} ${u}`];
    if (r === "pending") return new Promise<Response>(() => {});
    return r ? json(r.status, r.body) : json(404, { error: "NOT_FOUND", message: "unmocked" });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
});

describe("states", () => {
  it("loading → skeletons, not a spinner", async () => {
    routes["GET /api/leases"] = "pending";
    await render(React.createElement(CommercialPanel));
    expect(container.querySelector(".animate-pulse, [class*='skeleton']")).not.toBeNull();
    expect(q("commercial-panel")).toBeNull();
  });

  it("error → QueryErrorState with retry", async () => {
    routes["GET /api/leases"] = { status: 500, body: { error: "X", message: "boom" } };
    await render(React.createElement(CommercialPanel));
    expect(q("commercial-leases-error")).not.toBeNull();
  });

  it("no leases → EmptyState", async () => {
    routes["GET /api/leases"] = { status: 200, body: { leases: [] } };
    await render(React.createElement(CommercialPanel));
    expect(q("commercial-no-leases")).not.toBeNull();
  });

  it("no lease chosen → asks for one and reads nothing lease-specific", async () => {
    await render(React.createElement(CommercialPanel));
    expect(q("commercial-no-lease")).not.toBeNull();
    expect(calls.map((c) => c.url)).toEqual(["/api/leases"]);
  });
});

describe("with a lease: the real endpoints, the server's figures", () => {
  it("reads per-sqft, rent-schedule, cam-pools and reconciliations from their real paths", async () => {
    await render(React.createElement(CommercialPanel));
    await pickLease();
    const gets = calls.filter((c) => c.method === "GET").map((c) => c.url);
    for (const p of [
      "/api/leases/lease-1/per-sqft",
      "/api/leases/lease-1/rent-schedule",
      "/api/properties/11/cam-pools",
      "/api/cam-pools/pool-1/reconciliations",
    ]) expect(gets, p).toContain(p);
    // The figures are the server's: $61.80 base, $70.80 occupancy.
    expect(q("commercial-per-sqft")!.textContent).toContain("$61.80");
    expect(q("commercial-per-sqft")!.textContent).toContain("$70.80");
    // The step row shows the rent the canonical escalation engine computes: $10,300.
    expect(q("commercial-steps")!.textContent).toContain("$10,300.00");
  });

  // 2027-01-01: the other screens show the rent now, which a new step can change.
  it("the steps start from the starting rent, and a new one makes the lease list read again", async () => {
    routes["GET /api/leases"] = { status: 200, body: { leases: [{ ...LEASE, currentRentCents: 1_030_000 }] } };
    routes["POST /api/leases/lease-1/rent-schedule"] = { status: 200, body: {} };
    // The app's own query client: the one every other screen reads from.
    queryClient.clear();
    await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(CommercialPanel))); });
    await settle();
    await pickLease();
    expect(container.textContent).toContain("Starting rent $10,000.00/month");
    setValue(container.querySelector("#rs-month") as HTMLInputElement, "2027-06");
    setValue(container.querySelector("#rs-pct") as HTMLInputElement, "3");
    const reads = () => calls.filter((c) => c.method === "GET" && c.url === "/api/leases").length;
    const before = reads();
    await act(async () => { q("commercial-step-add")!.click(); });
    await settle();
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/rent-schedule"))?.body).toMatchObject({ effectiveMonth: "2027-06-01", pctBps: 300 });
    expect(reads()).toBe(before + 1);
    queryClient.clear();
  });

  it("a rent step can be removed after a question, and a refusal says what used it", async () => {
    const kept = "Rent for 2026-01 was charged with this step, so it was kept.";
    routes["DELETE /api/leases/lease-1/rent-schedule/s1"] = { status: 409, body: { error: "CONFLICT", message: kept } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    const ask = async () => { await act(async () => { q("commercial-step-remove-s1")!.click(); }); await settle(); };
    const yes = async () => {
      await act(async () => { [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Remove step")!.click(); });
      await settle();
    };
    await ask();
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain("The rent will no longer change from 2026-01.");
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    await yes();
    expect(q("commercial-step-refusal")!.textContent).toBe(kept);
    routes["DELETE /api/leases/lease-1/rent-schedule/s1"] = { status: 200, body: { removed: true, id: "s1" } };
    // 2027-01-01: the lease list shows today's rent, which the step was part of.
    const listRead = vi.spyOn(queryClient, "invalidateQueries");
    await ask();
    await yes();
    expect(listRead.mock.calls.map(([f]) => f?.queryKey)).toContainEqual(["/api/leases"]);
    listRead.mockRestore();
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(Array(2).fill("/api/leases/lease-1/rent-schedule/s1"));
    expect(q("commercial-step-refusal")).toBeNull();
  });

  it("Reconcile POSTs to the generate path with the stated total, and shows a refusal verbatim", async () => {
    const refusal = "RangeMeridian has no record of the CAM estimates billed to this tenant for the period.";
    routes["POST /api/cam-pools/pool-1/reconciliations/generate"] = { status: 400, body: { error: "BAD_REQUEST", message: refusal } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    await act(async () => { q("commercial-reconcile-pool-1")!.click(); });
    await settle();
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/api/cam-pools/pool-1/reconciliations/generate");
    // Blank means "not entered" — sent as null, never as 0.
    expect(post.body).toEqual({ leaseId: "lease-1", estimatedBilledCents: null });
    expect(q("commercial-reconcile-refusal")!.textContent).toBe(refusal);

    setValue(container.querySelector("#cp-billed-pool-1") as HTMLInputElement, "250");
    await act(async () => { q("commercial-reconcile-pool-1")!.click(); });
    await settle();
    expect(calls.filter((c) => c.method === "POST").at(-1)!.body.estimatedBilledCents).toBe(25_000);
  });

  it("shows a frozen statement with its provenance", async () => {
    routes["GET /api/cam-pools/pool-1/reconciliations"] = { status: 200, body: { reconciliations: [
      { leaseId: "lease-1", leaseIds: ["lease-1"], statementMarkdown: "- **Balance due: $50.00**", generatedAt: "2026-11-06T12:00:00Z", generatedBy: "engine" },
    ] } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    expect(q("commercial-cam-statement")!.textContent).toContain("Balance due: $50.00");
    expect(q("commercial-pool-pool-1")!.textContent).toContain("Computed by RangeMeridian on 2026-11-06");
  });

  it("shows a renewed tenant's one statement on either lease, and deletes it from the one that is open", async () => {
    routes["DELETE /api/cam-pools/pool-1/reconciliations/lease-1"] = { status: 200, body: { deleted: true } };
    routes["GET /api/cam-pools/pool-1/reconciliations"] = { status: 200, body: { reconciliations: [
      { leaseId: "lease-9", leaseIds: ["lease-9"], statementMarkdown: "someone else's", generatedAt: null, generatedBy: "engine" },
      { leaseId: "lease-2", leaseIds: ["lease-1", "lease-2"], statementMarkdown: "- **Balance due: $50.00**", generatedAt: "2027-01-02T12:00:00Z", generatedBy: "engine" },
    ] } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    expect(q("commercial-cam-statement")!.textContent).toBe("- **Balance due: $50.00**");
    expect(q("commercial-pool-pool-1")!.textContent).toContain("This tenant renewed, so the same statement shows on each of their leases.");
    await press(q("commercial-statement-delete-pool-1"));
    await press(inDialog("button-confirm-action"));
    expect(sent("DELETE").map((c) => c.url)).toEqual(["/api/cam-pools/pool-1/reconciliations/lease-1"]);
  });

  it("Save terms PATCHes the real commercial-terms path; blank is null, money in cents", async () => {
    routes["PATCH /api/leases/lease-1/commercial-terms"] = { status: 200, body: { lease: LEASE } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue(container.querySelector("#ct-share") as HTMLInputElement, "12.5");
    await act(async () => { q("commercial-terms-save")!.click(); });
    await settle();
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.url).toBe("/api/leases/lease-1/commercial-terms");
    expect(patch.body).toEqual({
      rentableSqft: 2_000, leaseType: "nnn", camProRataBps: 1_250, camEstimateMonthlyCents: 150_000, camBaseYearStopCents: null,
    });
  });
});

/** Dialogs are drawn outside the panel. */
const inDialog = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (el: HTMLElement | null) => {
  expect(el, "element to press").not.toBeNull();
  await act(async () => { el!.click(); });
  await settle();
};
const sent = (method: string) => calls.filter((c) => c.method === method);

describe("a CAM pool's gross-up, and taking a wrong pool back (2026-12-31)", () => {
  const COSTS = "GET /api/properties/11/cam-pools/recorded-costs?from=2026-01-01&to=2026-12-31&categories=repairs";
  const openForm = async () => {
    await render(React.createElement(CommercialPanel));
    await pickLease();
    await press(q("commercial-pool-new"));
    setValue(container.querySelector("#cp-from") as HTMLInputElement, "2026-01-01");
    setValue(container.querySelector("#cp-to") as HTMLInputElement, "2026-12-31");
    const repairs = [...q("commercial-pool-form")!.querySelectorAll("label")].find((l) => /repair/i.test(l.textContent ?? ""))!;
    await press(repairs.querySelector("input"));
  };
  const setGrossUp = async (v: string) => { setValue(container.querySelector("#cp-grossup") as HTMLInputElement, v); await settle(); };

  it("says it is added on top, and shows the pool's total before it is saved", async () => {
    routes[COSTS] = { status: 200, body: { poolActualCents: 1_000_000 } };
    routes["POST /api/properties/11/cam-pools"] = { status: 200, body: { pool: POOL } };
    await openForm();
    expect(container.querySelector('label[for="cp-grossup"]')!.textContent).toBe("Gross-up: percent to add to the costs");
    expect(q("commercial-grossup-help")!.textContent).toMatch(/It isn't an occupancy.*80% full.*enter 18\.75/);
    expect(container.querySelector("#cp-grossup")!.getAttribute("aria-describedby")).toBe("cp-grossup-help");
    expect(q("commercial-pool-total")!.textContent).toContain("$10,000.00 is recorded so far, and that is this pool's total");
    await setGrossUp("18.75");
    expect(q("commercial-pool-total")!.textContent).toContain("Adding 18.75% makes this pool's total $11,875.00");
    await press(q("commercial-pool-save"));
    expect(sent("POST")[0].body).toMatchObject({ grossUpPct: 18.75, recoverableCategories: ["repairs"] });
    expect(sent("POST")[0].body, "an ordinary figure is not confirmed on anyone's behalf").not.toHaveProperty("grossUpConfirmed");
  });

  it("asks before saving a figure that reads like an occupancy, and lets a real one through", async () => {
    routes[COSTS] = { status: 200, body: { poolActualCents: 1_000_000 } };
    routes["POST /api/properties/11/cam-pools"] = { status: 200, body: { pool: POOL } };
    await openForm();
    await setGrossUp("95");
    await press(q("commercial-pool-save"));
    expect(sent("POST"), "nothing saved yet").toHaveLength(0);
    expect(inDialog("confirm-dialog-description")!.textContent).toMatch(/adds 95% on top.*\$1,000 becomes \$1,950.*grossed up to 95% occupancy.*total \$19,500\.00/);
    await press(inDialog("button-confirm-cancel"));
    expect(sent("POST")).toHaveLength(0);
    await press(q("commercial-pool-save"));
    await press(inDialog("button-confirm-action"));
    expect(sent("POST")[0].body).toMatchObject({ grossUpPct: 95, grossUpConfirmed: true });
  });

  it("with nothing recorded yet it says so, and a refused save says why", async () => {
    routes[COSTS] = { status: 200, body: { poolActualCents: 0 } };
    routes["POST /api/properties/11/cam-pools"] = { status: 400, body: { error: "BAD_REQUEST", message: "A CAM pool of this kind already exists for this property and period" } };
    await openForm();
    await setGrossUp("20");
    expect(q("commercial-pool-total")!.textContent).toBe("No costs are recorded yet in these categories for this period. Every $1,000 you record will count as $1,200.00.");
    await press(q("commercial-pool-save"));
    expect(q("commercial-pool-refusal")!.textContent).toMatch(/already exists for this property/);
    await setGrossUp("120");
    expect(q("commercial-grossup-range")!.textContent).toBe("Enter a gross-up from 0 to 100.");
    expect((q("commercial-pool-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("a saved pool says what its gross-up does, and flags one that reads like an occupancy", async () => {
    routes["GET /api/properties/11/cam-pools"] = { status: 200, body: { pools: [{ ...POOL, grossUpPct: "95" }], count: 1 } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    expect(q("commercial-pool-pool-1")!.textContent).toContain("gross-up adds 95% on top of the costs");
    expect(q("commercial-pool-occupancy-pool-1")!.textContent).toContain("this pool's total is too high");
  });

  it("deletes a pool after a confirmation, and shows what to undo first when it is refused", async () => {
    const refusal = "This pool was kept, because a statement was made from it: Suite 200. Open that lease and delete its statement for this pool first.";
    routes["DELETE /api/cam-pools/pool-1"] = { status: 409, body: { error: "CONFLICT", message: refusal } };
    routes["DELETE /api/cam-pools/pool-1/reconciliations/lease-1"] = { status: 200, body: { deleted: true } };
    routes["GET /api/cam-pools/pool-1/reconciliations"] = { status: 200, body: { reconciliations: [
      { id: "r1", leaseId: "lease-1", leaseIds: ["lease-1"], statementMarkdown: "## CAM reconciliation", generatedBy: "engine", generatedAt: "2026-11-06T00:00:00Z" },
    ], count: 1 } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    await press(q("commercial-pool-delete-pool-1"));
    expect(sent("DELETE"), "asked first").toHaveLength(0);
    await press(inDialog("button-confirm-action"));
    expect(q("commercial-pool-delete-refusal")!.textContent).toBe(refusal);

    await press(q("commercial-statement-delete-pool-1"));
    expect(inDialog("confirm-dialog-description")!.textContent).toMatch(/already sent it to the tenant, tell them/);
    await press(inDialog("button-confirm-action"));
    expect(sent("DELETE").map((c) => c.url)).toEqual(["/api/cam-pools/pool-1", "/api/cam-pools/pool-1/reconciliations/lease-1"]);
    expect(q("commercial-pool-delete-refusal"), "the old refusal no longer stands").toBeNull();
  });
});

describe("percentage rent and the contractual late fee (no screen before)", () => {
  const PCT_LEASE = { ...LEASE, pctRentBps: 600, pctRentBreakpointType: "natural", pctRentFrequency: "annual", lateFeeType: "flat", lateFeeFlatCents: 25_000, lateFeeGraceDays: 5 };
  beforeEach(() => {
    routes["GET /api/leases"] = { status: 200, body: { leases: [PCT_LEASE] } };
    routes["GET /api/leases/lease-1/sales-reports"] = { status: 200, body: { salesReports: [
      { id: "sr1", periodStart: "2026-01-01", periodEnd: "2026-12-31", grossSalesCents: 90_000_000, reportedBy: "Store manager", reportSource: "tenant_statement" },
    ], count: 1 } };
    routes["GET /api/leases/lease-1/ledger"] = { status: 200, body: { charges: [
      { id: "ch1", chargedForMonth: "2026-10-01", dueDate: "2026-10-01", chargeType: "base_rent", balanceCents: 1_000_000 },
      { id: "ch2", chargedForMonth: "2026-09-01", dueDate: "2026-09-01", chargeType: "base_rent", balanceCents: 0 },
    ] } };
  });

  it("reads the real sales-report and ledger paths and lists them", async () => {
    await render(React.createElement(CommercialPanel));
    await pickLease();
    const gets = calls.filter((c) => c.method === "GET").map((c) => c.url);
    expect(gets).toContain("/api/leases/lease-1/sales-reports");
    expect(gets).toContain("/api/leases/lease-1/ledger");
    expect(q("pct-reports")!.textContent).toContain("$900,000.00");
    // A charge nobody was late on can't be proposed on.
    expect(q("commercial-late-fee")!.textContent).toContain("2026-10");
    expect(q("commercial-late-fee")!.textContent).not.toContain("2026-09");
  });

  it("offers a charge that was paid late, and not one paid on time or voided; says when it was paid off", async () => {
    const settled = { chargeType: "base_rent", balanceCents: 0 };
    routes["GET /api/leases/lease-1/ledger"] = { status: 200, body: { charges: [
      { id: "late", chargedForMonth: "2026-08-01", dueDate: "2026-08-01", ...settled, payments: [{ receivedAt: "2026-08-20", amountCents: 1_000_000 }] },
      { id: "onTime", chargedForMonth: "2026-07-01", dueDate: "2026-07-01", ...settled, payments: [{ receivedAt: "2026-07-01", amountCents: 1_000_000 }] },
      { id: "void", chargedForMonth: "2026-06-01", dueDate: "2026-06-01", ...settled, voidedAt: "2026-06-30T00:00:00Z", payments: [{ receivedAt: "2026-06-20", amountCents: 1_000_000 }] },
    ] } };
    routes["POST /api/rent-charges/late/commercial-late-fee"] = { status: 200, body: {
      proposal: { applicable: true, lateFeeCents: 25_000, basis: "flat", withinGrace: false, cappedByMax: false, refusedReason: null },
      paidOn: "2026-08-20", charge: { id: "late", balanceCents: 1_000_000, dueDate: "2026-08-01", daysLate: 19 } } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    const text = q("commercial-late-fee")!.textContent!;
    expect(text).toContain("2026-08 · base rent · paid late, due 2026-08-01");
    expect(text).not.toMatch(/2026-0[67]/);
    setValue([...container.querySelectorAll("select")].at(-1)! as HTMLSelectElement, "late");
    await act(async () => { q("lf-propose")!.click(); });
    await settle();
    expect(q("lf-paid-on")!.textContent).toContain("paid off on 2026-08-20");
    expect(q("lf-owed")!.textContent).toBe("$250.00");
  });

  it("saves percentage-rent terms: PATCH, rate in bps, blank is null", async () => {
    routes["PATCH /api/leases/lease-1/commercial-terms"] = { status: 200, body: { lease: PCT_LEASE } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue(container.querySelector("#pr-rate") as HTMLInputElement, "7.5");
    await act(async () => { q("pct-terms-save")!.click(); });
    await settle();
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({
      pctRentBps: 750, pctRentBreakpointType: "natural", pctRentArtificialBreakpointCents: null, pctRentFrequency: "annual",
    });
  });

  it("records sales (dollars → cents) and refuses to send a blank figure as 0", async () => {
    routes["POST /api/leases/lease-1/sales-reports"] = { status: 200, body: { salesReport: {} } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue(container.querySelector("#pr-from") as HTMLInputElement, "2026-01-01");
    setValue(container.querySelector("#pr-to") as HTMLInputElement, "2026-12-31");
    expect((q("pct-report-save") as HTMLButtonElement).disabled).toBe(true); // no gross sales yet
    setValue(container.querySelector("#pr-gross") as HTMLInputElement, "1000000");
    await act(async () => { q("pct-report-save")!.click(); });
    await settle();
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/api/leases/lease-1/sales-reports");
    expect(post.body).toEqual({
      periodStart: "2026-01-01", periodEnd: "2026-12-31", grossSalesCents: 100_000_000,
      reportedBy: null, reportSource: null, notes: null,
    });
  });

  it("computes percentage rent and shows the server's figure as a figure, not a charge", async () => {
    routes["POST /api/leases/lease-1/percentage-rent/compute"] = { status: 200, body: {
      percentageRent: { applicable: true, breakpointCents: 77_000_000, breakpointBasis: "natural", reportedGrossSalesCents: 90_000_000, overageSalesCents: 13_000_000, percentageRentCents: 780_000, refusedReason: null },
      period: { start: "2026-01-01", end: "2026-12-31", months: 12 }, salesReportCount: 1 } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue(container.querySelector("#pr-from") as HTMLInputElement, "2026-01-01");
    setValue(container.querySelector("#pr-to") as HTMLInputElement, "2026-12-31");
    await act(async () => { q("pct-compute")!.click(); });
    await settle();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ periodStart: "2026-01-01", periodEnd: "2026-12-31" });
    expect(q("pct-owed")!.textContent).toBe("$7,800.00");
    expect(q("pct-result")!.textContent).toContain("nothing was posted or billed");
    // Record-and-compute only: the only POST the screen made is the compute.
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["/api/leases/lease-1/percentage-rent/compute"]);
  });

  it("names the reports a figure was worked out from and the ones left out, and drops the figure when a report is removed (2026-12-31)", async () => {
    const report = (id: string, periodStart: string, periodEnd: string, grossSalesCents: number) => ({ id, periodStart, periodEnd, grossSalesCents, reportedBy: null, reportSource: null });
    routes["POST /api/leases/lease-1/percentage-rent/compute"] = { status: 200, body: {
      percentageRent: { applicable: true, breakpointCents: 1, breakpointBasis: "natural", reportedGrossSalesCents: 90_000_000, overageSalesCents: 1, percentageRentCents: 780_000, refusedReason: null },
      period: { start: "2026-01-01", end: "2026-12-31", months: 12 }, salesReportCount: 2,
      reportsCounted: [report("a", "2026-01-01", "2026-03-31", 40_000_000), report("b", "2026-04-01", "2026-06-30", 50_000_000)],
      reportsLeftOut: [report("c", "2026-12-01", "2027-01-31", 7_000_000)] } };
    routes["DELETE /api/leases/lease-1/sales-reports/sr1"] = { status: 200, body: { removed: true } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue(container.querySelector("#pr-from") as HTMLInputElement, "2026-01-01");
    setValue(container.querySelector("#pr-to") as HTMLInputElement, "2026-12-31");
    await press(q("pct-compute"));
    expect(q("pct-counted")!.textContent).toBe("Sales reports counted: 2026-01-01 to 2026-03-31 ($400,000.00) and 2026-04-01 to 2026-06-30 ($500,000.00).");
    expect(q("pct-left-out")!.textContent).toContain("2026-12-01 to 2027-01-31 ($70,000.00)");

    const remove = q("pct-report-remove-sr1")!;
    expect(remove.getAttribute("aria-label")).toBe("Remove the sales report for 2026-01-01 to 2026-12-31");
    await press(remove);
    expect(sent("DELETE"), "asked first").toHaveLength(0);
    await press(inDialog("button-confirm-action"));
    expect(sent("DELETE").map((c) => c.url)).toEqual(["/api/leases/lease-1/sales-reports/sr1"]);
    expect(q("pct-result"), "the figure counted that report").toBeNull();
  });

  it("says when reports overlap, and why one can't be removed (2026-12-31)", async () => {
    routes["GET /api/leases/lease-1/sales-reports"] = { status: 200, body: { salesReports: [
      { id: "q1", periodStart: "2026-01-01", periodEnd: "2026-03-31", grossSalesCents: 1, reportedBy: null, reportSource: null },
      { id: "yr", periodStart: "2026-01-01", periodEnd: "2026-12-31", grossSalesCents: 2, reportedBy: null, reportSource: null },
    ], count: 2 } };
    routes["DELETE /api/leases/lease-1/sales-reports/q1"] = { status: 409, body: { error: "CONFLICT", message: "Percentage rent was already charged for 2026-01." } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    expect(q("pct-reports-overlap")!.textContent).toMatch(/2026-01-01 to 2026-03-31 and 2026-01-01 to 2026-12-31 overlap/);
    await press(q("pct-report-remove-q1"));
    await press(inDialog("button-confirm-action"));
    expect(q("pct-remove-refusal")!.textContent).toBe("Percentage rent was already charged for 2026-01.");
  });

  it("a percentage-rent refusal is shown as the server's sentence, no status prefix", async () => {
    const refusal = "No gross sales reported for this period. Percentage rent cannot be computed without the tenant's reported sales — refusing to bill on an assumed figure.";
    routes["POST /api/leases/lease-1/percentage-rent/compute"] = { status: 400, body: { error: "BAD_REQUEST", message: refusal } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue(container.querySelector("#pr-from") as HTMLInputElement, "2026-01-01");
    setValue(container.querySelector("#pr-to") as HTMLInputElement, "2026-12-31");
    await act(async () => { q("pct-compute")!.click(); });
    await settle();
    expect(q("pct-refusal")!.textContent).toBe(refusal);
    expect(q("pct-result")).toBeNull();
  });

  it("saves late-fee terms: PATCH with cents, percent in bps, blank is null", async () => {
    routes["PATCH /api/leases/lease-1/commercial-terms"] = { status: 200, body: { lease: PCT_LEASE } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue(container.querySelector("#lf-flat") as HTMLInputElement, "300");
    await act(async () => { q("lf-terms-save")!.click(); });
    await settle();
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({
      lateFeeType: "flat", lateFeeFlatCents: 30_000, lateFeePctBps: null, lateFeeGraceDays: 5, lateFeeMaxCents: null, lateFeePerDayCents: null,
    });
  });

  it("proposes a late fee on the chosen charge and says nothing was charged", async () => {
    routes["POST /api/rent-charges/ch1/commercial-late-fee"] = { status: 200, body: {
      proposal: { applicable: true, lateFeeCents: 25_000, basis: "flat", withinGrace: false, cappedByMax: false, refusedReason: null },
      charge: { id: "ch1", balanceCents: 1_000_000, dueDate: "2026-10-01", daysLate: 40 } } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    const select = container.querySelector("#lf-charge")?.closest("div")?.querySelector("select") ?? [...container.querySelectorAll("select")].at(-1)!;
    setValue(select as HTMLSelectElement, "ch1");
    await act(async () => { q("lf-propose")!.click(); });
    await settle();
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/api/rent-charges/ch1/commercial-late-fee");
    expect(post.body).toEqual({});
    expect(q("lf-owed")!.textContent).toBe("$250.00");
    expect(q("lf-result")!.textContent).toContain("nothing was posted");
  });

  it("says that only the tenant's own unpaid share counted, when a housing authority pays part", async () => {
    routes["POST /api/rent-charges/ch1/commercial-late-fee"] = { status: 200, body: {
      proposal: { applicable: true, lateFeeCents: 2_000, basis: "pct_of_overdue", withinGrace: false, cappedByMax: false, refusedReason: null },
      charge: { id: "ch1", balanceCents: 90_000, dueDate: "2026-10-01", daysLate: 40, tenantUnpaidCents: 20_000 } } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    setValue([...container.querySelectorAll("select")].at(-1)! as HTMLSelectElement, "ch1");
    await act(async () => { q("lf-propose")!.click(); });
    await settle();
    expect(q("lf-result")!.textContent).toContain("only the tenant's own unpaid $200.00 counts as overdue.");
  });

  it("a late-fee refusal reads as a plain sentence — API paths and column names are dropped", async () => {
    routes["POST /api/rent-charges/ch1/commercial-late-fee"] = { status: 409, body: { error: "LATE_FEE_USE_STATUTORY_RESIDENTIAL", message:
      "Contractual late fees are for commercial leases, and this lease carries no commercial terms. A residential lease's late fee is bounded by state statute — use the statutory proposal endpoint (/api/rent-charges/:id/late-fee-proposal), which applies the legal cap, rather than a free-form contractual fee." } };
    await render(React.createElement(CommercialPanel));
    await pickLease();
    const select = [...container.querySelectorAll("select")].at(-1)!;
    setValue(select as HTMLSelectElement, "ch1");
    await act(async () => { q("lf-propose")!.click(); });
    await settle();
    const shown = q("lf-refusal")!.textContent!;
    expect(shown).toContain("Contractual late fees are for commercial leases");
    expect(shown).not.toMatch(/\/api\//);
    expect(q("lf-result")).toBeNull();
  });
});

describe("plainSentence — over the engines' real refusals", () => {
  it("leaves clean sentences alone and strips only developer residue, for every refusal the two engines can produce", async () => {
    const { plainSentence } = await import("../../client/src/components/rentals/commercial-form-kit");
    const { computeCommercialLateFee } = await import("../../shared/rental/commercialLateFee");
    const { computePercentageRent } = await import("../../shared/rental/percentageRent");
    const none = { lateFeeType: null, lateFeeFlatCents: null, lateFeePctBps: null, lateFeeGraceDays: null, lateFeeMaxCents: null, lateFeePerDayCents: null };
    const refusals: string[] = [];
    for (const t of ["flat", "pct_of_overdue", "per_diem"] as const) {
      refusals.push(computeCommercialLateFee({ lease: { ...none, lateFeeType: t }, overdueBalanceCents: 1000, daysLate: 30 }).refusedReason!);
    }
    refusals.push(computePercentageRent({ lease: { pctRentBps: 600, pctRentBreakpointType: "natural", pctRentArtificialBreakpointCents: null, periodBaseRentCents: 1 }, grossSalesCents: null }).refusedReason!);
    refusals.push(computePercentageRent({ lease: { pctRentBps: 600, pctRentBreakpointType: "artificial", pctRentArtificialBreakpointCents: null, periodBaseRentCents: 1 }, grossSalesCents: 5 }).refusedReason!);
    refusals.push(computePercentageRent({ lease: { pctRentBps: 600, pctRentBreakpointType: "natural", pctRentArtificialBreakpointCents: null, periodBaseRentCents: null }, grossSalesCents: 5 }).refusedReason!);
    expect(refusals.length).toBe(6);
    for (const r of refusals) {
      expect(r, "engine produced no refusal").toBeTruthy();
      const shown = plainSentence(`400: ${r}`);
      expect(shown).not.toMatch(/^\d{3}:/);
      expect(shown).not.toMatch(/\([a-z]+[A-Z]\w*\)/); // no "(lateFeeFlatCents)"
      expect(shown.length).toBeGreaterThan(20);
    }
  });
});

describe("the tab is commercial-only", () => {
  it.each([["commercial", true], ["buy_and_hold", false]])("%s → tab present: %s", async (bt, present) => {
    h.businessType = bt as string;
    const { default: LeasesPage } = await import("../../client/src/pages/leases");
    await render(React.createElement(LeasesPage));
    expect(q("tab-commercial") !== null).toBe(present);
    expect(q("tab-leases")).not.toBeNull();
  });
});
