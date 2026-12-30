/**
 * Seeds for the periodic-statement tests that run on a real database: one
 * lender with one originated loan and one acquired note, both of which get a
 * statement, plus the clean-up. SYNTHETIC data. Import after useRealDb().
 */
import { db } from "../../server/db";
import { eq } from "drizzle-orm";
import { acquiredNotes, leads, noteOwnershipOfRecord, notes, organizations } from "@shared/schema";
import { paymentApplications, periodicStatementSkips, periodicStatements } from "@shared/schema/reg-z";

export interface StatementLender {
  orgId: number;
  noteId: string;
  acquiredId: string;
}

export async function seedStatementLender(tag: string, createdAt: Date): Promise<StatementLender> {
  const [org] = await db
    .insert(organizations)
    .values({ name: tag, slug: tag, ownerId: `${tag}-owner` })
    .returning();
  const [lead] = await db
    .insert(leads)
    .values({ organizationId: org.id, firstName: "Bo", lastName: "Rrower", email: `${tag}@example.test` })
    .returning();
  const noteId = await seedOriginatedNote(org.id, lead.id, createdAt);
  const [acquired] = await db
    .insert(acquiredNotes)
    .values({
      organizationId: org.id,
      noteNumber: `${tag}-1`,
      borrowerId: lead.id,
      payerName: "Bo Rrower",
      originalPrincipalCents: 12_000_000,
      currentBalanceCents: 10_000_000,
      interestRateBps: 600,
      termMonths: 360,
      paymentAmountCents: 71_946,
      paymentDueDay: 15,
      originationDate: "2020-06-15",
      maturityDate: "2120-06-15",
      acquisitionDate: "2026-01-02",
      acquisitionPriceCents: 9_200_000,
      nextPaymentDate: "2099-02-15",
      status: "performing",
      isConsumerPurpose: true,
      collateralIsDwelling: true,
      servicingArrangement: "self_serviced",
      createdAt,
    })
    .returning();
  await db.insert(noteOwnershipOfRecord).values({
    organizationId: org.id,
    noteId: acquired.id,
    ownerOrgId: org.id,
    ownerType: "org",
    basisPercentage: "100.00",
  });
  return { orgId: org.id, noteId, acquiredId: acquired.id };
}

export async function seedOriginatedNote(orgId: number, borrowerId: number | null, createdAt: Date): Promise<string> {
  const [note] = await db
    .insert(notes)
    .values({
      organizationId: orgId,
      borrowerId,
      originalPrincipal: "120000.00",
      currentBalance: "120000.00",
      interestRate: "6.00",
      termMonths: 360,
      monthlyPayment: "800.00",
      startDate: new Date("2098-01-15T12:00:00Z"),
      firstPaymentDate: new Date("2098-02-15T12:00:00Z"),
      nextPaymentDate: new Date("2099-02-15T12:00:00Z"),
      status: "active",
      atrExemptionCode: "legacy",
      createdAt,
    })
    .returning();
  return String(note.id);
}

export async function recordPayment(input: {
  orgId: number;
  loanId: string;
  loanType: "note" | "acquired_note";
  paidOn: string;
  recordedAt: string;
  principalCents: number;
  interestCents: number;
  /** Held (+), or earlier held money used (-). */
  heldCents?: number;
}): Promise<void> {
  const paidAt = new Date(`${input.paidOn}T12:00:00.000Z`);
  await db.insert(paymentApplications).values({
    organizationId: input.orgId,
    loanId: input.loanId,
    loanType: input.loanType,
    paymentId: `${input.loanId}-${input.paidOn}-${input.recordedAt}`,
    receivedAt: paidAt,
    appliedAt: paidAt,
    appliedToPrincipalCents: input.principalCents,
    appliedToInterestCents: input.interestCents,
    appliedToSuspenseCents: input.heldCents ?? 0,
    createdAt: new Date(input.recordedAt),
  });
}

export async function removeStatementLender(orgId: number): Promise<void> {
  for (const table of [periodicStatements, paymentApplications, noteOwnershipOfRecord, acquiredNotes, notes, leads]) {
    await db.delete(table).where(eq(table.organizationId, orgId));
  }
  await db.delete(periodicStatementSkips).where(eq(periodicStatementSkips.organizationId, orgId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
}
