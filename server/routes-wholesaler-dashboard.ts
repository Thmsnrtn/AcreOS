/**
 * Wholesaler dashboard endpoint (W-5).
 *
 * Trey: "It's hardcoded mock data. […] If I see those exact numbers and
 * I have zero deals in the system, I lose trust in everything around it.
 * Replace the mock or hide the widget until you have data."
 *
 * Replaces WHOLESALER_MOCK in client/src/components/dashboard/
 * type-specific-widgets.tsx with real org-scoped queries:
 *
 *   - assignmentFees: sum(contract_assignments.assignmentFeeCents) where
 *                     status='signed' and the deal is not cancelled or
 *                     deleted; null + source "none" when there is
 *                     no signed assignment (no profit proxy — founder B-6)
 *   - avgAssignmentFee: mean across signed assignments (null likewise)
 *   - feePerClose: mean assignment fee per CLOSED deal (founder ruling
 *                  2026-12-08, wholesale (e)) — one fee per close: the
 *                  disposition-named fee where a disposition outcome
 *                  records one, else the deal's latest signed assignment;
 *                  closes with neither are excluded, never zeroed
 *                  (services/wholesale/feePerClose.ts)
 *   - speedToClose: avg (closingDate - offerDate) in days for closed
 *                   deals — Trey's days-on-contract KPI
 *   - buyerListHealth: total / active (last contact ≤ 90d) / stale (last
 *                      contact older) / unknown (no contact recorded)
 *   - dealFunnel: counts by canonical stage (Leads / Under Contract /
 *                 Assigned / Closed)
 *
 * Returns hasData=false when the org has zero deals. Client uses that
 * to suppress the widget rather than display zero-y mock-shaped tiles.
 */

import type { Express, Response } from "express";
import { and, eq, ne, sql, isNull } from "drizzle-orm";
import { db } from "./db";
import { deals, leads, buyerProfiles } from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { clock } from "./utils/clock";
import { liveDeal } from "./storage/liveBook";
import { computeFeePerClose } from "./services/wholesale/feePerClose";

export function registerWholesalerDashboardRoutes(app: Express): void {
  app.get(
    "/api/wholesaler/dashboard",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);

        // Total + closed-deal stats. Pull all closed deals and aggregate
        // in-process to keep the SQL simple and fold the analysisResults
        // jsonb extraction client-side. Wholesalers' deal volumes are
        // small enough (≤ low hundreds annually) that this is fine.
        const closedDeals = await db
          .select({
            id: deals.id,
            propertyId: deals.propertyId,
            offerDate: deals.offerDate,
            closingDate: deals.closingDate,
            analysisResults: deals.analysisResults,
            acceptedAmount: deals.acceptedAmount,
          })
          .from(deals)
          .where(and(
            eq(deals.organizationId, orgId),
            eq(deals.status, "closed"),
          ));

        // Assignment fees are the signed contract_assignments sum — nothing
        // else. There is no fallback estimate (founder call B-6): a profit
        // figure is not an assignment fee, and zero is not "none". With no
        // signed assignment (or no table on a fresh install) the fee fields
        // are null and the source is "none".
        let totalAssignmentFeesCents = 0;
        let signedAssignmentCount = 0;
        try {
          const { contractAssignments } = await import("@shared/schema");
          const [agg] = await db
            .select({
              total: sql<string>`COALESCE(SUM(${contractAssignments.assignmentFeeCents}), 0)`,
              cnt: sql<number>`COUNT(*)::int`,
            })
            .from(contractAssignments)
            .where(and(
              eq(contractAssignments.organizationId, orgId),
              eq(contractAssignments.status, "signed"),
              // Finance's rule: a signed assignment on a deal that died earns nothing.
              sql`${contractAssignments.dealId} IN (SELECT ${deals.id} FROM ${deals} WHERE ${and(eq(deals.organizationId, orgId), liveDeal(), ne(deals.status, "cancelled"))})`,
            ));
          signedAssignmentCount = Number(agg?.cnt ?? 0);
          if (signedAssignmentCount > 0) {
            totalAssignmentFeesCents = Number(agg?.total ?? 0);
          }
        } catch {
          signedAssignmentCount = 0;
          totalAssignmentFeesCents = 0;
        }
        const assignmentFeeSource: "assignments" | "none" =
          signedAssignmentCount > 0 ? "assignments" : "none";

        let speedToCloseDaysSum = 0;
        let speedToCloseDaysCount = 0;
        for (const d of closedDeals) {
          if (d.offerDate && d.closingDate) {
            const days = Math.round(
              (new Date(d.closingDate).getTime() - new Date(d.offerDate).getTime()) / 86_400_000,
            );
            if (days >= 0 && days < 365) {
              speedToCloseDaysSum += days;
              speedToCloseDaysCount++;
            }
          }
        }
        const feesCents = assignmentFeeSource === "assignments" ? totalAssignmentFeesCents : null;
        const avgAssignmentFeeCents = assignmentFeeSource === "assignments"
          ? Math.round(totalAssignmentFeesCents / signedAssignmentCount)
          : null;
        const speedToCloseDays = speedToCloseDaysCount > 0
          ? Math.round(speedToCloseDaysSum / speedToCloseDaysCount)
          : null;

        // Buyer list health.
        const [{ totalBuyers = 0 } = {}] = await db
          .select({ totalBuyers: sql<number>`COUNT(*)::int` })
          .from(buyerProfiles)
          .where(eq(buyerProfiles.organizationId, orgId));
        // 'active' = lastContactDate within 90 days. The field is in
        // engagement jsonb; pull all rows and filter in process (small
        // dataset, simple code).
        const allBuyers = await db
          .select({
            engagement: buyerProfiles.engagement,
          })
          .from(buyerProfiles)
          .where(eq(buyerProfiles.organizationId, orgId));
        const ninetyDaysAgo = clock.nowMs() - 90 * 86_400_000;
        // A buyer with no recorded contact is UNKNOWN, not stale: nobody
        // measured a long silence. `lastContactDate` is stamped by a buyer
        // blast that was really sent (routes-buyer-blasts.ts).
        let activeBuyers = 0;
        let staleBuyers = 0;
        for (const b of allBuyers) {
          const lcd = b.engagement?.lastContactDate;
          const t = typeof lcd === "string" ? new Date(lcd).getTime() : NaN;
          if (!isFinite(t)) continue;
          if (t >= ninetyDaysAgo) activeBuyers++;
          else staleBuyers++;
        }
        const unknownBuyers = Math.max(0, Number(totalBuyers) - activeBuyers - staleBuyers);

        // Deal funnel — Leads / Under Contract (accepted) / Assigned
        // (in_escrow) / Closed.
        const [{ leadsCount = 0 } = {}] = await db
          .select({ leadsCount: sql<number>`COUNT(*)::int` })
          .from(leads)
          .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt)));

        const dealCountsByStatus = await db
          .select({
            status: deals.status,
            count: sql<number>`COUNT(*)::int`,
          })
          .from(deals)
          .where(eq(deals.organizationId, orgId))
          .groupBy(deals.status);

        const acceptedCount = dealCountsByStatus.find((r) => r.status === "accepted")?.count ?? 0;
        const inEscrowCount = dealCountsByStatus.find((r) => r.status === "in_escrow")?.count ?? 0;
        const closedCount = closedDeals.length;

        // Fee per close (founder ruling 2026-12-08): one fee per closed
        // deal — the disposition-named fee where the property's recorded
        // outcome names one, else the deal's latest signed assignment.
        // Closes with neither are excluded from the average, never zeroed,
        // so the figure is null when no close has a countable fee. Same
        // fresh-install tolerance as the assignments block above: a
        // missing table reads as "none", never as a proxy.
        let feePerCloseCents: number | null = null;
        let feePerCloseCount = 0;
        try {
          const { contractAssignments: caTable, outcomes: ocTable } = await import("@shared/schema");
          const signedRows = await db
            .select({
              id: caTable.id,
              dealId: caTable.dealId,
              assignmentFeeCents: caTable.assignmentFeeCents,
            })
            .from(caTable)
            .where(and(
              eq(caTable.organizationId, orgId),
              eq(caTable.status, "signed"),
            ));
          const outcomeRows = await db
            .select({
              id: ocTable.id,
              subjectId: ocTable.subjectId,
              kind: ocTable.kind,
              summary: ocTable.summary,
              actuals: ocTable.actuals,
              observedAt: ocTable.observedAt,
            })
            .from(ocTable)
            .where(and(
              eq(ocTable.organizationId, orgId),
              eq(ocTable.subjectType, "property"),
              eq(ocTable.kind, "sold"),
            ));
          const feePerClose = computeFeePerClose(
            closedDeals.map((d) => ({
              id: d.id,
              propertyId: d.propertyId ?? null,
              closingDate: d.closingDate ?? null,
            })),
            signedRows.map((a) => ({
              id: a.id,
              dealId: a.dealId,
              assignmentFeeCents: Number(a.assignmentFeeCents),
            })),
            outcomeRows,
          );
          feePerCloseCents = feePerClose.feePerCloseCents;
          feePerCloseCount = feePerClose.feePerCloseCount;
        } catch {
          feePerCloseCents = null;
          feePerCloseCount = 0;
        }

        const hasData =
          closedCount > 0 ||
          acceptedCount > 0 ||
          inEscrowCount > 0 ||
          Number(totalBuyers) > 0;

        return res.json({
          hasData,
          assignmentFeesCents: feesCents,
          avgAssignmentFeeCents,
          assignmentFeeSource,
          signedAssignmentCount,
          feePerCloseCents,
          feePerCloseCount,
          speedToCloseDays,
          buyerListHealth: {
            total: Number(totalBuyers),
            active: activeBuyers,
            stale: staleBuyers,
            unknown: unknownBuyers,
          },
          dealFunnel: [
            { stage: "Leads",          count: Number(leadsCount) },
            { stage: "Under Contract", count: Number(acceptedCount) },
            { stage: "Assigned",       count: Number(inEscrowCount) },
            { stage: "Closed",         count: Number(closedCount) },
          ],
        });
      } catch (err) {
        logger.error("wholesaler.dashboard failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );
}
