// @vitest-environment jsdom
/**
 * The Properties page, rendered: the add form, the detail dialog's facts card,
 * Pursue / Pass, the research notes and the edit form (hunt 2026-12-21, land
 * findings 3 and 4). `fetch` serves one property and records every write; a
 * method the server has no route for answers 404, as Express does.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";

const h = vi.hoisted(() => ({ toast: vi.fn(), search: "", businessType: "land_flipper", addedMeanwhile: "", slow: undefined as Promise<void> | undefined, going: { deals: 1, closed: 1, documentsOut: 0 } }));
vi.mock("wouter", async (original) => ({ ...(await original<object>()), useSearch: () => h.search }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
vi.mock("@/hooks/use-persona", () => ({ useTerm: (k: string) => k, usePersona: () => "land_investor" }));
vi.mock("@/hooks/use-organization", () => ({ useOrganization: () => ({ data: { id: 1, onboardingData: { businessType: h.businessType } } }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock("@/components/property-map-lazy", () => ({ PropertyMap: () => null, SinglePropertyMap: () => null, StaticPropertyMap: () => null }));
vi.mock("@/components/land-credit-badge", () => ({ LandCreditBadge: () => null }));
vi.mock("@/components/pax-context-button", () => ({ PaxContextButton: () => null }));
vi.mock("@/components/property-analysis-chat", () => ({ PropertyAnalysisChat: () => null }));
vi.mock("@/components/deal-calculator", () => ({ DealCalculator: () => null }));
vi.mock("@/components/custom-fields", () => ({ CustomFieldValuesEditor: () => null }));
vi.mock("@/components/saved-views-selector", () => ({ SavedViewsSelector: () => null }));
vi.mock("@/components/tax/PropertyTaxHistoryPanel", () => ({ PropertyTaxHistoryPanel: () => null }));

import PropertiesPage from "../../client/src/pages/properties";
import { queryClient } from "../../client/src/lib/queryClient";

type Row = Record<string, any>;
const PARCEL: Row = {
  id: 7, organizationId: 1, apn: "104-32-016B", county: "Navajo", state: "AZ", sizeAcres: "10", status: "prospect",
  address: "1 Test Rd", city: "Snowflake", zip: null, zoning: "RU-5", latitude: "34.25", longitude: "-110.02",
  assessedValue: "4000", marketValue: "1", purchasePrice: "900", purchaseDate: null, listPrice: null, soldPrice: null, soldDate: null,
  description: "Desert lot", parcelBoundary: { type: "Polygon", coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] }, parcelCentroid: null,
  parcelData: null, enrichmentData: null, dueDiligenceData: { distress: { taxDelinquent: false }, researchNotes: "old note" },
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
let row: Row;
let writes: Array<{ method: string; url: string; body: Row }>;
let reads: string[];
let root: Root;
let box: HTMLDivElement;

beforeEach(() => {
  row = structuredClone(PARCEL);
  writes = [];
  reads = [];
  h.toast.mockReset();
  h.search = "";
  h.addedMeanwhile = "";
  h.slow = undefined;
  h.businessType = "land_flipper";
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      if (/csrf|telemetry|track/.test(url)) return json({});
      if (url === "/api/properties/import/preview") return json({ totalRows: 2, headers: ["apn"], preview: [{ apn: "1" }] });
      if (url === "/api/properties/import") {
        return json({ totalRows: 2, successCount: 1, errorCount: 0, duplicatesSkipped: 1, errors: [], skipReasons: [{ reason: "This parcel (APN, state and county) is already one of your properties", count: 1, rows: [3] }] });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      writes.push({ method, url, body: { ...body } });
      if (method === "PUT" && url === "/api/properties/7") {
        row = { ...row, ...body, dueDiligenceData: { ...row.dueDiligenceData, ...body.dueDiligenceData } };
        return json(row);
      }
      if (method === "PUT" && url === "/api/properties/7/research-notes") {
        if (h.addedMeanwhile) body.text += h.addedMeanwhile;
        h.addedMeanwhile = "";
        await h.slow;
        row = { ...row, dueDiligenceData: { ...row.dueDiligenceData, researchNotes: body.text } };
        return json(row);
      }
      if (url === "/api/properties/delete-preview") return json(h.going);
      if (url === "/api/properties/bulk-delete") {
        h.going = { deals: 2, closed: 0, documentsOut: 0 };
        return body.shown.deals === 2 ? json({ deletedCount: 1 }) : json({ error: "CONFLICT", message: "Changed", details: { code: "DEALS_GOING_CHANGED", now: h.going } }, 409);
      }
      if (method === "POST" && url === "/api/properties") return json({ ...PARCEL, id: 8, ...body }, 201);
      return json({ error: "NOT_FOUND", message: "Cannot " + method }, 404);
    }
    reads.push(url);
    if (url === "/api/properties/7") return json(row);
    if (/\/api\/properties\/7\/comps/.test(url)) return json({ comps: [], marketAnalysis: null });
    if (url.startsWith("/api/properties?")) return json({ data: [row], total: 1, page: 1, pageSize: 25, totalPages: 1 });
    return json({});
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  window.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  queryClient.clear();
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
const settle = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const at = <T extends HTMLElement = HTMLElement>(testid: string) => document.querySelector<T>(`[data-testid="${testid}"]`);
const click = async (testid: string) => { await act(async () => at(testid)!.click()); await settle(); };
const type = async (testid: string, value: string) => {
  const el = at<HTMLInputElement | HTMLTextAreaElement>(testid)!;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const mount = async () => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><TooltipProvider><PropertiesPage /></TooltipProvider></QueryClientProvider>));
  await settle(300);
};
const openDetail = async () => { await mount(); await click("button-view-details-7"); await settle(100); };
/** Each comps read is a query the customer pays for; saving must not repeat it. */
const compsReads = () => reads.filter((u) => u.includes("/comps")).length;
const puts = () => writes.filter((w) => w.url.startsWith("/api/properties/7")).map((w) => [w.method, w.body] as const);

describe("Facts on file (was: Quick Verdict)", () => {
  it("counts the facts and gives no verdict, with a $1 market value and a boundary on file", async () => {
    await openDetail();
    expect(at("facts-on-file-count")!.textContent).toBe("Facts on file: 3 of 4");
    expect(at("facts-on-file-card")!.textContent).not.toMatch(/Strong Buy|Investigate|Insufficient Data|Score/);
    expect(at("facts-on-file-list")!.textContent).toMatch(/Annual tax/);
  });
});

// 2027-01-01: the two delete windows named no deals, though every deal on the property goes too.
describe("deleting properties", () => {
  const dialog = () => document.querySelector('[role="alertdialog"]');
  const confirm = async (name: string) => { await act(async () => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === name)!.click()); await settle(); };

  it("the selected ones: names the deals, and when they changed it shows the new count and sends that", async () => {
    h.going = { deals: 1, closed: 1, documentsOut: 0 };
    await mount();
    await click("checkbox-property-7");
    await click("button-bulk-delete-properties");
    expect(dialog()?.textContent).toContain("Delete 1 property?");
    expect(dialog()?.textContent).toContain("This also deletes its 1 entity.deal, which is closed.");
    await confirm("Delete 1 Property");
    expect(dialog()?.textContent).toContain("This also deletes its 2 entity.deal.plural.");
    expect(h.toast).not.toHaveBeenCalled();
    await confirm("Delete 1 Property");
    expect(writes.filter((w) => w.url.endsWith("/bulk-delete")).map((w) => w.body)).toEqual([
      { ids: [7], shown: { deals: 1, closed: 1, documentsOut: 0 } },
      { ids: [7], shown: { deals: 2, closed: 0, documentsOut: 0 } },
    ]);
    expect(dialog()).toBeNull();
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Properties deleted" }));
  });

  it("one of them: names the deals before it is sent", async () => {
    h.going = { deals: 1, closed: 0, documentsOut: 0 };
    await mount();
    await click("button-delete-property-7");
    expect(dialog()?.textContent).toContain("This also deletes its 1 entity.deal.");
    await confirm("Delete Property");
    // 2027-01-02: the address also carries how many rehab projects leave the list with it.
    expect(writes.filter((w) => w.method === "DELETE").map((w) => w.url)).toEqual(["/api/properties/7?deals=1&closed=0&documentsOut=0&rehabs=0"]);
  });
});

// 2026-12-31: the importer leaves out parcels already held, and the dialog that
// had no word for a skipped row would have shown 2 rows, 1 imported, 0 errors.
it("an import says which rows it left out, and why", async () => {
  await mount();
  await click("button-import-properties");
  const file = at<HTMLInputElement>("input-import-property-file")!;
  Object.defineProperty(file, "files", { value: [new File(["apn"], "p.csv", { type: "text/csv" })] });
  await act(async () => { file.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  await click("button-confirm-import-properties");
  expect(document.body.textContent).toContain("already one of your properties");
  expect(at("button-close-import-properties")).not.toBeNull();
});

describe("Pursue and Pass", () => {
  it("Pursue saves through PUT and keeps the rest of the due-diligence data", async () => {
    await openDetail();
    const comps = compsReads();
    expect(comps).toBeGreaterThan(0);
    await click("verdict-pursue-button");
    expect(puts()).toEqual([["PUT", { status: "due_diligence", dueDiligenceData: { verdictDecision: "pursue", verdictDecisionAt: expect.any(String) } }]]);
    expect(row.dueDiligenceData).toMatchObject({ researchNotes: "old note", distress: { taxDelinquent: false } });
    expect(at("verdict-decision-badge")!.textContent).toBe("Pursuing");
    expect(compsReads()).toBe(comps);
  });

  it("Pass is a real status, and can be reversed", async () => {
    await openDetail();
    await click("verdict-pass-button");
    expect(row.status).toBe("prospect");
    expect(at("verdict-decision-badge")!.textContent).toBe("Passed");
    await click("verdict-pursue-button");
    expect(row.status).toBe("due_diligence");
  });

  it("a property already owned has no Pass button to un-own it", async () => {
    row.status = "owned";
    await openDetail();
    expect(at("verdict-pass-button")).toBeNull();
    expect(at("verdict-pursue-button")).toBeNull();
  });
});

// Rewritten 2026-12-28: the box saves through its own route, and says which text it
// started from, so a note added meanwhile is kept (researchNotesKeepBoth.realdb.test.ts).
describe("Research notes", () => {
  it("save the box and the text it started from, and nothing else", async () => {
    await openDetail();
    expect(at<HTMLTextAreaElement>("textarea-research-notes")!.value).toBe("old note");
    const comps = compsReads();
    await type("textarea-research-notes", "Road washed out");
    await settle(1700);
    expect(comps).toBeGreaterThan(0);
    expect(compsReads()).toBe(comps);
    expect(puts()).toEqual([["PUT", { text: "Road washed out", basedOn: "old note" }]]);
    expect(row.dueDiligenceData.distress).toEqual({ taxDelinquent: false });
  }, 15_000);

  it("a note added while typing appears in the box, and the next save starts from it", async () => {
    await openDetail();
    h.addedMeanwhile = "\n\nGate code 4411";
    await type("textarea-research-notes", "Road washed out");
    await settle(1700);
    const box = () => at<HTMLTextAreaElement>("textarea-research-notes")!.value;
    expect(box()).toBe("Road washed out\n\nGate code 4411");
    expect(h.toast.mock.calls.map(([t]) => t.title)).toEqual(["Someone added to these notes while you were typing"]);
    await type("textarea-research-notes", `${box()}\nCall first`);
    await settle(1700);
    expect(puts().map(([, b]) => b.basedOn)).toEqual(["old note", "Road washed out\n\nGate code 4411"]);
  }, 15_000);

  it("typing on during a save keeps what is typed, and the second save waits for the first", async () => {
    await openDetail();
    let answer = () => {};
    h.slow = new Promise((r) => { answer = r; });
    await type("textarea-research-notes", "Road");
    await settle(1700);
    await type("textarea-research-notes", "Road washed out");
    await settle(1700);
    expect(puts()).toHaveLength(1);
    answer();
    await settle(200);
    expect(puts().map(([, b]) => b)).toEqual([{ text: "Road", basedOn: "old note" }, { text: "Road washed out", basedOn: "Road" }]);
    expect(at<HTMLTextAreaElement>("textarea-research-notes")!.value).toBe("Road washed out");
  }, 15_000);

  it("what is typed while a save is out is not replaced by the answer", async () => {
    await openDetail();
    let answer = () => {};
    h.slow = new Promise((r) => { answer = r; });
    await type("textarea-research-notes", "Road");
    await settle(1700);
    await type("textarea-research-notes", "Road washed out");
    answer();
    await settle(200);
    expect(at<HTMLTextAreaElement>("textarea-research-notes")!.value).toBe("Road washed out");
  }, 15_000);

  it("text typed just before the dialog closes is still saved", async () => {
    await openDetail();
    await type("textarea-research-notes", "Call the county");
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle(400);
    expect(at("textarea-research-notes")).toBeNull();
    expect(row.dueDiligenceData.researchNotes).toBe("Call the county");
  });
});

describe("Edit property", () => {
  it("sends only what changed; an emptied field is null; nothing else is touched", async () => {
    await openDetail();
    const comps = compsReads();
    await click("button-edit-property");
    expect(at<HTMLInputElement>("input-edit-apn")!.value).toBe("104-32-016B");
    await type("input-edit-sizeAcres", "12.5");
    await type("input-edit-zoning", "");
    await click("button-save-property");
    expect(puts()).toEqual([["PUT", { sizeAcres: "12.5", zoning: null }]]);
    expect(at("form-edit-property")).toBeNull();
    expect(comps).toBeGreaterThan(0);
    expect(compsReads()).toBe(comps);
  });

  it("a sold parcel takes list price, sold price and dates, on the day picked", async () => {
    row = { ...row, status: "sold", purchaseDate: "2026-03-01T12:00:00.000Z" };
    await openDetail();
    await click("button-edit-property");
    expect(at<HTMLInputElement>("input-edit-purchaseDate")!.value).toBe("2026-03-01");
    await type("input-edit-listPrice", "9000");
    await type("input-edit-soldPrice", "8500");
    await type("input-edit-soldDate", "2026-01-05");
    await click("button-save-property");
    expect(at("form-edit-property")!.textContent).toMatch(/sold date can't be before the purchase date/);
    expect(puts()).toEqual([]);
    await type("input-edit-soldDate", "2026-12-20");
    await click("button-save-property");
    expect(puts()).toEqual([["PUT", { listPrice: "9000", soldPrice: "8500", soldDate: "2026-12-20T12:00:00.000Z" }]]);
  });

  it("a prospect is not asked for sale details", async () => {
    await openDetail();
    await click("button-edit-property");
    for (const f of ["purchaseDate", "listPrice", "soldPrice", "soldDate"]) expect(at(`input-edit-${f}`), f).toBeNull();
  });
});

describe("Add property", () => {
  const fill = async (apn: string) => {
    await type("input-apn", apn);
    await type("input-acres", "10");
    await type("input-county", "Navajo");
    await type("input-state", "AZ");
    await click("button-submit-property");
  };
  it.each(["104-32-016B", "R0123456", "123.45-6-7", "12/34/56", "N/A"])("accepts APN %s, saved as a prospect", async (apn) => {
    h.search = "action=new";
    await mount();
    await fill(apn);
    const post = writes.find((w) => w.method === "POST" && w.url === "/api/properties");
    expect(post?.body).toMatchObject({ apn, status: "prospect" });
  });

  it("text with no digit is refused with a sentence", async () => {
    h.search = "action=new";
    await mount();
    await fill("unknown");
    expect(writes.filter((w) => w.method === "POST")).toEqual([]);
    expect(document.body.textContent).toMatch(/Enter the APN as the county writes it/);
  });

  it("a refused field in the closed land panel opens the panel", async () => {
    h.search = "action=new";
    h.businessType = "wholesaler";
    await mount();
    expect(at("input-acres")).toBeNull();
    await type("input-county", "Navajo");
    await type("input-state", "AZ");
    await click("button-submit-property");
    expect(at("input-acres")).not.toBeNull();
  });
});
