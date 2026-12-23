/**
 * The legend every borrower-facing artifact carries (N-G7, bar (f)
 * note_investor audit 2026-12-08).
 *
 * Before this, the borrower read legends written to the OPERATOR: the portal
 * said its figures were "computed from data you provided" and told the
 * borrower to check them "with your attorney or CPA", and the lender's
 * periodic statement told the borrower it "may be incomplete or contain
 * errors". The borrower provided none of the data, and the lender, not
 * AcreOS, is answerable for the figures. The portal account statement and the
 * payoff quote said nothing at all about who AcreOS is.
 *
 * This legend is addressed to the borrower. It says three things, each true
 * of every borrower artifact: the lender keeps the account; AcreOS is the
 * software the lender uses and is neither the lender nor the servicer; and it
 * does not hold the borrower's payments (be-the-rail: borrower payments run
 * on the lender's own processor account, `customerMoneyRouting.ts`). It sends
 * the borrower to the lender about a figure that looks wrong.
 *
 * The operator-addressed legends (`DISCLAIMER_WORKSHEET`, `RequiredDisclaimer
 * type="worksheet"`) stay as they are on operator surfaces. Only artifacts a
 * borrower reads use this one. `borrowerLegendIsBorrowerAddressed.test.ts`
 * holds the population: the portal page, the periodic statement, the account
 * statement and the payoff quote.
 */

import { PRODUCT_NAME } from "../brand";

/** The lender's name as a borrower reads it; a blank name falls back to "your lender". */
function lenderLabel(lenderName: string | null | undefined): string {
  const name = typeof lenderName === "string" ? lenderName.trim() : "";
  return name || "your lender";
}

function capitalizeFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function borrowerLegend(
  lenderName: string | null | undefined,
  brand: string = PRODUCT_NAME,
): string {
  const lender = lenderLabel(lenderName);
  return (
    `${capitalizeFirst(lender)} keeps this loan account. ` +
    `${brand} is the software your lender uses to keep it: ${brand} is not your lender or servicer, ` +
    `and it does not hold your payments. If a figure here looks wrong, contact ${lender}.`
  );
}
