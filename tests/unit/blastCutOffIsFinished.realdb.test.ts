/**
 * A buyer blast a restart cut off is finished, and nobody gets it twice.
 *
 * Found 2027-01-02: the route sent up to 500 emails from inside the request with
 * no once-only key and wrote the totals at the very end. A restart half-way left
 * the blast "queued, 0 sent" for good, and pressing Send again emailed the same
 * buyers a second time.
 *
 * Real database, real once-only record (outward_actions), real email service:
 * only the last step, the call to the mail provider, is replaced.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("blastCutOffIsFinished.realdb.test.ts");

type Mail = { to: string; idempotencyKey?: string; purpose?: string; organizationId?: number };
const H = vi.hoisted(() => ({
  mails: [] as Mail[],
  now: 0,
  most: 0,
  answer: (_m: { to: string }): unknown => ({ success: true, messageId: "m" }),
  /** Stands between a sender and the email service, to hold one sender while another works. */
  between: null as null | ((m: { to: string }, send: () => Promise<any>) => Promise<any>),
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/services/emailService", async (original) => {
  const real = await original<typeof import("../../server/services/emailService")>();
  return {
    ...real,
    sendEmail: (m: Parameters<typeof real.sendEmail>[0]) =>
      H.between ? H.between(m as { to: string }, () => real.sendEmail(m)) : real.sendEmail(m),
    counterpartyEmailIdentityStatus: vi.fn(async () => ({ canSend: true, ownSesCredentials: false, verifiedDomain: true })),
  };
});

const tag = `bco${Math.random().toString(36).slice(2, 10)}`;
const MINUTE = 60_000;
const orgs: number[] = [];
let app: express.Express;
let acting = 0;

async function q(text: TemplateStringsArray, ...vals: unknown[]) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql(text, ...vals));
  return (r as unknown as { rows: Array<Record<string, any>> }).rows;
}
const finish = async () => (await import("../../server/services/wholesale/buyerBlastSend")).finishCutOffBlasts();

/** A fresh account with a property and as many matched buyers as asked for. */
async function account(buyers: number, property: { status?: string; state?: string } = {}) {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const name = `${tag}-${orgs.length}`;
  const [o] = await db.insert(organizations).values({ name, slug: name, ownerId: name }).returning();
  orgs.push(o.id);
  const [p] = await q`INSERT INTO properties (organization_id, apn, county, state, size_acres, status)
    VALUES (${o.id}, ${name}, 'Apache', ${property.state ?? "AZ"}, 5, ${property.status ?? "owned"}) RETURNING id`;
  const people: Array<{ id: number; lead: number; email: string }> = [];
  for (let i = 0; i < buyers; i++) {
    const email = `${name}-${i}@example.test`;
    const [l] = await q`INSERT INTO leads (organization_id, first_name, last_name, email, type) VALUES (${o.id}, ${`B${i}`}, 'Buyer', ${email}, 'buyer') RETURNING id`;
    const [b] = await q`INSERT INTO buyer_profiles (organization_id, lead_id, is_active) VALUES (${o.id}, ${l.id}, true) RETURNING id`;
    await q`INSERT INTO buyer_property_matches (organization_id, buyer_profile_id, property_id, match_score, match_reasons, status)
      VALUES (${o.id}, ${b.id}, ${p.id}, ${90 - i}, '[]'::jsonb, 'suggested')`;
    people.push({ id: b.id, lead: l.id, email });
  }
  acting = o.id;
  return { org: o.id, property: p.id as number, people };
}
type Account = Awaited<ReturnType<typeof account>>;

/** The blast as a restart leaves it: saved, its recipients still waiting. */
async function cutOff(a: Account, minutesAgo = 10) {
  const made = new Date(Date.now() - minutesAgo * MINUTE);
  const [b] = await q`INSERT INTO buyer_blasts (organization_id, property_id, subject, body_snapshot, status, recipient_count, created_at)
    VALUES (${a.org}, ${a.property}, 'New land', 'Five acres', 'queued', ${a.people.length}, ${made}) RETURNING id`;
  const ids: string[] = [];
  for (const [i, p] of a.people.entries()) {
    const [r] = await q`INSERT INTO buyer_blast_recipients (organization_id, blast_id, buyer_profile_id, match_score, email, status, created_at)
      VALUES (${a.org}, ${b.id}, ${p.id}, ${90 - i}, ${p.email}, 'queued', ${made}) RETURNING id`;
    ids.push(r.id);
  }
  return { id: b.id as string, recipients: ids };
}
/** The once-only record of an email this blast had already handed over. */
const claim = (a: Account, recipient: string, status: "succeeded" | "in_flight" | "ambiguous" | "failed") => q`
  INSERT INTO outward_actions (organization_id, action_kind, idempotency_key, request_hash, status, completed_at)
  VALUES (${a.org}, 'email.counterparty', ${`buyer-blast:${recipient}`}, 'h', ${status}, ${status === "in_flight" ? null : new Date(Date.now() - 9 * MINUTE)})`;
const blastNow = async (id: string) => (await q`SELECT status, sent_count, failed_count, recipient_count, completed_at FROM buyer_blasts WHERE id = ${id}`)[0];
const people = async (id: string) =>
  (await q`SELECT status, failure_reason, sent_at FROM buyer_blast_recipients WHERE blast_id = ${id} ORDER BY match_score DESC`) as Array<{ status: string; failure_reason: string | null; sent_at: unknown }>;
const press = (a: Account, body: Record<string, unknown> = {}, key?: string) => {
  const r = request(app).post(`/api/properties/${a.property}/blast-buyers`);
  return (key ? r.set("Idempotency-Key", key) : r).send({ subject: "New land", body: "Five acres", financingType: "any", ...body });
};

describe.runIf(realDbAvailable)("a buyer blast cut off by a restart — real database", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    const { emailService } = await import("../../server/services/emailService");
    Reflect.set(emailService, "performSend", async (m: Mail) => {
      H.mails.push(m);
      H.now++;
      H.most = Math.max(H.most, H.now);
      await new Promise((r) => setTimeout(r, 15));
      H.now--;
      return H.answer(m);
    });
    const { registerBuyerBlastRoutes } = await import("../../server/routes-buyer-blasts");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: acting }, organizationId: acting, user: { id: `user-${acting}` } });
      next();
    });
    registerBuyerBlastRoutes(app);
  });
  beforeEach(() => {
    H.mails.length = 0;
    H.most = 0;
    H.answer = () => ({ success: true, messageId: "m" });
    H.between = null;
  });
  afterAll(async () => {
    const { db } = await import("../../server/db");
    await deleteOrgRows(db, orgs).catch(() => undefined);
  });

  it("emails only the buyers it hadn't reached, and ends with true counts", async () => {
    const a = await account(6);
    const b = await cutOff(a);
    await claim(a, b.recipients[0], "succeeded"); // went out; the server stopped before writing it down
    await claim(a, b.recipients[1], "in_flight"); // handed over; the answer was lost with the server
    await claim(a, b.recipients[2], "ambiguous");
    await q`UPDATE leads SET do_not_contact = true WHERE id = ${a.people[3].lead}`; // asked to stop since
    await finish();

    expect(H.mails.map((m) => m.to).sort()).toEqual([a.people[4].email, a.people[5].email]);
    expect((await people(b.id)).map((r) => r.status)).toEqual(["sent", "unconfirmed", "unconfirmed", "failed", "sent", "sent"]);
    expect((await people(b.id))[3].failure_reason).toMatch(/asked you to stop/);
    expect(await blastNow(b.id)).toMatchObject({ status: "sent", sent_count: 3, failed_count: 1 });

    await finish();
    expect(H.mails).toHaveLength(2);
  });

  it("each email carries its own once-only key, in the account's own name", async () => {
    const a = await account(2);
    const res = await press(a);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const ids = (await q`SELECT id FROM buyer_blast_recipients WHERE blast_id = ${res.body.blast.id}`).map((r) => `buyer-blast:${r.id}`).sort();
    expect(H.mails.map((m) => m.idempotencyKey).sort()).toEqual(ids);
    expect(new Set(H.mails.map((m) => `${m.purpose} ${m.organizationId}`))).toEqual(new Set([`counterparty ${a.org}`]));
    expect(res.body.blast).toMatchObject({ status: "sent", sentCount: 2, failedCount: 0 });
  });

  it("sends a few at a time, not the whole list at once", async () => {
    const a = await account(12);
    expect((await press(a)).body.blast).toMatchObject({ status: "sent", sentCount: 12 });
    expect(H.most).toBeGreaterThan(1);
    expect(H.most).toBeLessThanOrEqual(5);
  });

  it("leaves alone a blast that is still going out, and one that only just started", async () => {
    const going = await account(3);
    const g = await cutOff(going);
    await q`UPDATE buyer_blast_recipients SET status = 'sent', sent_at = now() WHERE id = ${g.recipients[0]}`;
    const fresh = await account(1);
    const f = await cutOff(fresh, 1);
    await finish();
    expect(H.mails).toEqual([]);
    expect((await blastNow(g.id)).status).toBe("queued");
    expect((await blastNow(f.id)).status).toBe("queued");
  });

  it("waits while the account is paused or far past due, and carries on after", async () => {
    const a = await account(1);
    const b = await cutOff(a);
    await q`UPDATE organizations SET dunning_stage = 'suspended' WHERE id = ${a.org}`;
    await finish();
    expect(H.mails).toEqual([]);
    await q`UPDATE organizations SET dunning_stage = 'none' WHERE id = ${a.org}`;
    await finish();
    expect(H.mails.map((m) => m.to)).toEqual([a.people[0].email]);
    expect((await blastNow(b.id)).status).toBe("sent");
  });

  it("a day later what is left is closed, never emailed", async () => {
    const a = await account(3);
    const b = await cutOff(a, 25 * 60);
    await claim(a, b.recipients[0], "succeeded");
    await claim(a, b.recipients[1], "in_flight");
    await finish();
    expect(H.mails).toEqual([]);
    const rows = await people(b.id);
    expect(rows.map((r) => r.status)).toEqual(["sent", "unconfirmed", "failed"]);
    expect(rows[2].failure_reason).toMatch(/a day went by/);
    expect(await blastNow(b.id)).toMatchObject({ status: "sent", sent_count: 1, failed_count: 1 });
  });

  it("does not offer a property that was sold, deleted or may not be advertised since", async () => {
    const sold = await account(1);
    const s = await cutOff(sold);
    await q`UPDATE properties SET status = 'sold' WHERE id = ${sold.property}`;
    const gone = await account(1);
    const d = await cutOff(gone);
    await q`UPDATE properties SET status = 'deleted' WHERE id = ${gone.property}`;
    const blocked = await account(1, { status: "under_contract", state: "IL" });
    const x = await cutOff(blocked);
    const unasked = await account(1, { status: "under_contract", state: "CA" });
    const u = await cutOff(unasked);
    await finish();
    expect(H.mails).toEqual([]);
    for (const b of [s, d, x, u]) expect((await blastNow(b.id)).status).toBe("failed");
    expect((await people(s.id))[0].failure_reason).toMatch(/sold/);
    expect((await people(d.id))[0].failure_reason).toMatch(/deleted/);
    expect((await people(x.id))[0].failure_reason).toMatch(/blocked in IL/);
    expect((await people(u.id))[0].failure_reason).toMatch(/needs your acknowledgement/);
  });

  it("finishes one whose state warning was acknowledged when it was sent, and only for that property", async () => {
    const a = await account(1, { status: "under_contract", state: "CA" });
    const b = await cutOff(a);
    const { recordComplianceAck } = await import("../../server/services/wholesale/offerCompliance");
    const ack = (entityId: number, surface: "buyer_blast" | "property_flyer") =>
      recordComplianceAck({ organizationId: a.org, userId: "u", surface, entityType: "property", entityId, state: "CA" },
        { recommendation: "r", citation: "c", summary: "s", attorneyReviewed: false });
    const { blastWarningAcknowledged } = await import("../../server/services/wholesale/offerCompliance");
    const about = { organizationId: a.org, propertyId: a.property, createdAt: new Date(Date.now() - 10 * MINUTE) };
    await ack(a.property + 1, "buyer_blast");
    await ack(a.property, "property_flyer");
    expect(await blastWarningAcknowledged(about)).toBe(false);
    await ack(a.property, "buyer_blast");
    expect(await blastWarningAcknowledged({ ...about, createdAt: new Date(Date.now() + 10 * MINUTE) }), "an older acknowledgement is for an older blast").toBe(false);
    await finish();
    expect(H.mails.map((m) => m.to)).toEqual([a.people[0].email]);
    expect((await blastNow(b.id)).status).toBe("sent");
  });

  it("an email whose answer is lost reads 'may have been sent', counts toward the weekly limit, and isn't retried", async () => {
    const a = await account(1);
    H.answer = () => { throw new Error("socket hang up"); };
    const first = await press(a);
    expect(first.status).toBe(201);
    expect((await people(first.body.blast.id))[0].status).toBe("unconfirmed");
    expect(first.body.blast).toMatchObject({ status: "sent", sentCount: 0, failedCount: 0 });
    await finish();
    expect(H.mails).toHaveLength(1);
    await press(a, { subject: "Second" });
    H.mails.length = 0;
    const third = await press(a, { subject: "Third", dryRun: true });
    expect(third.body).toMatchObject({ recipientCount: 0, suppressedCount: 1 });
  });

  it("an email the provider refused is a failure, and the blast says so", async () => {
    const a = await account(2);
    H.answer = (m) => (m.to === a.people[0].email ? { success: false, error: "Address refused", errorType: "rejected", attempts: 0 } : { success: true, messageId: "m" });
    const res = await press(a);
    expect(res.body.blast.sentCount).toBe(1);
    expect((await people(res.body.blast.id)).map((r) => r.status)[1]).toBe("sent");
  });

  /*
   * Two senders on one blast (2027-01-02): a slow first sender wakes while the
   * finisher works on the same blast. Nobody was emailed twice, but a buyer who
   * did get it could read "not sent", was left out of the two-a-week limit and
   * could be emailed again in the next blast.
   */
  const send = async (a: Account, id: string) => (await import("../../server/services/wholesale/buyerBlastSend")).sendBlast(a.org, id);
  const refusal = { success: false, error: "Address refused", errorType: "recipient_rejected", attempts: 1 };

  it("an email the other sender has just sent reads as sent", async () => {
    const a = await account(1);
    const b = await cutOff(a);
    H.between = async (_m, mail) => {
      await mail(); // the other sender's, accepted a moment before this one asks
      return { success: false, mayHaveBeenSent: true, retryable: false, error: "Outward action email.counterparty:x is already in flight." };
    };
    await send(a, b.id);
    expect(H.mails).toHaveLength(1);
    expect((await people(b.id))[0]).toMatchObject({ status: "sent", failure_reason: null, sent_at: expect.anything() });
    expect(await blastNow(b.id)).toMatchObject({ status: "sent", sent_count: 1, failed_count: 0 });
    const [buyer] = await q`SELECT engagement FROM buyer_profiles WHERE id = ${a.people[0].id}`;
    expect(buyer.engagement?.lastContactDate).toBeTruthy();
  });

  it("one the other sender had refused says why in the provider's words", async () => {
    const a = await account(1);
    const b = await cutOff(a);
    H.answer = () => refusal;
    H.between = async (_m, mail) => {
      await mail();
      return { success: false, mayHaveBeenSent: true, retryable: false, error: "Outward action email.counterparty:x is already in flight." };
    };
    await send(a, b.id);
    expect((await people(b.id))[0]).toMatchObject({ status: "failed", failure_reason: "Address refused" });
  });

  it("refused for one sender and accepted for the other, it reads as sent", async () => {
    const a = await account(1);
    const b = await cutOff(a);
    H.answer = () => (H.mails.length === 1 ? refusal : { success: true, messageId: "m" });
    let calls = 0;
    H.between = async (_m, mail) => {
      if (++calls === 1) {
        await vi.waitFor(() => expect(calls).toBe(2), { timeout: 30_000, interval: 20 });
        return mail();
      }
      await vi.waitFor(async () => expect((await people(b.id))[0].status).toBe("failed"), { timeout: 30_000, interval: 20 });
      return mail();
    };
    await Promise.all([send(a, b.id), send(a, b.id)]);
    expect(H.mails).toHaveLength(2);
    expect((await people(b.id))[0]).toMatchObject({ status: "sent", failure_reason: null });
    expect(await blastNow(b.id)).toMatchObject({ status: "sent", sent_count: 1, failed_count: 0 });
  });

  it("a blast closed while its sender held a few emails shows the ones that left, and keeps a later answer", async () => {
    const a = await account(4);
    const b = await cutOff(a);
    let open = () => undefined as void;
    const gate = new Promise<void>((done) => { open = done; });
    H.answer = (m) => {
      if (m.to === a.people[3].email) throw new Error("socket hang up");
      return { success: true, messageId: "m" };
    };
    let held = 0;
    H.between = async (m, mail) => {
      held++;
      await gate;
      return m.to === a.people[2].email ? refusal : mail();
    };
    const sending = send(a, b.id);
    await vi.waitFor(() => expect(held).toBe(4), { timeout: 30_000, interval: 20 });
    await q`UPDATE properties SET status = 'deleted' WHERE id = ${a.property}`;
    await finish();
    expect((await people(b.id)).map((r) => r.status)).toEqual(["failed", "failed", "failed", "failed"]);
    await q`UPDATE buyer_blast_recipients SET status = 'bounced' WHERE id = ${b.recipients[1]}`;
    open();
    await sending;
    const rows = await people(b.id);
    expect(rows.map((r) => r.status)).toEqual(["sent", "bounced", "failed", "unconfirmed"]);
    expect(rows[0].failure_reason).toBeNull();
    expect(rows[2].failure_reason).toMatch(/deleted/);
    expect(await blastNow(b.id)).toMatchObject({ status: "sent", sent_count: 1, failed_count: 2 });
  });

  it("a doubt that the other sender has since settled doesn't come back", async () => {
    const a = await account(1);
    const b = await cutOff(a);
    await claim(a, b.recipients[0], "in_flight");
    await claim(a, "another-buyer", "ambiguous"); // a doubt about somebody else's email
    const { pool } = await import("../../server/db");
    const holder = await pool.connect();
    try {
      // The doubting sender has read "on its way" and waits to write it down; the other one is refused meanwhile.
      await holder.query("BEGIN");
      const me = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      await holder.query("LOCK TABLE buyer_blast_recipients IN SHARE MODE");
      const sending = send(a, b.id);
      await vi.waitFor(async () => {
        const { rows } = await holder.query("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [me]);
        expect(rows).toHaveLength(1);
      }, { timeout: 30_000, interval: 50 });
      await holder.query("UPDATE outward_actions SET status = 'failed', last_error = 'Address refused' WHERE organization_id = $1 AND idempotency_key = $2", [a.org, `buyer-blast:${b.recipients[0]}`]);
      await holder.query("UPDATE buyer_blast_recipients SET status = 'failed', failure_reason = 'Address refused' WHERE id = $1", [b.recipients[0]]);
      await holder.query("COMMIT");
      await sending;
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await people(b.id))[0]).toMatchObject({ status: "failed", failure_reason: "Address refused" });
  });

  it("pressing Send again while one is going out is refused, and the same press twice is one blast", async () => {
    const a = await account(1);
    await cutOff(a, 1);
    const again = await press(a);
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/still going out/);
    expect(H.mails).toEqual([]);

    const c = await account(1);
    const one = await press(c, {}, `${tag}-same`);
    const two = await press(c, {}, `${tag}-same`);
    expect([one.status, two.status]).toEqual([201, 201]);
    expect(two.body.blast.id).toBe(one.body.blast.id);
    expect(H.mails).toHaveLength(1);
  });

  it("two presses at the same moment make one blast", async () => {
    const a = await account(2);
    const { pool } = await import("../../server/db");
    const gate = await pool.connect();
    try {
      // Nothing can be saved until the gate opens, so both presses get as far as they can before either is.
      await gate.query("BEGIN");
      await gate.query("LOCK TABLE buyer_blasts IN SHARE MODE");
      const me = (await gate.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const pressed = Promise.all([press(a).then((r) => r), press(a).then((r) => r)]);
      await vi.waitFor(async () => {
        const { rows } = await gate.query(
          "WITH held AS (SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))) SELECT count(*)::int AS n FROM pg_stat_activity w WHERE w.pid IN (SELECT pid FROM held) OR EXISTS (SELECT 1 FROM held WHERE held.pid = ANY(pg_blocking_pids(w.pid)))",
          [me],
        );
        expect(rows[0].n).toBeGreaterThanOrEqual(2);
      }, { timeout: 30_000, interval: 50 });
      await gate.query("COMMIT");
      expect((await pressed).map((r) => r.status).sort()).toEqual([201, 409]);
      expect(H.mails).toHaveLength(2);
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
    }
  });

  it("a slow send answers in time with how far it got, and carries on by itself", async () => {
    const a = await account(7);
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) =>
      real(fn, ms === 20_000 ? 400 : ms, ...(rest as []))) as never);
    let open = () => undefined as void;
    const gate = new Promise<void>((done) => { open = done; });
    H.answer = (m) => (a.people.slice(5).some((p) => p.email === m.to) ? gate.then(() => ({ success: true, messageId: "m" })) : { success: true, messageId: "m" });
    const res = await press(a);
    spy.mockRestore();
    expect(res.status).toBe(201);
    expect(res.body.blast).toMatchObject({ status: "queued", sentCount: 5, recipientCount: 7 });
    open();
    await vi.waitFor(async () => expect(await blastNow(res.body.blast.id)).toMatchObject({ status: "sent", sent_count: 7 }), { timeout: 30_000, interval: 100 });
    expect(H.mails).toHaveLength(7);
  });
});
