// @vitest-environment jsdom
/**
 * Hunt 2026-12-21 (rental), on the REAL /leases page and T-12 tab.
 *
 *   2. A lease that started before RangeMeridian was tracking it says which months are
 *      and are not posted.
 *   5. A property with stays shows their payouts as their own income line.
 *   6. The year built is asked for and saved to the property, and a lead-paint
 *      refusal can be cleared from the page, when activating and when renewing.
 *
 * The answers have the shape rentStartsWhenYouDo.realdb.test.ts pins on the
 * real routes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";

const h = vi.hoisted(() => ({ businessType: "buy_and_hold", toasts: [] as Array<{ title: string; description?: string }> }));
vi.mock("wouter", () => ({
  useSearch: () => "",
  Link: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: any) => React.createElement("main", null, children) }));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: { title: string }) => h.toasts.push(t) }), toast: () => undefined }));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useOrganization: () => ({ data: { onboardingData: { businessType: h.businessType } } }),
}));
// A plain picker: the real one needs a pointer. It hands over the property, as the real one does.
vi.mock("../../client/src/components/property-combobox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../client/src/components/property-combobox")>()),
  PropertyCombobox: ({ onChange }: any) =>
    React.createElement("button", { "data-testid": "pick-property", onClick: () => onChange(42, property) }, "pick"),
}));
for (const [file, name] of [["units-panel", "UnitsPanel"], ["expenses-panel", "ExpensesPanel"], ["bookings-panel", "BookingsPanel"], ["commercial-panel", "CommercialPanel"]]) {
  vi.doMock(`../../client/src/components/rentals/${file}`, () => ({ [name]: () => null }));
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REFUSAL = {
  status: 400,
  body: {
    error: "BAD_REQUEST", statusCode: 400,
    message: "Lead-based-paint disclosure required: this is pre-1978 housing.",
    details: { code: "LEAD_PAINT_DISCLOSURE_REQUIRED" },
  },
};
const EARLIER = "RangeMeridian posts rent on this lease from December 2026, and does not post the 2 months before that (October 2026 to November 2026).";
const LEASE = {
  id: "lease-1", propertyId: 42, unitLabel: "3B", status: "draft", startDate: "2026-10-01", endDate: "2027-09-30",
  monthlyRentCents: 140_000, currentRentCents: 140_000, isSection8: false, state: "TX", versionNumber: 1,
};
let property: Record<string, unknown>;
let lease: typeof LEASE;
let calls: Array<{ method: string; url: string; body: any }> = [];
let answers: Record<string, { status: number; body: unknown }>;
let t12: unknown;

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, url, body });
    let answer: { status: number; body: unknown } = { status: 200, body: {} };
    if (method === "PUT" && url === "/api/properties/42") {
      answer = answers.property ?? { status: 200, body: {} };
      if (answer.status === 200) property = { ...property, ...body };
    } else if (url === "/api/parcels/42/rent-roll/import") answer = answers.import;
    else if (url === "/api/parcels/42/rent-roll/preview") answer = answers.preview ?? { status: 200, body: { rowsLeftOut: [] } };
    else if (method === "POST" && url === "/api/leases") answer = answers.create ?? { status: 201, body: { lease } };
    else if (url.endsWith("/activate") || url.endsWith("/renew")) {
      // The gate: pre-1978 and not confirmed.
      answer = Number(property.yearBuilt) < 1978 && !body.leadPaintDisclosureConfirmed && property.yearBuilt !== null
        ? REFUSAL : answers[url.endsWith("/renew") ? "renew" : "activate"];
    } else if (url === "/api/leases") answer = { status: 200, body: { leases: [lease] } };
    else if (url === "/api/properties/42") answer = { status: 200, body: property };
    else if (url === "/api/properties/42/t12") answer = { status: 200, body: t12 };
    else if (url.startsWith("/api/properties?")) answer = { status: 200, body: { data: [property], total: 1 } };
    else if (url.endsWith("/units")) answer = { status: 200, body: { units: [] } };
    else if (url === "/api/tenants") answer = { status: 200, body: { tenants: [] } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "Content-Type": "application/json" } });
  }));
}

let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: HTMLElement | null | undefined) {
  expect(el, "element to click").toBeTruthy();
  await act(async () => { el!.click(); });
  await flush();
}
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(document.querySelector(`label[for="${id}"]`), `label for ${id}`).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const writes = () => calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.url, c.body]);
async function mount(element: React.ReactElement) {
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, element)); });
  await flush();
}
async function mountLeases() {
  const { default: LeasesPage } = await import("../../client/src/pages/leases");
  await mount(React.createElement(LeasesPage));
}
async function openNewLease() {
  await mountLeases();
  await click(button("New lease"));
  await click(byId("pick-property"));
  await type("lease-start-date", "2026-10-01");
  await type("lease-rent", "1400");
}

const DEFAULTS = queryClient.getDefaultOptions().queries;
beforeAll(() => queryClient.setDefaultOptions({ queries: { ...DEFAULTS, retry: false } }));
afterAll(() => queryClient.setDefaultOptions({ queries: DEFAULTS }));
beforeEach(() => {
  h.businessType = "buy_and_hold";
  h.toasts.length = 0;
  property = { id: 42, address: "1 Example Ln", county: "Test", state: "TX", apn: "A-1", status: "owned", yearBuilt: null, requiresLeadPaintDisclosure: null };
  lease = { ...LEASE };
  calls = [];
  answers = { activate: { status: 200, body: { lease: { ...LEASE, status: "active" }, earlierStartNotice: null, leadPaintUnchecked: false } } };
  queryClient.clear();
  installFetch();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
}, 60_000);
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

describe("New lease: the year built and the earlier months", () => {
  it("saves the year to the property first, then creates the lease, and passes on what will not be posted", async () => {
    answers.create = { status: 201, body: { lease, earlierStartNotice: EARLIER, leadPaintUnchecked: false } };
    await openNewLease();
    await type("lease-year-built", "1964");
    expect(document.getElementById("lease-year-built-help")!.textContent).toContain("you will confirm the lead-paint disclosure");
    await click(button("Create lease"));
    expect(writes().map(([m, u]) => `${m} ${u}`)).toEqual(["PUT /api/properties/42", "POST /api/leases"]);
    expect(writes()[0][2]).toEqual({ yearBuilt: 1964 });
    expect(h.toasts.at(-1)).toMatchObject({ title: "Lease created", description: EARLIER });
  });

  // 2026-12-31: the form kept the last lease's property, dates and rent.
  it("starts the next lease blank, and keeps what was typed when the lease wasn't made", async () => {
    const typed = () => [...document.querySelectorAll<HTMLInputElement>('input[id^="lease-"]:not([type="checkbox"])')].map((i) => i.value).filter(Boolean);
    answers.create = { status: 500, body: {} };
    await openNewLease();
    await type("lease-year-built", "1985");
    await click(button("Create lease"));
    expect(typed()).toEqual(expect.arrayContaining(["2026-10-01", "1400"]));
    answers.create = { status: 201, body: { lease } };
    await click(button("Create lease"));
    await click(button("New lease"));
    expect(typed()).toEqual([]);
    expect(button("Create lease")!.disabled).toBe(true);
  });

  it("not knowing the year does not block, and says the rule could not be checked", async () => {
    answers.create = { status: 201, body: { lease, earlierStartNotice: null, leadPaintUnchecked: true } };
    await openNewLease();
    expect(document.getElementById("lease-year-built-help")!.textContent).toContain("Leave blank if you don't know");
    await click(button("Create lease"));
    expect(writes().map(([m, u]) => `${m} ${u}`)).toEqual(["POST /api/leases"]);
    expect(h.toasts.at(-1)!.description).toContain("could not be checked");
  });

  it("shows a year the property already has, does not save it again, and holds back a year that is not one", async () => {
    property.yearBuilt = 1990;
    await openNewLease();
    expect((document.getElementById("lease-year-built") as HTMLInputElement).value).toBe("1990");
    await type("lease-year-built", "19x0");
    expect(button("Create lease")!.disabled).toBe(true);
    await type("lease-year-built", "1990");
    await click(button("Create lease"));
    expect(writes().map(([m]) => m)).toEqual(["POST"]);
  });

  it("a year that could not be saved is an error, and no lease is made without it", async () => {
    answers.property = { status: 500, body: {} };
    await openNewLease();
    await type("lease-year-built", "1964");
    await click(button("Create lease"));
    expect(writes().map(([m]) => m)).toEqual(["PUT"]);
    expect(h.toasts.at(-1)!.title).toBe("Lease not created");
  });

  it("a commercial book is not asked about a rule for homes", async () => {
    h.businessType = "commercial";
    answers.create = { status: 201, body: { lease, leadPaintUnchecked: true } };
    await openNewLease();
    expect(document.getElementById("lease-year-built")).toBeNull();
    expect(byId("missing-year-built-42")).toBeNull();
    await click(button("Create lease"));
    expect(h.toasts.at(-1)!.description).toBeUndefined();
  });
});

describe("activating and renewing a home built before 1978", () => {
  it("a refused activation opens the confirmation, and ticking it activates the lease", async () => {
    property.yearBuilt = 1950;
    await mountLeases();
    await click(byId("activate-lease-lease-1"));
    expect(byId("activate-lead-paint-notice")!.textContent).toContain("this is pre-1978 housing");
    const go = byId("button-activate-lead-paint") as HTMLButtonElement;
    expect(go.disabled, "nothing is confirmed for the operator").toBe(true);
    await click(document.getElementById("activate-lead-paint"));
    await click(go);
    expect(writes().map(([, , b]) => b)).toEqual([{}, { leadPaintDisclosureConfirmed: true }]);
    expect(byId("activate-lead-paint-notice")).toBeNull();
    expect(h.toasts.map((t) => t.title)).toEqual(["Lease activated"]);
  });

  it("activating tells the operator what is and is not posted", async () => {
    answers.activate = { status: 200, body: { lease, earlierStartNotice: EARLIER, leadPaintUnchecked: true } };
    await mountLeases();
    await click(byId("activate-lease-lease-1"));
    expect(h.toasts.at(-1)!.description).toContain(EARLIER);
    expect(h.toasts.at(-1)!.description).toContain("could not be checked");
  });

  it("a draft on a property with no year built says so, and takes the year in place", async () => {
    await mountLeases();
    expect(byId("missing-year-built-42")!.textContent).toContain("could not be checked");
    await click(byId("add-year-built-42"));
    await type("year-built-42", "1950");
    await click(byId("save-year-built-42"));
    expect(writes()).toEqual([["PUT", "/api/properties/42", { yearBuilt: 1950 }]]);
    expect(byId("missing-year-built-42")).toBeNull();
  });

  it("a refused renewal shows the same confirmation in its dialog and sends it", async () => {
    property.yearBuilt = 1950;
    lease = { ...LEASE, status: "active" };
    answers.renew = { status: 201, body: {
      lease: { startDate: "2027-10-01", endDate: "2028-09-30", monthlyRentCents: 140_000 }, currentLeaseEndDate: "2027-09-30",
      heldCreditCents: 0, voucherSplitCleared: false, rentStepsNotCarried: 0, unpostedChangeoverMonth: null, earlierStartNotice: EARLIER,
    } };
    await mountLeases();
    await click(byId("renew-lease-lease-1"));
    await type("renew-lease-end", "2028-09-30");
    await click(byId("button-renew-lease-submit"));
    expect(byId("renew-lead-paint-notice")!.textContent).toContain("this is pre-1978 housing");
    expect((byId("button-renew-lease-submit") as HTMLButtonElement).disabled).toBe(true);
    await click(document.getElementById("renew-lead-paint"));
    await click(byId("button-renew-lease-submit"));
    expect(writes().map(([, , b]) => b.leadPaintDisclosureConfirmed)).toEqual([undefined, true]);
    expect(byId("renew-lease-result")!.textContent).toContain(EARLIER);
  });
});

describe("a running lease that never met the gate (a rent-roll import)", () => {
  const active = (attached: string | null) => { lease = { ...LEASE, status: "active", leadPaintDisclosureAttachedAt: attached } as typeof LEASE; };

  it("is marked on its row until the same confirmation is ticked and saved", async () => {
    property.yearBuilt = 1964;
    active(null);
    await mountLeases();
    expect(byId("lead-paint-not-confirmed-lease-1")?.textContent).toContain("none is confirmed yet");
    await click(byId("button-lead-paint-confirm-lease-1"));
    const save = () => byId("button-running-lead-paint") as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    expect(byId("running-lead-paint-notice")!.textContent).toContain("Protect Your Family From Lead in Your Home");
    await click(document.getElementById("running-lead-paint"));
    active("2026-12-28T12:00:00Z");
    await click(save());
    expect(writes()).toEqual([["PATCH", "/api/leases/lease-1", { leadPaintDisclosureConfirmed: true }]]);
    expect(byId("lead-paint-not-confirmed-lease-1")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("is not marked on a newer home, an ended lease, or a commercial book", async () => {
    active(null);
    property.yearBuilt = 1990;
    await mountLeases();
    expect(byId("lead-paint-not-confirmed-lease-1")).toBeNull();
    for (const [status, businessType] of [["ended", "buy_and_hold"], ["active", "commercial"]]) {
      await act(async () => { root.unmount(); });
      root = createRoot(container);
      queryClient.clear();
      property.yearBuilt = 1964;
      lease = { ...lease, status };
      h.businessType = businessType;
      await mountLeases();
      expect(byId("lead-paint-not-confirmed-lease-1"), `${status} ${businessType}`).toBeNull();
    }
  });
});

describe("the rent-roll import's result", () => {
  const leases = [{ leaseId: "a", unit: "1A" }, { leaseId: "b", unit: "2B" }];
  async function importRoll(leadPaint: unknown, businessType = "buy_and_hold", monthPaid = false) {
    const { UnitsPanel } = await vi.importActual<typeof import("../../client/src/components/rentals/units-panel")>("../../client/src/components/rentals/units-panel");
    answers.import = { status: 201, body: { createdUnits: 2, existingUnits: 0, createdLeases: 2, createdTenants: 2, createdCharges: monthPaid ? 0 : 2, monthAlreadyPaidLeases: monthPaid ? 2 : 0, leadPaint } };
    await mount(React.createElement(UnitsPanel, { initialPropertyId: 42, businessType }));
    await click(byId("button-import-rent-roll"));
    const rows = document.getElementById("import-rows") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(rows, "1A, Ann, Ito, 1400\n2B, Lee, Fox, 1350");
      rows.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 2026-12-30: the month's rent is asked about first, and nothing is sent until it is answered.
    expect(byId("button-import-rent-roll-submit")).toHaveProperty("disabled", true);
    await click(byId(monthPaid ? "radio-import-month-paid" : "radio-import-month-owed"));
    await click(byId("button-import-rent-roll-submit"));
    return byId("import-result")!;
  }

  it("names the leases that still need the disclosure, and refreshes the Leases tab", async () => {
    const refresh = vi.spyOn(queryClient, "invalidateQueries");
    const result = await importRoll({ status: "needed", leases });
    expect(result.textContent).toContain("2 leases, 2 tenants");
    expect(byId("import-lead-paint")!.textContent).toContain("Imported leases: 1A, 2B.");
    expect(refresh.mock.calls.map(([f]) => f?.queryKey?.[0])).toContain("/api/leases");
    refresh.mockRestore();
  });

  it("sends the property's own state and the answer about this month's rent, and shows each row as it was read", async () => {
    property = { ...property, state: "OH" };
    const result = await importRoll(null, "buy_and_hold", true);
    expect(calls.find((c) => c.url === "/api/parcels/42/rent-roll/import")!.body).toMatchObject({ state: "OH", currentMonthRent: "already_paid" });
    expect(byId("import-rows-read")!.textContent).toBe("1A: Ann Ito, $1,400.00 a month2B: Lee Fox, $1,350.00 a month");
    expect(result.textContent).toContain("charged on 0 of the new leases and recorded as already paid on 2.");
  });

  it("warns before it is sent that a lease already over is never charged, and says so in the result", async () => {
    const { UnitsPanel } = await vi.importActual<typeof import("../../client/src/components/rentals/units-panel")>("../../client/src/components/rentals/units-panel");
    answers.import = { status: 201, body: { createdUnits: 3, createdLeases: 2, createdTenants: 2, createdCharges: 0, endedLeases: 1, partialPeriodLeases: 1, futureStartLeases: 0 } };
    await mount(React.createElement(UnitsPanel, { initialPropertyId: 42, businessType: "buy_and_hold" }));
    await click(byId("button-import-rent-roll"));
    const paste = async (text: string) => {
      const rows = document.getElementById("import-rows") as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(rows, text);
        rows.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    // No end date, one ahead, and an empty unit: nothing to warn about.
    await paste("1A, Ann, Ito, 1400, , 2024-09-01, MTM, , \n2B, Lee, Fox, 1350, , , 2099-08-31, , \n3C, , , 900, , , 2025-08-31, , ");
    expect(byId("import-leases-over")).toBeNull();
    await paste("1A, Ann, Ito, 1400, , 2024-09-01, 2025-08-31, , \n2B, Lee, Fox, 1350, , , 2099-08-31, , ");
    expect(byId("import-leases-over")!.textContent).toContain("1 lease has already ended.");
    expect(byId("import-leases-over")!.textContent).toContain("If the tenant stayed on, write MTM");
    expect(byId("import-rows-read")!.textContent).toBe("1A: Ann Ito, $1,400.00 a month, from 2024-09-01, to 2025-08-31 (already ended, no rent)2B: Lee Fox, $1,350.00 a month, to 2099-08-31");
    await click(byId("radio-import-month-owed"));
    await click(byId("button-import-rent-roll-submit"));
    const lines = [...document.querySelectorAll('[data-testid="import-result-uncharged"]')].map((p) => p.textContent);
    expect(lines).toEqual([
      "1 of the leases: already ended, so the tenant is a past tenant and pays no rent.",
      "1 of the leases: starting or ending partway through this month, so this month was not charged.",
    ]);
  });

  it("names the rows that will be left out before the import, and the ones that were after it", async () => {
    const { UnitsPanel } = await vi.importActual<typeof import("../../client/src/components/rentals/units-panel")>("../../client/src/components/rentals/units-panel");
    const why = "the unit already has a lease, so this row is left alone.";
    const out = (n: number) => ({ status: 200, body: { rowsLeftOut: Array.from({ length: n }, (_, i) => ({ row: i + 2, unit: `${i + 2}B`, reason: "unit_has_lease", message: why })) } });
    answers.preview = out(1);
    answers.import = { status: 201, body: { createdUnits: 0, createdLeases: 1, createdTenants: 1, createdCharges: 0, skippedRows: [], rowsLeftOut: out(12).body.rowsLeftOut } };
    await mount(React.createElement(UnitsPanel, { initialPropertyId: 42, businessType: "buy_and_hold" }));
    await click(byId("button-import-rent-roll"));
    const paste = async (text: string) => {
      const rows = document.getElementById("import-rows") as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(rows, text);
        rows.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const pause = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 500)); }); await flush(); };
    const previews = () => calls.filter((c) => c.url.endsWith("/rent-roll/preview"));
    await paste("1A, Ann, Ito, 14");
    await paste("1A, Ann, Ito, 1400\n2B, Lee, Fox, 1350");
    await pause();
    expect(previews(), "one check, for the rows as they ended up").toHaveLength(1);
    expect(previews()[0].body.units.map((u: { unit: string }) => u.unit)).toEqual(["1A", "2B"]);
    expect(byId("import-preview-left-out")!.textContent).toBe(`These rows won't come in whole:Row 2, 2B: ${why}`);
    expect(calls.some((c) => c.url.endsWith("/rent-roll/import"))).toBe(false);

    await click(byId("radio-import-month-owed"));
    await click(byId("button-import-rent-roll-submit"));
    await pause();
    expect(byId("import-preview-left-out"), "the result says it now").toBeNull();
    const shown = byId("import-result-left-out")!;
    expect([...shown.querySelectorAll("li")].map((l) => l.textContent)).toEqual(Array.from({ length: 10 }, (_, i) => `Row ${i + 2}, ${i + 2}B: ${why}`));
    expect(shown.textContent).toContain("And 2 more rows.");
    expect(previews()).toHaveLength(1);

    answers.preview = { status: 500, body: { message: "boom" } };
    await paste("3C, Kim, Roe, 900");
    await pause();
    expect(byId("import-preview-failed")!.textContent).toContain("Couldn't check which of these rows will be left out.");
  });

  it("asks for the state when the property has none", async () => {
    property = { ...property, state: null };
    const { UnitsPanel } = await vi.importActual<typeof import("../../client/src/components/rentals/units-panel")>("../../client/src/components/rentals/units-panel");
    await mount(React.createElement(UnitsPanel, { initialPropertyId: 42, businessType: "buy_and_hold" }));
    await click(byId("button-import-rent-roll"));
    expect((document.getElementById("import-state") as HTMLInputElement).value).toBe("");
  });

  it("says the rule could not be checked when no year built is recorded, with the field to add it", async () => {
    await importRoll({ status: "unchecked", leases });
    expect(byId("import-lead-paint")).toBeNull();
    expect(byId("missing-year-built-42")!.textContent).toContain("could not be checked");
  });

  it("says nothing when nothing is outstanding, or on a commercial book", async () => {
    expect((await importRoll(null)).textContent).not.toMatch(/lead-paint/i);
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    expect((await importRoll({ status: "needed", leases }, "commercial")).textContent).not.toMatch(/lead-paint/i);
  });
});

describe("the T-12 of a property with stays", () => {
  const month = (m: string, rent: number, stay: number) =>
    ({ month: m, incomeCents: rent + stay, rentIncomeCents: rent, stayIncomeCents: stay, operatingExpenseCents: 0, byCategoryCents: {}, noiCents: rent + stay });
  const response = (stays: object, stay: number) => ({
    propertyId: 42, windowStartMonth: "2026-01", basis: "cash",
    months: Array.from({ length: 12 }, (_, i) => month(`2026-${String(i + 1).padStart(2, "0")}`, i === 1 ? 100_000 : 0, i === 1 ? stay : 0)),
    totals: { incomeCents: 100_000 + stay, rentIncomeCents: 100_000, stayIncomeCents: stay, operatingExpenseCents: 0, byCategoryCents: {}, noiCents: 100_000 + stay },
    stays,
  });
  async function open() {
    const { T12Workspace } = await import("../../client/src/components/rentals/t12-workspace");
    await mount(React.createElement(T12Workspace));
    await click(byId("pick-property"));
  }

  it("shows rent, stay payouts and their total, and names the stays left out", async () => {
    t12 = response({ checkedOut: 3, withoutPayout: 1, notMarkedCheckedOut: 2 }, 80_000);
    await open();
    expect(byId("t12-row-income-rent")!.textContent).toContain("$1,000");
    expect(byId("t12-row-income-stays")!.textContent).toContain("Stays (payouts, by check-out)");
    expect(byId("t12-row-income-stays")!.textContent).toContain("$800");
    expect(byId("t12-row-income")!.textContent).toContain("Total income");
    expect(byId("t12-row-income")!.textContent).toContain("$1,800");
    expect(byId("t12-stays-without-payout")!.textContent).toContain("1 checked-out stay has no payout recorded");
    expect(byId("t12-stays-not-checked-out")!.textContent).toContain("2 stays are past the check-out date");
  });

  it("a property with no stays keeps its one income line", async () => {
    t12 = response({ checkedOut: 0, withoutPayout: 0, notMarkedCheckedOut: 0 }, 0);
    await open();
    expect(byId("t12-row-income")!.textContent).toContain("Income (rent received)");
    expect(byId("t12-row-income-stays")).toBeNull();
    expect(byId("t12-stays-without-payout")).toBeNull();
  });
});
