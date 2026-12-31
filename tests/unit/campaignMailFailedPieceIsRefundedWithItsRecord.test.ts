/**
 * POST /api/campaigns/:id/send-direct-mail — a piece the provider REFUSED is
 * refunded as soon as its failure is recorded; a piece whose outcome is
 * UNKNOWN (a 5xx, a timeout) keeps its charge, because Lob may have printed
 * and billed it (founder decision 2026-10-17 B).
 *
 * The route pre-pays every piece upfront. Failed pieces were refunded by ONE
 * batch credit after the loop, after the mailing order was closed out — so any
 * failure between a refused piece and that line (closing the order, recording
 * usage) returned 500 with the charge for every refused piece kept. The refund
 * now posts right after the piece's failure record (keyed per piece, so it is
 * idempotent), before anything else can fail.
 *
 * Opt-out exclusion on this path is the pre-mail scanner's job and is pinned
 * through `leadHasOptedOut` (the same predicate the email audience uses).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mailingOrderPieces } from "@shared/schema";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const S = vi.hoisted(() => ({
  campaignSends: [] as Array<{ sentAdded: number; status: string }>,
  deducted: [] as number[],
  refunds: [] as Array<{ cents: number; key?: string }>,
  pieces: [] as Array<{ row: Record<string, unknown>; on: unknown }>,
  failLob: new Set<number>(),
  /** Lead ids whose Lob failure is a 5xx — outcome unknown. */
  unknownLob: new Set<number>(),
  genericCredits: 0,
  failCompletion: false,
  rootDb: null as unknown,
  campaign: {} as Record<string, unknown>,
  txThrows: false,
  lobCalls: 0,
  /** Status of each piece the route recorded as accepted. */
  recordedStatuses: [] as unknown[],
  /** What Lob reports for an accepted letter: live, its test env, or a simulation. */
  lobEnv: "live" as "live" | "test" | "simulation",
}));

vi.mock("../../server/middleware/idempotency", () => ({
  idempotencyMiddleware: (_q: unknown, _r: unknown, next: () => void) => next(),
}));
vi.mock("../../server/services/credits", () => ({
  creditService: {
    getBalance: async () => 1_000_000,
    deductCredits: async (_o: number, cents: number) => (S.deducted.push(cents), { id: 1, amountCents: -cents }),
    // A house refund goes through refundUnbilledHouseMail only; a generic
    // credit grant here would be a defect (counted, asserted zero below).
    addCredits: async () => {
      S.genericCredits++;
      return { id: 2 };
    },
  },
  usageMeteringService: { recordUsage: async () => undefined },
}));
vi.mock("../../server/services/preMailDedupe", () => ({
  runPreMailDedupe: async ({ leadIds }: { leadIds: number[] }) => ({
    acceptedLeads: leadIds.map((id) => ({ id })),
    totals: { input: leadIds.length, accepted: leadIds.length, skipped: 0 },
    skipped: { ownedParcel: [], recentlyMailed: [], returnedMail: [], doNotContact: [], missingAddress: [] },
  }),
}));
// The physical-mail lane (founder decisions 2026-10-17) is pinned by
// houseMailLane.test.ts; here it resolves to the house lane at the surface's
// listed price, the charge is recorded, and the refund door applies the real
// rule's shape: only a certain rejection (4xx / never contacted) is refunded.
vi.mock("../../server/services/mail/mailLane", () => {
  const providerDidNotBill = (e: any) =>
    e?.providerNotBilled === true || (Number.isInteger(e?.status_code) && e.status_code >= 400 && e.status_code < 500 && e.status_code !== 409);
  return {
    resolveMailLane: async (_org: number, spec: { kind: string }, opts: { listedCredits?: number }) => ({
      lane: "house",
      provider: "lob",
      spec,
      price: { key: spec.kind === "letter" ? "letter_bw" : "postcard_4x6" },
      creditsPerPiece: opts.listedCredits ?? 75,
      senderIdentity: { id: 1, status: "verified" },
    }),
    chargeHouseMail: async (a: { units: number; lane: { creditsPerPiece: number }; externalEventId: string }) => {
      const cents = a.units * a.lane.creditsPerPiece;
      S.deducted.push(cents);
      return { externalEventId: a.externalEventId, debitedCents: cents, units: a.units, replay: false };
    },
    isHouseMailShort: () => false,
    providerDidNotBill,
    refundUnbilledHouseMail: async (_o: number, charge: any, failure: unknown, _r: string, opts: { amountCents?: number; refundKey?: string } = {}) => {
      if (!charge || !providerDidNotBill(failure)) return false;
      S.refunds.push({ cents: opts.amountCents ?? charge.debitedCents, key: opts.refundKey });
      return true;
    },
    purchasedCreditsAvailable: async () => 1_000_000,
    postcardSpec: (size: string) => ({ kind: "postcard", size }),
    letterSpec: () => ({ kind: "letter", color: false, pages: 1 }),
    summarizeMailLane: async () => ({}),
  };
});
vi.mock("../../server/services/directMail", () => ({
  directMailService: {
    hasOrgLobCredentials: async () => false,
    isAvailable: () => true,
    sendPostcard: async () => (S.lobCalls++, { id: "psc_1" }),
    sendLetter: async (o: { idempotencyKey: string }) => {
      S.lobCalls++;
      const leadId = Number(o.idempotencyKey.split(":").pop());
      if (S.failLob.has(leadId)) throw Object.assign(new Error("address undeliverable"), { status_code: 422 });
      if (S.unknownLob.has(leadId)) throw Object.assign(new Error("lob 502"), { status_code: 502 });
      return { id: `ltr_${leadId}`, isTestMode: S.lobEnv === "test", credentialSource: S.lobEnv === "simulation" ? "simulation" : "platform" };
    },
  },
  DIRECT_MAIL_COSTS: { letter_1_page: 150, postcard_4x6: 100, postcard_6x9: 120, postcard_6x11: 130 },
  MailAlreadySentError: class extends Error {},
}));
vi.mock("../../server/storage", () => {
  const executor = (tag: unknown) => ({
    insert: (t: unknown) => ({
      values: (row: Record<string, unknown>) => {
        if (t === mailingOrderPieces) S.pieces.push({ row, on: tag });
        const p = Promise.resolve([{ id: S.pieces.length, ...row }]);
        return Object.assign(p, { returning: async () => [{ id: S.pieces.length, ...row }] });
      },
    }),
  });
  const db: Record<string, unknown> = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx: Record<string, unknown> = {};
      tx.insert = executor(tx).insert;
      if (S.txThrows) throw new Error("connection reset");
      return fn(tx);
    },
  };
  Object.assign(db, { insert: executor(db).insert });
  S.rootDb = db;
  return {
    storage: {
      getCampaign: async () => S.campaign,
      getDefaultMailSenderIdentity: async () => ({
        id: 1, name: "Acme", status: "verified", companyName: "Acme Land", addressLine1: "1 Main", city: "Austin", state: "TX", zipCode: "78701", country: "US",
      }),
      getLead: async (_o: number, id: number) => ({ id, firstName: "A", lastName: "B", address: "2 Elm", city: "Llano", state: "TX", zip: "78643" }),
      createMailingOrder: async (o: Record<string, unknown>) => ({ id: 1, ...o }),
      updateMailingOrder: async (id: number, patch: Record<string, unknown>) => {
        if (patch.status === "completed" && S.failCompletion) throw new Error("connection reset");
        return { id, ...patch };
      },
      createMailingOrderPiece: async (row: Record<string, unknown>) => {
        S.pieces.push({ row, on: db });
        S.recordedStatuses.push(row.status);
        return { id: S.pieces.length, ...row };
      },
      updateMailingOrderPiece: async () => ({}),
      updateCampaign: async () => ({}),
      recordCampaignSends: async (_o: number, _id: number, sentAdded: number, status: string) => (S.campaignSends.push({ sentAdded, status }), {}),
    },
    db,
  };
});

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function handler(): Promise<Handler> {
  const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
  const routes: Array<{ method: string; path: string; args: unknown[] }> = [];
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (path: string, ...args: unknown[]) => routes.push({ method: m, path, args });
  }
  registerCampaignRoutes(app as never);
  const r = routes.find((x) => x.method === "post" && x.path === "/api/campaigns/:id/send-direct-mail")!;
  return r.args[r.args.length - 1] as Handler;
}
function res() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: unknown) => ((r.body = b), r);
  return r;
}
const req = (leadIds: number[] = [11, 12], pieceType = "letter_1_page", mailMode = "live") => ({
  params: { id: "3" },
  body: { pieceType, leadIds },
  headers: {},
  organization: { id: 5, settings: { mailMode } },
  user: { id: "u1" },
});

beforeEach(() => {
  S.deducted = [];
  S.refunds = [];
  S.pieces = [];
  S.campaignSends = [];
  S.failLob = new Set();
  S.unknownLob = new Set();
  S.genericCredits = 0;
  S.failCompletion = false;
  S.campaign = { id: 3, name: "Fall letters", type: "direct_mail", content: "<p>Hi</p>", subject: "We buy land" };
  S.txThrows = false;
  S.lobCalls = 0;
  S.lobEnv = "live";
  S.recordedStatuses = [];
});

describe("campaign direct mail: a refused piece is refunded with its failure record", () => {
  it("a REJECTED piece is recorded failed and refunded its share, under a per-piece key", async () => {
    S.failLob.add(12);
    const r = res();
    await (await handler())(req(), r);
    expect(S.deducted).toEqual([300]);
    expect(S.refunds).toHaveLength(1);
    expect(S.refunds[0].cents).toBe(150);
    expect(S.refunds[0].key).toMatch(/:lead:12:refund$/);
    const failed = S.pieces.find((p) => p.row.status === "failed");
    expect(failed).toBeDefined();
    expect(failed!.on).not.toBe(S.rootDb);
    expect(r.body).toMatchObject({ piecesQueued: 1, piecesFailed: 1, refunded: 1.5 });
    // The campaign counts the one piece that went out, not the refused one.
    expect(S.campaignSends).toEqual([{ sentAdded: 1, status: "active" }]);
    expect(S.genericCredits).toBe(0);
  });

  // Rewritten 2026-12-21: this pinned the unknown outcome as 'failed'. The
  // dedupe scanner no longer counts a failed piece as mailed, so a piece that
  // may have been printed needs its own status or the owner is mailed twice.
  it("a piece whose outcome is UNKNOWN (5xx) is recorded unconfirmed and keeps its charge", async () => {
    S.unknownLob.add(12);
    const r = res();
    await (await handler())(req(), r);
    expect(S.deducted).toEqual([300]);
    expect(S.refunds).toEqual([]);
    expect(S.pieces.map((p) => p.row.status)).toContain("unconfirmed");
    expect(S.pieces.map((p) => p.row.status)).not.toContain("failed");
  });

  it("a failure closing out the order does not keep the refused piece's charge", async () => {
    S.failLob.add(12);
    S.failCompletion = true;
    await (await handler())(req(), res()).catch(() => undefined);
    expect(S.refunds.map((x) => x.cents)).toEqual([150]);
  });

  it("an accepted piece is never refunded", async () => {
    await (await handler())(req(), res());
    expect(S.refunds).toEqual([]);
  });
});

describe("campaign direct mail: charged once per recipient, refunded if interrupted", () => {
  it("a repeated lead id is charged and printed once", async () => {
    await (await handler())(req([11, 11, 12]), res());
    expect(S.deducted).toEqual([300]);
    expect(S.lobCalls).toBe(2);
  });

  it("a send that dies part-way refunds every piece not settled", async () => {
    // 11 is accepted; 12 is REJECTED and its failure transaction throws; 13 is never reached.
    S.failLob.add(12);
    S.txThrows = true;
    await (await handler())(req([11, 12, 13]), res()).catch(() => undefined);
    expect(S.deducted).toEqual([450]);
    expect(S.refunds.map((x) => x.cents)).toEqual([300]);
  });

  it("…but the piece in flight keeps its charge when its outcome was unknown", async () => {
    S.unknownLob.add(12);
    S.txThrows = true;
    await (await handler())(req([11, 12, 13]), res()).catch(() => undefined);
    expect(S.deducted).toEqual([450]);
    expect(S.refunds.map((x) => x.cents)).toEqual([150]); // only 13, never attempted
  });
});

describe("campaign direct mail: no placeholder is ever printed", () => {
  it("a campaign with no content is refused before anything is claimed, charged or printed", async () => {
    S.campaign = { ...S.campaign, content: "  " };
    const r = res();
    await (await handler())(req(), r);
    expect(r.statusCode).toBe(400);
    expect(String(r.body?.message)).toMatch(/no content/);
    expect(S.deducted).toEqual([]);
    expect(S.lobCalls).toBe(0);
  });

  it("a postcard with no subject (its back message) is refused", async () => {
    S.campaign = { ...S.campaign, subject: null };
    const r = res();
    await (await handler())(req([11], "postcard_4x6"), r);
    expect(r.statusCode).toBe(400);
    expect(S.lobCalls).toBe(0);
    expect(S.deducted).toEqual([]);
  });

  // Rewritten 2026-12-31: a name is filled from the lead now, so only the
  // amount is refused.
  // DEFECT-0169: the form used to
  // advertise {{offerAmount}}; a letter containing it was printed with the
  // braces showing, paid for and impossible to recall.
  it("a letter whose content holds a {{token}} is refused before anything is claimed, charged or printed", async () => {
    S.campaign = { ...S.campaign, content: "<p>Dear {{firstName}}, we offer {{ offerAmount }}.</p>" };
    const r = res();
    await (await handler())(req(), r);
    expect(r.statusCode).toBe(400);
    expect(r.body?.details?.unfillableTokens).toEqual(["offerAmount"]);
    expect(String(r.body?.message)).toMatch(/Direct mail fills only/);
    expect(S.deducted).toEqual([]);
    expect(S.lobCalls).toBe(0);
  });

  it("a postcard whose back message (subject) holds a {{token}} is refused", async () => {
    S.campaign = { ...S.campaign, subject: "Cash for your {{acreage}} acres" };
    const r = res();
    await (await handler())(req([11], "postcard_4x6"), r);
    expect(r.statusCode).toBe(400);
    expect(r.body?.details?.unfillableTokens).toEqual(["acreage"]);
    expect(S.deducted).toEqual([]);
    expect(S.lobCalls).toBe(0);
  });

  it("a letter's subject is not printed, so a token there does not block the letter", async () => {
    S.campaign = { ...S.campaign, subject: "Internal: {{offerAmount}} batch" };
    const r = res();
    await (await handler())(req([11]), r);
    expect(r.statusCode).not.toBe(400);
    expect(S.lobCalls).toBe(1);
  });
});

describe("campaign direct mail: a test piece is not recorded as mailed", () => {
  // Recorded as 'sent' it held the lead out of REAL mail for the 90-day
  // pre-mail dedupe window (preMailDedupeCountsOnlyMailedPieces.realdb.test.ts).
  it.each([
    ["test", "test"],
    ["live", "sent"],
  ] as const)("a piece Lob ran in its %s environment is recorded %s", async (env, status) => {
    S.lobEnv = env;
    await (await handler())(req([11, 12], "letter_1_page", env), res());
    expect(S.recordedStatuses).toEqual([status, status]);
  });
});

describe("campaign direct mail: a house piece that prints nothing is never charged (audit 2026-10-18)", () => {
  it("an org in TEST mail mode is sent to Lob's test environment and charged nothing", async () => {
    S.lobEnv = "test";
    const r = res();
    await (await handler())(req([11, 12], "letter_1_page", "test"), r);
    expect(S.lobCalls).toBe(2);
    expect(S.deducted).toEqual([]);
    expect(S.refunds).toEqual([]);
  });

  it.each(["test", "simulation"] as const)("a live-mode piece Lob reports as %s is refunded its share", async (env) => {
    S.lobEnv = env;
    const r = res();
    await (await handler())(req([11, 12]), r);
    expect(S.deducted).toEqual([300]);
    expect(S.refunds.map((x) => x.cents)).toEqual([150, 150]);
    expect(S.refunds[0].key).toMatch(/:lead:11:refund$/);
  });

  it("an org in SIMULATION mode is never charged, even in live mail mode", async () => {
    const r = res();
    await (await handler())({ ...req([11, 12]), organization: { id: 5, settings: { mailMode: "live", simulationMode: true } } }, r);
    expect(S.deducted).toEqual([]);
  });

  it("a live piece Lob really printed keeps its charge", async () => {
    const r = res();
    await (await handler())(req([11, 12]), r);
    expect(S.deducted).toEqual([300]);
    expect(S.refunds).toEqual([]);
  });
});
