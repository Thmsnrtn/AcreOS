/**
 * Onboarding wizard logic — founder ruling #12(b) (tailored / skippable /
 * re-runnable onboarding for all 15 verticals).
 *
 * Pins the per-vertical config the wizard (client/src/pages/onboarding-v2.tsx)
 * is driven by:
 *   1. Every one of the 15 registry verticals (shared/business-types.ts) has
 *      a config entry — exactly, no extras, no gaps.
 *   2. Every finishing destination (and note-role job link) is a REAL route
 *      registered in client/src/App.tsx — no dead-end finishes.
 *   3. Tailoring is real: the ruling's named examples speak their vertical's
 *      language and land on the right surface.
 *   4. Re-run prefill never silently flips the org back to the land_flipper
 *      default — unknown/missing stored values yield null (no prefill), and
 *      a stored valid vertical is honored verbatim.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import { BUSINESS_TYPE_IDS } from "@shared/business-types";
import {
  VERTICAL_ONBOARDING,
  NOTE_ROLE_DATA_OVERRIDES,
  type OnboardingVerticalsData,
} from "@/data/onboarding-verticals-data";
import {
  getVerticalOnboarding,
  getDataStepCopy,
  resolveWizardPrefill,
} from "@/lib/onboarding-verticals";

/** The selectors run over the served asset's shape; in tests the asset's
 * source module supplies the same object synchronously. */
const DATA: OnboardingVerticalsData = {
  verticals: VERTICAL_ONBOARDING,
  noteRoleOverrides: NOTE_ROLE_DATA_OVERRIDES,
};

const appTsx = readFileSync(
  path.resolve(__dirname, "../../client/src/App.tsx"),
  "utf8",
);

/** True when App.tsx registers the route (query/hash stripped). */
function isRegisteredRoute(href: string): boolean {
  const routePath = href.split(/[?#]/)[0];
  return appTsx.includes(`path="${routePath}"`);
}

describe("VERTICAL_ONBOARDING — 15-vertical coverage", () => {
  it("covers every registry vertical, exactly", () => {
    const configured = Object.keys(VERTICAL_ONBOARDING).sort();
    const registry = [...BUSINESS_TYPE_IDS].sort();
    expect(configured).toEqual(registry);
  });

  it("every entry has non-empty tailored copy and a finish destination", () => {
    for (const id of BUSINESS_TYPE_IDS) {
      const v = VERTICAL_ONBOARDING[id];
      expect(v.noun.length, id).toBeGreaterThan(0);
      expect(v.dataTitle[0].length, id).toBeGreaterThan(0);
      expect(v.dataTitle[1].length, id).toBeGreaterThan(0);
      expect(v.dataSub.length, id).toBeGreaterThan(20);
      expect(v.finish.path.startsWith("/"), id).toBe(true);
      expect(v.finish.cta.length, id).toBeGreaterThan(0);
      expect(v.finish.blurb.length, id).toBeGreaterThan(20);
    }
  });

  it("every finishing destination is a route registered in App.tsx", () => {
    for (const id of BUSINESS_TYPE_IDS) {
      const { path: dest } = VERTICAL_ONBOARDING[id].finish;
      expect(isRegisteredRoute(dest), `${id} → ${dest}`).toBe(true);
    }
  });

  it("every note-role job link points at a registered route", () => {
    for (const [role, o] of Object.entries(NOTE_ROLE_DATA_OVERRIDES)) {
      expect(isRegisteredRoute(o.jobHref), `${role} → ${o.jobHref}`).toBe(true);
    }
  });
});

describe("Tailoring — the ruling's named examples", () => {
  it("tax_lien_deed speaks certificates and finishes on the redemption clock", () => {
    const v = VERTICAL_ONBOARDING.tax_lien_deed;
    expect(v.noun).toBe("certificates");
    expect(v.dataSub.toLowerCase()).toContain("certificate");
    expect(v.finish.path).toBe("/redemption-clock");
  });

  it("buy_and_hold speaks rentals and finishes on the rent roll", () => {
    const v = VERTICAL_ONBOARDING.buy_and_hold;
    expect(v.noun).toBe("rentals");
    expect(v.dataSub.toLowerCase()).toMatch(/rent/);
    expect(v.finish.path).toBe("/rent-roll");
  });

  it("short_term_rental finishes on the Bookings tab and no longer says RangeMeridian only models term leases (STR-DEF-1)", () => {
    const v = VERTICAL_ONBOARDING.short_term_rental;
    expect(v.finish.path).toBe("/leases?tab=bookings");
    const copy = `${v.dataSub} ${v.finish.blurb}`.toLowerCase();
    expect(copy).toContain("bookings");
    expect(copy).not.toContain("models term leases");
    expect(copy).not.toContain("mid-term");
    // The honest no-sync line stays: there is no live channel sync.
    expect(copy).toMatch(/no live (airbnb\/vrbo|channel) sync/);
  });

  it("note_investor finishes on the Finance door (note book)", () => {
    expect(VERTICAL_ONBOARDING.note_investor.finish.path).toBe("/money");
  });

  it("subdivider keeps its own identity (the W2.5 orphan can't regress)", () => {
    const v = VERTICAL_ONBOARDING.subdivider;
    expect(v.dataSub.toLowerCase()).toMatch(/parcel|lot|acreage/);
    expect(v.finish.path).toBe("/maps");
  });

  it("data-step copy differs across verticals (no one-size-fits-all)", () => {
    // Every one of the 15 has its own heading and its own subcopy. Until
    // 2026-12-04 land_flipper and agent_investor shared the product-generic
    // heading, and Land — a launch vertical — carried generic subcopy too.
    const subs = BUSINESS_TYPE_IDS.map((id) => VERTICAL_ONBOARDING[id].dataSub);
    const titles = BUSINESS_TYPE_IDS.map((id) => VERTICAL_ONBOARDING[id].dataTitle.join(" "));
    expect(BUSINESS_TYPE_IDS.length).toBe(15);
    expect(new Set(subs).size).toBe(15);
    expect(new Set(titles).size).toBe(15);
  });

  it("no vertical's data step is headed by the product instead of the vertical's job", () => {
    for (const id of BUSINESS_TYPE_IDS) {
      const heading = VERTICAL_ONBOARDING[id].dataTitle.join(" ");
      expect(heading, id).not.toMatch(/range\s*meridian|eighty\s*chains|acreos/i);
    }
  });

  it("no data-step copy states how many sample leads will load — the seed's own count is the only number shown", () => {
    // Two entries promised "50 realistic seller leads"; the seed loads 2 to 5
    // per vertical (server/services/onboarding/sampleSeeder.ts) and the reveal
    // step prints the seed response's real count. A number here can only drift.
    const texts = [
      ...BUSINESS_TYPE_IDS.flatMap((id) => [VERTICAL_ONBOARDING[id].dataSub, VERTICAL_ONBOARDING[id].dataTitle.join(" ")]),
      ...Object.values(NOTE_ROLE_DATA_OVERRIDES).flatMap((o) => [o.dataSub, o.dataTitle.join(" ")]),
    ];
    // 15 verticals × 2 + 2 note-role overrides × 2 = 34. The count was 36
    // until the service override was pulled (founder ruling 2026-12-08,
    // claims pass PR #1234 call 8).
    expect(texts.length).toBe(34);
    for (const t of texts) expect(t, t).not.toMatch(/\d/);
  });

  it("land_flipper speaks land: its job, its loop, and where the loop starts", () => {
    const v = VERTICAL_ONBOARDING.land_flipper;
    expect(v.dataTitle.join(" ").toLowerCase()).toMatch(/seller/);
    expect(v.dataSub).toMatch(/^Your job is raw land/);
    expect(v.dataSub.toLowerCase()).toMatch(/parcel/);
    expect(v.dataSub.toLowerCase()).toMatch(/blind offer/);
    expect(v.dataSub.toLowerCase()).toMatch(/resale|resold/);
    // What the generic copy described instead: the product's own furniture.
    expect(v.dataSub).not.toMatch(/Decision Queue|Morning Brief|Cash Strip/);
  });
});

describe("getDataStepCopy — note-role fork", () => {
  it("note_investor forks per role with a real first-job link", () => {
    const invest = getDataStepCopy(DATA, "note_investor", "invest");
    const originate = getDataStepCopy(DATA, "note_investor", "originate");
    expect(invest.jobHref).toBe("/notes?action=new");
    // 2026-12-21: was the tax settings tab, under "Set origination terms". No
    // default rate or term exists there or anywhere; the note form asks for both.
    expect(originate.jobHref).toBe("/finance?action=new");
    expect(`${originate.dataSub} ${originate.jobLabel}`).not.toMatch(/default rate|origination terms/i);
    expect(invest.dataSub).not.toBe(originate.dataSub);
  });

  it("the pulled service role resolves to the invest override (founder ruling 2026-12-08)", () => {
    // The servicing-for-others override is pulled until the feature and
    // its (f) pass exist (claims pass, PR #1234 call 8): no override is
    // registered for "service", so a stored service role gets the invest
    // copy through the selector fallback — never servicing-for-others
    // promises (fee & escrow handling, escrow tracking).
    expect(DATA.noteRoleOverrides.service).toBeUndefined();
    const service = getDataStepCopy(DATA, "note_investor", "service");
    expect(service).toEqual(getDataStepCopy(DATA, "note_investor", "invest"));
    expect(service.dataSub).not.toMatch(/servicing notes for others|fee & escrow|escrow tracking/i);
  });

  // 2027-01-02: "carry no job link" was the defect. The tax type said "bring in
  // your certificates" and its only import button opened the lead importer.
  it("non-note verticals ignore noteRole and carry their own job, not a note job", () => {
    const copy = getDataStepCopy(DATA, "tax_lien_deed", "originate");
    expect(copy.dataSub).toBe(VERTICAL_ONBOARDING.tax_lien_deed.dataSub);
    expect(copy.jobLabel).toBe("Import your certificates");
    expect(copy.jobHref).toBe("/redemption-clock?import=1");
    expect(copy.leadImport).toBe(false);
    expect(copy).toEqual(getDataStepCopy(DATA, "tax_lien_deed", "invest"));
  });
});

describe("getVerticalOnboarding — unknown input", () => {
  it("falls back to land_flipper copy for unknown/missing types", () => {
    expect(getVerticalOnboarding(DATA, undefined)).toBe(VERTICAL_ONBOARDING.land_flipper);
    expect(getVerticalOnboarding(DATA, null)).toBe(VERTICAL_ONBOARDING.land_flipper);
    expect(getVerticalOnboarding(DATA, "not_a_type")).toBe(VERTICAL_ONBOARDING.land_flipper);
  });

  it("returns the exact entry for every valid id", () => {
    for (const id of BUSINESS_TYPE_IDS) {
      expect(getVerticalOnboarding(DATA, id)).toBe(VERTICAL_ONBOARDING[id]);
    }
  });
});

describe("resolveWizardPrefill — re-run must never flip the org's type", () => {
  it("missing/garbage stored data yields NO prefill (nulls, not defaults)", () => {
    expect(resolveWizardPrefill(undefined)).toEqual({ businessType: null, noteRole: null });
    expect(resolveWizardPrefill(null)).toEqual({ businessType: null, noteRole: null });
    expect(resolveWizardPrefill({})).toEqual({ businessType: null, noteRole: null });
    expect(resolveWizardPrefill({ businessType: 42, noteRole: {} })).toEqual({
      businessType: null,
      noteRole: null,
    });
    expect(
      resolveWizardPrefill({ businessType: "vacation_rental", noteRole: "landlord" }),
    ).toEqual({ businessType: null, noteRole: null });
  });

  it("every stored valid vertical is honored verbatim (incl. subdivider)", () => {
    for (const id of BUSINESS_TYPE_IDS) {
      expect(resolveWizardPrefill({ businessType: id }).businessType).toBe(id);
    }
  });

  it("stored noteRole survives a reset round-trip", () => {
    const prefill = resolveWizardPrefill({
      businessType: "note_investor",
      noteRole: "originate",
    });
    expect(prefill).toEqual({ businessType: "note_investor", noteRole: "originate" });
  });

  it("never returns the land_flipper default unless it was actually stored", () => {
    expect(resolveWizardPrefill({ businessType: "tax_lien_deed" }).businessType).toBe(
      "tax_lien_deed",
    );
    expect(resolveWizardPrefill({ businessType: "" }).businessType).toBeNull();
    expect(resolveWizardPrefill({ businessType: "land_flipper" }).businessType).toBe(
      "land_flipper",
    );
  });
});

describe("skip + re-run wiring (source-pinned)", () => {
  const wizardSrc = readFileSync(
    path.resolve(__dirname, "../../client/src/pages/onboarding-v2.tsx"),
    "utf8",
  );
  const settingsSrc = readFileSync(
    path.resolve(__dirname, "../../client/src/pages/settings.tsx"),
    "utf8",
  );

  it("the wizard calls POST /api/onboarding/skip (the route has a caller now)", () => {
    expect(wizardSrc).toContain('"/api/onboarding/skip"');
    expect(wizardSrc).toContain('data-testid="button-skip-onboarding"');
  });

  it("Settings re-run calls reset and routes straight to the wizard", () => {
    expect(settingsSrc).toContain('"/api/onboarding/reset"');
    expect(settingsSrc).toContain('setLocation("/onboarding-v2")');
    // Honest labeling: the button re-runs onboarding, not a "tour".
    expect(settingsSrc).not.toContain("Restart Tour");
  });

  it("the dead use-tour stub is gone", () => {
    expect(() =>
      readFileSync(path.resolve(__dirname, "../../client/src/hooks/use-tour.ts")),
    ).toThrow();
  });
});
