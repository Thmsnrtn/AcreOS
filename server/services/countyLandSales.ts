/**
 * County land sales for ONE organization — the blind-offer wizard's
 * "auto-pull comps" (GET /api/data-intel/county-comps).
 *
 * The same rail as residential comps (server/services/residentialComps.ts):
 *   - through the provider registry (tier filter, circuit breaker, licence-
 *     aware cache, lookup telemetry), restricted to ATTOM;
 *   - on the org's OWN ATTOM key when connected (costs AcreOS nothing), else
 *     paid from the org's credit pool through the fail-closed gate BEFORE the
 *     vendor is called, and refunded when nothing billable happened.
 *
 * This route used to call ATTOM directly on AcreOS's key, for any signed-in
 * organization, with no credit charge at all.
 *
 * ATTOM's results are live passthrough (licence register: redistributable
 * "no"): returned to this org, never persisted for anyone else.
 */
import { randomUUID } from "node:crypto";
import { logger } from "../utils/logger";
import { providerRegistry } from "./providers/provider-registry";
import type { LookupMiss } from "./providers/lookupMiss";
import { attomProvider, type CountyLandSale } from "./providers/attom-provider";
import { getConnectedDataProviders } from "./byok/dataByok";
import { poolDebit, refundPoolDebit } from "./creditPool";

export interface CountyLandSalesQuery {
  state: string;
  county: string;
  acreageMin: number;
  acreageMax: number;
  monthsBack: number;
}

export type CountyLandSalesOutcome =
  | { status: "ok"; sales: CountyLandSale[]; byok: boolean; costCents: number }
  | { status: "unavailable"; reason: "attom_not_connected" | "insufficient_credits" | "needs_confirmation" | "source_unreachable"; message: string }
  | { status: "no_data"; message: string };

const ONLY_ATTOM = ["attom"] as const;

/**
 * `confirmCharge`: the person asked for this paid lookup (a tap). A lookup
 * that would draw on the credit pool is refused without it, so a page load
 * never spends a customer's credits. A BYOK lookup costs nothing and runs.
 */
export async function fetchCountyLandSalesForOrg(
  organizationId: number,
  q: CountyLandSalesQuery,
  opts: { confirmCharge: boolean },
): Promise<CountyLandSalesOutcome> {
  const byok = (await getConnectedDataProviders(organizationId)).has("attom");
  const platformKeyed = await attomProvider.isConfigured().catch(() => false);
  if (!byok && !platformKeyed) {
    return {
      status: "unavailable",
      reason: "attom_not_connected",
      message: "County sales need an ATTOM connection. Bring your own ATTOM key in Settings → Your provider keys, or paste comps manually.",
    };
  }

  const costCents = attomProvider.costPerLookupCents("comps");
  let preDebit: { eventId: string; cents: number } | null = null;
  if (!byok && !opts.confirmCharge) {
    return {
      status: "unavailable",
      reason: "needs_confirmation",
      message: `Pulling recent county sales costs ${costCents}¢ from your credits. Tap Retry to pull them, or paste comps manually.`,
    };
  }
  if (!byok) {
    const eventId = `county_comps:org:${organizationId}:${randomUUID()}`;
    const debit = await poolDebit({
      organizationId,
      action: "comps_lookup",
      units: 1,
      externalEventId: eventId,
      notes: `ATTOM county land sales lookup (pre-debited, ${costCents}¢ provider cost)`,
    });
    if (!debit.allowed) {
      return {
        status: "unavailable",
        reason: "insufficient_credits",
        message: `County sales lookups cost ${costCents}¢ each and your credit pool can't cover one this month — top up credits, bring your own ATTOM key, or paste comps manually.`,
      };
    }
    preDebit = { eventId, cents: debit.debitedCents };
  }

  let result: Awaited<ReturnType<typeof providerRegistry.lookup>>;
  const misses: LookupMiss[] = [];
  try {
    result = await providerRegistry.lookup(
      "comps",
      { type: "county", ...q },
      // "pro" is ATTOM's registration tier, not a subscription check (as in
      // residentialComps). allowProviders keeps this to ATTOM.
      "pro",
      byok ? 0 : costCents,
      organizationId,
      { allowProviders: ONLY_ATTOM, onMiss: (m) => misses.push(m), ...(byok ? {} : { poolPreDebited: true }) },
    );
  } catch (err) {
    // The lookup itself threw: nothing was served, so the pre-debit goes back
    // before the error propagates.
    if (preDebit && preDebit.cents > 0) {
      await refundPoolDebit({
        organizationId,
        originalEventId: preDebit.eventId,
        amountCents: preDebit.cents,
        reason: "ATTOM county land sales: lookup failed — pre-debit returned",
      }).catch((refundErr: unknown) =>
        logger.warn("[countyLandSales] pool refund failed (non-fatal)", {
          metadata: { organizationId, error: refundErr instanceof Error ? refundErr.message : String(refundErr) },
        }),
      );
    }
    throw err;
  }

  if (preDebit && preDebit.cents > 0 && (!result || result.cached || result.costCents === 0)) {
    await refundPoolDebit({
      organizationId,
      originalEventId: preDebit.eventId,
      amountCents: preDebit.cents,
      reason: `ATTOM county land sales: ${!result ? "no data" : "served from cache"} — pre-debit returned`,
    }).catch((err: unknown) =>
      logger.warn("[countyLandSales] pool refund failed (non-fatal)", {
        metadata: { organizationId, error: err instanceof Error ? err.message : String(err) },
      }),
    );
  }

  if (!result && misses.some((m) => m.kind !== "no_record")) {
    return {
      status: "unavailable",
      reason: "source_unreachable",
      message: "We couldn't get an answer from ATTOM just now, so we don't know whether it has sales for this search. Try again later, or paste comps manually.",
    };
  }
  if (!result) return { status: "no_data", message: "ATTOM returned no county land sales for this search — paste comps manually." };
  const sales = Array.isArray(result.data) ? (result.data as CountyLandSale[]) : [];
  return { status: "ok", sales, byok, costCents: byok ? 0 : result.costCents };
}
