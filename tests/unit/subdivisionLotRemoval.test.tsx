// @vitest-environment jsdom
/** A lot can be removed from the table it is in, by someone whose role may delete properties. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-persona", () => ({ useTerm: (key: string) => (key.endsWith("plural") ? "Deals" : "Deal") }));
vi.mock("@/components/parcels/subdivision-plan-editor", () => ({ SubdivisionPlanEditor: () => null }));
vi.mock("@/components/parcels/buildability-screen", () => ({ BuildabilityScreenSection: () => null }));
vi.mock("@/components/parcels/subdivision-decision-desk", () => ({ SubdivisionDecisionDeskSection: () => null }));
import { SubdivisionTab } from "../../client/src/components/parcels/subdivision-tab";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const lot = (id: number, childLotNumber: string, status: string, basis: number | null) => ({ id, childLotNumber, apn: `A-${id}`, sizeAcres: "5", status, listPrice: null, soldPrice: status === "sold" ? "1000" : null, soldDate: null, buyerId: null, daysOnMarket: null, allocatedBasisCents: basis, allocationMethod: null });
let children: ReturnType<typeof lot>[];
let mayDelete: boolean | null;
let refuse: string | null;
let deleted: string[];
// 2027-01-02: the address also carries how many rehab projects leave the list with it.
let going: { deals: number; closed: number; documentsOut: number };
let root: Root;
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });

beforeEach(() => {
  children = [lot(11, "1", "owned", null), lot(12, "1", "listed", null), lot(13, "2", "sold", null)];
  mayDelete = true; refuse = null; deleted = []; going = { deals: 0, closed: 0, documentsOut: 0 };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (init?.method === "DELETE") {
      if (refuse) return new Response(JSON.stringify({ message: refuse }), { status: 400 });
      deleted.push(path);
      children = children.filter((c) => !path.includes(`/${c.id}?`));
      return new Response(null, { status: 204 });
    }
    if (path === "/api/properties/delete-preview") return new Response(JSON.stringify(going));
    if (path.endsWith("/subdivision")) {
      return new Response(JSON.stringify({
        parent: { id: 9, apn: "P", address: null, county: "Llano", state: "TX", sizeAcres: "15", purchasePrice: null, purchaseDate: null },
        children,
        metrics: { childCount: children.length, totalChildAcres: 0, totalParentAcres: 15, parentBasisCents: null, soldChildCount: 0, soldWithoutPriceCount: 0, soldProceedsCents: 0, remainingChildCount: 0, remainingChildAcres: 0, blendedCostPerRemainingAcreCents: null, breakevenAtCurrentAskingCents: null, pipelineCounts: {} },
      }));
    }
    if (path === "/api/me/permissions" && mayDelete !== null) return new Response(JSON.stringify({ permissions: { canDeleteProperties: mayDelete } }));
    return new Response("{}", { status: 500 });
  });
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); queryClient.clear(); vi.unstubAllGlobals(); });

async function show() {
  const box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root.render(<QueryClientProvider client={queryClient}><SubdivisionTab parentParcelId={9} /></QueryClientProvider>));
  await tick();
}
const removeButtons = () => [...document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove lot"]')];
const press = async (b: Element | null | undefined) => { await act(async () => (b as HTMLElement).click()); await tick(); };
const confirm = () => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === "Remove lot");

// 2027-01-01: the window also says which deals go with the lot, and sends back what it said.
it("asks first, removes the one that was picked, and the table follows", async () => {
  await show();
  // The sold one is a recorded sale, not a slip.
  expect(removeButtons().map((b) => b.getAttribute("aria-label"))).toEqual(["Remove lot 1", "Remove lot 1"]);
  await press(removeButtons()[1]);
  expect(deleted).toEqual([]);
  const dialog = document.querySelector('[role="alertdialog"]')?.textContent;
  expect(dialog).toContain("Remove lot 1?");
  expect(dialog).toContain("No deals go with it.");
  await press(confirm());
  expect(deleted).toEqual(["/api/properties/12?deals=0&closed=0&documentsOut=0&rehabs=0"]);
  expect([...document.querySelectorAll("tbody tr")].slice(0, 2).map((r) => r.children[1].textContent)).toEqual(["A-11", "A-13"]);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

// 2026-12-30: this used to tell the person to run the allocation again. The split now
// follows the lots, and a removed lot's acres go back to the land not in a lot.
it("says the cost is split again when costs were already split", async () => {
  children = [lot(11, "1", "owned", 500_00), lot(12, "2", "owned", 500_00)];
  await show();
  await press(removeButtons()[0]);
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Its acres go back to the land not in a lot, and the cost is split again.");
});

it("names the deals that go with a lot before it is removed", async () => {
  going = { deals: 2, closed: 1, documentsOut: 1 };
  await show();
  await press(removeButtons()[0]);
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("This also deletes its 2 deals, 1 of them closed. 1 document is out for signature now.");
  await press(confirm());
  expect(deleted).toEqual(["/api/properties/11?deals=2&closed=1&documentsOut=1&rehabs=0"]);
});

it("a refused removal leaves the lot in the table", async () => {
  refuse = "This property secures a live note";
  await show();
  await press(removeButtons()[0]);
  await press(confirm());
  expect(removeButtons()).toHaveLength(2);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it.each([[false], [null]])("no button when the role may not delete properties, or is not known (%s)", async (may) => {
  mayDelete = may;
  await show();
  expect(document.body.textContent).toContain("A-11");
  expect(removeButtons()).toEqual([]);
});
