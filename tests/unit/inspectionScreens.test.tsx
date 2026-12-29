// @vitest-environment jsdom
/**
 * Recording an inspection from a lease's row, and the inspection's own page.
 * The page and the routes existed; no screen could make an inspection or open
 * one. The fetch stand-in answers in the shape that
 * inspectionRecords.realdb.test.ts pins on the real routes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";

const nav = vi.hoisted(() => ({ to: [] as string[] }));
vi.mock("wouter", () => ({
  useSearch: () => "",
  useLocation: () => ["/leases", (to: string) => { nav.to.push(to); }],
  useRoute: () => [true, { id: "insp-1" }],
  Link: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: any) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Answer = { status?: number; body: unknown };
let calls: Array<{ method: string; url: string; body: any }> = [];
let answers: Record<string, Answer>;
const INSPECTION = {
  id: "insp-1", propertyId: 42, leaseId: "lease-1", kind: "move_out", inspectionDate: "2026-12-01", conductedBy: "Sam",
  checklist: [{ area: "Kitchen", condition: "good" }, { area: "Bathroom", condition: "damaged", notes: "Cracked tile" }],
  photos: [{ area: "Bathroom", timestamp: null, imageUrl: "https://signed.example.com/a.jpg" }, { area: null, timestamp: null, imageUrl: null }],
  tenantSignedAt: null, landlordSignedAt: null, notes: null, label: "1 Example Ln · unit 3B · Pat Sample", photoStorageAvailable: true,
};
const inspectionIs = (over: object) => { answers["GET /api/inspections/insp-1"] = { body: { inspection: { ...INSPECTION, ...over } } }; };
const depositIs = (deposit: object | null) => { answers["GET /api/leases/lease-1/security-deposit"] = { body: { deposit } }; };

let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: Element | null | undefined) {
  expect(el, "element to click").toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(label));
const labelled = (name: string) =>
  document.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)
  ?? document.getElementById([...document.querySelectorAll("label")].find((l) => l.textContent === name)?.htmlFor ?? "") as HTMLInputElement;
async function type(name: string, value: string) {
  const el = labelled(name);
  expect(el, `field "${name}"`).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
async function mount(el: React.ReactElement) {
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, el)); });
  await flush();
}
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url).map((c) => c.body);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T12:00:00Z") });
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  queryClient.clear();
  calls = [];
  nav.to = [];
  answers = { "GET /api/properties/42/inspections": { body: { inspections: [] } } };
  inspectionIs({});
  depositIs({ heldCents: 150_050, deductions: [], moveOutInspectionId: null });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body });
    const a = answers[`${method} ${url}`] ?? { body: {} };
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a lease's inspections", () => {
  const open = async () => {
    const { LeaseInspections } = await import("../../client/src/components/rentals/lease-inspections");
    await mount(React.createElement(LeaseInspections, { leaseId: "lease-1", propertyId: 42, name: "1 Example Ln" }));
    expect(calls, "nothing is read until it is opened").toEqual([]);
    await click(byId("inspections-lease-1"));
  };

  it("lists this lease's own, each linked to its page", async () => {
    const one = { id: "a", leaseId: "lease-1", kind: "move_in", inspectionDate: "2026-01-01", areas: 3, damaged: 1, photoCount: 1 };
    answers["GET /api/properties/42/inspections"].body = { inspections: [one, { ...one, id: "b", leaseId: "lease-0" }] };
    await open();
    const links = [...document.querySelectorAll('a[href^="/inspections/"]')];
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/inspections/a"]);
    expect(links[0].textContent).toContain("Move-in inspection, Jan 1, 2026");
    expect(links[0].textContent).toContain("3 rooms, 1 damaged, 1 photo");
  });

  it("says it could not be read, rather than that there are none", async () => {
    answers["GET /api/properties/42/inspections"] = { status: 500, body: {} };
    await open();
    expect(byId("no-inspections")).toBeNull();
    expect(document.body.textContent).toContain("this lease's inspections");
  });

  it("records one: only the rooms that were rated, no date or kind assumed, then opens it", async () => {
    answers["POST /api/properties/42/inspections"] = { status: 201, body: { inspection: { id: "new-1" } } };
    await open();
    expect(byId("no-inspections")).not.toBeNull();
    await click(byId("button-add-inspection"));
    const save = () => byId("button-save-inspection") as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    expect(labelled("Date you walked it").value).toBe("");
    await type("Kind", "move_out");
    expect(save().disabled, "no date yet").toBe(true);
    expect(byId("inspection-move-out-note")?.textContent).toContain("deposit deadline");
    await type("Date you walked it", "2026-12-15");
    expect(save().disabled).toBe(false);

    await type("Notes on Kitchen", "Burn on counter");
    expect(save().disabled, "words beside a room nobody rated would be lost").toBe(true);
    expect(document.body.textContent).toContain("Choose a condition for Kitchen");
    await type("Condition of Kitchen", "damaged");
    await type("Condition of Bathroom", "good");
    await type("Room 1", "");
    expect(save().disabled, "a rated room needs a name").toBe(true);
    await type("Room 1", "Kitchen");
    await click(save());
    expect(sent("POST", "/api/properties/42/inspections")).toEqual([{
      kind: "move_out", inspectionDate: "2026-12-15", conductedBy: null, notes: null, leaseId: "lease-1",
      checklist: [{ area: "Kitchen", condition: "damaged", notes: "Burn on counter" }, { area: "Bathroom", condition: "good" }],
    }]);
    expect(nav.to).toEqual(["/inspections/new-1"]);
  });

  it("shows why it was not saved and keeps what was typed", async () => {
    answers["POST /api/properties/42/inspections"] = { status: 422, body: { error: "UNPROCESSABLE", message: "That date hasn't come yet.", statusCode: 422 } };
    await open();
    await click(byId("button-add-inspection"));
    await type("Kind", "annual");
    await type("Date you walked it", "2026-12-15");
    await click(byId("button-save-inspection"));
    expect(byId("inspection-error")?.textContent).toContain("That date hasn't come yet.");
    expect(labelled("Date you walked it").value).toBe("2026-12-15");
    expect(nav.to).toEqual([]);
  });
});

describe("the inspection's own page", () => {
  const page = async () => {
    const { default: Page } = await import("../../client/src/pages/inspection-detail");
    await mount(React.createElement(Page));
  };

  it("names the place, the kind and the rooms in words, and says when a photo can't be opened", async () => {
    await page();
    const text = container.textContent!;
    expect(text).toContain("Move-out inspection");
    expect(text).toContain("Dec 1, 2026");
    expect(byId("inspection-place")?.textContent).toContain("1 Example Ln · unit 3B · Pat Sample");
    expect(text).not.toMatch(/Property #|move_out/);
    expect(text).toContain("Cracked tile");
    expect([...container.querySelectorAll("img")].map((i) => [i.getAttribute("src"), i.getAttribute("alt")])).toEqual([["https://signed.example.com/a.jpg", "Bathroom, photo 1"]]);
    expect(text).toContain("This photo can't be opened right now.");
  });

  it("a signature is the operator's own note about paper, never a claim that someone signed here", async () => {
    await page();
    expect(container.textContent).toContain("Nobody signs here.");
    await click(byId("button-signed-tenant"));
    expect(sent("POST", "/api/inspections/insp-1/sign-tenant")).toHaveLength(1);
    inspectionIs({ tenantSignedAt: "2026-12-10T12:00:00Z" });
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/inspections", "insp-1"] }); });
    await flush();
    expect(byId("signed-tenant")?.textContent).toContain("You marked this signed on paper");
    await click(byId("button-edit-inspection"));
    expect(byId("edit-clears-signed")).not.toBeNull();
  });

  it("corrects an inspection with what is already there filled in", async () => {
    await page();
    await click(byId("button-edit-inspection"));
    expect(byId("edit-clears-signed"), "nothing is marked signed").toBeNull();
    expect([labelled("Kind").value, labelled("Date you walked it").value, labelled("Condition of Bathroom").value]).toEqual(["move_out", "2026-12-01", "damaged"]);
    await type("Date you walked it", "2026-11-28");
    await click(byId("button-save-inspection"));
    expect(sent("PATCH", "/api/inspections/insp-1")).toEqual([{
      kind: "move_out", inspectionDate: "2026-11-28", conductedBy: "Sam", notes: null, checklist: INSPECTION.checklist,
    }]);
    expect(byId("inspection-form")).toBeNull();
  });

  it("sends chosen photos with their room, and hides the button when storage is off", async () => {
    await page();
    await type("Room", "Bathroom");
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "a.jpg", { type: "image/jpeg" })], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    const [form] = sent("POST", "/api/inspections/insp-1/photos") as FormData[];
    expect([form.getAll("photos").length, form.get("area")]).toEqual([1, "Bathroom"]);
    expect(calls.filter((c) => c.url === "/api/inspections/insp-1" && c.method === "GET").length, "read again").toBe(2);

    inspectionIs({ photoStorageAvailable: false });
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/inspections", "insp-1"] }); });
    await flush();
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(byId("inspection-photos-off")).not.toBeNull();
  });

  it("starts from the damaged rooms, shows exact cents, and sends what is being kept", async () => {
    answers["POST /api/inspections/insp-1/reconcile-deposit"] = { body: { refundCents: 137_550 } };
    await page();
    expect(container.textContent).toContain("$1,500.50");
    const amount = [...container.querySelectorAll<HTMLInputElement>("input")].find((i) => i.value === "0")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(amount, "125"); amount.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(container.textContent).toContain("$1,375.50");
    await click(byId("button-save-deductions"));
    expect(sent("POST", "/api/inspections/insp-1/reconcile-deposit")).toEqual([{ deductions: [{ description: "Bathroom damage", amountCents: 12_500, category: "Bathroom" }] }]);
  });

  it("brings back what was already worked out here, and warns when it is more than is held", async () => {
    depositIs({ heldCents: 10_000, deductions: [{ description: "Tile", amountCents: 12_345, category: "Bathroom" }], moveOutInspectionId: "insp-1" });
    await page();
    const values = [...container.querySelectorAll<HTMLInputElement>("input")].map((i) => i.value);
    expect(values).toContain("Tile");
    expect(values).toContain("123.45");
    expect(container.textContent).toContain("$23.45 more than you hold");
  });

  it("says to end the lease first when no deposit record is open, and has no deposit part on other kinds", async () => {
    depositIs(null);
    await page();
    expect(byId("deposit-not-open")?.textContent).toContain("End the lease");
    expect(byId("button-save-deductions")).toBeNull();
    inspectionIs({ kind: "move_in" });
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/inspections", "insp-1"] }); });
    await flush();
    expect(byId("deposit-not-open")).toBeNull();
  });
});
