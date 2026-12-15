/**
 * Census slice 2 (tests/unit/caughtErrorText.baseline.json): the twelve
 * marketplace write routes used to answer every throw with
 * `Errors.badRequest(res, error.message)`, so whatever a thrown Error carried —
 * a driver message naming a table, a TypeError from a bad payload — went to the
 * customer as a 400. Now:
 *
 *   - a MarketplaceRefusal (a deliberate "no" from the service) is answered per
 *     reason, with copy and status written in the route, never the thrown text;
 *   - anything else goes through answerWriteFailure: request-shaped database
 *     failures 400 with fixed copy, every other fault 500 with no host text.
 *
 * Driven through the real router and the real marketplace service module, with
 * only the database faked and the service method under test made to throw.
 * The 500 assertions run under NODE_ENV=production, because Errors.internal
 * deliberately echoes the message outside production for debugging.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: {}, withTransaction: async (fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _r: unknown, n: () => void) => n() }));
vi.mock("../../server/services/matchmaking", () => ({ matchmaking: {} }));
const CREDITS = vi.hoisted(() => ({ deductCredits: vi.fn() }));
vi.mock("../../server/services/credits", () => ({ creditService: { deductCredits: CREDITS.deductCredits } }));

const { default: marketplaceRouter } = await import("../../server/routes-marketplace");
const { marketplaceService, MarketplaceRefusal, LISTING_TAX_HOLD_WHAT } = await import("../../server/services/marketplace");
const { taxHoldMessage } = await import("../../server/services/tax/landExit");
const { db: fakeDb } = (await import("../../server/db")) as unknown as { db: Record<string, unknown> };
type Reason = import("../../server/services/marketplace").MarketplaceRefusalReason;
type HeldPosition = import("../../server/services/tax/landExit").HeldPosition;

const SENTINEL = "SENTINEL-thrown-text relation \"marketplace_listings\" at db.internal:5432";

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { organization: { id: 20 } });
    next();
  });
  a.use("/api/marketplace", marketplaceRouter);
  return a;
}

type Method = "post" | "delete" | "patch";
/**
 * Every write route whose catch was converted — the twelve census sites, in
 * file order. `throwFrom` is the service method made to throw; PATCH
 * /investors/me reads the database directly, so it faults on the faked `db`.
 */
type ServiceMethod =
  | "createListing" | "deactivateListing" | "placeBid" | "acceptBid" | "respondToBid"
  | "completeTransaction" | "updateInvestorProfile" | "createDealRoom" | "upgradeToPremium";

/** Make one service method reject with `error` for the current test. */
function rejectFrom(method: ServiceMethod, error: unknown) {
  const service = marketplaceService as unknown as Record<ServiceMethod, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(service, method).mockRejectedValue(error);
}

const ROUTES: Array<{ method: Method; path: string; throwFrom: ServiceMethod | null }> = [
  { method: "post", path: "/api/marketplace/listings", throwFrom: "createListing" },
  { method: "delete", path: "/api/marketplace/listings/5", throwFrom: "deactivateListing" },
  { method: "post", path: "/api/marketplace/listings/5/bids", throwFrom: "placeBid" },
  { method: "post", path: "/api/marketplace/listings/5/accept/7", throwFrom: "acceptBid" },
  { method: "post", path: "/api/marketplace/bids/7/accept", throwFrom: "respondToBid" },
  { method: "post", path: "/api/marketplace/bids/7/reject", throwFrom: "respondToBid" },
  { method: "post", path: "/api/marketplace/bids/7/counter", throwFrom: "respondToBid" },
  { method: "post", path: "/api/marketplace/transactions/complete", throwFrom: "completeTransaction" },
  { method: "post", path: "/api/marketplace/investor-profile", throwFrom: "updateInvestorProfile" },
  { method: "post", path: "/api/marketplace/deal-rooms", throwFrom: "createDealRoom" },
  { method: "patch", path: "/api/marketplace/investors/me", throwFrom: null },
  { method: "post", path: "/api/marketplace/listings/5/upgrade", throwFrom: "upgradeToPremium" },
];

function send(route: (typeof ROUTES)[number]) {
  return request(app())[route.method](route.path).send({ listingId: 5, bidAmount: 100 });
}

beforeEach(() => {
  vi.restoreAllMocks();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("every converted write route answers a fault without the fault's text", () => {
  it("covers all twelve census sites", () => {
    expect(ROUTES).toHaveLength(12);
  });

  for (const route of ROUTES) {
    it(`${route.method.toUpperCase()} ${route.path}: a non-refusal throw is a 500 carrying no host text`, async () => {
      vi.stubEnv("NODE_ENV", "production");
      if (route.throwFrom) {
        rejectFrom(route.throwFrom, new Error(SENTINEL));
      }
      const res = await send(route);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain("SENTINEL");
      expect(JSON.stringify(res.body)).not.toMatch(/db\.select|is not a function|marketplace_listings/);
    });

    const from = route.throwFrom;
    if (from) {
      it(`${route.method.toUpperCase()} ${route.path}: a refusal is answered from the route's table, not the thrown text`, async () => {
        rejectFrom(from, new MarketplaceRefusal("listing_not_found", SENTINEL));
        const res = await send(route);
        expect(res.status).toBe(404);
        expect(res.body.message).toMatch(/^We couldn.t find that Listing/);
        expect(JSON.stringify(res.body)).not.toContain("SENTINEL");
      });
    }
  }

  it("a constraint violation wrapped the way Drizzle wraps it is a 400 with fixed copy", async () => {
    const wrapped = Object.assign(new Error(`Failed query: insert into "marketplace_bids" ${SENTINEL}`), {
      cause: Object.assign(new Error("violates foreign key constraint"), { code: "23503" }),
    });
    vi.spyOn(marketplaceService, "placeBid").mockRejectedValue(wrapped);
    const res = await send(ROUTES[2]);
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ reason: "constraint_violation" });
    expect(res.body.message).toMatch(/^The bid could not be saved/);
    expect(JSON.stringify(res.body)).not.toMatch(/SENTINEL|insert into|marketplace_bids|foreign key/);
  });
});

describe("each refusal reason has its own authored answer", () => {
  const held: HeldPosition[] = [
    { certificateId: "c1", apn: "123-45", phase: "redemption" as HeldPosition["phase"], reason: "the redemption period is open", clears: ["the redemption period ends"] },
  ];
  // Keyed by the reason type, so a reason added to MarketplaceRefusalReason
  // without a row here fails `npm run check`, and the route's REFUSAL_ANSWERS
  // table (also keyed by the type) fails it for a reason added without an answer.
  const EXPECT: Record<Reason, { status: number; message: string | RegExp; facts?: ConstructorParameters<typeof MarketplaceRefusal>[2] }> = {
    property_not_found: { status: 404, message: /^We couldn.t find that Property/ },
    listing_not_found: { status: 404, message: /^We couldn.t find that Listing/ },
    bid_not_found: { status: 404, message: /^We couldn.t find that Bid/ },
    tax_hold: { status: 422, message: taxHoldMessage(LISTING_TAX_HOLD_WHAT, held), facts: { held } },
    insufficient_credits: { status: 402, message: "Not enough credits for premium placement. It costs 5,000 credits." },
    already_listed: { status: 400, message: "This property is already listed on the marketplace." },
    own_listing: { status: 400, message: "You can't bid on your own listing." },
    listing_not_active: { status: 400, message: "This listing isn't active, so it can't take bids." },
    bid_not_positive: { status: 400, message: "Enter a bid amount greater than $0." },
    bid_too_low: { status: 400, message: `Your bid must be higher than the current highest bid of $${(1500).toLocaleString()}.`, facts: { highestBid: 1500 } },
    bid_not_pending: { status: 400, message: "This bid has already been answered." },
    no_accepted_bid: { status: 400, message: "Only the buyer whose bid the seller accepted can complete this sale." },
    accepted_bid_unusable: { status: 400, message: "The accepted bid has no usable amount, so this sale can't be completed." },
  };

  for (const [reason, want] of Object.entries(EXPECT) as Array<[Reason, (typeof EXPECT)[Reason]]>) {
    it(`${reason} → ${want.status}`, async () => {
      vi.spyOn(marketplaceService, "placeBid").mockRejectedValue(new MarketplaceRefusal(reason, SENTINEL, want.facts));
      const res = await send(ROUTES[2]);
      expect(res.status).toBe(want.status);
      if (typeof want.message === "string") expect(res.body.message).toBe(want.message);
      else expect(res.body.message).toMatch(want.message);
      expect(JSON.stringify(res.body)).not.toContain("SENTINEL");
    });
  }

  it("a tax hold answers exactly as the redeemable-deed chokepoint would, with the held positions", async () => {
    vi.spyOn(marketplaceService, "createListing").mockRejectedValue(new MarketplaceRefusal("tax_hold", SENTINEL, { held }));
    const res = await send(ROUTES[0]);
    expect(res.status).toBe(422);
    expect(res.body.details).toEqual({ redeemableDeedGate: true, held });
    expect(res.body.message).toContain("APN 123-45: the redemption period is open");
  });
});

describe("upgradeToPremium still refuses on insufficient credits", () => {
  // The rethrow used to match the message text ("Insufficient credits"); it now
  // matches the class. deductCredits signals a short balance by returning null
  // and never throws that text, so the two are equivalent — this pins it.
  function rowsDb(listingRows: unknown[]) {
    const chain = (result: unknown): any =>
      new Proxy(function () {} as unknown as object, {
        get(_t, prop) {
          if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
          return () => chain(result);
        },
      });
    fakeDb.select = () => chain(listingRows);
    fakeDb.update = () => chain([]);
  }
  afterEach(() => {
    delete fakeDb.select;
    delete fakeDb.update;
  });

  it("a null deduction is a MarketplaceRefusal the route answers 402", async () => {
    rowsDb([{ id: 5, sellerOrganizationId: 20 }]);
    CREDITS.deductCredits.mockResolvedValue(null);
    await expect(marketplaceService.upgradeToPremium(20, 5)).rejects.toMatchObject({ reason: "insufficient_credits" });
    const res = await request(app()).post("/api/marketplace/listings/5/upgrade").send({});
    expect(res.status).toBe(402);
    expect(res.body.message).toBe("Not enough credits for premium placement. It costs 5,000 credits.");
  });
});
