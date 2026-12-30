/**
 * Records what the operator did with a tenant's deposit. The columns existed
 * (`refunded_at`, `disposition_letter_delivered_at`, `deductions`) and nothing
 * wrote the first two, so the deposit clock could only ever count.
 *
 * The record is replaced whole, so sending it again is how it is corrected.
 * Dates and amounts only: no money moves here (founder ruling "be the rail, not
 * the provider").
 */
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "../../db";
import { leaseTenants, rentalLeases, securityDeposits } from "@shared/schema";
import { evaluateDepositReturn, type DepositReturnRecord } from "@shared/rental/depositReturn";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { orgToday } from "../../utils/orgToday";
import { resolveMoveOutDate, startDepositClock } from "./depositClock";
import { depositView, type LeaseDepositView } from "./leaseDirectory";

type DepositReturnOutcome =
  | { kind: "not_found" }
  | { kind: "refused"; code: string; reason: string }
  | { kind: "recorded"; deposit: LeaseDepositView };

type KeptAmounts = ReadonlyArray<{ description: string; amountCents: number }>;
const sameAmounts = (a: KeptAmounts, b: KeptAmounts): boolean =>
  a.length === b.length && a.every((line, i) => line.description === b[i].description && line.amountCents === b[i].amountCents);

export async function recordDepositReturn(args: {
  organizationId: number;
  leaseId: string;
  record: DepositReturnRecord;
  userId: string;
}): Promise<DepositReturnOutcome> {
  const { organizationId, leaseId, record, userId } = args;
  const today = (await orgToday(organizationId)).toISOString().slice(0, 10);
  const walked = await resolveMoveOutDate({ organizationId, leaseId });

  const outcome = await db.transaction(async (tx): Promise<DepositReturnOutcome> => {
    // Locked, so two corrections sent together land one after the other.
    const [lease] = await tx.select().from(rentalLeases)
      .where(and(eq(rentalLeases.id, leaseId), eq(rentalLeases.organizationId, organizationId)))
      .for("update");
    if (!lease) return { kind: "not_found" };
    const [existing] = await tx.select().from(securityDeposits)
      .where(and(eq(securityDeposits.leaseId, lease.id), eq(securityDeposits.organizationId, organizationId)));

    // A walk-through can follow the move-out by days, and the deposit can go
    // back in between, so the earlier of the two dates is the limit.
    const ended = lease.status === "ended" || lease.status === "terminated" ? lease.endDate : null;
    const [moveOutDate = null] = [ended, walked.moveOutDate].filter((d): d is string => d !== null).sort();

    const decision = evaluateDepositReturn({
      record,
      depositCents: depositView(lease, existing).totalCents,
      moveOutDate,
      today,
    });
    if (!decision.ok) return { kind: "refused", code: decision.code, reason: decision.reason };

    // "Clear it" takes back the dates and what went back. Amounts worked out from
    // a move-out inspection were not part of that mistake: they stay, and the
    // refund goes back to the figure the inspection worked out.
    const cleared = !record.returned && !record.statement && record.kept.length === 0;
    const worked = cleared && existing?.moveOutInspectionId ? existing : null;
    const kept = worked ? worked.deductions ?? [] : record.kept;
    const keptTotalCents = kept.reduce((s, l) => s + l.amountCents, 0);
    const values = {
      refundedAt: record.returned?.on ?? null,
      refundCents: worked ? Math.max(0, worked.heldCents - keptTotalCents) : record.returned?.amountCents ?? null,
      // The operator's calendar day, stored at UTC midnight and read back the same way.
      dispositionLetterDeliveredAt: record.statement ? new Date(`${record.statement.on}T00:00:00.000Z`) : null,
      dispositionLetterDeliveryMethod: record.statement?.method ?? null,
      deductions: kept,
      deductionsTotalCents: keptTotalCents,
      // Amounts typed over the inspection's are no longer the inspection's.
      ...(sameAmounts(kept, existing?.deductions ?? []) ? {} : { moveOutInspectionId: null }),
      updatedAt: clock.now(),
    };

    if (existing) {
      const [row] = await tx.update(securityDeposits).set(values)
        .where(and(eq(securityDeposits.id, existing.id), eq(securityDeposits.organizationId, organizationId)))
        .returning();
      return { kind: "recorded", deposit: depositView(lease, row) };
    }
    if (!record.returned && !record.statement) return { kind: "recorded", deposit: depositView(lease, undefined) };

    // Leases ended before ending one opened this record (or imported as ended).
    const [link] = await tx.select({ tenantId: leaseTenants.tenantId }).from(leaseTenants)
      .where(and(eq(leaseTenants.leaseId, lease.id), eq(leaseTenants.organizationId, organizationId)))
      .orderBy(desc(leaseTenants.isPrimary), asc(leaseTenants.createdAt))
      .limit(1);
    if (!link) {
      return {
        kind: "refused",
        code: "DEPOSIT_NO_TENANT",
        reason: "No tenant is attached to this lease, so there is nobody to record the deposit against. Attach the tenant first.",
      };
    }
    const [row] = await tx.insert(securityDeposits)
      .values({ organizationId, leaseId: lease.id, tenantId: link.tenantId, heldCents: lease.securityDepositCents, ...values })
      .returning();
    return { kind: "recorded", deposit: depositView(lease, row) };
  });

  if (outcome.kind === "recorded") {
    logger.info("[BH-4] deposit return recorded", {
      orgId: organizationId, userId, leaseId,
      returnedOn: record.returned?.on ?? null, statementOn: record.statement?.on ?? null, keptLines: record.kept.length,
    });
    // Some states' window depends on whether anything was kept. What the
    // operator recorded is saved whether or not the deadline can be restated.
    try {
      await startDepositClock({ organizationId, leaseId, trigger: "reconciliation", userId });
    } catch (err) {
      logger.error("[BH-4] deposit return saved but the deadline was not restated", err instanceof Error ? err : undefined);
    }
  }
  return outcome;
}
