// @vitest-environment jsdom
/**
 * A lot marked sold with no price is sold. The real Subdivision tab says so,
 * says the price is not recorded, and prints no figure that needed the price.
 * The route's half is in `parkedRawQueryReads.realdb.test.ts`.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/components/parcels/subdivision-plan-editor", () => ({ SubdivisionPlanEditor: () => null }));
vi.mock("@/components/parcels/buildability-screen", () => ({ BuildabilityScreenSection: () => null }));
vi.mock("@/components/parcels/subdivision-decision-desk", () => ({ SubdivisionDecisionDeskSection: () => null }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "subdivider", useTerm: (key: string) => key }));
import { TypeSpecificWidgets } from "../../client/src/components/dashboard/type-specific-widgets";
import { PersonaMapStrip } from "../../client/src/components/maps/PersonaMapStrip";
import { SubdivisionTab } from "../../client/src/components/parcels/subdivision-tab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const lot = (id: number, status: string, soldPrice: string | null) => ({ id, childLotNumber: String(id), apn: `A-${id}`, sizeAcres: "5", status, listPrice: "20000", soldPrice, soldDate: null, buyerId: null, daysOnMarket: null, allocatedBasisCents: null, allocationMethod: null });
type Lot = Omit<ReturnType<typeof lot>, "allocatedBasisCents"> & { allocatedBasisCents: number | null; purchasePrice?: string };
const body = (children: Lot[], metrics: Record<string, unknown>) => ({
  parent: { id: 9, apn: "P", address: null, county: "Llano", state: "TX", sizeAcres: "15", purchasePrice: "50000", purchaseDate: null },
  children,
  metrics: { childCount: children.length, totalChildAcres: 15, totalParentAcres: 15, parentBasisCents: 5_000_000, soldProceedsCents: 0, remainingChildCount: 1, remainingChildAcres: 5, blendedCostPerRemainingAcreCents: null, breakevenAtCurrentAskingCents: null, pipelineCounts: {}, ...metrics },
});
let root: Root;
let container: HTMLDivElement;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
async function show(data: unknown, ui: React.ReactElement = <SubdivisionTab parentParcelId={9} />): Promise<string> {
  vi.stubGlobal("fetch", async (url: string) => /\/(subdivision|subdivider\/dashboard)$/.test(String(url)) ? new Response(JSON.stringify(data)) : new Response("{}", { status: 500 }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async () => { throw new Error("off the subject"); } } } });
  await act(async () => root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  return (container.textContent ?? "").replace(/\s+/g, " ");
}

it("one priced sale and one unpriced: both sold, the known total shown, the gap named", async () => {
  const text = await show(body([lot(1, "sold", "21000"), lot(2, "sold", null), lot(3, "listed", null)], { soldChildCount: 2, soldWithoutPriceCount: 1, soldProceedsCents: 2_100_000 }));
  expect(text).toContain("$21,0002 of 3 sold. Sold price not recorded on 1 lot");
  expect(text).toContain("Breakeven gap—Sold price not recorded on 1 lot");
  expect(text).not.toContain("% recovered");
  const rows = [...container.querySelectorAll("tbody tr")].map((r) => r.children[5].textContent);
  // An unsold lot's empty price is a dash; only the sold one is "not recorded".
  expect(rows).toEqual(["$21,000", "Not recorded", "—"]);
});

it("no sale has a price: the proceeds are not recorded, never $0", async () => {
  const text = await show(body([lot(2, "sold", null)], { soldChildCount: 1, soldWithoutPriceCount: 1 }));
  expect(text).toContain("Sold proceedsNot recorded1 of 1 sold");
});

it("every sale priced reads as before", async () => {
  const text = await show(body([lot(1, "sold", "21000"), lot(3, "listed", null)], { soldChildCount: 1, soldWithoutPriceCount: 0, soldProceedsCents: 2_100_000 }));
  expect(text).toContain("1 of 2 sold (42% recovered)");
  expect(text).not.toMatch(/not recorded/i);
});

it("the cost table shows each lot's sale and gain, and claims neither where a figure is missing", async () => {
  const sold = (id: number, sale: object | null) => ({ ...lot(id, sale ? "sold" : "owned", null), sale });
  const data = body([
    sold(1, { priceCents: 3_000_000, costCents: 1_000_000, gainCents: 2_000_000 }),
    sold(2, { priceCents: null, costCents: 1_000_000, gainCents: null }),
    sold(3, { priceCents: 700_000, costCents: null, gainCents: null }),
    sold(4, null),
  ], { soldChildCount: 3, soldWithoutPriceCount: 1 });
  const allocations = [1, 2, 4].map((id) => ({ id: String(id), childParcelId: id, method: "acreage", numerator: "1", denominator: "3", sharePct: "0.33", allocatedBasisCents: 1_000_000 }));
  vi.stubGlobal("fetch", async (url: string) => String(url).endsWith("/subdivision") ? new Response(JSON.stringify(data)) : String(url).endsWith("/basis-allocation") ? new Response(JSON.stringify({ allocations })) : new Response("{}", { status: 500 }));
  await act(async () => root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SubdivisionTab parentParcelId={9} /></QueryClientProvider>));
  // The allocations load after the lots do.
  const costTable = () => [...container.querySelectorAll("table")].find((t) => t.textContent?.includes("Gain"));
  for (let i = 0; i < 100 && !costTable(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const table = costTable();
  const cells = [...(table?.querySelectorAll("tbody tr") ?? [])].map((r) => [r.children[3].textContent, r.children[4].textContent]);
  expect(cells).toEqual([["$30,000", "$20,000"], ["Not recorded", "—"], ["$7,000", "—"], ["—", "—"]]);
  expect(container.textContent).toContain("A sold lot shows a gain once it has both a sold price and allocated basis.");
});

it("the kept land has its own tile and row, each cost says how it was made, and what is missing is said", async () => {
  // Founder decision 2026-12-30: the land not in a lot keeps its share, by acres.
  const keptLand = { acres: 9, costCents: 3_000_000, how: "9 of 15 acres" };
  const data = { ...body([{ ...lot(1, "owned", null), allocatedBasisCents: 1_000_000 }, { ...lot(2, "owned", null), purchasePrice: "7000" }], { soldChildCount: 0, soldWithoutPriceCount: 0, lotsCostCents: 2_000_000, keptLand }), costNotes: ["Add the acres of Lot 2."] };
  const allocations = [
    { id: "a", childParcelId: 1, method: "frontage", numerator: "1", denominator: "1", sharePct: "0.2", allocatedBasisCents: 1_000_000, how: "3 of 15 acres" },
    { id: "b", childParcelId: 2, method: "frontage", numerator: "0", denominator: "1", sharePct: "0.14", allocatedBasisCents: 700_000, how: "Typed on the lot" },
  ];
  vi.stubGlobal("fetch", async (url: string) => String(url).endsWith("/subdivision") ? new Response(JSON.stringify(data)) : String(url).endsWith("/basis-allocation") ? new Response(JSON.stringify({ method: "frontage", allocations, keptLand, notes: [] })) : new Response("{}", { status: 500 }));
  await act(async () => root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SubdivisionTab parentParcelId={9} /></QueryClientProvider>));
  const row = () => container.querySelector('[data-testid="row-kept-land"]');
  for (let i = 0; i < 100 && !row(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect([...(row()?.children ?? [])].slice(0, 3).map((c) => c.textContent)).toEqual(["Land not in a lot", "9 of 15 acres", "$30,000"]);
  expect([...(row()?.parentElement?.children ?? [])].map((r) => r.children[1].textContent)).toEqual(["3 of 15 acres", "Typed on the lot", "9 of 15 acres"]);
  expect(container.textContent).toContain("Land not in a lot$30,0009 of 15 acres. Includes any roads and easements.");
  expect(container.textContent).toContain("$20,000 on the lots");
  expect(container.querySelector('[data-testid="lot-cost-notes"]')?.textContent).toBe("Add the acres of Lot 2.");
  expect(container.textContent).toContain("Check the method with your accountant before using it on a tax return.");
  // Typing road feet is offered only for the lot whose cost is split, not the one with its own cost.
  Element.prototype.scrollIntoView = () => {};
  const press = (el: Element, key: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); await new Promise((r) => setTimeout(r, 20)); });
  await press([...container.querySelectorAll('[role="combobox"]')].find((c) => c.textContent === "Acreage (default)")!, "ArrowDown");
  await press([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent === "Frontage (road feet)")!, "Enter");
  expect([...container.querySelectorAll('input[aria-label^="Frontage feet"]')].map((i) => i.getAttribute("aria-label"))).toEqual(["Frontage feet for lot 1"]);
});

it.each([
  ["the Today card", <TypeSpecificWidgets businessType="subdivider" organizationId={1} />, "Sold price not recorded on 1 lot, so the real figure may be higher"],
  ["the map strip", <PersonaMapStrip properties={[]} hasAnyProperties />, "(sold price not recorded on 1 lot)"],
])("%s says the recovered figure is missing a price, and only then", async (_name, ui, note) => {
  const dash = { hasData: true, parentCount: 1, totalChildLots: 3, soldChildLots: 2, soldLotsWithoutPrice: 1, totalParentBasisCents: 5_000_000, totalSoldProceedsCents: 2_100_000, recoveredPct: 42, stalledGates: 0 };
  expect(await show(dash, ui)).toContain(note);
  await act(async () => root.render(<div />));
  const priced = await show({ ...dash, soldLotsWithoutPrice: 0 }, ui);
  expect(priced).toContain("42%");
  expect(priced).not.toMatch(/not recorded/i);
});
