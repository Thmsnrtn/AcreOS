/**
 * The Map inline blind-offer composer actually reaches the engine WITH comps.
 *
 * THE DEFECT (claims pass L-10, 2026-12-08). The blind-offer engine prices
 * only from caller-supplied comparable sales: the route passes the body's
 * `comps` to the calculator, and the calculator refuses at zero comps — by
 * design (a USDA average is a benchmark, not a sale; DEFECT-0107). The
 * wizard gathers comps and attaches them. The Map composer never gathered
 * any — it POSTed { state, county, targetAcres, propertyId } alone — so
 * every Map-composed offer was refused at zero comps, unconditionally. The
 * path could never produce an offer.
 *
 * THE SEAM THESE TESTS PIN. The composer's request helper
 * (client/src/pages/maps-blind-offer) pulls the county's comps from the
 * wizard's own auto-pull endpoint and attaches them to the POST. The fetch
 * stub below plays the HTTP layer; its POST handler runs the REAL
 * `calculateBlindOffer` on the body the composer actually sent, mirroring
 * the route's `comps: comps || []` pass-through — so "proceeds past the
 * zero-comps refusal" is proven against the production calculator, not a
 * spec copy. (USDA is the calculator's only external input and is doubled,
 * the blindOfferCalculator.test.ts pattern.)
 *
 *   1. Comps available → a priced report, and the POST carried the pulled
 *      comps verbatim (plus the propertyId that arms the trust gate). The
 *      pull itself carried no confirmCharge — an automatic pull never
 *      spends the org's credits.
 *   2. A successful pull that finds nothing → the genuine refusal, with
 *      `comps: []` on the POST. Zero comps still refuses honestly.
 *   3. A FAILED pull → the request rejects and the offer POST is never
 *      made. A look that did not happen is an error state, never a
 *      "no comps found" refusal.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../server/services/usdaNassService", () => ({
  getCachedCountySnapshot: async () => null,
  getCachedLandTrend: async () => null,
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { calculateBlindOffer, type BlindOfferOutcome } from "../../server/services/blindOfferCalculator";
import { requestMapBlindOffer } from "../../client/src/pages/maps-blind-offer";

/** An ISO date `days` ago — comps count only inside the 18-month window. */
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const RECENT = daysAgo(90);

/** Rows in the county-comps endpoint's exact response shape. */
const PULLED_COMPS = [
  { pricePerAcre: 1200, acres: 10, totalPrice: 12000, source: "attom_recent_sales", saleDate: RECENT, notes: `Sold ${RECENT}` },
  { pricePerAcre: 1500, acres: 12, totalPrice: 18000, source: "attom_recent_sales", saleDate: RECENT, notes: `Sold ${RECENT}` },
];

interface RecordedCall {
  url: string;
  method: string;
  body?: Record<string, unknown>;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

/**
 * The HTTP layer, stubbed at fetch. The county-comps GET answers with the
 * scripted payload (or the scripted failure); the blind-offer POST runs the
 * REAL calculator on whatever body the composer sent.
 */
function stubFetch(countyComps: { payload?: unknown; status?: number }, calls: RecordedCall[]): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/data-intel/county-comps")) {
      calls.push({ url, method });
      return jsonResponse(countyComps.payload ?? {}, countyComps.status ?? 200);
    }
    if (url === "/api/data-intel/blind-offer") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, method, body });
      // The route's own pass-through: body comps, or [] when absent.
      const outcome = await calculateBlindOffer({
        state: String(body.state),
        county: String(body.county),
        targetAcres: Number(body.targetAcres),
        comps: (body.comps as never[]) || [],
      });
      return jsonResponse(outcome);
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as unknown as typeof fetch;
}

const PARCEL = { state: "TX", county: "Bandera", targetAcres: 20, propertyId: 7 };

describe("Map blind-offer composer — the comp pull is wired", () => {
  it("prices an offer when the county pull returns sales", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch({ payload: { comps: PULLED_COMPS, compCount: PULLED_COMPS.length, source: "attom" } }, calls);

    const outcome = await requestMapBlindOffer<BlindOfferOutcome>(PARCEL, fetchFn);

    // Past the refusal: a priced report anchored on the pulled sales.
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") throw new Error("expected a priced report");
    expect(outcome.compAnalysis.compCount).toBe(2);
    expect(outcome.compAnalysis.lowestSalePerAcre).toBe(1200);
    expect(outcome.recommendedOfferTotal).toBeGreaterThan(0);

    // The pull happened first, on the wizard's endpoint, and spent nothing:
    // no confirmCharge rides an automatic load.
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toContain("/api/data-intel/county-comps?");
    expect(calls[0].url).toContain("county=Bandera");
    expect(calls[0].url).not.toContain("confirmCharge");

    // The POST carried the pulled comps verbatim — and kept the propertyId
    // that arms the server's federal-trust gate.
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body?.comps).toEqual(PULLED_COMPS);
    expect(post?.body?.propertyId).toBe(7);
    expect(post?.body?.targetAcres).toBe(20);
  });

  it("still refuses honestly when the pull succeeds and finds no sales", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch(
      { payload: { comps: [], compCount: 0, source: "unavailable", fallback: "ATTOM is not connected for this org." } },
      calls,
    );

    const outcome = await requestMapBlindOffer<BlindOfferOutcome>(PARCEL, fetchFn);

    expect(outcome.status).toBe("insufficient_data");
    if (outcome.status !== "insufficient_data") throw new Error("expected the refusal");
    expect(outcome.missing[0]).toContain("Bandera");
    // The POST ran, with an honestly empty comp set.
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body?.comps).toEqual([]);
  });

  it("a failed pull is an error state — the offer POST is never made", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch({ status: 500, payload: { message: "boom" } }, calls);

    await expect(requestMapBlindOffer<BlindOfferOutcome>(PARCEL, fetchFn)).rejects.toThrow(
      /Couldn't pull comparable sales/,
    );
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});
