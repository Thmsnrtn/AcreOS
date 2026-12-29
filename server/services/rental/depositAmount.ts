/**
 * Records the security deposit on a lease that was written without one. The
 * amount was only ever read when a lease was created, imported or renewed, so a
 * deposit left off then could never be tracked: ending the lease opened no
 * deposit record and showed no deadline for money the operator does hold.
 *
 * It only fills a gap. A deposit already recorded is never changed from here,
 * and neither is one already recorded as returned. On a lease that has ended,
 * the record opens the way ending the lease would have opened it, and the
 * deadline is worked out from the same move-out date.
 *
 * A record only: no money moves (founder ruling "be the rail, not the provider").
 */
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "../../db";
import { leaseTenants, rentalLeases, securityDeposits } from "@shared/schema";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { startDepositClock } from "./depositClock";
import { depositView, type LeaseDepositView } from "./leaseDirectory";

type DepositAmountOutcome =
  | { kind: "not_found" }
  | { kind: "refused"; code: string; reason: string }
  | { kind: "recorded"; deposit: LeaseDepositView };

export async function recordDepositAmount(args: {
  organizationId: number;
  leaseId: string;
  amountCents: number;
  userId: string;
}): Promise<DepositAmountOutcome> {
  const { organizationId, leaseId, amountCents, userId } = args;
  const refuse = (code: string, reason: string) => ({ kind: "refused" as const, code, reason });

  const outcome = await db.transaction(async (tx): Promise<DepositAmountOutcome & { over?: boolean }> => {
    // Locked, so two adds at once, or an add while the lease is being ended,
    // land one after the other.
    const [lease] = await tx.select().from(rentalLeases)
      .where(and(eq(rentalLeases.id, leaseId), eq(rentalLeases.organizationId, organizationId)))
      .for("update");
    if (!lease) return { kind: "not_found" };
    if (lease.status === "renewed") {
      return refuse("LEASE_RENEWED", "This lease was renewed, so its deposit belongs on the current lease. Add it there.");
    }
    const [existing] = await tx.select().from(securityDeposits)
      .where(and(eq(securityDeposits.leaseId, lease.id), eq(securityDeposits.organizationId, organizationId)))
      .for("update");
    if ((existing?.heldCents ?? 0) > 0 || lease.securityDepositCents > 0) {
      return refuse("DEPOSIT_ALREADY_ON_LEASE", "A security deposit is already recorded on this lease, so nothing was changed.");
    }
    if (existing && (existing.refundedAt || existing.dispositionLetterDeliveredAt)) {
      return refuse(
        "DEPOSIT_ALREADY_RECORDED",
        "This lease's deposit is already recorded as returned or itemized. Clear that record first, then add the amount.",
      );
    }

    const now = clock.now();
    const [updated] = await tx.update(rentalLeases).set({ securityDepositCents: amountCents, updatedAt: now })
      .where(and(eq(rentalLeases.id, lease.id), eq(rentalLeases.organizationId, organizationId)))
      .returning();
    const over = lease.status === "ended" || lease.status === "terminated";

    if (existing) {
      // Opened for a pet deposit alone: the same record now holds both.
      const [row] = await tx.update(securityDeposits)
        .set({
          heldCents: amountCents,
          ...(existing.moveOutInspectionId ? { refundCents: Math.max(0, amountCents - (existing.deductionsTotalCents ?? 0)) } : {}),
          updatedAt: now,
        })
        .where(and(eq(securityDeposits.id, existing.id), eq(securityDeposits.organizationId, organizationId)))
        .returning();
      return { kind: "recorded", deposit: depositView(updated, row), over };
    }
    // A running lease opens its record when it is ended.
    if (!over) return { kind: "recorded", deposit: depositView(updated, undefined), over };
    const [link] = await tx.select({ tenantId: leaseTenants.tenantId }).from(leaseTenants)
      .where(and(eq(leaseTenants.leaseId, lease.id), eq(leaseTenants.organizationId, organizationId)))
      .orderBy(desc(leaseTenants.isPrimary), asc(leaseTenants.createdAt))
      .limit(1);
    // With nobody attached, the amount on the lease is enough for the deadline
    // to show; the record opens when a tenant is attached and the return recorded.
    if (!link) return { kind: "recorded", deposit: depositView(updated, undefined), over };
    const [row] = await tx.insert(securityDeposits)
      .values({ organizationId, leaseId: lease.id, tenantId: link.tenantId, heldCents: amountCents })
      .returning();
    return { kind: "recorded", deposit: depositView(updated, row), over };
  });

  if (outcome.kind !== "recorded") return outcome;
  logger.info("[BH-4] deposit amount added to a lease", { orgId: organizationId, userId, leaseId, amountCents });
  if (outcome.over) {
    // The amount is saved whether or not the deadline can be stored.
    try {
      await startDepositClock({ organizationId, leaseId, trigger: "lease_ended", userId });
    } catch (err) {
      logger.error("[BH-4] deposit amount saved but the deadline was not stored", err instanceof Error ? err : undefined);
    }
  }
  return { kind: "recorded", deposit: outcome.deposit };
}
