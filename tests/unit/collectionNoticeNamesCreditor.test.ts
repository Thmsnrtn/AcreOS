/**
 * A borrower notice names its creditor, or it is not built (bar (f) N-G9).
 *
 * THE DEFECT IT GUARDS
 * With a blank lender name, borrowerNotices.ts signed every past-due, final
 * and demand notice "Your note servicer": a collection notice from nobody,
 * which the borrower cannot act on and which leaves the lender exposed.
 *
 * POPULATION: every exported `build*` function in borrowerNotices.ts, derived
 * from the source (vacuity ≥ 3), times every stage, times each unnamed input.
 * Adding a fourth builder enrols it here automatically.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as notices from "../../server/services/borrowerNotices";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const SRC = fs.readFileSync(path.join(ROOT, "server/services/borrowerNotices.ts"), "utf-8");

const BUILDERS = [...stripComments(SRC).matchAll(/export function (build\w+)\s*\(/g)].map((m) => m[1]);
const STAGES = ["upcoming", "due", "late", "final_warning", "demand_letter"] as const;
const AMOUNT: notices.BorrowerNoticeAmount = { paymentsCents: 25_000, lateFeesCents: 0, several: false, partPaid: false };
const UNNAMED = [undefined, null, "", "   "];

type Builder = (stage: (typeof STAGES)[number], input: notices.BorrowerNoticeInput) => unknown;
const builder = (name: string) => (notices as unknown as Record<string, Builder>)[name];

function textOf(out: unknown): string {
  return JSON.stringify(out);
}

describe("population", () => {
  it("finds every builder (vacuity: at least the three known)", () => {
    expect(BUILDERS.length).toBeGreaterThanOrEqual(3);
    for (const known of ["buildBorrowerNotice", "buildBorrowerLetter", "buildBorrowerSmsText"]) {
      expect(BUILDERS).toContain(known);
    }
    for (const name of BUILDERS) expect(typeof builder(name)).toBe("function");
  });
});

describe("an unnamed lender refuses the notice", () => {
  for (const name of BUILDERS) {
    for (const stage of STAGES) {
      it(`${name}(${stage}) throws LenderIdentityMissingError for every unnamed input`, () => {
        for (const lenderName of UNNAMED) {
          let thrown: unknown = null;
          try {
            builder(name)(stage, { daysLate: 40, amountDue: AMOUNT, lenderName, borrowerName: "Pat" });
          } catch (e) {
            thrown = e;
          }
          // Matched by its code, not its class: the class is module-private
          // (nothing outside borrowerNotices.ts constructs or catches it).
          expect(thrown, `lenderName=${JSON.stringify(lenderName)}`).toMatchObject({
            name: "LenderIdentityMissingError",
            code: "LENDER_IDENTITY_MISSING",
          });
          expect((thrown as Error).message).toMatch(/must name the creditor/);
        }
      });
    }
  }
});

describe("a named lender signs the notice", () => {
  for (const name of BUILDERS) {
    for (const stage of STAGES) {
      it(`${name}(${stage}) carries the lender's name and no generic sender`, () => {
        const out = builder(name)(stage, { daysLate: 40, amountDue: AMOUNT, lenderName: "  Acme Land LLC ", borrowerName: "Pat" });
        const text = textOf(out);
        expect(text).toContain("Acme Land LLC");
        expect(text).not.toMatch(/note servicer/i);
      });
    }
  }
});

describe("no generic creditor survives in the notice source", () => {
  it("borrowerNotices.ts holds no 'Your note servicer' fallback in code", () => {
    expect(stripComments(SRC)).not.toMatch(/note servicer/i);
  });
});
