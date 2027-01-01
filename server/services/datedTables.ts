/**
 * The tables of rates that are true only up to a known date, each with its last
 * day, what people see after it, and where the new figures come from. Read by
 * the warning in `audit/detectors/datedTablesDetector.ts`.
 */
import { datedTransferTaxRules } from "@shared/regulatory/transferTax";

interface DatedTable {
  key: string;
  name: string;
  /** The last day it covers, YYYY-MM-DD. */
  lastDay: string;
  /** What people see once it has run out. */
  after: string;
  source: string;
  file: string;
}

/** Every table that stops on a date. `datedTablesWarn.test.ts` finds ones missing here. */
export async function datedTables(): Promise<DatedTable[]> {
  const [{ TAX_TABLE_YEARS }, { SUPPORTED_TAX_YEARS }] = await Promise.all([
    import("./taxOptimizer"),
    import("./founder/taxRules"),
  ]);
  const lastTaxYear = Math.max(...TAX_TABLE_YEARS);
  const lastFounderYear = Math.max(...SUPPORTED_TAX_YEARS);
  return [
    ...datedTransferTaxRules().map(({ place, effectiveThrough, citation }) => ({
      key: `transfer_tax:${place}`,
      name: `${place} transfer-tax rates`,
      lastDay: effectiveThrough,
      after: `closings after that day in ${place} get no transfer-tax estimate`,
      source: citation,
      file: "shared/regulatory/transferTax.ts",
    })),
    {
      key: "sales_tax_estimate",
      name: "Tax page rates",
      lastDay: `${lastTaxYear}-12-31`,
      after: `the Tax page gives no estimate for sales in ${lastTaxYear + 1}`,
      source: "the IRS inflation adjustments for the new year, and 26 U.S.C. § 1411",
      file: "server/services/taxOptimizer.ts (TAX_TABLE_YEARS)",
    },
    {
      key: "founder_tax_rules",
      name: "Your own federal and Massachusetts tax rules",
      lastDay: `${lastFounderYear}-12-31`,
      after: `your ${lastFounderYear + 1} tax figures use an earlier year's rules, and say so`,
      source: "the IRS inflation adjustments and Mass. DOR rates for the new year",
      file: "server/services/founder/taxRules.ts",
    },
  ];
}
