/**
 * A tenant's reported sales, the figure percentage rent is worked out from.
 * The Commercial tab and Pax both record through here, so neither can add a
 * report that covers days another one already does.
 *
 * Each write holds the lease (`lockRentLedger`), so two reports recorded at the
 * same moment are checked one after the other.
 */
import { and, desc, eq, gte, isNull, lte } from "drizzle-orm";
import { commercialSalesReports, rentCharges, type CommercialSalesReport } from "@shared/schema";
import { clashingReports, listed, periodName, samePeriod } from "@shared/rental/salesPeriods";
import { db } from "../../db";
import { lockRentLedger } from "./paymentPosting";

/** A report that was not recorded or removed, and the sentence that says why. */
export class SalesReportRefused extends Error {
  constructor(readonly reason: "overlaps" | "billed", message: string) {
    super(message);
    this.name = "SalesReportRefused";
  }
}

export interface SalesReportInput {
  organizationId: number;
  /** Loaded and ownership-checked by the caller. */
  leaseId: string;
  periodStart: string;
  periodEnd: string;
  grossSalesCents: number;
  reportedBy: string | null;
  reportSource: CommercialSalesReport["reportSource"];
  notes: string | null;
}

/** Record a report, or correct the one already recorded for exactly this period. */
export async function recordSalesReport(input: SalesReportInput): Promise<{ saved: CommercialSalesReport | undefined; before: CommercialSalesReport | undefined }> {
  const { organizationId, leaseId, periodStart, periodEnd, grossSalesCents, reportedBy, reportSource, notes } = input;
  return db.transaction(async (tx) => {
    await lockRentLedger(tx, { organizationId, leaseId });
    const recorded = await tx
      .select()
      .from(commercialSalesReports)
      .where(and(eq(commercialSalesReports.organizationId, organizationId), eq(commercialSalesReports.leaseId, leaseId)))
      .orderBy(desc(commercialSalesReports.periodStart));
    const before = recorded.find((r) => samePeriod(r, input));
    // Correcting a figure adds no days, so it is allowed even while older reports still overlap.
    const clashes = before ? [] : clashingReports(input, recorded);
    if (clashes.length > 0) {
      throw new SalesReportRefused(
        "overlaps",
        `Sales for ${listed(clashes.map(periodName))} are already recorded for this lease, and ${periodName(input)} covers some of the same days. ` +
          "Those sales would be counted twice, so nothing was recorded. Use a period that doesn't overlap, or remove the other report first.",
      );
    }
    const [saved] = await tx
      .insert(commercialSalesReports)
      .values({ organizationId, leaseId, periodStart, periodEnd, grossSalesCents, reportedBy, reportSource, notes })
      .onConflictDoUpdate({
        target: [commercialSalesReports.leaseId, commercialSalesReports.periodStart, commercialSalesReports.periodEnd],
        // A second report for the same period corrects the first.
        set: { grossSalesCents, reportedBy, reportSource: reportSource ?? "amended", notes },
      })
      .returning();
    return { saved, before };
  });
}

/**
 * Remove a report. Refused while a percentage-rent charge stands on the lease
 * for a month the report covers: that charge was worked out from these sales.
 * Null when there is no such report on this lease.
 */
export async function removeSalesReport(p: { organizationId: number; leaseId: string; reportId: string }): Promise<CommercialSalesReport | null> {
  const { organizationId, leaseId, reportId } = p;
  const thisOne = and(
    eq(commercialSalesReports.id, reportId),
    eq(commercialSalesReports.leaseId, leaseId),
    eq(commercialSalesReports.organizationId, organizationId),
  );
  return db.transaction(async (tx) => {
    await lockRentLedger(tx, { organizationId, leaseId });
    const [report] = await tx.select().from(commercialSalesReports).where(thisOne);
    if (!report) return null;
    const billed = await tx
      .select({ month: rentCharges.chargedForMonth })
      .from(rentCharges)
      .where(and(
        eq(rentCharges.organizationId, organizationId),
        eq(rentCharges.leaseId, leaseId),
        eq(rentCharges.chargeType, "percentage_rent"),
        isNull(rentCharges.voidedAt),
        gte(rentCharges.chargedForMonth, `${report.periodStart.slice(0, 7)}-01`),
        lte(rentCharges.chargedForMonth, report.periodEnd),
      ));
    if (billed.length > 0) {
      const months = [...new Set(billed.map((b) => String(b.month).slice(0, 7)))].sort();
      throw new SalesReportRefused(
        "billed",
        `Percentage rent was already charged for ${listed(months)}, which this report covers, so the report was kept. Void that charge on the tenant's ledger first.`,
      );
    }
    await tx.delete(commercialSalesReports).where(thisOne);
    return report;
  });
}
