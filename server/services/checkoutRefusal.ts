/**
 * Stripe refused to open checkout because Stripe Tax is not set up, so nobody
 * can subscribe or buy credits until the founder finishes one Stripe setting.
 * The customer is told that our team has been told, so somebody must be: until
 * 2026-12-29 the only record was a log line.
 */
import { isStripeTaxInactive, STRIPE_TAX_SETUP_FIX } from "../utils/errors";
import { logger } from "../utils/logger";
import { appOrigin } from "../utils/appOrigin";

/** Opens a checkout, and pages the founder when Stripe Tax is why it can't. The refusal still reaches the caller. */
export async function openCheckoutOrTellFounder<T>(open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (err) {
    if (isStripeTaxInactive(err)) {
      // Not awaited: the customer's answer never waits on the page.
      void tellFounder().catch((alertErr) => {
        logger.error("[checkout] the checkout-unavailable alert could not be raised", alertErr instanceof Error ? alertErr : undefined);
      });
    }
    throw err;
  }
}

async function tellFounder(): Promise<void> {
  const { raiseAlert } = await import("./alertSpine");
  await raiseAlert({
    severity: "critical",
    source: "checkout_unavailable",
    // One condition for the whole Stripe account: the alert layer pages at most hourly for it.
    dedupeKey: "stripe_tax_inactive",
    title: "Nobody can subscribe or buy credits: Stripe Tax is not set up",
    detail: `Stripe refused to open checkout on ${appOrigin()}. No card was charged. To fix it: ${STRIPE_TAX_SETUP_FIX}`,
    citedReason: "Customers are told our team knows when checkout is unavailable, so somebody must be told.",
    metadata: { code: "stripe_tax_inactive" },
  });
}
