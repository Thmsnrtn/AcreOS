/**
 * maps-blind-offer — the Map inline composer's request wiring.
 *
 * Extracted from maps.tsx (the maps-intel.ts precedent: page logic in a pure
 * sibling module so it is unit-testable without rendering the map).
 *
 * THE DEFECT THIS FIXES (claims pass L-10, 2026-12-08). The blind-offer
 * engine prices ONLY from caller-supplied comparable sales: the route passes
 * the body's `comps` straight to the calculator, and the calculator refuses
 * at zero comps — by design, because a USDA county average is a benchmark,
 * not a sale, and cannot set the price on a mailed letter (DEFECT-0107).
 * The wizard gathers comps (its comp step auto-pulls them, then the operator
 * can add more by hand) and attaches them to its POST. The Map composer
 * never gathered any: it POSTed { state, county, targetAcres, propertyId }
 * and nothing else, so every Map-composed offer arrived with zero comps and
 * was refused — the path could never produce an offer at all.
 *
 * THE FIX IS A WIRING, NOT A NEW COMP SOURCE. The composer now pulls the
 * SAME comps the wizard's comp step auto-loads — GET
 * /api/data-intel/county-comps, whose rows already arrive in the
 * calculator's shape — and attaches them to the same POST, in the same
 * shape the wizard sends. No endpoint, service, or pricing logic is added
 * or forked.
 *
 * Two honesty disciplines ride along:
 *  - NO CREDIT SPEND ON AN AUTOMATIC PULL. The wizard's automatic first
 *    load sends no `confirmCharge`, and neither does this: the server
 *    refuses a paid lookup without it, so the pull can only return what the
 *    org's own ATTOM key or existing credit pool already covers.
 *  - A FAILED PULL IS AN ERROR, NOT AN EMPTY RESULT. If the county-comps
 *    read fails, this throws and the composer lands in its error state with
 *    a retry — it does NOT fall through to a zero-comp POST, which would
 *    render "no comparable sales were found" out of a look that never
 *    happened (the fetch-honesty law: unknown stays distinguishable from
 *    zero). A pull that succeeds and finds nothing returns [], the POST
 *    runs, and the calculator's genuine refusal renders.
 */

/** A comparable sale, in the exact shape the calculator consumes. */
export interface MapBlindOfferComp {
  pricePerAcre: number;
  acres: number;
  totalPrice: number;
  source: string;
  /** ISO date of the sale. Undated or older-than-18-month rows are not comps. */
  saleDate?: string;
  notes?: string;
}

type FetchFn = typeof fetch;

/**
 * Pull the county's comparable sales from the wizard's auto-pull endpoint.
 * Returns [] only when the pull SUCCEEDED and carried no rows; a failed
 * pull throws.
 */
export async function pullCountyCompsForBlindOffer(
  args: { state: string; county: string; acres: number },
  fetchFn: FetchFn = fetch,
): Promise<MapBlindOfferComp[]> {
  const params = new URLSearchParams({
    state: args.state,
    county: args.county,
    acres: String(args.acres || 0),
  });
  // No confirmCharge — an automatic pull never spends the org's credits
  // (the same discipline as the wizard's first load).
  const res = await fetchFn(`/api/data-intel/county-comps?${params.toString()}`, {
    credentials: "include",
  });
  if (!res.ok) {
    throw new Error(`Couldn't pull comparable sales for ${args.county} County (${res.status})`);
  }
  const data = (await res.json()) as { comps?: unknown } | null;
  return Array.isArray(data?.comps) ? (data.comps as MapBlindOfferComp[]) : [];
}

/**
 * The composer's whole request: pull the county's comps, then ask the
 * engine to price the offer from them. `propertyId` stays in the POST body
 * — it is what arms the server's federal-trust gate.
 */
export async function requestMapBlindOffer<T>(
  args: { state: string; county: string; targetAcres: number; propertyId: number },
  fetchFn: FetchFn = fetch,
): Promise<T> {
  const comps = await pullCountyCompsForBlindOffer(
    { state: args.state, county: args.county, acres: args.targetAcres },
    fetchFn,
  );
  const res = await fetchFn("/api/data-intel/blind-offer", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      state: args.state,
      county: args.county,
      targetAcres: args.targetAcres,
      // propertyId is REQUIRED here — it's what arms the federal-trust gate.
      propertyId: args.propertyId,
      comps,
    }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
    throw new Error(body?.message || body?.error || `Couldn't draft an offer (${res.status})`);
  }
  return (await res.json()) as T;
}
