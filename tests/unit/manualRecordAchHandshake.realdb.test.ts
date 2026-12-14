/**
 * DEFECT-0265 (4) residue: a payment the lender records by hand versus an
 * autopay debit being prepared for the same installment.
 *
 * `POST /api/payments` looked for an in-flight ACH attempt and THEN posted,
 * with nothing shared with autopay's claim. Autopay read the note, claimed
 * the period and submitted, also with nothing shared. A claim landing after
 * the route's look, or a posting landing after autopay's read, paid one
 * installment twice: once by the recorded check, once from the borrower's
 * bank account.
 *
 * The handshake: each side writes or locks first, then reads.
 *  - The posting rule, asked to refuse (`refuseIfAchDebitInFlight`), looks
 *    for an in-flight attempt AFTER taking the note's row lock.
 *  - Autopay re-reads the note AFTER its claim, under a share lock
 *    (`readNoteAfterClaim`), so a posting holding the row's update lock is
 *    waited for and its advanced due date is what autopay sees.
 *
 * Each interleaving here is fixed with a lock held from a third connection,
 * never left to timing.
 *
 * The other order needs no test of its own: a posting that holds the note's
 * update lock ALSO holds up autopay's claim, because inserting the attempt
 * takes FOR KEY SHARE on the note through the note_id foreign key. The claim
 * then commits after the posting, and the after-claim read sees the advanced
 * due date. The share lock on that read keeps this true without leaning on
 * the foreign key (a posting lock weakened to FOR NO KEY UPDATE would stop
 * blocking the claim; it would still block the share read). The second case
 * below proves the share read waits.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("manualRecordAchHandshake");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

const DUE = new Date("2099-02-15T12:00:00Z");
const NEXT_DUE = new Date("2099-03-15T12:00:00Z");

describeReal("a hand-recorded payment and an autopay debit cannot both pay one installment (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let mandateId = 0;
  let leadId = 0;
  let n = 0;

  async function makeNote(): Promise<number> {
    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId: orgId,
        borrowerId: leadId,
        originalPrincipal: "120000.00",
        currentBalance: "120000.00",
        interestRate: "6.00",
        termMonths: 360,
        monthlyPayment: "800.00",
        startDate: new Date("2099-01-15T12:00:00Z"),
        firstPaymentDate: DUE,
        nextPaymentDate: DUE,
        status: "active",
        atrExemptionCode: "legacy",
      } as any)
      .returning();
    const [mandate] = await db
      .insert(ach.achMandates)
      .values({
        organizationId: orgId,
        noteId: note.id,
        authorizationText: "test fixture",
        authorizationTextVersion: "test",
        agreedAt: new Date(),
        agreedByEmail: "borrower@example.test",
        maxAmountCents: 80000,
        scheduleDescription: "test fixture: monthly installment",
      } as any)
      .returning();
    mandateId = mandate.id;
    return note.id as number;
  }

  async function claim(noteId: number): Promise<number> {
    n++;
    const [row] = await db
      .insert(ach.achDebitAttempts)
      .values({
        organizationId: orgId,
        noteId,
        mandateId,
        periodKey: DUE.toISOString().slice(0, 10),
        idempotencyKey: `handshake_${n}_${suffix}`,
        amountCents: 80000,
        dueDate: DUE,
      } as any)
      .returning();
    return row.id as number;
  }

  async function noteRow(noteId: number) {
    const { eq } = drizzle;
    const [row] = await db.select().from(schema.notes).where(eq(schema.notes.id, noteId));
    return row;
  }

  async function paymentCount(noteId: number): Promise<number> {
    const { eq } = drizzle;
    const rows = await db.select({ id: schema.payments.id }).from(schema.payments).where(eq(schema.payments.noteId, noteId));
    return rows.length;
  }

  /**
   * Hold a lock on the note row from a third connection until released.
   * "update" is the posting rule's own lock. "no key update" blocks the
   * posting's FOR UPDATE just the same but, unlike it, does not block the
   * FOR KEY SHARE that inserting an attempt takes through its note_id
   * foreign key, so a claim can commit while the posting waits.
   */
  function holdNoteLock(noteId: number, strength: "update" | "no key update", whileHeld?: (tx: any) => Promise<void>) {
    const { and, eq } = drizzle;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const done = db.transaction(async (tx: any) => {
      await tx
        .select({ id: schema.notes.id })
        .from(schema.notes)
        .where(and(eq(schema.notes.id, noteId), eq(schema.notes.organizationId, orgId)))
        .for(strength);
      if (whileHeld) await whileHeld(tx);
      held();
      await gate;
    });
    return { holding, release, done };
  }

  /** Wait until some backend is blocked on a lock while running a statement matching `like`. */
  async function waitForBlocked(like: string) {
    const { sql } = drizzle;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const result = await db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query ILIKE ${like}
      `);
      const count = (result.rows ?? result)[0]?.n ?? 0;
      if (count > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    const seen = await db.execute(sql`
      SELECT wait_event_type, left(query, 160) AS q FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
    `);
    throw new Error(`nothing waited on the note's row lock (${like}): ${JSON.stringify(seen.rows ?? seen)}`);
  }

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `ACH handshake ${suffix}`, slug: `ach-handshake-${suffix}`, ownerId: `ach-handshake-${suffix}` })
      .returning();
    orgId = org.id;
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" })
      .returning();
    leadId = lead.id;
  }, 60_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    const regz = await import("../../shared/schema/reg-z");
    await db.delete(ach.achDebitAttempts).where(eq(ach.achDebitAttempts.organizationId, orgId));
    await db.delete(ach.achMandates).where(eq(ach.achMandates.organizationId, orgId));
    await db.delete(regz.lateFeeAssessments).where(eq(regz.lateFeeAssessments.organizationId, orgId));
    await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 60_000);

  const post = async (noteId: number, refuse: boolean) => {
    const { postServicedNotePayment } = await import("../../server/services/borrower/portalPaymentPosting");
    const snapshot = await noteRow(noteId);
    n++;
    return postServicedNotePayment({
      note: snapshot,
      amountCents: 80000,
      transactionId: `handshake_post_${n}_${suffix}`,
      source: "operator_recorded",
      paymentMethod: "check",
      now: DUE,
      sendReceipt: false,
      refuseIfAchDebitInFlight: refuse,
    });
  };

  it("a claim committed while the posting waited for the lock is seen: the posting refuses and rolls back", async () => {
    const { AchDebitInFlightError } = await import("../../server/services/borrower/portalPaymentPosting");
    const noteId = await makeNote();
    // The route's fast-path check has already run and found nothing; the
    // posting now waits on the note's lock while autopay claims the period.
    const lock = holdNoteLock(noteId, "no key update");
    await lock.holding;
    const posting = post(noteId, true).then(
      () => null,
      (e: unknown) => e,
    );
    let attemptId = 0;
    try {
      // The posting's locking read selects every note column, so its text in
      // pg_stat_activity is cut off before its FOR UPDATE; match the table.
      await waitForBlocked('%from "notes"%');
      attemptId = await claim(noteId);
    } finally {
      lock.release();
      await lock.done;
    }
    const err = await posting;

    expect(err).toBeInstanceOf(AchDebitInFlightError);
    expect((err as InstanceType<typeof AchDebitInFlightError>).achAttemptId).toBe(attemptId);
    expect(await paymentCount(noteId)).toBe(0);
    const after = await noteRow(noteId);
    expect(after.currentBalance).toBe("120000.00");
    expect(new Date(after.nextPaymentDate).toISOString()).toBe(DUE.toISOString());
  }, 30_000);

  it("autopay's after-claim read waits for a posting holding the lock, and sees the due date it advanced", async () => {
    const { dbAchAutopayStore, periodKeyForDueDate } = await import("../../server/services/achAutopay");
    const { eq } = drizzle;
    const noteId = await makeNote();
    // The posting holds the row's update lock and has advanced the due date,
    // uncommitted, when autopay (claim already won) re-reads the note.
    const lock = holdNoteLock(noteId, "update", async (tx) => {
      await tx.update(schema.notes).set({ nextPaymentDate: NEXT_DUE }).where(eq(schema.notes.id, noteId));
    });
    await lock.holding;
    let settled = false;
    const read = dbAchAutopayStore.readNoteAfterClaim(noteId, orgId).then((r) => {
      settled = true;
      return r;
    });
    try {
      await waitForBlocked("%for share%");
      expect(settled).toBe(false);
    } finally {
      lock.release();
      await lock.done;
    }
    const seen = await read;

    expect(seen).not.toBeNull();
    // A read that did not wait saw DUE, and the debit went on to pay the
    // installment the posting had just paid.
    expect(periodKeyForDueDate(seen!.nextPaymentDate!)).toBe(periodKeyForDueDate(NEXT_DUE));
  }, 30_000);

  it("with no debit in flight the refusing posting posts normally", async () => {
    const noteId = await makeNote();
    const result = await post(noteId, true);
    expect(result.outcome).toBe("posted");
    expect(await paymentCount(noteId)).toBe(1);
  }, 30_000);

  it("a settled or failed attempt is not in flight and does not refuse", async () => {
    const { eq } = drizzle;
    const noteId = await makeNote();
    const id = await claim(noteId);
    await db.update(ach.achDebitAttempts).set({ status: "failed" }).where(eq(ach.achDebitAttempts.id, id));
    const result = await post(noteId, true);
    expect(result.outcome).toBe("posted");
  }, 30_000);

  it("a posting not asked to refuse (a processor settlement) is not blocked by an in-flight attempt", async () => {
    const noteId = await makeNote();
    await claim(noteId);
    const result = await post(noteId, false);
    expect(result.outcome).toBe("posted");
  }, 30_000);

  it("the after-claim read is scoped to the org", async () => {
    const { dbAchAutopayStore } = await import("../../server/services/achAutopay");
    const noteId = await makeNote();
    expect(await dbAchAutopayStore.readNoteAfterClaim(noteId, orgId + 1_000_000)).toBeNull();
  });
});
