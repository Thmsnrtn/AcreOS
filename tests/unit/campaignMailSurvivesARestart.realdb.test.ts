/**
 * A campaign's direct mail, cut off by a restart or outlasting its request.
 *
 * Before: a piece was saved only once it was settled, and the order's counts
 * only at the end. A restart part-way left the order reading "sending" for
 * good: every piece that never left stayed charged, the campaign counted none
 * of those that did, and nobody was told.
 *
 * Real database, the real route, charge, refund and once-only record. Stand-ins:
 * the printer, and the price lookup. A "restart" is a print call that never
 * answers, a later clock, and the mail sender's job.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { stripComments } from "../helpers/stripComments";
useRealDb("campaignMailSurvivesARestart.realdb.test.ts");

type Env = "live" | "test";
const H = vi.hoisted(() => ({
  printed: [] as number[],
  print: async (_leadId: number): Promise<void> => undefined,
  /** Before the once-only claim: rendering, pricing. */
  prepare: async (_leadId: number): Promise<void> => undefined,
  env: "live" as "live" | "test",
  lane: "house" as "house" | "own_account",
  notices: [] as Array<Record<string, unknown>>,
  failRefunds: false,
}));
vi.mock("../../server/services/directMail", async (importActual) => {
  const { withOutwardAction } = await import("../../server/services/actions/outwardAction");
  return {
    ...(await importActual<Record<string, unknown>>()),
    directMailService: {
      sendLetter: async (o: { idempotencyKey: string; file: string }, _mode: Env, organizationId: number) => {
        const leadId = Number(o.idempotencyKey.split(":").pop());
        const env: Env = H.env;
        const answer = (id: string) => ({ id, url: `https://mail.example/${id}`, isTestMode: env === "test", credentialSource: "platform" });
        await H.prepare(leadId);
        return withOutwardAction(
          { organizationId, actionKind: "physical_mail.letter", idempotencyKey: o.idempotencyKey, payload: { file: o.file } },
          async () => {
            await H.print(leadId);
            H.printed.push(leadId);
            const id = `ltr_${leadId}_${randomUUID()}`;
            return { status: "succeeded" as const, externalId: id, result: answer(id) };
          },
          (id) => answer(id ?? ""),
        );
      },
    },
  };
});
vi.mock("../../server/services/mail/mailLane", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  resolveMailLane: async () =>
    H.lane === "house"
      ? { lane: "house", provider: "lob", creditsPerPiece: 150, price: { key: "letter_bw", label: "Letter" }, senderIdentity: { id: 1, status: "verified" } }
      : { lane: "own_account", provider: "lob", creditsPerPiece: 0 },
}));
vi.mock("../../server/services/creditPool", async (importActual) => {
  const real = await importActual<typeof import("../../server/services/creditPool")>();
  return { ...real, refundPoolDebit: async (a: Parameters<typeof real.refundPoolDebit>[0]) => (H.failRefunds ? "failed" : real.refundPoolDebit(a)) };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/notificationDispatcher", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  dispatchTeamNotice: async (n: { key: string; items: Array<Record<string, unknown>> }) => void H.notices.push(...n.items.map((i) => ({ ...i, key: n.key }))),
}));

const MIN = 60_000;
/** Before any other test's mailing, so each run ends only this file's. */
const START = new Date("2001-01-02T00:00:00Z");
const never = () => new Promise<void>(() => undefined);
const notBilled = () => Object.assign(new Error("address undeliverable"), { status_code: 422, providerNotBilled: true });
const FUNDS = 10_000;

describe.runIf(realDbAvailable)("campaign mail that is cut off", () => {
  vi.setConfig({ testTimeout: 15_000, hookTimeout: 60_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let sweep: () => Promise<number>;
  let progress: typeof import("../../server/services/campaignMailProgress");
  let handler: (q: unknown, r: unknown) => Promise<unknown>;
  let setClock: (at: Date) => void;
  let orgId = 0;
  let campaignId = 0;
  let L: number[] = [];
  const later = (minutes: number) => setClock(new Date(START.getTime() + minutes * MIN));

  interface Answer { statusCode: number; body: any }
  const answerBox = () => {
    const r = { statusCode: 200, body: undefined } as Answer & { status: (c: number) => unknown; json: (b: unknown) => unknown };
    r.status = (c) => ((r.statusCode = c), r);
    r.json = (b) => ((r.body = b), r);
    return r;
  };
  async function send(leadIds: number[], box = answerBox(), mailMode: Env = "live", key: string = randomUUID()) {
    const [organization] = await db.select().from(s.organizations).where(eq(s.organizations.id, orgId));
    await handler(
      {
        params: { id: String(campaignId) }, body: { pieceType: "letter_1_page", leadIds }, query: {}, headers: { "idempotency-key": key },
        organization: { ...organization, settings: { mailMode } }, organizationId: orgId, user: { id: "u1" },
      },
      box,
    );
    return box;
  }
  /** Start a send and leave it once the printer has `leadId`, and never answers. */
  async function dieAt(leadIds: number[], leadId: number, where: "print" | "prepare" = "print") {
    const reached = new Promise<void>((done) => {
      H[where] = async (id) => {
        if (id !== leadId) return;
        done();
        await never();
      };
    });
    void send(leadIds).catch(() => undefined);
    await reached;
    H[where] = async () => undefined;
  }
  const orders = () => db.select().from(s.mailingOrders).where(eq(s.mailingOrders.organizationId, orgId)).orderBy(asc(s.mailingOrders.id));
  const order = async () => (await orders())[0];
  const statuses = async (orderId: number) =>
    (await db.select().from(s.mailingOrderPieces).where(eq(s.mailingOrderPieces.mailingOrderId, orderId)).orderBy(asc(s.mailingOrderPieces.id))).map((p) => p.status);
  const balance = async () => Number((await db.select().from(s.organizations).where(eq(s.organizations.id, orgId)))[0].creditBalance);
  const totalSent = async () => (await db.select().from(s.campaigns).where(and(eq(s.campaigns.id, campaignId), eq(s.campaigns.organizationId, orgId))))[0].totalSent;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    const clock = await import("../../server/utils/clock");
    setClock = (at) => clock.setSimulatedClockOffset(at.getTime() - Date.now());
    progress = await import("../../server/services/campaignMailProgress");
    sweep = progress.settleStoppedMailOrders;
    const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
    const app: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
      app[m] = (path: string, ...args: unknown[]) => {
        if (m === "post" && path === "/api/campaigns/:id/send-direct-mail") handler = args[args.length - 1] as typeof handler;
      };
    }
    registerCampaignRoutes(app as never);
    const [org] = await db.insert(s.organizations).values({
      name: "Cut Off Land", slug: `cutoff-${randomUUID()}`, ownerId: `cutoff-${randomUUID()}`, subscriptionStatus: "active", subscriptionTier: "pro",
    }).returning();
    orgId = org.id;
    await db.insert(s.mailSenderIdentities).values({
      organizationId: orgId, name: "Main", companyName: "Mesa Land LLC", addressLine1: "PO Box 100", city: "Tucson", state: "AZ", zipCode: "85701",
      status: "verified", verifiedAt: new Date(), isDefault: true,
    });
    const rows = await db.insert(s.leads).values(
      ["Ann", "Bea", "Cal", "Dee"].map((firstName, i) => ({
        organizationId: orgId, type: "seller", firstName, lastName: "Ruiz", address: `${i + 1} Elm ${randomUUID()}`, city: "Llano", state: "TX", zip: "78643",
      })),
    ).returning();
    L = rows.map((r) => r.id).sort((a, b) => a - b);
  });
  afterAll(async () => {
    if (!db) return;
    (await import("../../server/utils/clock")).setSimulatedClockOffset(0);
    await db.execute(sql`DELETE FROM mailing_order_pieces WHERE mailing_order_id IN (SELECT id FROM mailing_orders WHERE organization_id = ${orgId})`);
    await deleteOrgRows(db, [orgId]).catch(() => undefined);
  });
  beforeEach(async () => {
    Object.assign(H, { env: "live", lane: "house", failRefunds: false, print: async () => undefined, prepare: async () => undefined });
    H.printed.length = 0;
    H.notices.length = 0;
    await db.execute(sql`DELETE FROM mailing_order_pieces WHERE mailing_order_id IN (SELECT id FROM mailing_orders WHERE organization_id = ${orgId})`);
    await db.delete(s.mailingOrders).where(eq(s.mailingOrders.organizationId, orgId));
    await db.update(s.organizations).set({ creditBalance: String(FUNDS) }).where(eq(s.organizations.id, orgId));
    const [c] = await db.insert(s.campaigns).values({
      organizationId: orgId, name: "Fall letters", type: "direct_mail", status: "draft", subject: "Your land", content: "Hello {{firstName}}, call me.",
    }).returning();
    campaignId = c.id;
    later(0);
  });

  it("an uninterrupted send mails everyone, counts them and keeps the charge", async () => {
    const r = await send(L);
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ success: true, piecesQueued: 4, piecesFailed: 0, totalCost: 6 });
    expect(await order()).toMatchObject({ status: "completed", sentPieces: 4, failedPieces: 0, totalCost: 600, errorMessage: null });
    expect((await order()).lobJobIds).toHaveLength(4);
    expect(await totalSent()).toBe(4);
    expect(await balance()).toBe(FUNDS - 600);
    later(60);
    await sweep();
    expect(await balance()).toBe(FUNDS - 600);
    expect(H.notices).toEqual([]);
  });

  it("a restart while a piece is at the printer: the rest is refunded once, and the numbers and the notice are true", async () => {
    await dieAt(L, L[1]);
    expect(await order()).toMatchObject({ status: "sending", sentPieces: 1 });
    expect(await totalSent()).toBe(1);
    expect(await balance()).toBe(FUNDS - 600);
    later(20);
    expect(await sweep()).toBe(1);
    const o = await order();
    expect(await statuses(o.id)).toEqual(["sent", "unconfirmed", "failed", "failed"]);
    expect(o).toMatchObject({ status: "completed", sentPieces: 1, failedPieces: 3, totalCost: 300 });
    expect(o.errorMessage).toBe(
      "This mailing stopped before it was finished. 1 piece was mailed and 2 were not. $3.00 went back to your credits. " +
        "We can't tell whether 1 more piece was printed, so it was not sent again and what it cost was not returned. " +
        "To mail the rest, send the campaign again. Anyone already mailed is left out.",
    );
    expect(await totalSent()).toBe(1);
    expect(await balance()).toBe(FUNDS - 300);
    expect(H.printed).toEqual([L[0]]);
    expect(H.notices).toEqual([
      expect.objectContaining({ key: `campaign-order:${o.id}`, title: "A campaign mailing stopped part-way", path: "/campaigns", message: `"Fall letters": ${o.errorMessage}` }),
    ]);
    // Again, and again: nothing more comes back, and nobody is told twice.
    later(60);
    expect(await sweep()).toBe(0);
    expect(await balance()).toBe(FUNDS - 300);
    expect(H.notices).toHaveLength(1);
  });

  it("sending the campaign again mails only those left, and charges only for them", async () => {
    await dieAt(L, L[1]);
    later(20);
    await sweep();
    H.printed.length = 0;
    const r = await send(L);
    expect(r.body).toMatchObject({ piecesQueued: 2 });
    expect([...H.printed].sort((a, b) => a - b)).toEqual([L[2], L[3]]);
    expect(await balance()).toBe(FUNDS - 600);
    expect(await totalSent()).toBe(3);
  });

  it("while it is still going out, nobody in it is mailed by another send", async () => {
    await dieAt(L, L[1]);
    const r = await send(L);
    expect(r.statusCode).toBe(409);
    expect(H.printed).toEqual([L[0]]);
  });

  it("a send that is still working is left alone, however long it takes in all", async () => {
    const seen: number[] = [];
    let minutes = 0;
    H.print = async () => {
      minutes += 14;
      later(minutes);
      seen.push(await sweep());
    };
    const r = await send(L);
    expect(seen).toEqual([0, 0, 0, 0]);
    expect(r.body).toMatchObject({ piecesQueued: 4 });
    expect(await balance()).toBe(FUNDS - 600);
  });

  it("the printer answered but the restart came before that was saved: counted as mailed, not refunded", async () => {
    await dieAt(L.slice(0, 2), L[0]);
    const { id } = await order();
    await db.update(s.outwardActions).set({ status: "succeeded", externalId: "ltr_saved" })
      .where(and(eq(s.outwardActions.organizationId, orgId), eq(s.outwardActions.idempotencyKey, progress.mailPieceKey(id, L[0]))));
    later(20);
    await sweep();
    expect(await statuses(id)).toEqual(["sent", "failed"]);
    expect(await order()).toMatchObject({ sentPieces: 1, lobJobIds: ["ltr_saved"] });
    expect(await totalSent()).toBe(1);
    expect(await balance()).toBe(FUNDS - 150);
  });

  it("a restart after the charge and before any piece gives all of it back", async () => {
    await dieAt(L, L[0]);
    const { id } = await order();
    await db.delete(s.mailingOrderPieces).where(eq(s.mailingOrderPieces.mailingOrderId, id));
    await db.delete(s.outwardActions).where(and(eq(s.outwardActions.organizationId, orgId), eq(s.outwardActions.idempotencyKey, progress.mailPieceKey(id, L[0]))));
    await db.update(s.mailingOrders).set({ status: "pending", startedAt: null }).where(and(eq(s.mailingOrders.id, id), eq(s.mailingOrders.organizationId, orgId)));
    later(20);
    await sweep();
    expect(await order()).toMatchObject({ status: "failed", sentPieces: 0, failedPieces: 4, totalCost: 0, operationKey: null });
    expect((await order()).errorMessage).toContain("Nothing was mailed. $6.00 went back to your credits.");
    expect(await balance()).toBe(FUNDS);
  });

  it("a restart between a refused piece and its refund still pays it back, and only once", async () => {
    H.print = async (id) => {
      if (id === L[0]) throw notBilled();
    };
    H.failRefunds = true; // stopped before the refund of the refused piece was written
    await dieAt(L.slice(0, 2), L[1], "prepare");
    H.failRefunds = false;
    const { id } = await order();
    expect(await statuses(id)).toEqual(["failed", "processing"]);
    expect(await balance()).toBe(FUNDS - 300);
    later(20);
    await sweep();
    expect(await statuses(id)).toEqual(["failed", "failed"]);
    expect(await balance()).toBe(FUNDS);
  });

  it("a sender that was only asleep hands over nothing once its send was ended", async () => {
    let wake = () => undefined as void;
    const asleep = new Promise<void>((done) => {
      H.prepare = (id) => (id === L[1] ? (done(), new Promise<void>((w) => (wake = w))) : Promise.resolve());
    });
    const box = answerBox();
    const sending = send(L, box).catch((e: unknown) => e);
    await asleep;
    later(20);
    await sweep();
    expect(await balance()).toBe(FUNDS - 150);
    wake();
    await sending;
    expect(H.printed).toEqual([L[0]]);
    expect(await balance()).toBe(FUNDS - 150);
    expect(await statuses((await order()).id)).toEqual(["sent", "failed", "failed", "failed"]);
  });

  it("a sender that wakes while its send is being ended hands over nothing, and is paid back once", async () => {
    let wake: (e?: Error) => void = () => undefined;
    const asleep = new Promise<void>((done) => {
      H.prepare = (id) => (id === L[1] ? (done(), new Promise<void>((ok, no) => (wake = (e) => (e ? no(e) : ok())))) : Promise.resolve());
    });
    const sending = send(L, answerBox()).catch((e: unknown) => e);
    await asleep;
    later(20);
    H.failRefunds = true; // ended, but the refund is not written yet
    await sweep();
    H.failRefunds = false;
    // It wakes to a refusal of its own (a price that changed), then tries the next piece.
    wake(notBilled());
    await sending;
    expect(H.printed).toEqual([L[0]]);
    later(40);
    await sweep();
    expect(await statuses((await order()).id)).toEqual(["sent", "failed", "failed", "failed"]);
    expect(await balance()).toBe(FUNDS - 150);
  });

  it("a refused piece is refunded, its cost leaves the order, and the campaign says so", async () => {
    H.print = async (id) => {
      if (id === L[0]) throw notBilled();
    };
    const r = await send(L.slice(0, 2));
    expect(r.body).toMatchObject({ piecesQueued: 1, piecesFailed: 1, refunded: 1.5 });
    expect(await order()).toMatchObject({
      status: "completed", sentPieces: 1, failedPieces: 1, totalCost: 150,
      errorMessage: "1 left out: Not mailed: the mail service refused the address (1). $1.50 went back to your credits.",
    });
    expect(await balance()).toBe(FUNDS - 150);
  });

  it("a mailed piece whose own record failed to save is still counted, once, and not refunded", async () => {
    const { storage } = await import("../../server/storage");
    const spy = vi.spyOn(storage, "recordCampaignSends").mockRejectedValueOnce(new Error("connection reset"));
    const r = await send(L.slice(0, 2));
    spy.mockRestore();
    expect(r.body).toMatchObject({ piecesQueued: 2 });
    expect(await order()).toMatchObject({ status: "completed", sentPieces: 2, failedPieces: 0, errorMessage: null });
    expect(await totalSent()).toBe(2);
    expect(await balance()).toBe(FUNDS - 300);
    expect(H.notices).toEqual([]);
  });

  it("an order that belongs to no campaign is not touched", async () => {
    await db.insert(s.mailingOrders).values({ organizationId: orgId, mailType: "letter", totalPieces: 3, status: "pending", createdAt: START, updatedAt: START });
    later(60);
    expect(await sweep()).toBe(0);
    expect(await order()).toMatchObject({ status: "pending" });
  });

  it("an answer that comes after the send was ended is still recorded and counted", async () => {
    let wake = () => undefined as void;
    const atPrinter = new Promise<void>((done) => {
      H.print = (id) => (id === L[1] ? (done(), new Promise<void>((w) => (wake = w))) : Promise.resolve());
    });
    const sending = send(L, answerBox()).catch((e: unknown) => e);
    await atPrinter;
    later(20);
    await sweep();
    wake();
    await sending;
    expect(H.printed).toEqual([L[0], L[1]]);
    expect(await statuses((await order()).id)).toEqual(["sent", "sent", "failed", "failed"]);
    expect(await order()).toMatchObject({ sentPieces: 2, failedPieces: 2 });
    expect(await totalSent()).toBe(2);
    expect(await balance()).toBe(FUNDS - 300);
  });

  it("a refund that cannot be written leaves the order for the next run, which pays once", async () => {
    await dieAt(L, L[1]);
    later(20);
    H.failRefunds = true;
    expect(await sweep()).toBe(0);
    expect(await order()).toMatchObject({ status: "settling" });
    expect(H.notices).toEqual([]);
    H.failRefunds = false;
    later(40);
    expect(await sweep()).toBe(1);
    expect(await balance()).toBe(FUNDS - 300);
    expect(H.notices).toHaveLength(1);
  });

  it("a run cut off while calling a piece back picks it up again as never sent", async () => {
    await dieAt(L.slice(0, 1), L[0], "prepare");
    const { id } = await order();
    later(20);
    H.failRefunds = true;
    await sweep();
    await db.update(s.mailingOrderPieces).set({ status: "processing" }).where(eq(s.mailingOrderPieces.mailingOrderId, id));
    H.failRefunds = false;
    later(40);
    await sweep();
    expect(await statuses(id)).toEqual(["failed"]);
    expect(await balance()).toBe(FUNDS);
  });

  it("a send that fails part-way is ended at once, not at the next sweep", async () => {
    H.print = async (id) => {
      if (id === L[0]) await db.update(s.mailingOrderPieces).set({ status: "failed" }).where(eq(s.mailingOrderPieces.leadId, L[1]));
    };
    const r = await send(L.slice(0, 3)).catch((e: unknown) => e);
    expect(r).toBeDefined();
    expect(await order()).toMatchObject({ status: "completed", sentPieces: 1 });
    expect(await balance()).toBe(FUNDS - 150);
    expect(H.printed).toEqual([L[0]]);
  });

  it("an order from before pieces were saved up front is ended after a day, with the piece it never recorded", async () => {
    await dieAt(L, L[1]);
    const { id } = await order();
    // That version saved a piece once it was settled, and counted at the very end.
    await db.delete(s.mailingOrderPieces).where(and(eq(s.mailingOrderPieces.mailingOrderId, id), sql`status <> 'sent'`));
    await db.update(s.mailingOrders).set({ sentPieces: 0 }).where(and(eq(s.mailingOrders.id, id), eq(s.mailingOrders.organizationId, orgId)));
    await db.update(s.campaigns).set({ totalSent: 0 }).where(and(eq(s.campaigns.id, campaignId), eq(s.campaigns.organizationId, orgId)));
    later(60);
    expect(await sweep()).toBe(0);
    later(25 * 60);
    expect(await sweep()).toBe(1);
    expect(await statuses(id)).toEqual(["sent", "unconfirmed"]);
    expect(await order()).toMatchObject({ status: "completed", sentPieces: 1, failedPieces: 3 });
    expect(await totalSent()).toBe(1);
    expect(await balance()).toBe(FUNDS - 300);
  });

  it("on the customer's own mail account nothing is refunded and no credits are mentioned", async () => {
    H.lane = "own_account";
    await dieAt(L, L[1]);
    later(20);
    await sweep();
    const o = await order();
    expect(await statuses(o.id)).toEqual(["sent", "unconfirmed", "failed", "failed"]);
    expect(o.errorMessage).not.toMatch(/credits|cost/);
    expect(await balance()).toBe(FUNDS);
  });

  it("a test mailing that stops says it was a test, and tells nobody", async () => {
    H.env = "test";
    const reached = new Promise<void>((done) => {
      H.prepare = async (id) => {
        if (id !== L[1]) return;
        done();
        await never();
      };
    });
    void send(L, answerBox(), "test").catch(() => undefined);
    await reached;
    later(20);
    await sweep();
    expect(await order()).toMatchObject({ status: "completed", sentPieces: 0, errorMessage: "This test mailing stopped before it was finished. Nothing was printed or charged." });
    expect(await totalSent()).toBe(0);
    expect(H.notices).toEqual([]);
  });

  it("a mailing that outlasts the request is answered as under way, and then finishes", async () => {
    let wake = () => undefined as void;
    const box = answerBox();
    const answered = new Promise<void>((done) => {
      const json = (box as unknown as { json: (b: unknown) => unknown }).json;
      (box as unknown as { json: (b: unknown) => unknown }).json = (b) => (done(), json(b));
    });
    const real = setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) =>
      real(fn as never, ms === 20_000 ? 50 : ms, ...(rest as []))) as never);
    H.print = (id) => (id === L[1] ? new Promise<void>((w) => (wake = w)) : Promise.resolve());
    try {
      void send(L, box);
      await answered;
    } finally {
      spy.mockRestore();
    }
    expect(box.statusCode).toBe(200);
    expect(box.body).toMatchObject({ success: true, inProgress: true, piecesQueued: 1 });
    expect(box.body.message).toContain("1 of 4 done so far");
    wake();
    await vi.waitFor(async () => expect((await order()).status).toBe("completed"), { timeout: 20_000 });
    expect(await order()).toMatchObject({ sentPieces: 4 });
    expect(await balance()).toBe(FUNDS - 600);
  });

  it("the campaign's list of mailings says which were tests", async () => {
    H.env = "test";
    await send(L.slice(0, 2), answerBox(), "test");
    const { storage } = await import("../../server/storage");
    expect(await storage.getMailingOrders(orgId, { campaignId })).toEqual([expect.objectContaining({ sentPieces: 0, testPieces: 2, totalPieces: 2 })]);
  });

  it("the mail sender's job runs it", () => {
    const src = stripComments(readFileSync(resolve(__dirname, "../../server/jobs/runScheduledJobs.ts"), "utf8"));
    const job = src.slice(src.indexOf('withJobLock("mail_flusher"'));
    expect(job.slice(0, job.indexOf("flushDueMailShipments()"))).toMatch(/await .*settleStoppedMailOrders\(\)/);
  });
});
