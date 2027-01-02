/**
 * A borrower's statement that was not emailed the first time.
 *
 * Before: it was never tried again. A daily limit, a brief outage or a lender
 * who connected email a day late left the borrower without one, and the lender
 * was not told whose.
 *
 * Real database, real statement generator, real email service, send boundary
 * and team notices. The stand-ins are the SES client, so nothing leaves the
 * machine, and whether the lender has an email identity. SYNTHETIC data.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("statementsReachBorrowers.realdb.test.ts");
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const H = vi.hoisted(() => {
  process.env.AWS_ACCESS_KEY_ID = "test-only";
  process.env.AWS_SECRET_ACCESS_KEY = "test-only";
  process.env.AWS_SES_FROM_EMAIL = "no-reply@example.test";
  process.env.APP_URL = "https://app.example.test";
  return { mail: [] as Array<{ to: string; subject: string; text: string }>, connected: true, tries: 0, sesSays: null as null | Error };
});
vi.mock("@aws-sdk/client-ses", () => {
  class Command { constructor(public input: unknown) {} }
  return {
    SESClient: class {
      async send(cmd: { input: { RawMessage: { Data: Uint8Array } } }) {
        const raw = Buffer.from(cmd.input.RawMessage.Data).toString("utf8");
        const header = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(raw)?.[1].trim() ?? "";
        const toTeam = header("To").includes("-owner@");
        if (!toTeam) H.tries += 1;
        if (!toTeam && H.sesSays) throw H.sesSays;
        H.mail.push({ to: header("To"), subject: header("Subject"), text: raw.split(/^--=_acreos_.*$/m)[1] ?? "" });
        return { MessageId: randomUUID() };
      }
    },
    SendEmailCommand: Command, SendRawEmailCommand: Command, GetSendQuotaCommand: Command,
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/orgEmailIdentity", async (original) => ({
  ...(await original<typeof import("../../server/services/orgEmailIdentity")>()),
  getIdentityForSend: async () =>
    H.connected
      ? { fromAddress: "loans@lender.example.test", dkimDomain: "lender.example.test", dkimSelector: "s", dkimPrivateKey: "k", status: "verified" }
      : null,
}));

const tag = `reach${randomUUID().slice(0, 8)}`;
const OWNER = `${tag}-owner`;
const BORROWER = `${tag}@example.test`;
const DAY = 86_400_000;
const named = (name: string, message: string) => Object.assign(new Error(message), { name });
/** Proven not sent, and not tried again within the same send. */
const PASSING = named("ConfigurationSetDoesNotExistException", "configuration set is missing");
/** The answer was lost: it may have gone out. */
const LOST = named("TimeoutError", "socket hang up");
const REFUSED = named("MessageRejected", "Address rejected");

describe.runIf(realDbAvailable)("statements reach borrowers (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let statements: typeof import("../../shared/schema/reg-z").periodicStatements;
  let users: typeof import("../../shared/models/auth").users;
  let clock: typeof import("../../server/utils/clock");
  let redeliver: typeof import("../../server/services/periodicStatements/redelivery").redeliverStatements;
  let generate: typeof import("../../server/services/periodicStatements").generateStatementsForCycle;
  let lender: import("../helpers/statementLoan").StatementLender;

  const mine = <T extends { organizationId: import("drizzle-orm").AnyColumn }>(t: T) => orm.eq(t.organizationId, lender.orgId);
  const NOVEMBER = new Date("2098-11-30T00:00:00Z");
  /** The daily run, `days` after the statements were made. */
  const dailyRun = async (days: number) => {
    clock.setSimulatedClockOffset(days * DAY);
    expect(await redeliver(lender.orgId, clock.clock.now())).toBe(0);
  };
  const byLoan = async () => {
    const rows = await db.select().from(statements).where(mine(statements)).orderBy(statements.cycleStart);
    return Object.fromEntries(rows.map((r) => [r.loanId === lender.noteId ? "written" : "bought", r]));
  };
  const how = async () => {
    const at = await byLoan();
    return [at.written?.deliveryStatus, at.bought?.deliveryStatus];
  };
  const borrowerMail = () => H.mail.filter((m) => m.to.includes(BORROWER));
  const ownerMail = () => H.mail.filter((m) => m.to.includes(OWNER));
  const bell = () =>
    db.select().from(s.notifications).where(orm.and(mine(s.notifications), orm.eq(s.notifications.type, "finance.statement_not_sent"))).orderBy(s.notifications.id);
  const setLead = (values: Partial<typeof s.leads.$inferInsert>) => db.update(s.leads).set(values).where(mine(s.leads));
  /** A statement for the written loan alone: the bought one has been sold. */
  const onlyWritten = async (month = NOVEMBER) => {
    await db.update(s.acquiredNotes).set({ status: "sold" }).where(mine(s.acquiredNotes));
    await generate(lender.orgId, month);
    return (await byLoan()).written;
  };

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ periodicStatements: statements } = await import("../../shared/schema/reg-z"));
    ({ users } = await import("../../shared/models/auth"));
    clock = await import("../../server/utils/clock");
    // Days pass between these sends, so the minute-long pause after repeated failures never applies.
    const { CircuitBreaker } = await import("../../server/utils/circuitBreaker");
    vi.spyOn(CircuitBreaker.prototype, "call").mockImplementation((send) => send());
    ({ redeliverStatements: redeliver } = await import("../../server/services/periodicStatements/redelivery"));
    ({ generateStatementsForCycle: generate } = await import("../../server/services/periodicStatements"));
    const { seedStatementLender } = await import("../helpers/statementLoan");
    lender = await seedStatementLender(tag, new Date("2026-01-01T00:00:00Z"));
    await db.insert(users).values({ id: OWNER, email: `${OWNER}@example.test` });
    await db.insert(s.teamMembers).values({ organizationId: lender.orgId, userId: OWNER, role: "owner", isActive: true });
  });
  beforeEach(async () => {
    for (const t of [s.notifications, s.outwardActions, s.systemAlerts, s.mailSenderIdentities, statements]) await db.delete(t).where(mine(t));
    await setLead({ email: BORROWER, updatedAt: new Date("2026-01-01T00:00:00Z") });
    await db.update(s.notes).set({ status: "active" }).where(mine(s.notes));
    await db.update(s.acquiredNotes).set({ status: "performing" }).where(mine(s.acquiredNotes));
    H.mail.length = 0;
    H.tries = 0;
    H.connected = true;
    H.sesSays = null;
  });
  afterEach(() => clock.setSimulatedClockOffset(0));
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (lender) {
      await db.delete(s.emailSuppressions).where(orm.like(s.emailSuppressions.email, `%${tag}%`));
      await deleteOrgRows(db, [lender.orgId]);
      await db.delete(s.organizations).where(orm.eq(s.organizations.id, lender.orgId));
      await db.delete(users).where(orm.eq(users.id, OWNER));
    }
    await pool.end();
  });

  it("with no email connected: the lender is told once, and both statements go out the day after they connect it", async () => {
    H.connected = false;
    await generate(lender.orgId, NOVEMBER);
    expect(await how()).toEqual(["blocked_no_org_identity", "blocked_no_org_identity"]);

    await dailyRun(1);
    await dailyRun(2);
    expect(borrowerMail()).toEqual([]);
    const told = await bell();
    expect(told.map((n) => n.title)).toEqual(["Borrower statements are waiting for your email"]);
    expect(told[0].message).toContain("2 statements couldn't be emailed because your business has no email connected.");
    expect(ownerMail()).toHaveLength(1);
    const openAlerts = () =>
      db.select().from(s.systemAlerts).where(orm.and(mine(s.systemAlerts), orm.ne(s.systemAlerts.status, "resolved")));
    expect(await openAlerts()).toHaveLength(1);

    H.connected = true;
    await dailyRun(3);
    expect(await how()).toEqual(["sent", "sent"]);
    expect(borrowerMail()).toHaveLength(2);
    expect(await openAlerts()).toEqual([]);
    await dailyRun(4);
    expect(borrowerMail()).toHaveLength(2);
    expect(await bell()).toHaveLength(1);
  });

  it("only a loan's latest statement goes out late, only within 35 days, and only while the loan is open", async () => {
    H.connected = false;
    await generate(lender.orgId, new Date("2098-10-31T00:00:00Z"));
    await generate(lender.orgId, NOVEMBER);
    H.connected = true;

    await dailyRun(36);
    expect(borrowerMail()).toEqual([]);

    await db.update(s.notes).set({ status: "paid_off" }).where(mine(s.notes));
    await db.update(s.acquiredNotes).set({ status: "sold" }).where(mine(s.acquiredNotes));
    await dailyRun(34);
    expect(borrowerMail()).toEqual([]);

    await db.update(s.acquiredNotes).set({ status: "performing" }).where(mine(s.acquiredNotes));
    await dailyRun(34);
    expect(borrowerMail()).toHaveLength(1);
    const sent = (await db.select().from(statements).where(mine(statements))).filter((r) => r.deliveryStatus === "sent");
    expect(sent.map((r) => [r.loanId, r.cycleStart])).toEqual([[lender.acquiredId, "2098-11-01"]]);
  });

  it("the practice loan a new account starts with is left alone", async () => {
    H.connected = false;
    await onlyWritten();
    const [parcel] = await db.insert(s.properties).values({ organizationId: lender.orgId, apn: `SAMPLE-${tag}`, county: "Travis", state: "TX", sizeAcres: "1" }).returning();
    await db.update(s.notes).set({ propertyId: parcel.id }).where(mine(s.notes));
    try {
      H.connected = true;
      await dailyRun(1);
      expect(borrowerMail()).toEqual([]);
    } finally {
      await db.update(s.notes).set({ propertyId: null }).where(mine(s.notes));
    }
  });

  it("a borrower who is behind still gets theirs", async () => {
    H.connected = false;
    await onlyWritten();
    await db.update(s.notes).set({ status: "delinquent" }).where(mine(s.notes));
    H.connected = true;
    await dailyRun(1);
    expect(borrowerMail()).toHaveLength(1);
  });

  it("a passing failure is tried again the next day and sent once", async () => {
    H.sesSays = PASSING;
    await onlyWritten();
    expect((await how())[0]).toBe("failed");
    H.sesSays = null;
    await dailyRun(1);
    await dailyRun(2);
    expect((await how())[0]).toBe("sent");
    expect(borrowerMail()).toHaveLength(1);
    expect(await bell()).toEqual([]);
  });

  it("one that meets our own pause after repeated failures was not sent, and goes out the next day", async () => {
    const { CircuitBreaker, CircuitOpenError } = await import("../../server/utils/circuitBreaker");
    vi.mocked(CircuitBreaker.prototype.call).mockImplementationOnce(async () => {
      throw new CircuitOpenError("email", 60_000);
    });
    await onlyWritten();
    expect(H.tries).toBe(0);
    expect((await how())[0]).toBe("failed");
    await dailyRun(1);
    expect((await how())[0]).toBe("sent");
    expect(borrowerMail()).toHaveLength(1);
    expect(await bell()).toEqual([]);
  });

  it("one that keeps failing is tried five times in all, and the lender is told once, at the end", async () => {
    H.sesSays = PASSING;
    await onlyWritten();
    // Three more days of the same.
    await db.update(s.outwardActions).set({ attempts: 3 }).where(mine(s.outwardActions));
    await dailyRun(3);
    expect(await bell()).toEqual([]);
    await dailyRun(4);
    expect(H.tries).toBe(3);
    await dailyRun(5);
    expect(H.tries).toBe(3);
    const told = await bell();
    expect(told).toHaveLength(1);
    expect(told[0].title).toBe("Bo Rrower's November 2098 statement wasn't emailed");
    expect(told[0].message).toContain("It was tried 5 times");
    expect(ownerMail()).toHaveLength(1);
  });

  it("one that may have gone out is never sent again, and the lender is asked to check", async () => {
    H.sesSays = LOST;
    await onlyWritten();
    expect((await how())[0]).toBe("outcome_unknown");
    const tries = H.tries;
    H.sesSays = null;
    await dailyRun(1);
    await dailyRun(2);
    expect(H.tries).toBe(tries);
    expect(borrowerMail()).toEqual([]);
    expect((await bell()).map((n) => n.message)).toEqual([expect.stringContaining("We couldn't confirm whether it reached them")]);
    // Nor by any other way into the sender.
    const { notifyStatementGenerated } = await import("../../server/services/periodicStatements/delivery");
    await notifyStatementGenerated((await byLoan()).written.id);
    expect(borrowerMail()).toEqual([]);
  });

  it("an address that refused it is tried again only once the borrower's record changes", async () => {
    H.sesSays = REFUSED;
    await onlyWritten();
    expect((await how())[0]).toBe("bounced");
    await dailyRun(1);
    expect(H.tries).toBe(1);
    expect((await bell()).map((n) => n.message)).toEqual([expect.stringContaining("didn't accept it")]);

    H.sesSays = null;
    await setLead({ email: `new-${BORROWER}`, updatedAt: clock.clock.now() });
    await dailyRun(2);
    expect(borrowerMail().map((m) => m.to)).toEqual([expect.stringContaining(`new-${BORROWER}`)]);
    expect((await how())[0]).toBe("sent");
  });

  it("deleting the borrower is not a corrected address, on a loan they wrote or one they bought", async () => {
    H.sesSays = REFUSED;
    await generate(lender.orgId, NOVEMBER);
    expect(await how()).toEqual(["bounced", "bounced"]);
    H.sesSays = null;
    await setLead({ deletedAt: new Date(), updatedAt: new Date("2099-06-01T00:00:00Z") });
    try {
      await dailyRun(1);
      expect(borrowerMail()).toEqual([]);
    } finally {
      await setLead({ deletedAt: null });
    }
  });

  it("a borrower with no address: told once for the loan, not every month, and it goes out once there is one", async () => {
    await setLead({ email: null });
    await onlyWritten();
    await dailyRun(1);
    await onlyWritten(new Date("2098-12-31T00:00:00Z"));
    await dailyRun(2);
    expect((await bell()).map((n) => n.message)).toEqual([expect.stringContaining("There is no email address on file")]);

    await setLead({ email: BORROWER });
    await dailyRun(3);
    expect(borrowerMail().map((m) => m.subject)).toEqual([expect.stringContaining("December 2098")]);
  });

  it("sent but not written down: the next run records it and sends nothing, even if the lender was renamed since", async () => {
    const made = await onlyWritten();
    expect(borrowerMail()).toHaveLength(1);
    await db.update(statements).set({ deliveryStatus: "pending", deliveredAt: null }).where(orm.eq(statements.id, made.id));
    await db.update(s.organizations).set({ name: `${tag} Renamed` }).where(orm.eq(s.organizations.id, lender.orgId));
    await dailyRun(1);
    expect((await how())[0]).toBe("sent");
    expect(borrowerMail()).toHaveLength(1);
  });

  it("another worker part-way through is left alone; one that stopped part-way is not repeated", async () => {
    const made = await onlyWritten();
    H.mail.length = 0;
    await db.update(statements).set({ deliveryStatus: "pending" }).where(orm.eq(statements.id, made.id));
    clock.setSimulatedClockOffset(DAY);
    await db.update(s.outwardActions).set({ status: "in_flight", claimedAt: clock.clock.now() }).where(mine(s.outwardActions));
    await dailyRun(1);
    expect((await how())[0]).toBe("pending");
    await dailyRun(2);
    expect((await how())[0]).toBe("outcome_unknown");
    expect(borrowerMail()).toEqual([]);
  });

  it("one made within the hour is left to the monthly run", async () => {
    const made = await onlyWritten();
    await db.update(statements).set({ deliveryStatus: "pending" }).where(orm.eq(statements.id, made.id));
    await dailyRun(0.5 / 24);
    expect((await how())[0]).toBe("pending");
  });

  it("carries the lender's own mailing address only once it has passed its check", async () => {
    const address = { organizationId: lender.orgId, name: "Main", companyName: "Lender LLC", addressLine1: "12 Main St", addressLine2: " ", city: "Austin", state: "TX", zipCode: "78701", isDefault: true };
    await db.insert(s.mailSenderIdentities).values({ ...address, status: "draft" });
    await onlyWritten();
    expect(borrowerMail()[0].text).not.toContain("12 Main St");

    await db.delete(statements).where(mine(statements));
    await db.update(s.mailSenderIdentities).set({ status: "verified" }).where(mine(s.mailSenderIdentities));
    H.mail.length = 0;
    await onlyWritten();
    expect(borrowerMail()[0].text).toContain("Lender LLC, 12 Main St, Austin, TX 78701");
  });

  it("the lender's note page gets the loan's own statements and no one else's", async () => {
    H.connected = false;
    await generate(lender.orgId, NOVEMBER);
    const { statementsOnNote } = await import("../../server/services/periodicStatements/onNote");
    expect(await statementsOnNote(lender.orgId, "note", lender.noteId)).toEqual([
      expect.objectContaining({ cycleStart: "2098-11-01", deliveryStatus: "blocked_no_org_identity", emailedAt: null }),
    ]);
    expect(await statementsOnNote(lender.orgId, "acquired_note", lender.acquiredId)).toHaveLength(1);
    expect(await statementsOnNote(lender.orgId + 1, "note", lender.noteId)).toEqual([]);
    expect(await statementsOnNote(lender.orgId, "acquired_note", lender.noteId)).toEqual([]);
  });
});
