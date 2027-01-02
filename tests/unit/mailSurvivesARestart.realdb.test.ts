/**
 * A mailing caught by a worker restart.
 *
 * Before: the sender claimed up to fifty mailings at once and saved a mailing's
 * pieces only when all of it was done. Restarted in between, every one it had
 * claimed read "leaving now" for good: never picked up, not cancellable, no
 * refund, nobody told. One of them could be half printed.
 *
 * Real database, the real sender, router and Lob adapter, and the real letter
 * path with its once-only guard. Stand-ins: Lob itself. A "restart" is a print
 * call that never answers, a later clock, and a second run.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
useRealDb("mailSurvivesARestart.realdb.test.ts");

const H = vi.hoisted(() => {
  process.env.LOB_TEST_API_KEY = "test_stand_in";
  process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32);
  return { printed: [] as string[], account: "platform", print: async (_name: string): Promise<void> => undefined, notices: [] as Array<Record<string, unknown>> };
});
const press = async (name: string) => {
  await H.print(name);
  H.printed.push(name);
  return `lob_${name}_${randomUUID()}`;
};
vi.mock("lob", () => ({
  default: class {
    letters = { create: async (b: { to: { name: string } }) => ({ id: await press(b.to.name), expected_delivery_date: "2001-01-09" }) };
  },
}));
vi.mock("../../server/services/directMailService", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  sendPostcard: async (o: { recipientName: string }) => ({ lobId: await press(o.recipientName), testMode: false, credentialSource: H.account }),
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/outreachStopLoss", () => ({ getOutreachStopLossStatus: async () => ({ paused: false }), notifyOutreachPausedOnce: vi.fn() }));
vi.mock("../../server/services/solene/verifyQueue", () => ({ enqueueMailShipmentVerify: async () => undefined }));
vi.mock("../../server/services/notificationDispatcher", () => ({
  dispatchTeamNotice: async (n: { items: Array<Record<string, unknown>> }) => void H.notices.push(...n.items),
}));
vi.mock("../../server/services/mail/providers/postgrid", () => ({
  postgridAdapter: { name: "postgrid", isConfigured: () => false },
}));

const MIN = 60_000;
/** Before any other test's mailing, so each run claims only this file's. */
const START = new Date("2001-01-02T00:00:00Z");
const never = () => new Promise<void>(() => undefined);

describe.runIf(realDbAvailable)("a mailing caught by a restart", () => {
  vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
  vi.setConfig({ hookTimeout: 200_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let pool: typeof import("../../server/services/creditPool");
  let orgId = 0;
  let flush: () => Promise<{ claimed: number; sent: number; failed: number }>;
  let setClock: (at: Date) => void;
  const later = (minutes: number) => setClock(new Date(START.getTime() + minutes * MIN));

  async function mailing(names: string[], more: Record<string, unknown> = {}, debit = names.length * 100) {
    const key = `mail:queue:${orgId}:op:${randomUUID()}`;
    await db.insert(s.financialLedger).values({
      organizationId: orgId, bucket: "opex_available", category: "opex_spent", amountCents: -debit, feature: "postcard",
      provider: "lob", externalEventId: key, postedAt: new Date(), postedBy: "system:house-mail:postcard_4x6:purchased-overflow",
    });
    const [row] = await db.insert(s.mailShipments).values({
      organizationId: orgId, status: "queued", pieceType: "postcard_4x6", speed: "standard", provider: "lob", pieceCount: names.length,
      perPieceCents: 75, totalCents: 75 * names.length, copySnapshot: "Hello", leavesAt: new Date("2001-01-01T00:00:00Z"), label: "June owners",
      fundingLane: "house_prepaid", debitEventKey: key, debitedCents: debit, ...more,
    } as never).returning();
    for (const name of names) {
      await db.insert(s.mailShipmentPieces).values({
        shipmentId: row.id, organizationId: orgId, recipientName: name, addressLine1: `${name} ${randomUUID()} Rd`, city: "Llano", state: "TX", zip: "78643",
      });
    }
    return row.id;
  }
  const ship = async (id: number) => (await db.select().from(s.mailShipments).where(eq(s.mailShipments.id, id)))[0];
  const pieces = (id: number) =>
    db.select().from(s.mailShipmentPieces).where(and(eq(s.mailShipmentPieces.shipmentId, id), eq(s.mailShipmentPieces.organizationId, orgId))).orderBy(asc(s.mailShipmentPieces.id));
  const statuses = async (id: number) => (await pieces(id)).map((p) => p.status);
  const givenBack = async (id: number) => {
    const { debitEventKey } = await ship(id);
    const rows = await db.select().from(s.financialLedger).where(and(eq(s.financialLedger.organizationId, orgId), inArray(s.financialLedger.externalEventId, [
      `${debitEventKey}:refund`, `${debitEventKey}:suppressed:refund`, `${debitEventKey}:unbilled:refund`,
    ])));
    return rows.reduce((sum, r) => sum + Math.abs(Number(r.amountCents)), 0);
  };
  /** Start a run and leave it when it reaches `name`, whose print call never answers. */
  async function dieAt(name: string, printedFirst = false) {
    const reached = new Promise<void>((resolve) => {
      H.print = async (n) => {
        if (n !== name) return;
        if (printedFirst) H.printed.push(n);
        resolve();
        await never();
      };
    });
    void flush();
    await reached;
    H.print = async () => undefined;
  }

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    // Here, before a test resets the modules: the sender under test holds this copy.
    pool = await import("../../server/services/creditPool");
    const clock = await import("../../server/utils/clock");
    setClock = (at) => clock.setSimulatedClockOffset(at.getTime() - Date.now());
    const sender = await import("../../server/services/mail/mailFlusher");
    flush = () => sender.flushDueMailShipments();
    const [org] = await db.insert(s.organizations).values({
      name: "Restart Land", slug: `restart-${randomUUID()}`, ownerId: `restart-${randomUUID()}`, subscriptionStatus: "active", subscriptionTier: "pro",
    }).returning();
    orgId = org.id;
    await db.insert(s.mailSenderIdentities).values({
      organizationId: orgId, name: "Main", companyName: "Mesa Land LLC", addressLine1: "PO Box 100", city: "Tucson", state: "AZ", zipCode: "85701",
      status: "verified", verifiedAt: new Date(), verificationDetails: { deliverability: "deliverable" }, lobAddressId: "adr_x", isDefault: true,
    });
    const { setByokCredential } = await import("../../server/services/byok/key-vault");
    await setByokCredential({ organizationId: orgId, channel: "lob", plaintext: "test_own_key", setByUserId: "x" } as never);
  });
  afterAll(async () => {
    if (!db) return;
    (await import("../../server/utils/clock")).setSimulatedClockOffset(0);
    await deleteOrgRows(db, [orgId]).catch(() => undefined);
    await db.delete(s.organizations).where(eq(s.organizations.id, orgId)).catch(() => undefined); // audit_log keeps its org
  });
  beforeEach(async () => {
    H.printed.length = 0;
    H.notices.length = 0;
    H.print = async () => undefined;
    H.account = "platform";
    await db.delete(s.mailShipments).where(eq(s.mailShipments.organizationId, orgId));
    later(0);
  });

  it("the mailings behind it are still queued, and can be cancelled or sent", async () => {
    const first = await mailing(["Ann"]);
    const second = await mailing(["Bea"], { leavesAt: new Date("2001-01-01T01:00:00Z") });
    await dieAt("Ann");
    expect((await ship(first)).status).toBe("sending");
    expect((await ship(second)).status).toBe("queued");
    expect(await flush()).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(H.printed).toEqual(["Bea"]);
  });

  it("half-way: what was accepted stays sent, the rest goes, and the one nobody knows about is not sent again", async () => {
    const id = await mailing(["Ann", "Bea", "Cal", "Dee"]);
    await dieAt("Cal", true);
    expect(await statuses(id)).toEqual(["sent", "sent", "pending", "pending"]);
    later(14);
    expect((await flush()).claimed).toBe(0); // it may still be running
    later(16);
    expect(await flush()).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(H.printed).toEqual(["Ann", "Bea", "Cal", "Dee"]);
    expect(await statuses(id)).toEqual(["sent", "sent", "failed", "sent"]);
    const { plainMailFailure, PRINTING_UNKNOWN } = await import("@shared/outreach/mailFailure");
    const row = await ship(id);
    expect(row.status).toBe("sent");
    expect(plainMailFailure(row.cancellationReason)).toBe(`3 of 4 pieces were mailed. ${PRINTING_UNKNOWN}`);
    expect(await givenBack(id)).toBe(0);
    expect(H.notices).toHaveLength(1);
    expect(H.notices[0].title).toBe("A mailing was interrupted");
    expect(H.notices[0].message).toBe(`"June owners": 1 piece may or may not have been mailed, 3 mailed. ${PRINTING_UNKNOWN} The credits it cost have not come back.`);
    later(60);
    expect((await flush()).claimed).toBe(0);
  });

  it("stopped again while it was being finished, it is picked up again", async () => {
    const id = await mailing(["Ann", "Bea", "Cal"]);
    await dieAt("Ann");
    later(16);
    await dieAt("Cal");
    later(32);
    await flush();
    expect(H.printed).toEqual(["Bea"]);
    expect(await statuses(id)).toEqual(["failed", "sent", "failed"]);
    expect((await ship(id)).status).toBe("sent");
    expect(H.notices[0].message).toContain("2 pieces may or may not have been mailed, 1 mailed.");
  });

  it("the last one was the unknown one: the mailing ends, with what went", async () => {
    const both = await mailing(["Ann", "Bea"]);
    await dieAt("Bea");
    later(16);
    await flush();
    expect(await ship(both)).toMatchObject({ status: "sent", cancellationReason: expect.stringContaining("1 of 2 piece(s)") });
    const only = await mailing(["Cal"]);
    await dieAt("Cal");
    later(32);
    expect(await flush()).toEqual({ claimed: 1, sent: 0, failed: 1 });
    expect((await ship(only)).status).toBe("failed");
    expect(await givenBack(only)).toBe(0);
  });

  it("the provider then refuses the rest: only the pieces that certainly never went are given back", async () => {
    const id = await mailing(["Ann", "Bea", "Cal", "Dee"]);
    await dieAt("Bea");
    later(16);
    H.print = async () => {
      throw Object.assign(new Error("No account"), { providerNotBilled: true });
    };
    await flush();
    expect(await statuses(id)).toEqual(["sent", "failed", "failed", "failed"]);
    expect(await ship(id)).toMatchObject({ status: "sent", cancellationReason: expect.stringMatching(/^1 of 4 piece\(s\) were mailed; 2 could not be/) });
    expect(await givenBack(id)).toBe(200);
    expect(H.notices[0].message).toContain("2 pieces not mailed, 1 piece may or may not have been mailed, 1 mailed.");
  });

  it("people who opted out before and after the restart are each left out and given back once", async () => {
    const id = await mailing(["Ann", "Bea", "Cal", "Dee"]);
    const leads = await db.insert(s.leads).values(["Ann", "Dee"].map((firstName) => ({ organizationId: orgId, firstName, lastName: "X", type: "seller" }))).returning();
    const [ann, , , dee] = await pieces(id);
    for (const [i, piece] of [ann, dee].entries()) await db.update(s.mailShipmentPieces).set({ leadId: leads[i].id }).where(eq(s.mailShipmentPieces.id, piece.id));
    const stop = (i: number) => db.update(s.leads).set({ doNotContact: true }).where(eq(s.leads.id, leads[i].id));
    await stop(0);
    await dieAt("Bea");
    await stop(1);
    later(16);
    await flush();
    expect(H.printed).toEqual(["Cal"]);
    expect(await statuses(id)).toEqual(["suppressed", "failed", "sent", "suppressed"]);
    expect(await givenBack(id)).toBe(200);
    const { creditsReturnedFor } = await import("../../server/services/mail/mailRefundState");
    expect((await creditsReturnedFor(orgId, [await ship(id)])).get(id)).toBe("some");
  });

  it("asked to stop, it finishes the piece in hand, and the next worker carries on at once", async () => {
    const id = await mailing(["Ann", "Bea", "Cal"]);
    const waiting = await mailing(["Dee"], { leavesAt: new Date("2001-01-01T01:00:00Z") });
    vi.resetModules();
    const stopping = await import("../../server/utils/shutdown");
    (await import("../../server/utils/clock")).setSimulatedClockOffset(START.getTime() - Date.now());
    const sender = await import("../../server/services/mail/mailFlusher");
    H.print = async (n) => {
      if (n === "Bea") stopping.beginShutdown();
    };
    expect(await sender.flushDueMailShipments()).toEqual({ claimed: 1, sent: 0, failed: 0 });
    expect(await statuses(id)).toEqual(["sent", "sent", "pending"]);
    expect((await ship(waiting)).status).toBe("queued");
    expect((await sender.flushDueMailShipments()).claimed).toBe(0);
    // The next process, straight away.
    later(0);
    await flush();
    expect(H.printed).toEqual(["Ann", "Bea", "Cal", "Dee"]);
    expect(await ship(id)).toMatchObject({ status: "sent", cancellationReason: null });
    expect(H.notices).toEqual([]);
  });

  it("one left behind before pieces were recorded as they went is never printed again on a guess", async () => {
    const id = await mailing(["Ann", "Bea"], { status: "sending", leavesAt: new Date("2001-01-01T12:00:00Z") });
    // Its worker had stopped while writing down a failure: that piece may be printed like the other.
    await db.update(s.mailShipmentPieces).set({ status: "failed" }).where(eq(s.mailShipmentPieces.id, (await pieces(id))[0].id));
    later(0);
    expect((await flush()).claimed).toBe(0); // twelve hours after it was due
    later(13 * 60);
    expect(await flush()).toEqual({ claimed: 1, sent: 0, failed: 1 });
    expect(H.printed).toEqual([]);
    expect((await ship(id)).status).toBe("failed");
    expect(await givenBack(id)).toBe(0);
    expect(H.notices[0].message).toBe(
      '"June owners": 2 pieces may or may not have been mailed. Our sender was interrupted while handing this mailing to the mail provider, so we can\'t tell whether the rest was printed. It was not sent again, and what it cost was not returned. The credits it cost have not come back.',
    );
  });

  it("a worker that wakes up after another took its mailing hands over nothing more", async () => {
    const id = await mailing(["Ann", "Bea", "Cal"]);
    let wake = () => undefined as void;
    const asleep = new Promise<void>((resolve) => (wake = resolve));
    const reached = new Promise<void>((resolve) => {
      H.print = async (n) => {
        if (n !== "Ann") return;
        resolve();
        await asleep;
      };
    });
    const first = flush();
    await reached;
    H.print = async () => undefined;
    later(16);
    await flush();
    wake();
    expect(await first).toEqual({ claimed: 1, sent: 0, failed: 0 });
    expect([...H.printed].sort()).toEqual(["Ann", "Bea", "Cal"]);
    expect((await ship(id)).status).toBe("sent");
    // Its answer came after all: the piece is known to be sent.
    expect(await statuses(id)).toEqual(["sent", "sent", "sent"]);
  });

  /** A run whose call for `name` hangs until `answer` is called, and then fails with what it is given. */
  async function hangAt(name: string) {
    let answer: (err: Error) => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      H.print = async (n) => {
        if (n !== name) return;
        resolve();
        await new Promise<void>((_, reject) => (answer = reject));
      };
    });
    const run = flush();
    await reached;
    H.print = async () => undefined;
    return { run, answer: (err: Error) => answer(err) };
  }
  const lost = () => new Error("socket hang up");
  const refused = () => Object.assign(new Error("Refused"), { providerNotBilled: true });

  it.each([
    ["first of three, connection lost", ["Ann", "Bea", "Cal"], "Ann", lost],
    ["first of three, certainly refused", ["Ann", "Bea", "Cal"], "Ann", refused],
    ["second of four, connection lost", ["Ann", "Bea", "Cal", "Dee"], "Bea", lost],
    ["second of four, certainly refused", ["Ann", "Bea", "Cal", "Dee"], "Bea", refused],
    ["the last one, connection lost", ["Ann", "Bea"], "Bea", lost],
  ])("a print call that hangs until another run has finished the mailing, then fails, changes nothing (%s)", async (_what, names, at, error) => {
    const id = await mailing(names);
    const hung = await hangAt(at);
    later(16);
    await flush();
    const before = { row: await ship(id), pieces: await statuses(id) };
    expect(before.pieces).toEqual(names.map((n) => (n === at ? "failed" : "sent")));
    hung.answer(error());
    expect(await hung.run).toEqual({ claimed: 1, sent: 0, failed: 0 });
    expect({ row: await ship(id), pieces: await statuses(id) }).toEqual(before);
    expect(before.row.status).toBe("sent");
    expect(await givenBack(id)).toBe(0);
    expect(H.notices).toHaveLength(1);
  });

  it("…nor when it fails while the other run is still sending", async () => {
    const id = await mailing(["Ann", "Bea", "Cal"]);
    const first = await hangAt("Ann");
    later(16);
    const second = await hangAt("Bea");
    first.answer(refused());
    expect(await first.run).toEqual({ claimed: 1, sent: 0, failed: 0 });
    expect(await statuses(id)).toEqual(["failed", "pending", "pending"]);
    expect((await ship(id)).status).toBe("sending");
    expect(await givenBack(id)).toBe(0);
    second.answer(refused());
    await second.run;
    // Nobody knows about Ann. Bea was refused and Cal never went.
    expect(await statuses(id)).toEqual(["failed", "failed", "failed"]);
    expect((await ship(id)).status).toBe("failed");
    expect(await givenBack(id)).toBe(200);
    expect(H.notices.map((n) => n.message)).toEqual([expect.stringContaining("2 pieces not mailed, 1 piece may or may not have been mailed.")]);
  });

  it("taken over while it was giving credits back, it ends nothing and tells nobody", async () => {
    const id = await mailing(["Ann", "Bea"]);
    H.print = async (n) => {
      if (n === "Bea") throw refused();
    };
    const spy = vi.spyOn(pool, "refundPoolDebit").mockImplementationOnce(async () => {
      await db.update(s.mailShipments).set({ sendingSince: new Date(START.getTime() + MIN) }).where(eq(s.mailShipments.id, id));
      return "refunded";
    });
    try {
      expect(await flush()).toEqual({ claimed: 1, sent: 0, failed: 0 });
    } finally {
      spy.mockRestore();
    }
    expect(await ship(id)).toMatchObject({ status: "sending", cancellationReason: null });
    expect(H.notices).toEqual([]);
  });

  it("pieces that went out on the customer's own account come back whichever run sent them", async () => {
    H.account = "organization";
    const id = await mailing(["Ann", "Bea", "Cal", "Dee"]);
    await dieAt("Cal");
    later(16);
    await flush();
    expect(await statuses(id)).toEqual(["sent", "sent", "failed", "sent"]);
    expect(await givenBack(id)).toBe(300);
    // And when the provider then refuses one: that piece, and the one that cost nothing.
    const part = await mailing(["Eve", "Fay"]);
    H.print = async (n) => {
      if (n === "Fay") throw refused();
    };
    await flush();
    expect(await statuses(part)).toEqual(["sent", "failed"]);
    expect(await givenBack(part)).toBe(200);
  });

  it("one opt-out before each of three runs: all three come back", async () => {
    const names = ["Ann", "Bea", "Cal", "Dee", "Eve"];
    const id = await mailing(names);
    const leads = await db.insert(s.leads).values(names.map((firstName) => ({ organizationId: orgId, firstName, lastName: "X", type: "seller" }))).returning();
    for (const [i, p] of (await pieces(id)).entries()) await db.update(s.mailShipmentPieces).set({ leadId: leads[i].id }).where(eq(s.mailShipmentPieces.id, p.id));
    const stop = (i: number) => db.update(s.leads).set({ doNotContact: true }).where(eq(s.leads.id, leads[i].id));
    await stop(0);
    await dieAt("Bea");
    await stop(2);
    later(16);
    await dieAt("Dee");
    await stop(4);
    later(32);
    await flush();
    expect(await statuses(id)).toEqual(["suppressed", "failed", "suppressed", "failed", "suppressed"]);
    expect(await givenBack(id)).toBe(300);
  });

  it.each([
    ["before the credits were given back", 0],
    ["after they were", 200],
  ])("cut off while writing down a refusal, %s: the next run ends it, and they come back once", async (_when, already) => {
    const id = await mailing(["Ann", "Bea", "Cal"]);
    H.print = async (n) => {
      if (n === "Bea") throw refused();
    };
    const real = db.update.bind(db);
    let seen = 0;
    const spy = vi.spyOn(db, "update").mockImplementation(((table: never) => {
      const q = real(table);
      if ((table as unknown) !== s.mailShipments) return q;
      const set = q.set.bind(q) as (v: Record<string, unknown>) => unknown;
      return { set: (v: Record<string, unknown>) => {
        // The hold is renewed for Ann, for Bea, before the pieces, before the refund; then the end is written.
        seen++;
        if (already === 0 ? seen === 4 : "cancellationReason" in v) throw new Error("cut off");
        return set(v);
      } };
    }) as never);
    try {
      expect(await flush()).toEqual({ claimed: 1, sent: 0, failed: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await statuses(id)).toEqual(["sent", "failed", "failed"]);
    expect((await ship(id)).status).toBe("sending");
    expect(await givenBack(id)).toBe(already);
    later(16);
    H.printed.length = 0;
    expect(await flush()).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(H.printed).toEqual([]);
    expect(await ship(id)).toMatchObject({ status: "sent", cancellationReason: expect.stringMatching(/^1 of 3 piece\(s\) were mailed; 2 could not be/) });
    expect(await givenBack(id)).toBe(200);
    expect(H.notices.map((n) => n.message)).toEqual([expect.stringContaining("2 pieces not mailed, 1 mailed.")]);
  });

  it("whoever opts out after the restart is the last of it: what went stays sent, and a mailing nothing left of is cancelled", async () => {
    const leads = await db.insert(s.leads).values(["Ann", "Bea", "Cal"].map((firstName) => ({ organizationId: orgId, firstName, lastName: "X", type: "seller" }))).returning();
    const stop = (i: number) => db.update(s.leads).set({ doNotContact: true }).where(eq(s.leads.id, leads[i].id));
    const to = async (id: number, who: number[]) => {
      for (const [i, p] of (await pieces(id)).entries()) await db.update(s.mailShipmentPieces).set({ leadId: leads[who[i]].id }).where(eq(s.mailShipmentPieces.id, p.id));
    };
    const { creditsReturnedFor } = await import("../../server/services/mail/mailRefundState");
    const returned = async (id: number) => (await creditsReturnedFor(orgId, [await ship(id)])).get(id);

    // Ann's went; the worker stopped; then Bea said stop.
    const half = await mailing(["Ann", "Bea"]);
    await to(half, [0, 1]);
    const [ann] = await pieces(half);
    await db.update(s.mailShipments).set({ status: "sending", sendingSince: START }).where(eq(s.mailShipments.id, half));
    await db.update(s.mailShipmentPieces).set({ status: "sent", handedOverAt: START }).where(eq(s.mailShipmentPieces.id, ann.id));
    await stop(1);
    later(16);
    await flush();
    expect(await ship(half)).toMatchObject({ status: "sent", cancelledAt: null });
    expect(await returned(half)).toBe("some");

    // Bea was left out, and the worker stopped before her share was given back. Cal said stop after.
    const none = await mailing(["Bea", "Cal"]);
    await to(none, [1, 2]);
    await db.update(s.mailShipments).set({ status: "sending", sendingSince: START }).where(eq(s.mailShipments.id, none));
    await db.update(s.mailShipmentPieces).set({ status: "suppressed" }).where(eq(s.mailShipmentPieces.id, (await pieces(none))[0].id));
    await stop(2);
    later(16);
    await flush();
    expect((await ship(none)).status).toBe("cancelled");
    expect(await returned(none)).toBe("all");
    expect(H.printed).toEqual([]);
  });

  it("PostGrid says each piece as it goes too, and hands over nothing once told to stop", async () => {
    const { setByokCredential } = await import("../../server/services/byok/key-vault");
    await setByokCredential({ organizationId: orgId, channel: "postgrid", plaintext: "test_pg_key", setByUserId: "x" } as never);
    const { postgridAdapter } = await vi.importActual<typeof import("../../server/services/mail/providers/postgrid")>("../../server/services/mail/providers/postgrid");
    const said: string[] = [];
    vi.stubGlobal("fetch", async () => {
      said.push("handed over");
      return new Response(JSON.stringify({ id: `pg_${said.length}` }), { status: 200 });
    });
    const piece = (name: string) => ({
      pieceType: "postcard_4x6" as const, templateId: "Hello", recipient: { firstName: name, lastName: "X", address1: `1 ${name} Rd`, city: "Llano", state: "TX", zip: "78643" },
    });
    try {
      await expect(
        postgridAdapter.send({
          customerId: orgId, organizationId: orgId, speed: "standard", personalizationRequired: false, pieces: [piece("Ann"), piece("Bea")],
          handoff: {
            before: async (i) => {
              if (i === 1) throw new Error("stop");
              said.push(`before ${i}`);
            },
            accepted: async (i, ref) => void said.push(`accepted ${i} ${ref}`),
          },
        }),
      ).rejects.toMatchObject({ accepted: [{ providerPieceId: "pg_2" }] });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(said).toEqual(["before 0", "handed over", "accepted 0 pg_2"]);
  });

  it("every provider that can print says each piece as it goes", () => {
    const dir = resolve(__dirname, "../../server/services/mail/providers");
    const files = readdirSync(dir);
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const code = stripComments(readFileSync(resolve(dir, f), "utf8"));
      if (/async send\(_shipment: MailShipment\): Promise<ProviderSendResult> \{\s*throw new Error/.test(code)) continue; // not activated
      expect(code.match(/handoff\?\.before\(index\)/g), f).toHaveLength(1);
      expect(code.match(/handoff\?\.accepted\(index, /g)?.length, f).toBe(code.match(/pieces\.push\(/g)?.length);
    }
  });

  describe("letters, whose answer is on record", () => {
    const letters = (names: string[]) => mailing(names, { pieceType: "letter_10", fundingLane: "own_account", debitedCents: 0 }, 0);

    it("a letter cut off while it was being printed is not printed twice", async () => {
      const id = await letters(["Ann", "Bea"]);
      await dieAt("Ann", true);
      later(16);
      await flush();
      expect(H.printed).toEqual(["Ann", "Bea"]);
      expect(await statuses(id)).toEqual(["failed", "sent"]);
    });

    it.each([
      ["accepted, but not saved here", "succeeded", ["sent", "sent"], ["Bea"]],
      ["certainly refused", "failed", ["sent", "sent"], ["Ann", "Bea"]],
      ["never answered", "ambiguous", ["failed", "sent"], ["Bea"]],
      ["marked, and stopped before it was handed over", null, ["sent", "sent"], ["Ann", "Bea"]],
    ] as const)("%s", async (_what, status, after, printed) => {
      const id = await letters(["Ann", "Bea"]);
      const [ann] = await pieces(id);
      await db.update(s.mailShipments).set({ status: "sending", sendingSince: START }).where(eq(s.mailShipments.id, id));
      await db.update(s.mailShipmentPieces).set({ handedOverAt: START }).where(eq(s.mailShipmentPieces.id, ann.id));
      if (status) await db.insert(s.outwardActions).values({
        organizationId: orgId, actionKind: "physical_mail.letter", idempotencyKey: `mail_piece:${ann.id}`, requestHash: "x", status,
        externalId: status === "succeeded" ? "ltr_known" : null,
      } as never);
      later(16);
      await flush();
      expect(H.printed).toEqual(printed);
      expect(await statuses(id)).toEqual(after);
      if (status === "succeeded") expect((await pieces(id))[0].providerPieceId).toBe("ltr_known");
    });
  });
});
