/**
 * D11 front-door fix 2 (and the 2026-12-08 tax / buy-and-hold / wholesale
 * extension) — who is presented Today's first-value CTA, and what it says. The browser proof (it is on the first screen, it opens the
 * note-tape import, it leaves once a note exists) is
 * tests/e2e-mobile/today-first-value-cta.spec.ts; this pins the decision.
 */
import { describe, expect, it } from "vitest";
import {
  FIRST_CERTIFICATE_CTA,
  FIRST_LEASE_CTA,
  FIRST_OFFER_CTA,
  FIRST_TAPE_CTA,
  FIRST_UNDERWRITTEN_DEAL_CTA,
  firstObjectAudienceFor,
  firstObjectCtaFor,
  firstOfferCtaFor,
  firstValueCtaFor,
} from "../../client/src/components/today/FirstValueCta";

describe("firstValueCtaFor", () => {
  it("presents the pinned copy, verbatim, to a note investor with an empty book", () => {
    const cta = firstValueCtaFor("note_investor", 0);
    expect(cta).not.toBeNull();
    // Pinned by UI design §4.1 — a paraphrase here means the product copy drifted.
    expect(cta!.label).toBe("Import your first tape");
    // /notes?action=new opens NotesImportDialog with intent "acquired": the note-tape import.
    expect(cta!.href).toBe("/notes?action=new");
  });

  it("is gone once one acquired note is on the book", () => {
    expect(firstValueCtaFor("note_investor", 1)).toBeNull();
    expect(firstValueCtaFor("note_investor", 250)).toBeNull();
  });

  it("never flashes before the book's size is known", () => {
    expect(firstValueCtaFor("note_investor", undefined)).toBeNull();
    expect(firstValueCtaFor("note_investor", null)).toBeNull();
  });

  it("is not presented to any other persona", () => {
    for (const persona of [
      "land_investor",
      "land_flipper",
      "wholesaler",
      "subdivider",
      "note_originator",
      "note_servicer",
      "tax_delinquent",
      undefined,
      null,
    ]) {
      expect(firstValueCtaFor(persona as string | undefined, 0), String(persona)).toBeNull();
    }
  });

  it("makes no experience claim (D17) and names no send (D6)", () => {
    expect(FIRST_TAPE_CTA.label).not.toMatch(/investors like you|\d|success|send|email/i);
  });
});

describe("firstOfferCtaFor (land)", () => {
  it("presents the pinned copy and the wizard to a land flipper with no offer", () => {
    expect(firstOfferCtaFor("land_investor", "land_flipper", false)).toEqual({
      label: "Make your first offer",
      href: "/blind-offer-wizard",
    });
    expect(firstOfferCtaFor("land_investor", "hybrid", false)).toBe(FIRST_OFFER_CTA);
  });
  it("is gone once an offer exists, and never flashes before it is known", () => {
    expect(firstOfferCtaFor("land_investor", "land_flipper", true)).toBeNull();
    expect(firstOfferCtaFor("land_investor", "land_flipper", undefined)).toBeNull();
  });
  it("is not presented to other business types or personas", () => {
    for (const bt of ["note_investor", "residential_wholesaler", "commercial", "agent_investor", "fix_and_flip", undefined]) {
      expect(firstOfferCtaFor("land_investor", bt, false), String(bt)).toBeNull();
    }
    for (const persona of ["note_investor", "wholesaler", undefined]) {
      expect(firstOfferCtaFor(persona, "land_flipper", false), String(persona)).toBeNull();
    }
  });
});

// ── 2026-12-08 ratification: tax, buy-and-hold, wholesale ──────────────────
describe("firstObjectCtaFor (certificate, lease, underwritten deal)", () => {
  const none = { hasCertificate: false, hasLease: false, hasUnderwrittenDeal: false };
  const all = { hasCertificate: true, hasLease: true, hasUnderwrittenDeal: true };

  it("each audience gets its own pinned copy and its real flow, verbatim", () => {
    expect(firstObjectCtaFor("tax_delinquent", "tax_lien_deed", none)).toBe(FIRST_CERTIFICATE_CTA);
    expect(FIRST_CERTIFICATE_CTA).toEqual({ label: "Add your first certificate", href: "/redemption-clock?action=new" });
    expect(firstObjectCtaFor("landlord", "buy_and_hold", none)).toBe(FIRST_LEASE_CTA);
    expect(FIRST_LEASE_CTA).toEqual({ label: "Set up your first lease", href: "/leases" });
    expect(firstObjectCtaFor("wholesaler", "residential_wholesaler", none)).toBe(FIRST_UNDERWRITTEN_DEAL_CTA);
    expect(FIRST_UNDERWRITTEN_DEAL_CTA).toEqual({ label: "Underwrite your first deal", href: "/deals?action=new" });
  });

  it("reads only its own audience's answer", () => {
    // The certificate exists but no lease: the landlord is still asked, the tax operator is not.
    const certOnly = { hasCertificate: true, hasLease: false, hasUnderwrittenDeal: false };
    expect(firstObjectCtaFor("tax_delinquent", "tax_lien_deed", certOnly)).toBeNull();
    expect(firstObjectCtaFor("landlord", "buy_and_hold", certOnly)).toBe(FIRST_LEASE_CTA);
    expect(firstObjectCtaFor("wholesaler", "residential_wholesaler", certOnly)).toBe(FIRST_UNDERWRITTEN_DEAL_CTA);
  });

  it("is gone once the first object exists", () => {
    for (const [p, bt] of [["tax_delinquent", "tax_lien_deed"], ["landlord", "buy_and_hold"], ["wholesaler", "residential_wholesaler"]]) {
      expect(firstObjectCtaFor(p, bt, all), p).toBeNull();
    }
  });

  it("never flashes before the answer is known (loading, failed, or a role the clock refuses)", () => {
    for (const [p, bt] of [["tax_delinquent", "tax_lien_deed"], ["landlord", "buy_and_hold"], ["wholesaler", "residential_wholesaler"]]) {
      expect(firstObjectCtaFor(p, bt, undefined), p).toBeNull();
      expect(firstObjectCtaFor(p, bt, null), p).toBeNull();
      expect(firstObjectCtaFor(p, bt, {}), p).toBeNull();
    }
    // The server answers null for a role the redemption clock would refuse.
    expect(firstObjectCtaFor("tax_delinquent", "tax_lien_deed", { ...none, hasCertificate: null })).toBeNull();
  });

  it("is not presented to any other persona", () => {
    for (const persona of ["note_investor", "land_investor", "fix_flipper", "subdivider", "note_originator", "note_servicer", undefined, null]) {
      expect(firstObjectCtaFor(persona as string | undefined, "buy_and_hold", none), String(persona)).toBeNull();
      expect(firstObjectAudienceFor(persona as string | undefined, "buy_and_hold"), String(persona)).toBeNull();
    }
  });

  it("the lease CTA is buy-and-hold only (the ratified audience), and needs the business type known", () => {
    for (const bt of ["short_term_rental", "multifamily", "mobile_home", "land_flipper", undefined, null]) {
      expect(firstObjectCtaFor("landlord", bt, none), String(bt)).toBeNull();
    }
  });

  it("makes no experience claim (D17) and names no send (D6)", () => {
    for (const c of [FIRST_CERTIFICATE_CTA, FIRST_LEASE_CTA, FIRST_UNDERWRITTEN_DEAL_CTA, FIRST_OFFER_CTA]) {
      expect(c.label).not.toMatch(/investors like you|\d|success|send|email|text/i);
    }
  });
});
