// @vitest-environment jsdom
/**
 * Persona fit — the same surfaces were land copy for every persona.
 *
 * Five staging walks (buy_and_hold, land_flipper, tax_lien_deed,
 * note_investor, residential_wholesaler) found land text on a rental
 * owner's, a note investor's, a tax investor's and a wholesaler's screens:
 * the sidebar brand line, the Map child "Inventory", the onboarding sample
 * sentence, the Pax door's starter prompts, Today's first-deal card, the
 * Finance header and controls, the /notes empty state and the Map's empty
 * text.
 *
 * Proven here against the registry projection and the RENDERED card:
 *   1. each surface's wording, per persona, is the persona's own (golden
 *      table over the five core business types, via the real
 *      BUSINESS_TYPE_TO_PERSONA);
 *   2. no non-land persona is shown a land-only string on any of them;
 *   3. the sample-data sentence's counts equal the REAL seeder fixtures for
 *      all 15 business types (the counts are read from buildSampleFixtures);
 *   4. Today's first-deal card renders the persona's own empty-list step,
 *      and renders nothing for a note persona;
 *   5. the Finance note-ledger rule never hides a book that has notes;
 *   6. the consumer files no longer carry the land literals (defence in
 *      depth — the behavioural proof is 1-5).
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => ({}) }));

const h = vi.hoisted(() => ({ persona: "land_investor" as string }));
vi.mock("../../client/src/hooks/use-persona", async () => {
  const vocab = await import("../../client/src/lib/personaVocabulary");
  return {
    usePersona: () => h.persona,
    useTerm: (key: any) => vocab.getTerm(key, h.persona as any),
    useVocabulary: () => (key: any) => vocab.getTerm(key, h.persona as any),
  };
});
vi.mock("../../client/src/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ open: vi.fn() }) }));

import { getTerm } from "../../client/src/lib/personaVocabulary";
import {
  financeFirstTabLabel,
  financeShowsNoteLedger,
  firstDealLadderFits,
  isNoteBookPersona,
  sampleSetDescription,
} from "../../client/src/lib/personaFit";
import { BUSINESS_TYPES, BUSINESS_TYPE_TO_PERSONA, type BusinessType } from "../../shared/models/persona-mapping";
import { SAMPLE_SET_COUNTS } from "../../shared/onboarding/sampleSetCounts";
import { buildSampleFixtures } from "../../server/services/onboarding/sampleSeeder";
import { FirstDealCard } from "../../client/src/components/today/FirstDealCard";
import { stripComments } from "../helpers/stripComments";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT = path.resolve(__dirname, "../..");
const src = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

const CORE: Array<[BusinessType, string]> = [
  ["buy_and_hold", "landlord"],
  ["land_flipper", "land_investor"],
  ["tax_lien_deed", "tax_delinquent"],
  ["note_investor", "note_investor"],
  ["residential_wholesaler", "wholesaler"],
];

describe("the five core business types resolve to the personas the registry names", () => {
  it.each(CORE)("%s -> %s", (bt, persona) => {
    expect(BUSINESS_TYPE_TO_PERSONA[bt]).toBe(persona);
  });
});

describe("each surface speaks the persona's own words (registry projection)", () => {
  const NON_LAND = CORE.filter(([, p]) => p !== "land_investor").map(([, p]) => p as any);

  it("sidebar brand subtitle: the land line is land's alone", () => {
    expect(getTerm("brand.subtitle", "land_investor")).toBe("Land Investor OS");
    for (const p of NON_LAND) expect(getTerm("brand.subtitle", p), p).not.toBe("Land Investor OS");
    expect(getTerm("brand.subtitle", "note_investor")).toBe("Note Investor OS");
    expect(getTerm("brand.subtitle", "wholesaler")).toBe("Wholesaler OS");
    expect(getTerm("brand.subtitle", "landlord")).toBe("Landlord OS");
    expect(getTerm("brand.subtitle", "tax_delinquent")).toBe("Tax-Lien Investor OS");
  });

  it("Map's /properties child is not 'Inventory' for a persona whose registry word differs", () => {
    expect(getTerm("nav.inventory", "land_investor")).toBe("Inventory");
    expect(getTerm("nav.inventory", "note_investor")).toBe("Collateral");
    expect(getTerm("nav.inventory", "wholesaler")).toBe("Subject properties");
    expect(getTerm("nav.inventory", "tax_delinquent")).toBe("Properties");
    expect(getTerm("nav.inventory", "landlord")).toBe("Rentals");
    // It tracks the registry's own plural for the property entity, except land's "Inventory".
    for (const p of ["note_investor", "wholesaler", "tax_delinquent", "landlord"] as const) {
      expect(getTerm("nav.inventory", p)).toBe(getTerm("entity.property.plural", p));
    }
  });

  it("Pax door: a non-land persona is not asked to draft a blind offer on a lead", () => {
    for (const p of NON_LAND) {
      expect(getTerm("pax.prompt.action", p), p).not.toBe("Draft a blind offer on my hottest lead");
      expect(getTerm("pax.prompt.question", p), p).not.toBe("Which of my leads went quiet this week?");
    }
    expect(getTerm("pax.prompt.action", "note_investor")).toMatch(/delinquency ladder/);
    expect(getTerm("pax.prompt.action", "wholesaler")).toMatch(/buy box/);
    expect(getTerm("pax.prompt.action", "tax_delinquent")).toMatch(/tax certificates/);
    expect(getTerm("pax.prompt.action", "landlord")).toMatch(/rent/);
  });

  it("Finance header, heading and Notes tab: only the note book and land say 'notes' / 'The paper side'", () => {
    for (const p of ["note_investor", "land_investor"] as const) {
      expect(getTerm("finance.subtitle", p)).toMatch(/Your notes, portfolio health/);
      expect(getTerm("finance.heading", p)).toBe("The paper side.");
      expect(financeFirstTabLabel(p)).toBe("Notes");
    }
    for (const p of ["landlord", "tax_delinquent", "wholesaler"] as const) {
      expect(getTerm("finance.subtitle", p), p).not.toMatch(/notes/i);
      expect(getTerm("finance.heading", p), p).not.toMatch(/paper/i);
      expect(getTerm("finance.heading.soft", p), p).not.toMatch(/notes|statements/i);
      expect(financeFirstTabLabel(p), p).toBe("Overview");
    }
  });

  it("/notes empty state: a note investor's book is acquired, not serviced", () => {
    expect(getTerm("notes.empty.headline", "note_investor")).toBe("No acquired notes yet");
    expect(getTerm("notes.empty.subtitle", "note_investor")).not.toMatch(/borrower payment reminder|originate/i);
    expect(getTerm("notes.empty.headline", "note_servicer")).toBe("No notes serviced yet");
  });

  it("first-deal import step: tax, wholesaler and rental owners are not told to import a 'county list' of owners", () => {
    expect(getTerm("firstdeal.import.detail", "land_investor")).toMatch(/county list/);
    expect(getTerm("firstdeal.import.detail", "tax_delinquent")).toMatch(/delinquent-tax list/);
    expect(getTerm("firstdeal.import.detail", "wholesaler")).toMatch(/seller list/);
    expect(getTerm("firstdeal.import.detail", "landlord")).toMatch(/seller list/);
    for (const p of ["wholesaler", "landlord"] as const) {
      expect(getTerm("firstdeal.import.detail", p), p).not.toMatch(/county list/);
    }
  });
});

describe("the onboarding sample sentence states what the seeder really loads", () => {
  it.each(BUSINESS_TYPES as readonly BusinessType[])("%s: SAMPLE_SET_COUNTS equals the real fixtures", (bt) => {
    const f: any = buildSampleFixtures(1, bt);
    expect(SAMPLE_SET_COUNTS[bt]).toEqual({
      leads: f.leads.length,
      properties: f.properties.length,
      deals: f.deals.length,
      notes: (f.notes ?? []).length,
    });
  });

  it("names the measured counts in the persona's words, and never the old '2 to 5 sample leads'", () => {
    const note = sampleSetDescription("note_investor", "note_investor");
    expect(note).toContain("4 note opportunities");
    expect(note).toContain("3 notes");
    expect(note).not.toMatch(/2 to 5|sample leads/);
    const bh = sampleSetDescription("buy_and_hold", "landlord");
    expect(bh).toContain("2 leads");
    expect(bh).toContain("2 rentals");
    expect(bh).not.toMatch(/\bnotes?\b/);
    const land = sampleSetDescription("land_flipper", "land_investor");
    expect(land).toContain("5 leads");
  });
});

describe("Finance's note-ledger rule never hides a book that has notes", () => {
  it("note personas and land always; others only once a note exists", () => {
    for (const p of ["note_investor", "note_originator", "note_servicer", "land_investor"] as const) {
      expect(financeShowsNoteLedger(p, 0), p).toBe(true);
    }
    for (const p of ["landlord", "tax_delinquent", "wholesaler", "fix_flipper", "subdivider"] as const) {
      expect(financeShowsNoteLedger(p, 0), `${p} with no notes`).toBe(false);
      expect(financeShowsNoteLedger(p, 1), `${p} with a note`).toBe(true);
    }
    expect(isNoteBookPersona("note_investor")).toBe(true);
    expect(isNoteBookPersona("landlord")).toBe(false);
  });
});

describe("Today's first-deal card, rendered", () => {
  let root: Root;
  let el: HTMLElement;
  let qc: QueryClient;
  const importStep = {
    step: "import", ordinal: 1, title: "Bring in your first list",
    detail: "There are no owners on your list yet. Import a county list or a spreadsheet from another tool.",
    cta: { label: "Import a list", href: "/leads?import=1" }, checklist: null,
    day: 1, withinProgram: true, evidence: { leads: 0, outreachSent: 0, repliedLeads: 0, closedDeals: 0 },
  };

  beforeEach(() => {
    el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    qc.setQueryData(["/api/today/first-deal"], importStep);
  });
  afterEach(() => {
    act(() => root.unmount());
    el.remove();
  });

  const render = async (persona: string) => {
    h.persona = persona;
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <FirstDealCard />
        </QueryClientProvider>,
      );
    });
    return el.textContent ?? "";
  };

  it("a wholesaler is told to bring in a SELLER list, not a county list of owners", async () => {
    const text = await render("wholesaler");
    expect(text).toContain("Bring in your first seller list");
    expect(text).toContain("Import a seller list");
    expect(text).not.toContain("county list");
  });

  it("a tax investor is told to import a delinquent-tax list", async () => {
    const text = await render("tax_delinquent");
    expect(text).toContain("delinquent-tax list");
  });

  it("a note investor does not see the outbound-acquisition ladder at all", async () => {
    const text = await render("note_investor");
    expect(text).toBe("");
    expect(firstDealLadderFits("note_investor")).toBe(false);
  });

  it("a land investor still sees the original step, unchanged", async () => {
    const text = await render("land_investor");
    expect(text).toContain("Bring in your first list");
    expect(text).toContain("Import a county list");
  });
});

describe("the consumer files no longer carry the land literals (defence in depth)", () => {
  it("sidebar: brand line and Inventory child read the registry", () => {
    const s = src("client/src/components/layout-sidebar.tsx");
    expect(s).not.toContain("Land Investor OS");
    expect(s).toMatch(/termKey:\s*"nav\.inventory"/);
  });
  it("pax door, money door, finance page, notes page, maps page, onboarding read the registry", () => {
    expect(src("client/src/pages/pax.tsx")).not.toContain("Draft a blind offer on my hottest lead");
    expect(src("client/src/pages/money.tsx")).not.toContain("Your notes, portfolio health");
    expect(src("client/src/pages/finance.tsx")).not.toContain("The paper side.");
    expect(src("client/src/pages/notes.tsx")).not.toContain("No notes serviced yet");
    expect(src("client/src/pages/maps.tsx")).not.toMatch(/on the Inventory page/);
    expect(src("client/src/pages/onboarding-v2.tsx")).not.toContain("2 to 5");
  });
  it("the Finance outcome label no longer says 'that parcel's purchase price' to every persona", () => {
    expect(src("shared/outcomes/customerOutcome.ts")).not.toContain("that parcel's purchase");
  });
});
