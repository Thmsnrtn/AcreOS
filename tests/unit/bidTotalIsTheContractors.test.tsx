// @vitest-environment jsdom
/**
 * A bid is saved and compared at the contractor's own total (hunt 6, finding 7
 * and the bid bullet of finding 16). A $58,420 estimate whose recognised
 * categories came to $53,500 was saved at $53,500 with nothing said, so it
 * could look cheapest when it wasn't. The real component, a fetch mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";
import { missingCategories, savedBidGapCents } from "../../client/src/components/rehabs/bid-total";

const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: { title?: string }) => { toasts.push(t); };
  return { toast, useToast: () => ({ toast }) };
});
// jsdom can't open the real menu: each choice is a plain button here.
vi.mock("../../client/src/components/ui/select", async () => {
  const R = await import("react");
  const Ctx = R.createContext<(v: string) => void>(() => undefined);
  type P = { children?: React.ReactNode; value?: string; onValueChange?: (v: string) => void };
  const pass = ({ children }: P) => R.createElement("div", null, children);
  return {
    Select: ({ children, onValueChange }: P) => R.createElement(Ctx.Provider, { value: onValueChange! }, children),
    SelectTrigger: pass, SelectContent: pass, SelectValue: () => null,
    SelectItem: ({ value, children }: P) => {
      const pick = R.useContext(Ctx);
      return R.createElement("button", { onClick: () => pick(value!) }, children);
    },
  };
});

import { BidsSection } from "../../client/src/components/rehabs/bids-section";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// No waiting between retries of a failed load.
queryClient.setDefaultOptions({ ...queryClient.getDefaultOptions(), queries: { ...queryClient.getDefaultOptions().queries, retry: false } });

const bid = (id: string, contractorName: string, totalCents: number, categoryBreakdown: Record<string, number>, over = {}) => ({
  id, contractorId: `c-${id}`, contractorName, totalCents, submittedAt: null, validUntil: null, categoryBreakdown,
  isAccepted: false, rejectedAt: null, vsEstimate: [], ...over,
});
let bids: ReturnType<typeof bid>[];
let bidsStatus: number;
let extracted: Record<string, unknown>;
let refuse: { status: number; body: unknown } | null;
let writes: Array<{ method?: string; url: string; body: Record<string, unknown> | null }>;
let container: HTMLDivElement;
let root: Root;

const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) ?? null;
const el = (sel: string) => container.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel)!;
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(target: HTMLElement | null) {
  expect(target, "element to click").not.toBeNull();
  await act(async () => { target!.click(); });
  await flush();
}
async function type(target: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")!.set!;
  await act(async () => { setter.call(target, value); target.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function mount() {
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(BidsSection, { rehabId: "r1" }))); });
  await flush();
}
const canSave = () => !(byId("button-save-bid") as HTMLButtonElement).disabled;
const saved = () => writes.find((w) => w.url === "/api/rehabs/r1/bids")?.body;
async function extractInto() {
  await mount();
  await click(button("Add bid"));
  await click(button("GC One"));
  await type(el("#bid-extract-text"), "Kitchen $40,000. Floors $13,500. Total $58,420 for the whole job.");
  await click(button("Extract from text"));
}

beforeEach(() => {
  bids = [];
  bidsStatus = 200;
  extracted = { totalCents: 5_842_000, categoryBreakdown: { kitchen: 4_000_000, flooring: 1_350_000 }, confidence: 0.9, warnings: [] };
  refuse = null;
  writes = [];
  toasts.length = 0;
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if ((init?.method ?? "GET").toUpperCase() === "GET") {
      return url.startsWith("/api/contractors")
        ? json({ contractors: [{ id: "c1", name: "GC One", businessName: null, ytdPaidCents: 0 }] })
        : json(bidsStatus === 200 ? { bids, categories: [], matrix: [] } : { error: "internal" }, bidsStatus);
    }
    if (url.endsWith("/extract-pdf")) {
      return json({ extracted, sourceText: "S".repeat(500), sourceCharCount: 9000, filename: "gc-one.pdf" });
    }
    if (url.endsWith("/extract")) return json({ extracted });
    writes.push({ method: init?.method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return refuse ? json(refuse.body, refuse.status) : json({ bid: {} }, 201);
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("saving an extracted bid", () => {
  it("shows the stated total beside the categories, says the 8% gap, and saves the contractor's total", async () => {
    await extractInto();
    expect((el("#bid-stated-total") as HTMLInputElement).value).toBe("58,420");
    expect(byId("bid-total-summary")?.textContent).toContain("Categories add up to $53,500.");
    expect(byId("bid-unallocated")?.textContent).toMatch(/^Other \/ unallocated: \$4,920\./);
    expect(byId("bid-saved-total")?.textContent).toBe("Bid total: $58,420");
    await click(byId("button-save-bid"));
    expect(saved()).toEqual({ contractorId: "c1", totalCents: 5_842_000, categoryBreakdown: { kitchen: 4_000_000, flooring: 1_350_000 } });
  });

  it("keeps cents, and says a gap of 40 cents", async () => {
    extracted = { ...extracted, totalCents: 5_350_065, categoryBreakdown: { kitchen: 4_000_025, flooring: 1_350_000 } };
    await extractInto();
    expect(byId("bid-unallocated")?.textContent).toMatch(/^Other \/ unallocated: \$0\.40\./);
    await click(byId("button-save-bid"));
    expect(saved()).toMatchObject({ totalCents: 5_350_065, categoryBreakdown: { kitchen: 4_000_025 } });
  });

  it("says nothing is unallocated when the two agree", async () => {
    extracted = { ...extracted, totalCents: 5_350_000 };
    await extractInto();
    expect(byId("bid-unallocated")).toBeNull();
    expect(byId("bid-total-choice")).toBeNull();
    expect(canSave()).toBe(true);
  });

  it("with no stated total, uses the sum and says so", async () => {
    extracted = { ...extracted, totalCents: null };
    await extractInto();
    expect((el("#bid-stated-total") as HTMLInputElement).value).toBe("");
    expect(byId("bid-total-summary")?.textContent).toContain("There is no contractor's total from the estimate, so the bid will be saved as the sum of the categories.");
    await click(byId("button-save-bid"));
    expect(saved()?.totalCents).toBe(5_350_000);
  });

  it("a stated total below the categories waits for a choice, and an edit asks again", async () => {
    extracted = { ...extracted, totalCents: 5_000_000 };
    await extractInto();
    expect(byId("bid-total-choice")?.textContent).toContain("The contractor's total is $3,500 less than the categories.");
    expect(byId("bid-total-summary")?.textContent).not.toMatch(/[−-]\$/);
    expect(canSave()).toBe(false);
    await click(byId("bid-total-choice-categories"));
    expect(byId("bid-saved-total")?.textContent).toBe("Bid total: $53,500");
    await type(el('input[aria-label="flooring amount"]'), "13,000");
    expect(canSave()).toBe(false);
    await click(byId("bid-total-choice-stated"));
    await click(byId("button-save-bid"));
    expect(saved()).toEqual({ contractorId: "c1", totalCents: 5_000_000, categoryBreakdown: { kitchen: 4_000_000, flooring: 1_300_000 } });
  });

  it("an amount it can't read is marked and blocks the save, not dropped", async () => {
    await extractInto();
    await type(el('input[aria-label="roof amount"]'), "4k");
    expect(el('input[aria-label="roof amount"]').getAttribute("aria-invalid")).toBe("true");
    expect(canSave()).toBe(false);
    await type(el('input[aria-label="roof amount"]'), "4,000");
    expect(byId("bid-unallocated")?.textContent).toContain("$920");
    expect(canSave()).toBe(true);
  });

  it("a failed save says why and keeps what was typed; a good one leaves nothing for the next bid", async () => {
    await extractInto();
    refuse = { status: 404, body: { error: "not_found", message: "Rehab not found" } };
    await click(byId("button-save-bid"));
    expect(toasts.at(-1)).toMatchObject({ title: "The bid was not saved", description: "Rehab not found" });
    expect((el("#bid-stated-total") as HTMLInputElement).value).toBe("58,420");
    refuse = null;
    await click(byId("button-save-bid"));
    await click(button("Add bid"));
    expect([el("#bid-stated-total").value, el("#bid-extract-text").value, el('input[aria-label="kitchen amount"]').value]).toEqual(["", "", ""]);
  });

  it("an uploaded PDF's opening lines are shown, not put in the box that gets read again", async () => {
    await mount();
    await click(button("Add bid"));
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["%PDF"], "gc-one.pdf", { type: "application/pdf" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(byId("bid-pdf-preview")?.textContent).toMatch(/^Read gc-one\.pdf\. It starts: “S+…”$/);
    expect(el("#bid-extract-text").value).toBe("");
  });
});

describe("changing and removing a saved bid", () => {
  const named = (label: string) => document.body.querySelector<HTMLElement>(`button[aria-label="${label}"]`);

  it("opens the bid as saved and sends the change to that bid", async () => {
    bids = [bid("a", "GC One", 5_842_000, { kitchen: 4_000_000, flooring: 1_350_000 }, { contractorId: "c1" })];
    await mount();
    await click(named("Edit GC One's bid"));
    expect(byId("bid-editing")?.textContent).toContain("Change GC One's bid");
    expect(container.querySelector("#bid-extract-text")).toBeNull();
    expect(el("#bid-stated-total").value).toBe("58,420");
    expect(el('input[aria-label="kitchen amount"]').value).toBe("40,000");
    await type(el("#bid-stated-total"), "57,000");
    await click(byId("button-save-bid"));
    expect(writes).toEqual([{ method: "PATCH", url: "/api/bids/a", body: { contractorId: "c1", totalCents: 5_700_000, categoryBreakdown: { kitchen: 4_000_000, flooring: 1_350_000 } } }]);
    // The next bid starts empty and is a new one.
    await click(button("Add bid"));
    expect(byId("bid-editing")).toBeNull();
    expect(el('input[aria-label="kitchen amount"]').value).toBe("");
  });

  it("a bid whose total is its categories follows them, and an accepted one says what stays", async () => {
    bids = [bid("a", "GC One", 4_000_000, { kitchen: 4_000_000 }, { contractorId: "c1", isAccepted: true })];
    await mount();
    await click(named("Edit GC One's bid"));
    expect(byId("bid-editing")?.textContent).toContain("Committed amounts already on your lines stay as they are");
    await type(el('input[aria-label="kitchen amount"]'), "41,000");
    await click(byId("button-save-bid"));
    expect(writes[0].body?.totalCents).toBe(4_100_000);
  });

  it("removes only after a yes, and shows why when it is refused", async () => {
    bids = [bid("a", "GC One", 4_000_000, { kitchen: 4_000_000 }, { isAccepted: true })];
    await mount();
    const confirm = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    await click(named("Remove GC One's bid"));
    expect(confirm("confirm-dialog-description")?.textContent).toContain("This is the bid you accepted, at $40,000.");
    await click(confirm("button-confirm-cancel"));
    expect(writes).toEqual([]);
    refuse = { status: 409, body: { error: "conflict", message: "Change those committed amounts first, then remove the bid." } };
    await click(named("Remove GC One's bid"));
    await click(confirm("button-confirm-action"));
    expect(writes).toEqual([{ method: "DELETE", url: "/api/bids/a", body: null }]);
    expect(toasts.at(-1)).toMatchObject({ title: "The bid was not removed", description: "Change those committed amounts first, then remove the bid." });
  });
});

describe("comparing bids", () => {
  it("shows each bid's unallocated amount, a total below its categories, and who left what out", async () => {
    bids = [
      bid("a", "GC One", 5_842_000, { kitchen: 4_000_000, flooring: 1_350_000 }),
      bid("b", "GC Two", 4_500_000, { kitchen: 4_700_000 }),
      bid("c", "GC Three", 6_000_000, {}),
    ];
    await mount();
    expect([...byId("bids-unallocated-row")!.querySelectorAll("td")].map((t) => t.textContent)).toEqual(["Other / unallocated", "", "$4,920", "—", "$60,000", ""]);
    expect(byId("bid-total-b")?.textContent).toBe("$45,000its categories add up to $47,000");
    expect([...byId("bids-cover-different-work")!.querySelectorAll("li")].map((l) => l.textContent)).toEqual([
      "GC Two has no amount for flooring",
      "GC Three gives one total with no category amounts",
    ]);
  });

  it("says nothing when the bids price the same categories", async () => {
    bids = [bid("a", "GC One", 100, { kitchen: 100 }), bid("b", "GC Two", 200, { kitchen: 200 })];
    await mount();
    expect(byId("bids-cover-different-work")).toBeNull();
    expect(byId("bids-unallocated-row")).toBeNull();
  });

  it("an accepted bid's unallocated part is said not to be committed", async () => {
    bids = [bid("a", "GC One", 5_842_000, { kitchen: 5_350_000 }, { isAccepted: true })];
    await mount();
    expect(byId("bid-apply-gap")?.textContent).toMatch(/^\$4,920 of this bid isn't in any category, so it won't be committed here\./);
  });

  it("a failed accept says so", async () => {
    bids = [bid("a", "GC One", 100, { kitchen: 100 })];
    await mount();
    refuse = { status: 404, body: { error: "not_found", message: "Bid not found" } };
    await click(button("Accept"));
    expect(toasts.at(-1)).toMatchObject({ title: "The bid was not accepted", description: "Bid not found" });
  });

  it("bids that fail to load are not called 'No bids yet'", async () => {
    bidsStatus = 500;
    await mount();
    expect(container.textContent).toContain("Couldn't load the bids");
    expect(container.textContent).not.toContain("No bids yet");
  });

  it("a $0 category is not a price, and a bid with no categories saved is all unallocated", () => {
    expect(missingCategories([{ id: "a", totalCents: 5, categoryBreakdown: { roof: 5 } }, { id: "b", totalCents: 5, categoryBreakdown: { roof: 0 } }])).toEqual([
      { bidId: "b", missing: ["roof"], pricesNone: true },
    ]);
    expect(savedBidGapCents({ id: "x", totalCents: 700, categoryBreakdown: null })).toBe(700);
  });
});
