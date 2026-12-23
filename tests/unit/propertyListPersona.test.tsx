// @vitest-environment jsdom
/**
 * The /properties list speaks the persona's words and offers only the tools the
 * persona's book uses — pinned on the RENDERED output of the real components
 * (headline, locate button, filter tools, card facts), not on source text.
 *
 * A staging walk as a new rental investor found "INVENTORY - 2 parcels across
 * your portfolio", "0.15 Acres", "$880,000/acre", "Distress Medium 55", "Fetch
 * Boundaries" and "GIS Filters" on single-family rental houses.
 *
 * Per persona (all nine, each with a vacuity check that the render produced the
 * thing under test): headline noun and eyebrow, locate-button wording, which
 * filter tools appear, and what the card says — purchase price and monthly rent
 * only when the data holds them, nothing invented otherwise.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ persona: "land_investor" as string }));
vi.mock("../../client/src/hooks/use-persona", async () => {
  const vocab = await import("../../client/src/lib/personaVocabulary");
  return {
    usePersona: () => h.persona,
    useTerm: (key: any) => vocab.getTerm(key, h.persona as any),
  };
});
vi.mock("../../client/src/components/gis-filters", () => ({
  GisFilters: () => <button type="button">GIS Filters</button>,
}));

import { getTerm, PERSONAS } from "../../client/src/lib/personaVocabulary";
import { applyPropertyListFilters, isHousePersona, propertyListTools } from "../../client/src/lib/propertyListFit";
import {
  FetchBoundariesButton,
  PropertyCardFacts,
  PropertyListFilterTools,
  PropertyListHeading,
} from "../../client/src/components/properties/property-list-parts";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let el: HTMLElement;
beforeEach(() => {
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
});
async function render(persona: string, node: React.ReactNode): Promise<string> {
  h.persona = persona;
  await act(async () => root.render(node as any));
  return el.textContent ?? "";
}

const HOUSE = ["landlord", "fix_flipper", "wholesaler"];
const LAND = PERSONAS.filter((p) => !HOUSE.includes(p));

describe("headline", () => {
  it.each(PERSONAS)("%s: eyebrow from the registry, and the noun matches the persona's book", async (p) => {
    const withCount = await render(p, <PropertyListHeading count={2} HeadingTag="h1" />);
    expect(withCount).toContain(getTerm("properties.eyebrow", p)); // vacuity: it rendered
    expect(withCount).toContain("across your portfolio.");
    if (HOUSE.includes(p)) {
      expect(withCount).toContain("2 properties across your portfolio.");
      expect(withCount).not.toMatch(/parcel/i);
    } else {
      expect(withCount).toContain("2 parcels across your portfolio.");
    }
    const empty = await render(p, <PropertyListHeading count={0} HeadingTag="h1" />);
    expect(empty).toContain(HOUSE.includes(p) ? "No properties yet." : "No parcels yet.");
    expect(empty).toContain("Add one to start tracking.");
    const one = await render(p, <PropertyListHeading count={1} HeadingTag="h2" />);
    expect(one).toContain(HOUSE.includes(p) ? "1 property across" : "1 parcel across");
  });

  it("a rental owner is not shown 'Inventory'; land keeps it", async () => {
    expect(await render("landlord", <PropertyListHeading count={2} HeadingTag="h1" />)).not.toContain("Inventory");
    expect(await render("landlord", <PropertyListHeading count={2} HeadingTag="h1" />)).toContain("Rentals");
    expect(await render("land_investor", <PropertyListHeading count={2} HeadingTag="h1" />)).toContain("Inventory");
  });
});

describe("the bulk locate button", () => {
  it.each(PERSONAS)("%s", async (p) => {
    const text = await render(p, <FetchBoundariesButton onClick={() => {}} pending={false} />);
    expect(text).toBe(getTerm("properties.locate.label", p));
    const aria = el.querySelector("button")!.getAttribute("aria-label");
    expect(aria).toBe(getTerm("properties.locate.aria", p));
    if (HOUSE.includes(p)) {
      expect(text).not.toMatch(/boundar/i);
      expect(aria).not.toMatch(/boundar|parcel/i);
    } else {
      expect(text).toBe("Fetch Boundaries");
    }
  });
});

describe("filter tools", () => {
  const props = {
    gisFilters: {} as any, onGisChange: () => {}, gisActiveCount: 0, onShare: () => "", onGisReset: () => {},
    distressFilter: "any", onDistressChange: () => {},
  };
  it.each(PERSONAS)("%s", async (p) => {
    await render(p, <PropertyListFilterTools {...props} />);
    const hasGis = el.textContent!.includes("GIS Filters");
    const hasDistress = !!el.querySelector('[data-testid="select-distress-filter"]');
    expect(hasGis).toBe(propertyListTools(p as any).gisFilters);
    expect(hasDistress).toBe(propertyListTools(p as any).distress);
    if (p === "landlord") expect([hasGis, hasDistress]).toEqual([false, false]);
    if (p === "fix_flipper" || p === "wholesaler") expect([hasGis, hasDistress]).toEqual([false, true]);
    if (LAND.includes(p)) expect([hasGis, hasDistress]).toEqual([true, true]);
  });
});

describe("card facts", () => {
  // 2026-12-21: the fixture gained a hazard reading. A score saved with none was
  // worked out from failed lookups and is no longer shown (shared/property/hazardRisk.ts).
  const house = { id: 7, sizeAcres: "0.17", marketValue: "145000", purchasePrice: "118000", enrichmentData: { hazards: { floodRisk: "low" }, scores: { overallScore: 55 } } };

  it("a rental owner's owned house: lot, value, paid, rent — no acres, no per-acre, no distress", async () => {
    const text = await render("landlord", <PropertyCardFacts property={house} monthlyRentCents={115000} daysInPortfolio={30} />);
    expect(text).toContain("0.17-acre lot");
    expect(text).toContain("$145,000");
    expect(text).toContain("Paid $118,000");
    expect(text).toContain("Rent $1,150/mo");
    expect(text).not.toMatch(/Acres|\/acre|Distress/);
  });

  it("nothing invented: no lease means no rent line, no purchase price means no paid line", async () => {
    const text = await render("landlord", <PropertyCardFacts property={{ ...house, purchasePrice: "0" }} monthlyRentCents={null} />);
    expect(text).toContain("0.17-acre lot"); // vacuity: it rendered
    expect(text).not.toMatch(/Rent|Paid/);
  });

  it("a purchase price with no lease shows Paid and no rent at all", async () => {
    const text = await render("landlord", <PropertyCardFacts property={house} monthlyRentCents={null} />);
    expect(text).toContain("Paid $118,000");
    expect(text).not.toMatch(/Rent|\$0/);
  });

  it("a flipper keeps the distress badge but not the acre figures", async () => {
    const text = await render("fix_flipper", <PropertyCardFacts property={house} />);
    expect(text).toContain("Distress Medium 55");
    expect(text).not.toMatch(/Acres|\/acre/);
  });

  it("land is unchanged: acres, $/acre and the distress badge", async () => {
    const text = await render("land_investor", <PropertyCardFacts property={house} />);
    expect(text).toContain("0.17 Acres");
    expect(text).toContain("$852,941/acre");
    expect(text).toContain("Distress Medium 55");
    expect(text).not.toMatch(/Paid|Rent/);
  });
});

describe("filtering honours the tools shown", () => {
  type P = { id: number; status: string; score: number | null; gisOk: boolean };
  const rows: P[] = [
    { id: 1, status: "owned", score: 55, gisOk: false },
    { id: 2, status: "owned", score: null, gisOk: true },
  ];
  const run = (persona: any, distress: string, gisActive: boolean) =>
    applyPropertyListFilters(rows, propertyListTools(persona), {
      status: "all", distress, statusOf: (p) => p.status, distressScoreOf: (p) => p.score, gisActive, gisPasses: (p) => p.gisOk,
    }).map((p) => p.id);

  it("a GIS filter persisted from another persona does not hide a rental owner's houses; land still filters", () => {
    expect(run("landlord", "any", true)).toEqual([1, 2]);
    expect(run("land_investor", "any", true)).toEqual([2]);
  });
  it("the distress filter narrows only where its control is shown", () => {
    expect(run("landlord", "high", false)).toEqual([1, 2]);
    expect(run("fix_flipper", "medium", false)).toEqual([1]);
    expect(run("land_investor", "none", false)).toEqual([2]);
  });
  it("membership", () => {
    expect(HOUSE.every((p) => isHousePersona(p as any))).toBe(true);
    expect(LAND.some((p) => isHousePersona(p as any))).toBe(false);
  });
});
