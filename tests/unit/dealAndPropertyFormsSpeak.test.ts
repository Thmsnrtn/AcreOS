/**
 * Staging walk 2026-12-04 (build 5317b6f0) — the Deals "New assignment" form.
 *
 *   D1  empty submit printed "Invalid input: expected number, received
 *       undefined" under Subject property.
 *   D2  offer -100 → pressing Create did nothing (a native min="0" blocked the
 *       submit before any message could show).
 *   D3  an offer date of 2026-12-05 with a target closing of 2026-11-01 was
 *       accepted — POST 201.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { dealCreateFormSchema } from "@shared/forms/entity-forms";
import { insertDealSchema } from "@shared/forms/deal";
import { stripComments } from "../helpers/stripComments";

const read = (rel: string) => stripComments(readFileSync(resolve(__dirname, "../..", rel), "utf8"));
const messages = (v: unknown) => {
  const r = dealCreateFormSchema.safeParse(v);
  return r.success ? {} : Object.fromEntries(r.error.issues.map((i) => [String(i.path[0]), i.message]));
};
const BASE = { propertyId: 12, type: "acquisition", status: "negotiating" };

describe("Deals → New assignment", () => {
  it("D1: an empty submit names the field and says what to do — not schema text", () => {
    const m = messages({ status: "negotiating", type: "acquisition" });
    expect(m.propertyId).toBe("Choose the property this is for.");
    // the row schema this form used to resolve against — the defect, pinned
    const old = insertDealSchema.safeParse({ status: "negotiating", type: "acquisition" });
    expect(old.success).toBe(false);
    expect(old.success ? "" : old.error.issues[0].message).toMatch(/Invalid input: expected number, received undefined/);
  });

  it("D2: a negative offer is refused with a sentence (and the form no longer lets the browser swallow it)", () => {
    expect(messages({ ...BASE, offerAmount: "-100" }).offerAmount).toBe("Enter the offer as an amount of $0 or more, or leave it blank.");
    expect(messages({ ...BASE, offerAmount: "abc" }).offerAmount).toMatch(/amount of \$0 or more/);
    expect(messages({ ...BASE, offerAmount: "" })).toEqual({});
    expect(messages({ ...BASE, offerAmount: "5000" })).toEqual({});
    const form = read("client/src/pages/deals.tsx");
    const dealForm = form.slice(form.indexOf("function DealForm("));
    expect(dealForm).toMatch(/<form\b[^>]*\bnoValidate\b/);
  });

  it("D3: a target closing before the offer date is refused with a sentence", () => {
    const offerDate = new Date("2026-12-05T00:00:00Z");
    const m = messages({ ...BASE, offerDate, closingDate: new Date("2026-11-01T00:00:00Z") });
    expect(m.closingDate).toMatch(/can't be before the offer date/);
    expect(messages({ ...BASE, offerDate, closingDate: offerDate })).toEqual({});
    expect(messages({ ...BASE, offerDate, closingDate: new Date("2027-01-15T00:00:00Z") })).toEqual({});
    expect(messages({ ...BASE, closingDate: new Date("2026-11-01T00:00:00Z") })).toEqual({});
  });
});
