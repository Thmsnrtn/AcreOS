/**
 * Creative-finance defect cures CF-DEF-1..4. Each test drives the governed
 * behaviour, not the presence of a name.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";
import { originateBodySchema } from "../../server/services/notes/originateBody";
import { deriveServicedDelinquency } from "../../server/services/notes/servicedDelinquency";
import { checkDoddFrankCompliance } from "../../server/services/doddFrankChecker";
import { buildSampleFixtures } from "../../server/services/onboarding/sampleSeeder";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: {} }));

// The exact payload client/src/components/AtrGate.tsx sends (no attestor).
const CLIENT_ATR = {
  currentOrReasonablyExpectedIncomeCents: 600000,
  currentEmploymentStatus: "employed",
  monthlyMortgagePaymentCents: 150000,
  monthlyPaymentSimultaneousLoansCents: 0,
  monthlyPaymentMortgageRelatedObligationsCents: 20000,
  currentDebtObligationsAlimonyChildSupportCents: 10000,
  monthlyDtiOrResidualIncomeCents: 30,
  creditHistorySummary: "no delinquencies",
  verificationDocuments: [
    { factor: "factor_i_income", documentType: "pay_stub", receivedDate: "2026-11-01" },
  ],
  qmClassification: null,
  attestationText: "I attest.",
};

describe("CF-DEF-2: ATR route contract takes no attestor from the client", () => {
  it("accepts the payload the client actually sends", () => {
    const r = originateBodySchema.safeParse({ atrDetermination: CLIENT_ATR });
    expect(r.success).toBe(true);
  });
  it("strips a client-supplied attestor rather than carrying it", () => {
    const r = originateBodySchema.safeParse({
      atrDetermination: { ...CLIENT_ATR, attestedBy: "Someone Else", attestedByUserId: 999 },
    });
    expect(r.success).toBe(true);
    if (r.success) {
      const d = r.data.atrDetermination as Record<string, unknown>;
      expect("attestedBy" in d).toBe(false);
      expect("attestedByUserId" in d).toBe(false);
    }
  });
  it("still requires the operator's attestation text", () => {
    const { attestationText: _omit, ...rest } = CLIENT_ATR;
    expect(originateBodySchema.safeParse({ atrDetermination: rest }).success).toBe(false);
  });
});

describe("CF-DEF-1: the sample wrap note names the deal it came from", () => {
  it("creative_finance note points at a closed disposition on the same parcel", () => {
    const f = buildSampleFixtures(1, "creative_finance");
    const note = f.notes[0];
    expect(note.originatingDealIndex).toBeDefined();
    const deal = f.deals[note.originatingDealIndex as number];
    expect(deal.type).toBe("disposition");
    expect(deal.propertyIndex).toBe(note.propertyIndex);
  });
});

describe("CF-DEF-3: the MLO result is a flag to review, not a conclusion", () => {
  const base = {
    sellerFinancedDealsLast12Months: 5,
    sellerType: "natural_person" as const,
    hasDwelling: true,
    sellerConstructedDwelling: false,
    loanTermMonths: 60,
    rateType: "fixed" as const,
    interestRate: 0.08,
  };
  it("flags for review with counsel and keeps the old field equal for stored data", () => {
    const r = checkDoddFrankCompliance(base as never);
    expect(r.mloReviewFlag).toBe(true);
    expect(r.requiresLicensedMLO).toBe(r.mloReviewFlag);
    const text = [r.summary, ...r.recommendations, ...r.findings.map((x) => x.detail)].join(" ");
    expect(text).not.toMatch(/appears to require|treat the loan as requiring|requires a licensed/i);
    expect(r.summary).toMatch(/counsel/i);
  });
});

describe("CF-DEF-4: dunning delinquency derives from the payment record", () => {
  const asOf = new Date("2026-12-05T12:00:00Z");
  it("ignores a stale stored 'current' and measures from the installment left due", () => {
    const d = deriveServicedDelinquency(
      {
        status: "active",
        nextPaymentDate: new Date("2026-10-26T00:00:00Z"),
        amortizationSchedule: [
          { dueDate: "2026-10-26" },
          { dueDate: "2026-11-26" },
          { dueDate: "2026-12-26" },
        ],
        // @ts-expect-error stored columns are deliberately not an input
        daysDelinquent: 0,
        delinquencyStatus: "current",
      },
      asOf,
    );
    expect(d.determinable).toBe(true);
    expect(d.daysDelinquent).toBe(40);
    expect(d.installmentsPastDue).toBe(2);
    expect(d.delinquencyStatus).not.toBe("current");
  });
  it("a note paid up (next due in the future) is current even if a stored value says otherwise", () => {
    const d = deriveServicedDelinquency(
      { status: "active", nextPaymentDate: new Date("2026-12-20T00:00:00Z") },
      asOf,
    );
    expect(d).toMatchObject({ determinable: true, daysDelinquent: 0, delinquencyStatus: "current", installmentsPastDue: 0 });
  });
  it("unknown is not late: no due date, or a paid-off note, is undeterminable", () => {
    expect(deriveServicedDelinquency({ status: "active", nextPaymentDate: null }, asOf).determinable).toBe(false);
    expect(
      deriveServicedDelinquency({ status: "paid_off", nextPaymentDate: new Date("2020-01-01") }, asOf),
    ).toMatchObject({ determinable: false, daysDelinquent: 0 });
  });
});

describe("route wiring: the finance routes use the cured contracts", () => {
  const src = stripComments(readFileSync("server/routes-finance.ts", "utf8"));
  const start = src.indexOf('"/api/notes/:id/dunning", isAuthenticated');
  const dunning = src.slice(start, src.indexOf("api.post(\"/api/notes/:id/dunning\"", start));
  it("dunning GET derives delinquency and never echoes the stored columns", () => {
    expect(start).toBeGreaterThan(0);
    expect(dunning).toContain("deriveServicedDelinquency(note");
    expect(dunning).not.toMatch(/note\.daysDelinquent|note\.delinquencyStatus/);
  });
  it("originate parses the body with the shared contract and takes the attestor from the session", () => {
    expect(src).toContain("originateBodySchema.safeParse(req.body)");
    expect(src).not.toMatch(/attestedBy:\s*z\./);
    expect(src).toContain("attestedByUserId: attestorUserIdToInt(userId)");
  });
});
