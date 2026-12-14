/**
 * DEFECT-0265 (4) — the autopay cycle withdraws its own claim when a card
 * checkout was named on the note between its check and its claim
 * (`dbAchAutopayStore.releaseUnsubmittedClaim`). That is a DELETE on
 * `ach_debit_attempts`, so it must reach exactly one row: this org's, never
 * presented to the processor.
 *
 * Drives the REAL store against a REAL Postgres:
 *  - another org's id cannot release the claim;
 *  - a claim that already carries a PaymentIntent (a real presentment) is kept;
 *  - a claim past `created` is kept;
 *  - this org's unsubmitted `created` claim is released.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("achClaimReleaseIsScoped");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("an unsubmitted autopay claim is released only in its own org (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let drizzle: typeof import("drizzle-orm");
  const orgIds: number[] = [];
  let orgId = 0;
  let otherOrgId = 0;
  let noteId = 0;
  let mandateId = 0;
  let n = 0;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    for (const tag of ["own", "other"]) {
      const [org] = await db
        .insert(schema.organizations)
        .values({ name: `ACH release ${tag} ${suffix}`, slug: `ach-release-${tag}-${suffix}`, ownerId: `ach-release-${tag}-${suffix}` })
        .returning();
      orgIds.push(org.id);
    }
    [orgId, otherOrgId] = orgIds;
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" })
      .returning();
    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId: orgId,
        borrowerId: lead.id,
        originalPrincipal: "120000.00",
        currentBalance: "120000.00",
        interestRate: "6.00",
        termMonths: 360,
        monthlyPayment: "800.00",
        startDate: new Date("2099-01-15T12:00:00Z"),
        firstPaymentDate: new Date("2099-02-15T12:00:00Z"),
        nextPaymentDate: new Date("2099-02-15T12:00:00Z"),
        status: "active",
        atrExemptionCode: "legacy",
      } as any)
      .returning();
    noteId = note.id;
    const [mandate] = await db
      .insert(ach.achMandates)
      .values({
        organizationId: orgId,
        noteId,
        authorizationText: "test fixture",
        authorizationTextVersion: "test",
        agreedAt: new Date(),
        agreedByEmail: "borrower@example.test",
        maxAmountCents: 80000,
        scheduleDescription: "test fixture: monthly installment",
      } as any)
      .returning();
    mandateId = mandate.id;
  }, 60_000);

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    await db.delete(ach.achDebitAttempts).where(inArray(ach.achDebitAttempts.organizationId, orgIds));
    await db.delete(ach.achMandates).where(inArray(ach.achMandates.organizationId, orgIds));
    await db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgIds));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgIds));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds));
  }, 60_000);

  async function claim(extra: Record<string, unknown> = {}): Promise<number> {
    n++;
    const [row] = await db
      .insert(ach.achDebitAttempts)
      .values({
        organizationId: orgId,
        noteId,
        mandateId,
        periodKey: `2099-0${n}`,
        idempotencyKey: `release_${n}_${suffix}`,
        amountCents: 80000,
        dueDate: new Date("2099-02-15T12:00:00Z"),
        ...extra,
      } as any)
      .returning();
    return row.id as number;
  }
  async function exists(id: number): Promise<boolean> {
    const { eq } = drizzle;
    const rows = await db.select({ id: ach.achDebitAttempts.id }).from(ach.achDebitAttempts).where(eq(ach.achDebitAttempts.id, id));
    return rows.length === 1;
  }

  it("another org's id cannot release this org's claim", async () => {
    const { dbAchAutopayStore } = await import("../../server/services/achAutopay");
    const id = await claim();
    await dbAchAutopayStore.releaseUnsubmittedClaim(id, otherOrgId);
    expect(await exists(id)).toBe(true);
  });

  it("a claim already presented to the processor is kept", async () => {
    const { dbAchAutopayStore } = await import("../../server/services/achAutopay");
    const id = await claim({ processorPaymentIntentId: `pi_release_${suffix}` });
    await dbAchAutopayStore.releaseUnsubmittedClaim(id, orgId);
    expect(await exists(id)).toBe(true);
  });

  it("a claim past created is kept", async () => {
    const { dbAchAutopayStore } = await import("../../server/services/achAutopay");
    const id = await claim({ status: "processing" });
    await dbAchAutopayStore.releaseUnsubmittedClaim(id, orgId);
    expect(await exists(id)).toBe(true);
  });

  it("this org's unsubmitted claim is released", async () => {
    const { dbAchAutopayStore } = await import("../../server/services/achAutopay");
    const id = await claim();
    await dbAchAutopayStore.releaseUnsubmittedClaim(id, orgId);
    expect(await exists(id)).toBe(false);
  });
});
