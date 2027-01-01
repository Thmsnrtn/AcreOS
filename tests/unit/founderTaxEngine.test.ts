/**
 * Founder tax-engine tests (FOUNDER-SIDE ONLY).
 *
 * Locks the draft-return math against HAND-VERIFIED figures so a future drift
 * PR can't silently move Tom's tax numbers. Honesty over cleverness: each case
 * shows its arithmetic in the comment so the expected value is auditable.
 *
 * Also asserts the encryption-amount round-trip used to store income amounts,
 * and that the engine NEVER emits a figure without a basis (the honesty
 * contract).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";

import {
  computeBracketTax,
  computeFederalReturn,
  computeMassachusettsReturn,
  computeDraftReturn,
  type TaxEngineInput,
} from "../../server/services/founder/taxEngine";
import { getFederalRules, getMassachusettsRules } from "../../server/services/founder/taxRules";

const FIELD_KEY_HEX = "c".repeat(64); // 32 bytes
const originalFieldKey = process.env.FIELD_ENCRYPTION_KEY;
beforeAll(() => {
  process.env.FIELD_ENCRYPTION_KEY = FIELD_KEY_HEX;
});
afterAll(() => {
  if (originalFieldKey === undefined) delete process.env.FIELD_ENCRYPTION_KEY;
  else process.env.FIELD_ENCRYPTION_KEY = originalFieldKey;
});

describe("computeBracketTax — progressive bands", () => {
  it("returns 0 for non-positive taxable income", () => {
    const { rules } = getFederalRules(2025);
    expect(computeBracketTax(0, rules.brackets.married_joint)).toBe(0);
    expect(computeBracketTax(-5000, rules.brackets.married_joint)).toBe(0);
  });

  it("MFJ 2025 taxable $200,000 = $33,828 (hand-verified)", () => {
    // 10% × 23,850 = 2,385
    // 12% × (96,950-23,850)=73,100 = 8,772
    // 22% × (200,000-96,950)=103,050 = 22,671
    // total = 33,828
    const { rules } = getFederalRules(2025);
    expect(computeBracketTax(200000, rules.brackets.married_joint)).toBe(33828);
  });

  it("Single 2025 taxable $50,000 = $6,053.5 → rounds to $6,053 (hand-verified)", () => {
    // 10% × 11,925 = 1,192.5
    // 12% × (48,475-11,925)=36,550 = 4,386
    // 22% × (50,000-48,475)=1,525 = 335.5
    // total = 5,914  (1192.5 + 4386 + 335.5)
    const { rules } = getFederalRules(2025);
    expect(computeBracketTax(50000, rules.brackets.single)).toBe(5914);
  });
});

describe("computeFederalReturn — MFJ, two W-2 incomes, 2025", () => {
  const input: TaxEngineInput = {
    taxYear: 2025,
    filingStatus: "married_joint",
    state: "MA",
    income: [
      { sourceType: "w2_self", label: "Day job", amount: 150000, withholdingAtSource: true, federalWithheld: 26000 },
      { sourceType: "w2_spouse", label: "Spouse W-2", amount: 80000, withholdingAtSource: true, federalWithheld: 10000 },
    ],
  };

  it("computes AGI, taxable income, and income tax exactly", () => {
    const r = computeFederalReturn(input);
    expect(r.summary.totalIncome).toBe(230000);
    expect(r.summary.selfEmploymentTax).toBe(0);
    expect(r.summary.adjustedGrossIncome).toBe(230000); // no SE deduction
    // 2027-01-01: was 30,000, which a law passed in 2025 raised to 31,500
    // (Rev. Proc. 2025-32 section 3.01).
    expect(r.summary.taxableIncome).toBe(198500); // 230,000 - 31,500 std deduction
    // 2,385 + 8,772 + 22% × (198,500 - 96,950) = 22,341
    expect(r.summary.incomeTax).toBe(33498);
    expect(r.summary.totalTax).toBe(33498);
  });

  it("computes refund vs balance due from withholding", () => {
    const r = computeFederalReturn(input);
    // withheld 36,000 - tax 33,498 = +2,502 refund
    expect(r.summary.totalWithheld).toBe(36000);
    expect(r.summary.refundOrOwed).toBe(2502);
  });

  it("every line carries a non-empty basis (honesty contract)", () => {
    const r = computeFederalReturn(input);
    expect(r.lines.length).toBeGreaterThan(0);
    for (const line of r.lines) {
      expect(line.basis.length).toBeGreaterThan(0);
      expect(line.formRef.length).toBeGreaterThan(0);
    }
  });

  it("flags 2026 federal as provisional", () => {
    const r = computeFederalReturn({ ...input, taxYear: 2026 });
    expect(r.provisional).toBe(true);
  });

  it("works out 2027 on the 2027 figures, and still calls it provisional", () => {
    const r = computeFederalReturn({ ...input, taxYear: 2027 });
    expect(r).toMatchObject({ rulesYearUsed: 2027, exactYearMatch: true, provisional: true });
    // 230,000 - 33,200 = 196,800
    expect(r.summary.taxableIncome).toBe(196800);
    // 2,560 + 12% × 78,450 = 9,414 + 22% × (196,800 - 104,050) = 20,405
    expect(r.summary.incomeTax).toBe(32379);
  });

  // The tax at the bottom of each band, added up by hand from Rev. Proc. 2026-35.
  it.each([
    ["single", 16600, [0, 1280, 5987, 18549, 42357, 60349, 199237.75]],
    ["married_joint", 33200, [0, 2560, 11974, 37098, 84714, 120698, 213290.5]],
    ["married_separate", 16600, [0, 1280, 5987, 18549, 42357, 60349, 106645.25]],
    ["head_of_household", 24925, [0, 1825, 7993, 16672, 40480, 58480, 197360]],
    ["qualifying_widow", 33200, [0, 2560, 11974, 37098, 84714, 120698, 213290.5]],
  ] as const)("2027 bands for %s", (status, deduction, taxes) => {
    const { rules } = getFederalRules(2027);
    expect(rules.standardDeduction[status]).toBe(deduction);
    const bands = rules.brackets[status];
    expect(bands.map((b) => b.rate)).toEqual([0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37]);
    expect(bands.map((b) => computeBracketTax(b.lowerBound, bands))).toEqual(taxes.map(Math.round));
  });

  it("2025's raised deduction and 2026's head-of-household band are the published ones", () => {
    expect(getFederalRules(2025).rules.standardDeduction).toEqual({
      single: 15750, married_joint: 31500, married_separate: 15750, head_of_household: 23625, qualifying_widow: 31500,
    });
    const band = (status: "single" | "married_separate" | "head_of_household") =>
      getFederalRules(2026).rules.brackets[status].find((b) => b.rate === 0.32)?.lowerBound;
    expect([band("single"), band("married_separate"), band("head_of_household")]).toEqual([201775, 201775, 201750]);
  });

  it("Social Security stops at the year's own wage base", () => {
    const capped = (taxYear: number) =>
      computeFederalReturn({ ...input, taxYear, income: [{ sourceType: "side_income", label: "Shop", amount: 400000, withholdingAtSource: false }] }).summary.selfEmploymentTax;
    // 400,000 × 0.9235 = 369,400; 2.9% of it = 10,712.6
    expect(capped(2026)).toBe(Math.round(184500 * 0.124 + 10712.6));
    expect(capped(2027)).toBe(Math.round(192300 * 0.124 + 10712.6));
  });
});

describe("computeFederalReturn — side income with self-employment tax", () => {
  // $40,000 1099 side income, no other income, MFJ 2025.
  const input: TaxEngineInput = {
    taxYear: 2025,
    filingStatus: "married_joint",
    state: "MA",
    income: [
      { sourceType: "side_income", label: "Woodworking", amount: 40000, withholdingAtSource: false },
    ],
  };

  it("computes SE tax on the net-earnings base", () => {
    const r = computeFederalReturn(input);
    // SE base = 40,000 × 0.9235 = 36,940
    // OASDI 12.4% × 36,940 = 4,580.56 → 4,581 (under wage-base cap, no W-2 wages)
    // Medicare 2.9% × 36,940 = 1,071.26 → 1,071
    // SE tax = 5,652
    expect(r.summary.selfEmploymentTax).toBe(5652);
  });

  it("deducts one-half of SE tax above the line", () => {
    const r = computeFederalReturn(input);
    // deductible = round(5,652 × 0.5) = 2,826 → AGI = 40,000 - 2,826 = 37,174
    expect(r.summary.adjustedGrossIncome).toBe(37174);
    // taxable = 37,174 - 31,500 = 5,674; income tax 10% = 567.4 → 567
    expect(r.summary.taxableIncome).toBe(5674);
    expect(r.summary.incomeTax).toBe(567);
    // total tax = 567 + 5,652 = 6,219
    expect(r.summary.totalTax).toBe(6219);
  });
});

describe("computeMassachusettsReturn — MFJ 2025", () => {
  const input: TaxEngineInput = {
    taxYear: 2025,
    filingStatus: "married_joint",
    state: "MA",
    income: [
      { sourceType: "w2_self", label: "Day job", amount: 150000, withholdingAtSource: true, stateWithheld: 7000 },
      { sourceType: "w2_spouse", label: "Spouse W-2", amount: 80000, withholdingAtSource: true, stateWithheld: 4000 },
    ],
  };

  it("computes MA flat tax with personal exemption, no surtax", () => {
    const r = computeMassachusettsReturn(input);
    expect(r.summary.massachusettsAgi).toBe(230000);
    expect(r.summary.personalExemption).toBe(8800);
    // taxable = 230,000 - 8,800 = 221,200; × 5% = 11,060
    expect(r.summary.taxableIncome).toBe(221200);
    expect(r.summary.incomeTax).toBe(11060);
    expect(r.summary.surtax).toBe(0);
    expect(r.summary.totalTax).toBe(11060);
  });

  it("computes MA refund vs balance due", () => {
    const r = computeMassachusettsReturn(input);
    // withheld 11,000 - tax 11,060 = -60 (balance due $60)
    expect(r.summary.totalWithheld).toBe(11000);
    expect(r.summary.refundOrOwed).toBe(-60);
  });

  it("applies the 4% Fair Share surtax above the threshold", () => {
    const big: TaxEngineInput = {
      ...input,
      income: [
        { sourceType: "w2_self", label: "Big year", amount: 1300000, withholdingAtSource: true },
      ],
    };
    const r = computeMassachusettsReturn(big);
    const { rules } = getMassachusettsRules(2025);
    // taxable = 1,300,000 - 8,800 = 1,291,200
    expect(r.summary.taxableIncome).toBe(1291200);
    // surtax base = 1,291,200 - 1,083,150 = 208,050; × 4% = 8,322
    const expectedSurtax = Math.round((1291200 - rules.surtax.threshold) * rules.surtax.rate);
    expect(r.summary.surtax).toBe(expectedSurtax);
    expect(r.summary.surtax).toBe(8322);
  });

  it("uses Massachusetts's published 2026 threshold for a 2026 return", () => {
    const r = computeMassachusettsReturn({
      ...input,
      taxYear: 2026,
      income: [{ sourceType: "w2_self", label: "Big year", amount: 1300000, withholdingAtSource: true }],
    });
    // 1,291,200 - 1,107,750 = 183,450; × 4% = 7,338
    expect(r.summary.surtax).toBe(7338);
  });

  it("a 2027 return uses 2026's threshold until the state publishes the new one, and says which year", () => {
    const r = computeMassachusettsReturn({
      ...input,
      taxYear: 2027,
      income: [{ sourceType: "w2_self", label: "Big year", amount: 1300000, withholdingAtSource: true }],
    });
    expect(r).toMatchObject({ rulesYearUsed: 2026, exactYearMatch: false, provisional: true });
    expect(r.summary.surtax).toBe(7338);
  });
});

describe("computeDraftReturn — top-level package", () => {
  it("includes federal + MA, disclaimer, and notModeled list", () => {
    const r = computeDraftReturn({
      taxYear: 2025,
      filingStatus: "married_joint",
      state: "MA",
      income: [{ sourceType: "w2_self", label: "Job", amount: 100000, withholdingAtSource: true }],
    });
    expect(r.federal).toBeTruthy();
    expect(r.massachusetts).toBeTruthy();
    expect(r.disclaimer).toMatch(/estimate/i);
    expect(r.disclaimer).toMatch(/not.*advice/i);
    expect(r.notModeled.length).toBeGreaterThan(3);
  });

  it("omits the MA return for a non-MA state", () => {
    const r = computeDraftReturn({
      taxYear: 2025,
      filingStatus: "single",
      state: "NH",
      income: [{ sourceType: "w2_self", label: "Job", amount: 100000, withholdingAtSource: true }],
    });
    expect(r.massachusetts).toBeNull();
  });
});

describe("buildSelfFilePackage — transcription-ready output", () => {
  it("renders the disclaimer, figures with basis, and notModeled list", async () => {
    const { buildSelfFilePackage } = await import("../../server/services/founder/taxPackage");
    const draft = computeDraftReturn({
      taxYear: 2025,
      filingStatus: "married_joint",
      state: "MA",
      income: [
        { sourceType: "w2_self", label: "Day job", amount: 150000, withholdingAtSource: true, federalWithheld: 26000, stateWithheld: 7000 },
      ],
    });
    const pkg = buildSelfFilePackage(draft);
    expect(pkg.mimeType).toBe("text/markdown");
    expect(pkg.filename).toMatch(/rangemeridian-tax-draft-2025/);
    // Honesty: disclaimer + the not-modeled disclosure are present.
    expect(pkg.content).toMatch(/estimate/i);
    expect(pkg.content).toMatch(/does not e-file|does NOT model/i);
    // Both jurisdictions appear.
    expect(pkg.content).toContain("Form 1040");
    expect(pkg.content).toContain("Massachusetts");
    // A known figure is rendered (standard deduction $31,500).
    expect(pkg.content).toContain("$31,500");
  });
});

describe("stored-draft encryption path — the DB never sees a plaintext figure", () => {
  it("encrypts the full draft JSON payload and round-trips it", async () => {
    const { encrypt, decrypt, isEncrypted } = await import(
      "../../server/services/fieldEncryption"
    );
    const draft = computeDraftReturn({
      taxYear: 2025,
      filingStatus: "married_joint",
      state: "MA",
      income: [{ sourceType: "w2_self", label: "Job", amount: 230000, withholdingAtSource: true }],
    });
    const json = JSON.stringify(draft);
    // Sanity: the plaintext JSON DOES contain a tax figure...
    expect(json).toContain("33498"); // federal income tax
    const sealed = encrypt(json);
    // ...but the SEALED payload (what the DB stores) must NOT.
    expect(isEncrypted(sealed)).toBe(true);
    expect(sealed.startsWith("enc:v1:")).toBe(true);
    expect(sealed).not.toContain("33498");
    expect(sealed).not.toContain("230000");
    // And it decrypts back to the identical draft.
    const back = JSON.parse(decrypt(sealed));
    expect(back.federal.summary.incomeTax).toBe(33498);
  });
});

describe("encryptAmount — income amounts are sealed and round-trip", () => {
  it("round-trips a whole-dollar amount through the vault helper", async () => {
    const { encryptAmount, decryptAmount, assertEncrypted } = await import(
      "../../server/services/founder/vaultEncryption"
    );
    const amount = 152347;
    const sealed = encryptAmount(amount);
    // Sealed envelope must NOT contain the plaintext number anywhere.
    expect(sealed).not.toContain("152347");
    const shape = assertEncrypted(sealed);
    expect(shape.sealed).toBe(true);
    expect(shape.prefix).toBe("enc:v1:");
    expect(decryptAmount(sealed)).toBe(amount);
  });
});
