/**
 * N-G8 — the FIRE transmitter record must carry the ORGANIZATION's own
 * Transmitter Control Code.
 *
 * The T record names the lender/payer as transmitter (their name, their
 * TIN). It used to take the TCC from one platform env var
 * (`process.env.IRS_TCC`), defaulting to the placeholder "00000" — the
 * platform's code, or a placeholder, on a filing artifact under the
 * customer's identity. The cure, per the founder ruling of 2026-12-08:
 * no FIRE file is built at all until the organization has its own TCC
 * on file. Both batch builders refuse with TaxIdentityError
 * (TRANSMITTER_TCC_MISSING); neither consults the platform env.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import {
  build1098FireFile,
  type Form1098,
} from "../../server/services/form1098Batch";
import { buildFireFromForms } from "../../server/services/form1099Batch";
import {
  TaxIdentityError,
  type Form1099Int,
} from "../../server/services/bookkeeping";
import {
  resolveOrgTaxIdentity,
  usableOrgTcc,
} from "../../server/services/orgTaxIdentity";
import { validateFireFile } from "../../server/services/irsFireFormat";

const TAX_YEAR = 2025;

/** The org's own synthetic TCC; the platform env is set to a DIFFERENT
 * value in these tests so a build that consulted it would be caught. */
const ORG_TCC = "A1B2C";
const PLATFORM_ENV_TCC = "Z9Z9Z";

const form1098: Form1098 = {
  taxYear: TAX_YEAR,
  source: "originated",
  noteRef: "NOTE-1",
  accountNumber: "NOTE-1",
  lenderName: "Cedar Ridge Land Holdings LLC",
  lenderAddress: { line1: "900 Congress Ave Ste 400", city: "Austin", state: "TX", zip: "78701" },
  lenderPhone: "5125550100",
  lenderTin: "88-1234567",
  lenderTinType: "EIN",
  borrowerName: "Bea Rowe",
  borrowerAddress: { line1: "12 Mesquite Dr", city: "Marfa", state: "TX", zip: "79843" },
  borrowerTin: "412-88-7635",
  borrowerTinType: "SSN",
  box1MortgageInterestReceivedCents: 142_382,
  box2OutstandingMortgagePrincipalCents: 4_800_000,
  box2Basis: "rolled_back_from_current_balance",
  box3MortgageOriginationDate: "2019-06-14",
  box4RefundOfOverpaidInterestCents: 0,
  box5MortgageInsurancePremiumCents: 0,
  box6PointsPaidCents: 0,
  box7PropertyAddressSameAsBorrower: true,
  box8PropertyAddressOrDescription: "",
  box9NumberOfMortgagedProperties: null,
  box10Other: "",
  box11MortgageAcquisitionDate: null,
};

const form1099: Form1099Int = {
  taxYear: TAX_YEAR,
  accountNumber: "NOTE-77",
  payerName: "Cedar Ridge Land Holdings LLC",
  payerAddress: { line1: "900 Congress Ave Ste 400", city: "Austin", state: "TX", zip: "78701" },
  payerPhone: "5125550100",
  payerTin: "88-1234567",
  payerTinType: "EIN",
  recipientName: "Bea Rowe",
  recipientAddress: { line1: "12 Mesquite Dr", city: "Marfa", state: "TX", zip: "79843" },
  recipientTin: "412-88-7635",
  recipientTinType: "SSN",
  box1_interestIncome: 123.45,
  box2_earlyWithdrawalPenalty: 0,
  box3_usSavingsBondInterest: 0,
  box4_federalIncomeTaxWithheld: 0,
  box5_investmentExpenses: 0,
  box6_foreignTaxPaid: 0,
  box7_foreignCountry: "",
  box8_taxExemptInterest: 0,
  box9_privateActivityBondInterest: 0,
  box10_marketDiscount: 0,
  box11_bondPremium: 0,
  box12_bondPremiumOnTreasury: 0,
  box13_bondPremiumOnTaxExempt: 0,
  box14_taxExemptBondCusip: "",
  box15_state: "",
  box16_statePayerStateNumber: "",
  box17_stateTaxWithheld: 0,
  fatcaFilingRequirement: false,
  secondTinNotice: false,
};

/** T record positions 16-20 (1-based) carry the TCC. */
function tccOf(fireText: string): string {
  const tRecord = fireText.split("\r\n")[0]!;
  expect(tRecord[0]).toBe("T");
  return tRecord.slice(15, 20);
}

function expectTccRefusal(fn: () => unknown) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TaxIdentityError);
  expect((caught as TaxIdentityError).code).toBe("TRANSMITTER_TCC_MISSING");
  expect((caught as TaxIdentityError).message).toContain("Transmitter Control Code");
}

describe("N-G8 — FIRE builds refuse without the organization's own TCC", () => {
  const savedEnv = process.env.IRS_TCC;
  beforeEach(() => {
    // A platform TCC sitting in the environment must NOT rescue a build.
    process.env.IRS_TCC = PLATFORM_ENV_TCC;
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.IRS_TCC;
    else process.env.IRS_TCC = savedEnv;
  });

  describe("Form 1098 path (build1098FireFile)", () => {
    it.each([
      ["null", null],
      ["undefined", undefined],
      ["empty string", ""],
      ["blank", "   "],
      ["the all-zeros placeholder", "00000"],
    ])("refuses when the org TCC is %s", (_label, tcc) => {
      expectTccRefusal(() => build1098FireFile([form1098], TAX_YEAR, tcc));
    });

    it("builds with the ORG's TCC in the T record, never the platform env value", () => {
      const fire = build1098FireFile([form1098], TAX_YEAR, ORG_TCC);
      expect(fire).not.toBeNull();
      expect(validateFireFile(fire!.text)).toEqual([]);
      expect(tccOf(fire!.text)).toBe(ORG_TCC);
      expect(fire!.text).not.toContain(PLATFORM_ENV_TCC);
    });

    it("builds nothing and does not refuse when there are no forms", () => {
      expect(build1098FireFile([], TAX_YEAR, null)).toBeNull();
    });
  });

  describe("Form 1099-INT path (buildFireFromForms)", () => {
    it.each([
      ["null", null],
      ["undefined", undefined],
      ["empty string", ""],
      ["blank", "   "],
      ["the all-zeros placeholder", "00000"],
    ])("refuses when the org TCC is %s", (_label, tcc) => {
      expectTccRefusal(() => buildFireFromForms([form1099], TAX_YEAR, tcc));
    });

    it("builds with the ORG's TCC in the T record, never the platform env value", () => {
      const fire = buildFireFromForms([form1099], TAX_YEAR, ORG_TCC);
      expect(validateFireFile(fire.text)).toEqual([]);
      expect(tccOf(fire.text)).toBe(ORG_TCC);
      expect(fire.text).not.toContain(PLATFORM_ENV_TCC);
    });
  });

  describe("the org TCC source (resolveOrgTaxIdentity / usableOrgTcc)", () => {
    it("resolves the org's captured TCC, trimmed", () => {
      const id = resolveOrgTaxIdentity({
        legalEntityName: "Cedar Ridge Land Holdings LLC",
        ein: null,
        taxAddress: null,
        irsTcc: " A1B2C ",
      });
      expect(id.tcc).toBe(ORG_TCC);
    });

    it("resolves null when no TCC is on file or only the placeholder is", () => {
      expect(resolveOrgTaxIdentity({ irsTcc: null }).tcc).toBeNull();
      expect(resolveOrgTaxIdentity({ irsTcc: "" }).tcc).toBeNull();
      expect(resolveOrgTaxIdentity({ irsTcc: "00000" }).tcc).toBeNull();
      expect(resolveOrgTaxIdentity({}).tcc).toBeNull();
    });

    it("usableOrgTcc refuses blank and all-zeros, passes a real code through", () => {
      expect(usableOrgTcc(null)).toBeNull();
      expect(usableOrgTcc(undefined)).toBeNull();
      expect(usableOrgTcc("  ")).toBeNull();
      expect(usableOrgTcc("00000")).toBeNull();
      expect(usableOrgTcc("0")).toBeNull();
      expect(usableOrgTcc(" A1B2C ")).toBe(ORG_TCC);
    });
  });
});
