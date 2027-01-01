/**
 * A tenant's reported sales, the figure percentage rent is worked out from.
 * The Commercial tab and Pax both record through here, so neither can add a
 * report that covers days another one already does.
 *
 * Each write holds the lease (`lockRentLedger`), so two reports recorded at the
 * same moment are checked one after the other.
 */
import { and, asc, desc, eq, gte, isNull, lte } from "drizzle-orm";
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

/** "2025-11", 3 → "2026-02-01" */
const monthsOn = (date: string, months: number) =>
  new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1 + months, 1)).toISOString().slice(0, 10);

/**
 * The last month a charge made from this report would be for. Percentage rent is
 * billed after its sales: a report's year can run eleven months past the
 * report's first one, and the bill follows within about a quarter.
 */
const lastBillingMonth = (report: { periodStart: string; periodEnd: string }) =>
  [monthsOn(report.periodStart, 14), monthsOn(report.periodEnd, 3)].sort()[1];

/**
 * Remove a report. Refused while a percentage-rent charge stands on the lease
 * that could have been worked out from these sales: one for a month the report
 * covers, or for a later month it would be billed in. A charge doesn't record
 * its reports, so the later kind is refused as "may have been".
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
        lte(rentCharges.chargedForMonth, lastBillingMonth(report)),
      ))
      .orderBy(asc(rentCharges.chargedForMonth));
    const covered = billed.filter((b) => b.month <= report.periodEnd);
    if (billed.length > 0) {
      const months = (covered.length > 0 ? covered : billed.slice(0, 1)).map((b) => b.month.slice(0, 7));
      if (covered.length === 0) {
        throw new SalesReportRefused(
          "billed",
          `Percentage rent was charged for ${listed(months)}, after this report's period, and may have been worked out from these sales, so the report was kept. Void that charge on the tenant's ledger first.`,
        );
      }
      throw new SalesReportRefused(
        "billed",
        `Percentage rent was already charged for ${listed(months)}, which this report covers, so the report was kept. Void that charge on the tenant's ledger first.`,
      );
    }
    await tx.delete(commercialSalesReports).where(thisOne);
    return report;
  });
}
