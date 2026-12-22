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
const body = (children: ReturnType<typeof lot>[], metrics: Record<string, unknown>) => ({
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
