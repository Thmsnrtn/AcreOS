/**
 * DEFECT-0276 (6) — the ACH "in flight" readers, proved on a REAL database.
 *
 * Two production readers decide money from one question, "is an autopay debit
 * for this note still settling?":
 *  - `achDebitInFlightForNote` (cardCheckoutGuard): a card checkout for the
 *    installment stands down, so the borrower is not charged twice;
 *  - the late-fee verdict (servicedLateFees `evaluateInstallment`, read here
 *    through `lateFeeDueByCents`): a debit initiated within grace and still
 *    settling is the borrower paying on time, not a miss.
 *
 * The mocked tests that pinned them returned fixed rows whatever the WHERE,
 * so each predicate was verified by reading only. Here every case seeds a row
 * the predicate must NOT see — another note, another org, a settled or failed
 * status, another installment's due date, a debit initiated after grace — next
 * to the control that it MUST see, and reads the real verdict back.
 *
 * Hand-computed (never derived from the code under test): grace 10 days, fee
 * $50.00, installment $800.00, due 2099-01-15 12:00 UTC. Quoted on 2099-02-20,
 * that installment's grace has passed (fee owed: 5000 cents) and February's
 * (due 2099-02-15) has not, so the quote is exactly the January fee. Grace
 * ends at 2099-01-26 00:00 UTC (the due day's midnight plus 11 days).
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("achInFlightReadersAreScoped");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const at = (iso: string) => new Date(`${iso}T12:00:00Z`);
const IN_FLIGHT = ["created", "submitted", "processing"] as const;
const SETTLED = ["succeeded", "returned", "failed", "canceled"] as const;

describeReal("ACH in-flight readers see only this note's settling debit (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let drizzle: typeof import("drizzle-orm");
  let fees: typeof import("../../server/services/notes/servicedLateFees");
  let guard: typeof import("../../server/services/borrower/cardCheckoutGuard");
  const orgIds: number[] = [];
  let orgId = 0;
  let otherOrgId = 0;
  const leadByOrg = new Map<number, number>();
  let n = 0;

  const makeNote = async (organizationId = orgId) => {
    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId,
        borrowerId: leadByOrg.get(organizationId),
        originalPrincipal: "120000.00",
        currentBalance: "120000.00",
        interestRate: "6.00",
        termMonths: 360,
        monthlyPayment: "800.00",
        lateFee: "50.00",
        gracePeriodDays: 10,
        startDate: at("2098-12-15"),
        firstPaymentDate: at("2099-01-15"),
        nextPaymentDate: at("2099-01-15"),
        status: "active",
        atrExemptionCode: "legacy",
      } as any)
      .returning();
    const [mandate] = await db
      .insert(ach.achMandates)
      .values({
        organizationId,
        noteId: note.id,
        authorizationText: "test fixture",
        authorizationTextVersion: "test",
        agreedAt: new Date(),
        agreedByEmail: "borrower@example.test",
        maxAmountCents: 80000,
        scheduleDescription: "test fixture: monthly installment",
      } as any)
      .returning();
    return { note, mandateId: mandate.id as number };
  };

  /** A debit attempt. Defaults: this note's January installment, in flight, initiated now (well inside grace). */
  const attempt = async (
    target: { note: any; mandateId: number },
    over: { status?: string; dueDate?: Date; createdAt?: Date; organizationId?: number } = {},
  ) => {
    n++;
    await db.insert(ach.achDebitAttempts).values({
      organizationId: over.organizationId ?? target.note.organizationId,
      noteId: target.note.id,
      mandateId: target.mandateId,
      periodKey: `fixture-${n}`,
      idempotencyKey: `inflight_${n}_${suffix}`,
      amountCents: 80000,
      dueDate: over.dueDate ?? at("2099-01-15"),
      status: over.status ?? "submitted",
      ...(over.createdAt ? { createdAt: over.createdAt } : {}),
    } as any);
  };

  const quote = (note: any) => fees.lateFeeDueByCents(note, at("2099-02-20"), at("2099-02-20"));
  const inFlight = (note: any, organizationId = note.organizationId) =>
    guard.achDebitInFlightForNote(organizationId, note.id);

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    fees = await import("../../server/services/notes/servicedLateFees");
    guard = await import("../../server/services/borrower/cardCheckoutGuard");
    for (const tag of ["own", "other"]) {
      const [org] = await db
        .insert(schema.organizations)
        .values({ name: `ACH in-flight ${tag} ${suffix}`, slug: `ach-inflight-${tag}-${suffix}`, ownerId: `ach-inflight-${tag}-${suffix}` })
        .returning();
      orgIds.push(org.id);
      const [lead] = await db
        .insert(schema.leads)
        .values({ organizationId: org.id, firstName: "Bo", lastName: "Rrower" })
        .returning();
      leadByOrg.set(org.id, lead.id);
    }
    [orgId, otherOrgId] = orgIds;
  }, 60_000);

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    const regz = await import("../../shared/schema/reg-z");
    await db.delete(ach.achDebitAttempts).where(inArray(ach.achDebitAttempts.organizationId, orgIds));
    await db.delete(ach.achMandates).where(inArray(ach.achMandates.organizationId, orgIds));
    await db.delete(regz.lateFeeAssessments).where(inArray(regz.lateFeeAssessments.organizationId, orgIds));
    await db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgIds));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgIds));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds));
  }, 60_000);

  it("the list the readers share is the processor's unsettled states, and nothing settled", () => {
    expect([...fees.ACH_IN_FLIGHT_STATUSES].sort()).toEqual([...IN_FLIGHT].sort());
    for (const s of SETTLED) expect(fees.ACH_IN_FLIGHT_STATUSES).not.toContain(s);
  });

  it("control: with no debit the January fee is owed and no debit is in flight", async () => {
    const t = await makeNote();
    expect(await quote(t.note)).toBe(5000);
    expect(await inFlight(t.note)).toBe(false);
  });

  it("each unsettled state of this note's own debit is in flight, and holds the fee", async () => {
    for (const status of IN_FLIGHT) {
      const t = await makeNote();
      await attempt(t, { status });
      expect(await inFlight(t.note), status).toBe(true);
      expect(await quote(t.note), status).toBe(0);
    }
  });

  it("a settled, returned, failed or canceled debit is not in flight, and the fee stands", async () => {
    for (const status of SETTLED) {
      const t = await makeNote();
      await attempt(t, { status });
      expect(await inFlight(t.note), status).toBe(false);
      expect(await quote(t.note), status).toBe(5000);
    }
  });

  it("another note's settling debit, in the same org, is not this note's", async () => {
    const mine = await makeNote();
    const sibling = await makeNote();
    await attempt(sibling);
    expect(await inFlight(sibling.note)).toBe(true); // the row is real and readable
    expect(await inFlight(mine.note)).toBe(false);
    expect(await quote(mine.note)).toBe(5000);
  });

  it("an attempt row carrying another org's id is not this org's debit", async () => {
    const t = await makeNote();
    await attempt(t, { organizationId: otherOrgId });
    expect(await inFlight(t.note, otherOrgId)).toBe(true); // visible under the org it names
    expect(await inFlight(t.note)).toBe(false);
    expect(await quote(t.note)).toBe(5000);
  });

  it("a settling debit for a different installment does not hold this one's fee", async () => {
    const t = await makeNote();
    await attempt(t, { dueDate: at("2099-02-15") });
    // The card guard asks about the note, whatever the installment.
    expect(await inFlight(t.note)).toBe(true);
    // The fee verdict asks about THIS installment's day only.
    expect(await quote(t.note)).toBe(5000);
  });

  it("a debit initiated after grace ended is a late payment settling, not an on-time one", async () => {
    const late = await makeNote();
    await attempt(late, { createdAt: new Date("2099-01-26T00:00:01Z") });
    expect(await quote(late.note)).toBe(5000);

    const onTime = await makeNote();
    await attempt(onTime, { createdAt: new Date("2099-01-26T00:00:00Z") });
    expect(await quote(onTime.note)).toBe(0);
  });
});
