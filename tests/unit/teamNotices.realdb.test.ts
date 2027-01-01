/**
 * A seller replies, a payment is missed, a note is paid off, an import
 * finishes: the customer's own team is told, in the app and by email, exactly
 * as each person's switches say.
 *
 * Before: those switches were on the settings screen and nothing read them.
 *
 * Real database, real webhook handler, real scans and jobs, real dispatcher and
 * real email service. The one stand-in is the SES client, so nothing leaves the
 * machine. `teamNotices` is the real module; its calls are only remembered, so a
 * test can wait for the ones the webhooks do not wait for. Skips without
 * ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("teamNotices.realdb.test.ts");

const H = vi.hoisted(() => {
  process.env.AWS_ACCESS_KEY_ID = "test-only";
  process.env.AWS_SECRET_ACCESS_KEY = "test-only";
  process.env.AWS_SES_FROM_EMAIL = "no-reply@example.test";
  process.env.APP_URL = "https://app.example.test";
  return { mail: [] as Array<{ to: string; subject: string; text: string; html: string }>, sesDown: false, pending: [] as Array<Promise<unknown>> };
});
vi.mock("@aws-sdk/client-ses", () => {
  class Command { constructor(public input: unknown) {} }
  return {
    SESClient: class {
      async send(cmd: { input: { RawMessage: { Data: Uint8Array } } }) {
        if (H.sesDown) throw new Error("mail is down");
        const raw = Buffer.from(cmd.input.RawMessage.Data).toString("utf8");
        const header = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(raw)?.[1].trim() ?? "";
        const [, text = "", html = ""] = raw.split(/^--=_acreos_.*$/m);
        H.mail.push({ to: header("To"), subject: header("Subject"), text, html });
        return { MessageId: randomUUID() };
      }
    },
    SendEmailCommand: Command, SendRawEmailCommand: Command, GetSendQuotaCommand: Command,
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/teamNotices", async (importActual) => {
  const actual = await importActual<Record<string, (...a: unknown[]) => Promise<void>>>();
  const remembered = (name: string) => (...args: unknown[]) => {
    const done = actual[name](...args);
    H.pending.push(done);
    return done;
  };
  return Object.fromEntries(Object.keys(actual).map((name) => [name, remembered(name)]));
});

// The daily rent job reads every organization, and other files run it too. The
// rent tests below live in 2098, a day no other file reaches, and this narrows
// the job's own sweep to this file's organization so it reaches nobody else.
const only = vi.hoisted(() => ({ orgId: 0 }));
vi.mock("../../server/utils/orgScopedDb", async (importActual) => {
  const actual = await importActual<typeof import("../../server/utils/orgScopedDb")>();
  const { rentCharges, rentalLeases } = await import("../../shared/schema");
  const { and, eq } = await import("drizzle-orm");
  type Fn = (...args: unknown[]) => unknown;
  const narrow = (builder: object, table?: unknown): object =>
    new Proxy(builder, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function" || !["select", "selectDistinct", "from", "innerJoin", "where"].includes(String(key))) {
          return typeof value === "function" ? (value as Fn).bind(target) : value;
        }
        return (...args: unknown[]) => {
          const on = key === "from" ? args[0] : table;
          const mine = on === rentCharges ? rentCharges : on === rentalLeases ? rentalLeases : null;
          const passed = key === "where" && mine ? [and(args[0] as never, eq(mine.organizationId, only.orgId))] : args;
          return narrow((value as Fn).apply(target, passed) as object, on);
        };
      },
    });
  return { ...actual, unscopedForPlatformOps: (reason: string) => narrow(actual.unscopedForPlatformOps(reason)) };
});

const tag = `teamnotice${randomUUID().slice(0, 8)}`;
const OWNER = `${tag}-owner`;
const ANA = `${tag}-ana`; // va: sees only the leads assigned to her
const BEN = `${tag}-ben`; // va: sees only the leads assigned to him
const LEFT = `${tag}-left`; // no longer on the team
const PEOPLE = [OWNER, ANA, BEN, LEFT];
const mailTo = (id: string) => `${id}@example.test`;
const SECRET = "I would take forty two thousand";
const DAY = 86_400_000;

describe.runIf(realDbAvailable)("team notices (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let users: typeof import("../../shared/models/auth").users;
  let clock: typeof import("../../server/utils/clock");
  let orgId = 0;
  const member: Record<string, number> = {};
  let anaLead = { id: 0, phone: "" };
  let benLead = { id: 0, phone: "" };

  const newLead = async (assignedTo: number, firstName: string, phone: string) => {
    const [row] = await db.insert(s.leads).values({ organizationId: orgId, firstName, lastName: "Ler", type: "seller", assignedTo, phone, email: `${firstName}-${tag}@example.test` }).returning();
    return { id: row.id, phone };
  };

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ users } = await import("../../shared/models/auth"));
    clock = await import("../../server/utils/clock");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: OWNER }).returning();
    orgId = org.id;
    only.orgId = orgId;
    await db.insert(users).values(PEOPLE.map((id) => ({ id, email: mailTo(id) })));
    for (const [userId, role] of [[OWNER, "owner"], [ANA, "va"], [BEN, "va"], [LEFT, "member"]]) {
      const [m] = await db
        .insert(s.teamMembers)
        // The owner's row carries no address, as sign-up writes it.
        .values({ organizationId: orgId, userId, role, email: userId === OWNER ? null : mailTo(userId), isActive: userId !== LEFT })
        .returning();
      member[userId] = m.id;
    }
    anaLead = await newLead(member[ANA], "Asel", "+15125550171");
    benLead = await newLead(member[BEN], "Bsel", "+15125550172");
  });

  afterAll(async () => {
    const mine = <T extends { organizationId: import("drizzle-orm").AnyColumn }>(t: T) => orm.eq(t.organizationId, orgId);
    await db.delete(s.messages).where(mine(s.messages));
    for (const t of [
      s.conversations, s.notifications, s.activityLog, s.activityEvents, s.leadActivities, s.leadEmails, s.inboxMessages, s.importJobs, s.outwardActions,
      s.emailWarmupState, s.paymentApplications, s.payments, s.notes, s.acquiredNotes, s.properties, s.leads, s.teamMembers,
    ]) await db.delete(t).where(mine(t));
    // An emailed request to stop goes on the list every organization's email reads.
    await db.delete(s.emailSuppressions).where(orm.like(s.emailSuppressions.email, `%${tag}@example.test`));
    await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId));
    await db.delete(users).where(orm.inArray(users.id, PEOPLE));
  });

  beforeEach(async () => {
    await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
    await db.delete(s.outwardActions).where(orm.eq(s.outwardActions.organizationId, orgId));
    await choose({});
    H.mail.length = 0;
    H.sesDown = false;
  });
  afterEach(() => clock.setSimulatedClockOffset(0));

  /** Everyone's stored choices. */
  const choose = (overrides: Record<string, Record<string, boolean>>) =>
    db.update(users).set({ notificationPrefs: { overrides } }).where(orm.inArray(users.id, PEOPLE));
  const settled = async () => {
    while (H.pending.length > 0) await H.pending.shift();
  };
  const bell = async () => {
    await settled();
    return db.select().from(s.notifications).where(orm.eq(s.notifications.organizationId, orgId)).orderBy(s.notifications.id);
  };
  const told = async () => (await bell()).map((n) => n.userId).sort();
  const mailed = async () => {
    await settled();
    return H.mail.map((m) => m.to).sort();
  };

  const text = async (from: string, body: string, sid = `SM${randomUUID()}`) => {
    const { handleIncomingSMS } = await import("../../server/services/smsService");
    return handleIncomingSMS(orgId, from, "+15125550100", body, sid);
  };
  const email = async (lead: { id: number }, textBody: string, messageId = `<${randomUUID()}@example.test>`) => {
    const { generateReplyToAddress, processInboundEmail } = await import("../../server/services/inboundEmailService");
    return processInboundEmail({ from: `seller-${tag}@example.test`, to: generateReplyToAddress(lead.id, orgId), subject: "Re: your letter", textBody, messageId });
  };

  describe("a seller replies", () => {
    it("by text: one row and one email each, to the owner and the lead's own teammate", async () => {
      expect((await text(anaLead.phone, SECRET)).success).toBe(true);
      expect(await told()).toEqual([ANA, OWNER].sort());
      expect(await mailed()).toEqual([mailTo(ANA), mailTo(OWNER)].sort());
      const [row] = await bell();
      expect(row).toMatchObject({ type: "lead.responded", title: "Asel Ler replied", entityType: "lead", entityId: anaLead.id, metadata: { actionUrl: `/leads/${anaLead.id}` } });
      // The seller's words stay in the app.
      for (const m of H.mail) {
        expect(m.subject).toBe("Asel Ler replied");
        expect(m.text).toContain(`https://app.example.test/leads/${anaLead.id}`);
        expect(m.html).toContain(`href="https://app.example.test/leads/${anaLead.id}"`);
        expect(m.text + m.html + row.message).not.toContain("forty two");
        expect(m.subject + m.text).not.toContain("!");
      }
    });

    it("by email: the same, for the lead it belongs to", async () => {
      expect((await email(benLead, SECRET)).success).toBe(true);
      expect(await told()).toEqual([BEN, OWNER].sort());
      expect(await mailed()).toEqual([mailTo(BEN), mailTo(OWNER)].sort());
    });

    it("each switch decides its own channel", async () => {
      await choose({ "lead.responded": { email: false } });
      await text(anaLead.phone, "Yes, still own it");
      expect((await told()).length).toBe(2);
      expect(await mailed()).toEqual([]);

      await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
      await choose({ "lead.responded": { inApp: false } });
      await text(anaLead.phone, "Call me tomorrow");
      expect(await told()).toEqual([]);
      expect((await mailed()).length).toBe(2);
    });

    it("switched off: nobody is told and the reply is still stored", async () => {
      await choose({ "lead.responded": { inApp: false, email: false } });
      expect((await text(anaLead.phone, "Call me")).dbMessageId).toBeGreaterThan(0);
      expect(await told()).toEqual([]);
      expect(await mailed()).toEqual([]);
    });

    it("a retried webhook tells nobody twice, by text or by email", async () => {
      const sid = `SM${randomUUID()}`;
      await text(anaLead.phone, "Call me", sid);
      await text(anaLead.phone, "Call me", sid);
      expect((await told()).length).toBe(2);
      const id = `<${randomUUID()}@example.test>`;
      await email(benLead, "Call me", id);
      await email(benLead, "Call me", id);
      expect((await told()).length).toBe(4);
      expect((await mailed()).length).toBe(4);
    });

    it("a request to stop is not a reply", async () => {
      await text(anaLead.phone, "Please stop texting me");
      await email(anaLead, "Unsubscribe\n\n> On Monday we wrote: do you still own the land?");
      await email(benLead, "Hello,\n\nPlease take me off your list.");
      expect(await told()).toEqual([]);
      expect(await mailed()).toEqual([]);
      // Our own footer quoted back under a real answer does not make it one.
      await email(anaLead, "Yes, I still own it.\n\n> Unsubscribe");
      expect((await told()).length).toBe(2);
    });

    it("STOP itself is not a reply", async () => {
      const quitter = await newLead(member[ANA], "Quit", "+15125550179");
      await text(quitter.phone, "STOP");
      expect(await told()).toEqual([]);
      expect(await mailed()).toEqual([]);
    });

    it("a burst from one seller is one email an hour, whichever way they write", async () => {
      await text(anaLead.phone, "Hi");
      await settled();
      await text(anaLead.phone, "Are you there?");
      await settled();
      await email(anaLead, "Sent you a text too");
      expect((await told()).length).toBe(6);
      expect((await mailed()).length).toBe(2);
      // Another seller is not held back by the first.
      await text(benLead.phone, "Hello");
      expect((await mailed()).length).toBe(4);
      clock.setSimulatedClockOffset(61 * 60_000);
      await text(anaLead.phone, "Still here");
      expect((await mailed()).length).toBe(6);
    });

    it("the hour runs from the last email, not from the top of the clock", async () => {
      const HOUR = 3_600_000;
      const now = Date.now();
      // The most recent five-to: the second text lands ten minutes on, in the next clock hour.
      const fiveTo = Math.floor((now - 55 * 60_000) / HOUR) * HOUR + 55 * 60_000;
      clock.setSimulatedClockOffset(fiveTo - now);
      await text(anaLead.phone, "Hi");
      await settled();
      clock.setSimulatedClockOffset(fiveTo - now + 10 * 60_000);
      await text(anaLead.phone, "Are you there?");
      expect((await told()).length).toBe(4);
      expect((await mailed()).length).toBe(2);
    });

    it("mail being down does not fail the webhook, and the bell still has it", async () => {
      H.sesDown = true;
      expect((await text(anaLead.phone, "Hi")).success).toBe(true);
      expect((await told()).length).toBe(2);
    });
  });

  describe("a payment is missed", () => {
    const newNote = async (borrowerId: number, over: Partial<typeof s.notes.$inferInsert> = {}) =>
      (await db.insert(s.notes).values({
        organizationId: orgId, borrowerId, status: "active", atrExemptionCode: "raw_land", originalPrincipal: "1000", currentBalance: "900", interestRate: "0", termMonths: 12, gracePeriodDays: 0,
        monthlyPayment: "90", startDate: new Date("2026-01-01"), firstPaymentDate: new Date("2026-02-01"), nextPaymentDate: new Date(Date.now() - 6 * DAY), ...over,
      }).returning())[0];
    const scan = async () => (await import("../../server/services/notePaymentDueDetector")).runNotePaymentDueScan();
    afterEach(async () => {
      await db.delete(s.paymentApplications).where(orm.eq(s.paymentApplications.organizationId, orgId));
      await db.delete(s.payments).where(orm.eq(s.payments.organizationId, orgId));
      await db.delete(s.notes).where(orm.eq(s.notes.organizationId, orgId));
    });

    it("one row for each note, one email for the run, and nothing on the next run", async () => {
      const [a, b] = [await newNote(anaLead.id), await newNote(benLead.id)];
      await scan();
      const rows = await bell();
      expect(rows.filter((r) => r.userId === OWNER).map((r) => r.title).sort()).toEqual(["Asel Ler's payment is past due", "Bsel Ler's payment is past due"]);
      // A teammate limited to their own leads hears about their own borrower only.
      expect(rows.filter((r) => r.userId === ANA).map((r) => r.title)).toEqual(["Asel Ler's payment is past due"]);
      expect(await mailed()).toEqual([mailTo(ANA), mailTo(BEN), mailTo(OWNER)].sort());
      const toOwner = H.mail.find((m) => m.to === mailTo(OWNER));
      expect(toOwner?.subject).toBe("2 note payments past due");
      for (const n of [a, b]) expect(toOwner?.text).toContain(`https://app.example.test/finance?note=${n.id}`);
      expect(toOwner?.text).toContain("6 days ago");
      expect(H.mail.find((m) => m.to === mailTo(ANA))?.text).not.toContain("Bsel");

      await scan();
      // A run that recorded the miss but failed before publishing it runs again in full.
      for (const n of [a, b]) await db.execute(orm.sql`delete from event_mesh_events where payload->>'dedupeKey' like ${`note-payment:${n.id}:%`}`);
      await scan();
      expect((await bell()).length).toBe(rows.length);
      expect((await mailed()).length).toBe(3);
    });

    it("switched off: nobody is told", async () => {
      await choose({ "finance.payment_missed": { inApp: false, email: false } });
      await newNote(anaLead.id);
      await scan();
      expect(await told()).toEqual([]);
      expect(await mailed()).toEqual([]);
    });

    it("an autopay debit is clearing: nobody is told about that note and no workflow starts; if it comes back, both happen, once", async () => {
      const { achMandates, achDebitAttempts } = await import("../../shared/schema/ach-autopay");
      const note = await newNote(anaLead.id);
      const [mandate] = await db.insert(achMandates).values({
        organizationId: orgId, noteId: note.id, borrowerLeadId: anaLead.id, status: "active", processorAccountId: "acct_x", processorCustomerId: "cus_x",
        processorPaymentMethodId: "pm_x", processorMandateId: "mandate_x", accountLast4: "6789", authorizationText: "I authorize", authorizationTextVersion: "v1",
        agreedAt: new Date(), agreedByEmail: "a@example.test", maxAmountCents: 9_000, scheduleDescription: "monthly",
      }).returning();
      const [attempt] = await db.insert(achDebitAttempts).values({
        organizationId: orgId, noteId: note.id, mandateId: mandate.id, idempotencyKey: `${tag}-clearing`, amountCents: 9_000,
        periodKey: note.nextPaymentDate!.toISOString().slice(0, 10), dueDate: note.nextPaymentDate!, status: "processing",
      }).returning();
      const staged = orm.sql`${s.outbox.payload}->>'dedupeKey' like ${`note-payment:${note.id}:%`}`;
      const workflow = async () => (await db.select().from(s.outbox).where(staged)).length;
      // Another note, just as late, with no debit on it.
      await newNote(benLead.id);
      const titles = async () => (await bell()).filter((r) => r.userId === OWNER).map((r) => r.title);
      await scan();
      expect([await titles(), await told(), await workflow()]).toEqual([["Bsel Ler's payment is past due"], [BEN, OWNER].sort(), 0]);

      await db.update(achDebitAttempts).set({ status: "returned" }).where(orm.eq(achDebitAttempts.id, attempt.id));
      await scan();
      await scan();
      expect([await titles(), await workflow()]).toEqual([["Bsel Ler's payment is past due", "Asel Ler's payment is past due"], 1]);
      await db.delete(achDebitAttempts).where(orm.eq(achDebitAttempts.noteId, note.id));
      await db.delete(s.outbox).where(staged);
    });

    it("says nothing about sample data", async () => {
      const [parcel] = await db.insert(s.properties).values({ organizationId: orgId, apn: `SAMPLE-${tag}`, county: "Mohave", state: "AZ", sizeAcres: "1" }).returning();
      await newNote(anaLead.id, { propertyId: parcel.id });
      await scan();
      expect(await told()).toEqual([]);
    });

    it("covers a bought note, once for each status it falls to", async () => {
      const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
      const due = new Date(Date.now() - 10 * DAY);
      const [note] = await db.insert(s.acquiredNotes).values({
        organizationId: orgId, borrowerId: anaLead.id, noteNumber: `${tag}-1`, payerName: "Pat Buyer", originationDate: day(400), acquisitionDate: day(200), maturityDate: day(-3000), acquisitionPriceCents: 3_500_000, originalPrincipalCents: 5_000_000,
        currentBalanceCents: 4_000_000, interestRateBps: 900, paymentAmountCents: 50_000, termMonths: 120, paymentDueDay: due.getUTCDate(), firstPaymentDate: day(10), nextPaymentDate: day(10), status: "performing",
      } as never).returning();
      const { runAcquiredNoteAgingSweep } = await import("../../server/jobs/acquiredNoteAging");
      await runAcquiredNoteAgingSweep();
      const rows = await bell();
      expect(rows.map((r) => r.userId).sort()).toEqual([ANA, OWNER].sort());
      expect(rows[0]).toMatchObject({ title: "Pat Buyer's payment is past due", metadata: { actionUrl: `/notes/${note.id}` } });
      expect(rows[0].message).toMatch(/has not been paid in full\. The note is now marked (late|in default)\.$/);
      expect((await mailed()).length).toBe(2);
      await runAcquiredNoteAgingSweep();
      expect((await bell()).length).toBe(2);
    });

    it("and the last payment: a note paid off is told once, a payment that leaves a balance is not", async () => {
      const { postServicedNotePayment } = await import("../../server/services/borrower/portalPaymentPosting");
      const note = await newNote(anaLead.id, { nextPaymentDate: new Date(Date.now() + 5 * DAY) });
      const pay = async (amountCents: number, transactionId: string) => {
        const [fresh] = await db.select().from(s.notes).where(orm.eq(s.notes.id, note.id));
        return postServicedNotePayment({ note: fresh, amountCents, transactionId, source: "manual" as never, paymentMethod: "check", sendReceipt: false });
      };
      await pay(9_000, `${tag}-p1`);
      expect(await told()).toEqual([]);
      await pay(81_000, `${tag}-p2`);
      await pay(81_000, `${tag}-p2`);
      const rows = await bell();
      expect(rows.map((r) => r.userId).sort()).toEqual([ANA, OWNER].sort());
      expect(rows[0]).toMatchObject({ type: "finance.note_paid_off", title: "Asel Ler's note is paid off" });
      expect(await mailed()).toEqual([mailTo(ANA), mailTo(OWNER)].sort());
    });
  });

  describe("rent is late", () => {
    const TODAY = Date.parse("2098-06-15T15:00:00Z");
    const iso = (ago: number) => new Date(TODAY - ago * DAY).toISOString().slice(0, 10);
    beforeEach(() => clock.setSimulatedClockOffset(TODAY - Date.now()));
    const say = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
    const run = async () => (await import("../../server/services/rentCycle")).runRentCycle();
    /** A lease that hasn't started, so the daily job posts nothing of its own on it. */
    const newLease = async (sellerId: number, who: Partial<typeof s.tenants.$inferInsert>, over: Partial<typeof s.rentalLeases.$inferInsert> = {}) => {
      const [home] = await db.insert(s.properties).values({ organizationId: orgId, apn: `${tag}-${randomUUID()}`, county: "Travis", state: "TX", sizeAcres: "0.2", status: "owned", address: "12 Oak St", city: "Austin", sellerId }).returning();
      const [lease] = await db.insert(s.rentalLeases).values({ organizationId: orgId, propertyId: home.id, unitLabel: "3B", startDate: iso(-60), monthlyRentCents: 140_000, state: "TX", status: "active", lateFeeGraceDays: 2, ...over }).returning();
      const [tenant] = await db.insert(s.tenants).values({ organizationId: orgId, ...who }).returning();
      await db.insert(s.leaseTenants).values({ organizationId: orgId, leaseId: lease.id, tenantId: tenant.id, isPrimary: true });
      return lease.id;
    };
    const owes = async (leaseId: string, dueAgo: number, over: Partial<typeof s.rentCharges.$inferInsert> = {}) =>
      (await db.insert(s.rentCharges).values({ organizationId: orgId, leaseId, chargedForMonth: `${iso(dueAgo).slice(0, 7)}-01`, dueDate: iso(dueAgo), amountCents: 140_000, balanceCents: 140_000, ...over }).returning())[0];
    const paid = (leaseId: string, payorType: string, cents: number) =>
      db.insert(s.rentPayments).values({ organizationId: orgId, leaseId, payorType, amountCents: cents, allocatedCents: cents, receivedAt: iso(0) });
    const toOwner = async () => (await bell()).filter((r) => r.userId === OWNER);
    afterEach(async () => {
      const mine = <T extends { organizationId: import("drizzle-orm").AnyColumn }>(t: T) => orm.eq(t.organizationId, orgId);
      for (const t of [s.rentPayments, s.rentCharges, s.leaseTenants, s.rentalLeases, s.tenants, s.properties]) await db.delete(t).where(mine(t));
    });

    it("one notice per late charge, naming the tenant, the unit, the amount and the days; one email for the run; nothing on the next", async () => {
      const a = await newLease(anaLead.id, { firstName: "Sam", lastName: "Ortiz" });
      const b = await newLease(benLead.id, { companyName: "Lee Bakery LLC", isEntity: true });
      await owes(a, 10, { paidCents: 20_000, balanceCents: 120_000 });
      await owes(b, 1); // inside the lease's two days of grace
      await run();
      const [row, ...more] = await toOwner();
      expect(more).toEqual([]);
      expect(row).toMatchObject({
        type: "finance.rent_late",
        title: "Sam Ortiz's rent is past due",
        message: `12 Oak St, Austin · unit 3B · Sam Ortiz. $1,200.00 was due ${say(iso(10))}, 10 days ago, and has not been paid.`,
        metadata: { actionUrl: "/rent-roll" },
      });
      // Like a missed loan payment: a teammate limited to their own leads hears about theirs only.
      expect((await bell()).map((r) => r.userId).sort()).toEqual([ANA, OWNER].sort());
      expect(await mailed()).toEqual([mailTo(ANA), mailTo(OWNER)].sort());

      await run();
      expect((await bell()).length).toBe(2);
      expect((await mailed()).length).toBe(2);

      await db.update(s.rentCharges).set({ dueDate: iso(5) }).where(orm.eq(s.rentCharges.leaseId, b));
      await owes(a, 40);
      H.mail.length = 0;
      await run();
      expect((await toOwner()).map((r) => r.title).sort()).toEqual(["Lee Bakery LLC's rent is past due", "Sam Ortiz's rent is past due", "Sam Ortiz's rent is past due"]);
      expect(H.mail.find((m) => m.to === mailTo(OWNER))?.subject).toBe("2 rent charges past due");
    });

    it("switched off: nobody is told", async () => {
      await choose({ "finance.rent_late": { inApp: false, email: false } });
      await owes(await newLease(anaLead.id, { firstName: "Sam", lastName: "Ortiz" }), 10);
      await run();
      expect([await told(), await mailed()]).toEqual([[], []]);
    });

    it("only the housing authority's part is unpaid: the tenant is not called late", async () => {
      const lease = await newLease(anaLead.id, { firstName: "Sam", lastName: "Ortiz" }, { isSection8: true });
      await owes(lease, 10, { hapPortionCents: 100_000, tenantPortionCents: 40_000, paidCents: 40_000, balanceCents: 100_000 });
      await paid(lease, "tenant", 40_000);
      // Not late yet, and the tenant owes their part of it. That says nothing about the older month.
      await owes(lease, -20, { hapPortionCents: 100_000, tenantPortionCents: 40_000 });
      await run();
      const [row, ...more] = await toOwner();
      expect(more).toEqual([]);
      expect(row.title).toBe("A housing authority's rent payment is past due");
      expect(row.message).toContain("$1,000.00 was due");
      expect(row.message).toContain("That is the housing authority's part. The tenant has paid theirs.");
    });

    it("the tenant's part is unpaid: that part is the amount, not the whole rent", async () => {
      const lease = await newLease(anaLead.id, { firstName: "Sam", lastName: "Ortiz" }, { isSection8: true });
      await owes(lease, 10, { hapPortionCents: 100_000, tenantPortionCents: 40_000, paidCents: 100_000, balanceCents: 40_000 });
      await paid(lease, "hap", 100_000);
      await owes(lease, 45, { hapPortionCents: 100_000, tenantPortionCents: 40_000 });
      await run();
      const rows = await toOwner();
      expect(rows.map((r) => r.title)).toEqual(["Sam Ortiz's rent is past due", "Sam Ortiz's rent is past due"]);
      for (const r of rows) expect(r.message).toContain("$400.00 was due");
    });

    it("nobody recorded whose part is whose: it says that, and blames nobody", async () => {
      const lease = await newLease(anaLead.id, { firstName: "Sam", lastName: "Ortiz" }, { isSection8: true });
      await owes(lease, 10);
      await run();
      const [row] = await toOwner();
      expect(row.title).toBe("Rent is past due");
      expect(row.message).toContain("Your records don't say how much of it is the tenant's and how much is the housing authority's.");
    });
  });

  it("leads finished importing: the person who asked and those who see every lead, by their switches", async () => {
    const { createImportJob, runMigrationJobsTick } = await import("../../server/services/migrationJobs");
    await choose({ "lead.imported": { email: true } });
    const job = await createImportJob({ organizationId: orgId, userId: ANA, kind: "leads", payload: Buffer.from("firstName,lastName,type\nIna,Port,seller\nIvo,Port,seller\n") });
    const status = async () => (await db.select({ status: s.importJobs.status }).from(s.importJobs).where(orm.eq(s.importJobs.id, job.id)))[0].status;
    for (let i = 0; i < 20 && (await status()) !== "completed"; i++) await runMigrationJobsTick();
    const rows = await bell();
    expect(rows.map((r) => r.userId).sort()).toEqual([ANA, OWNER].sort());
    expect(rows[0]).toMatchObject({ title: "Your leads finished importing", message: "2 leads added." });
    expect(await mailed()).toEqual([mailTo(ANA), mailTo(OWNER)].sort());
  });
});
