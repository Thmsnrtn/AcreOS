// @vitest-environment jsdom
/** Deleting a rehab project from its page: it asks first, says why it was kept, and a project whose property is gone says so. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
for (const [file, name] of [["rehabs/draws-section", "DrawsSection"], ["rehabs/bids-section", "BidsSection"], ["rehabs/rehab-photo-gallery", "RehabPhotoGallery"], ["parcels/arv-calculator", "ArvCalculator"]]) {
  vi.doMock(`@/components/${file}`, () => ({ [name]: () => null }));
}
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const pause = (ms = 40) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const detail = (propertyDeleted?: boolean) => ({
  rehab: {
    id: "r1", propertyId: 7, name: "1 Elm", status: "planning", startedAt: null, plannedListingDate: null, purchasePriceCents: null, purchaseClosingCents: null,
    budgetTotalCents: null, spentTotalCents: 0, holdingCostMonthlyCents: null, arvCents: null, targetMarginCents: null,
  },
  propertyDeleted, items: [],
  variance: { lines: [], project: { estimateCents: 0, committedCents: 0, committedLineCount: 0, uncommittedLineCount: 0, actualCents: 0, actualVsEstimateCents: 0, actualVsCommittedCents: null }, flags: [] },
  estimateLock: { locked: false },
  totals: { budgetCents: 0, committedCents: 0, spentCents: 0, varianceCents: 0, byCategory: {}, daysOnSite: null, accruedHoldingCents: null },
});
let root: Root;
let calls: string[];
let removed: () => Response;
let gone: boolean | undefined;

beforeEach(() => {
  calls = [];
  gone = false;
  removed = () => json({ deleted: true, id: "r1" });
  h.toast.mockReset();
  window.history.replaceState(null, "", "/rehabs/r1");
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (init?.method === "DELETE") return removed();
    return url === "/api/rehabs/r1" ? json(detail(gone)) : json({ templates: [] });
  });
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); queryClient.clear(); vi.unstubAllGlobals(); });

async function open() {
  const { default: Page } = await import("../../client/src/pages/rehab-detail");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<QueryClientProvider client={queryClient}><Page /></QueryClientProvider>));
  await pause();
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (id: string) => { await act(async () => q(id)!.click()); await pause(); };
const sent = () => calls.filter((c) => c.startsWith("DELETE"));

describe("the rehab page", () => {
  it("asks first, and deletes nothing when that is called off", async () => {
    await open();
    await press("button-delete-project");
    expect(q("confirm-dialog-title")?.textContent).toBe("Delete 1 Elm?");
    expect(q("confirm-dialog-description")?.textContent).toContain("The property stays.");
    await press("button-confirm-cancel");
    expect(q("confirm-dialog-title")).toBeNull();
    expect(sent()).toEqual([]);
    expect(window.location.pathname).toBe("/rehabs/r1");
  });

  it("deletes it, goes back to the list, and everything that showed it is read again", async () => {
    for (const key of ["/api/rehabs", "/api/flipper/dashboard", "/api/tasks"]) queryClient.setQueryData([key], {});
    await open();
    await press("button-delete-project");
    await press("button-confirm-action");
    expect(sent()).toEqual(["DELETE /api/rehabs/r1"]);
    expect(window.location.pathname).toBe("/rehabs");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Project deleted" }));
    for (const key of ["/api/rehabs", "/api/flipper/dashboard", "/api/tasks"]) expect(queryClient.getQueryState([key])?.isInvalidated, key).toBe(true);
    expect(queryClient.getQueryData(["/api/rehabs", "r1"])).toBeUndefined();
  });

  it("one with real records says which, and the page stays", async () => {
    const why = "This project can't be deleted, because it has real records on it: 1 change order.";
    removed = () => json({ error: "BAD_REQUEST", message: why, details: { code: "REHAB_HAS_RECORDS" } }, 400);
    await open();
    await press("button-delete-project");
    await press("button-confirm-action");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "The project wasn't deleted", description: why }));
    expect(window.location.pathname).toBe("/rehabs/r1");
    expect(q("button-delete-project")?.hasAttribute("disabled")).toBe(false);
  });

  it.each([[true, true], [false, false], [undefined, false]])("its property deleted: %s, so it says so: %s", async (propertyDeleted, says) => {
    gone = propertyDeleted;
    await open();
    expect(q("button-delete-project")).not.toBeNull();
    expect(q("rehab-property-deleted")?.textContent ?? "").toContain(says ? "no longer in your rehabs list" : "");
    expect(q("rehab-property-deleted") !== null).toBe(says);
  });
});
