/**
 * The Leads page's quality distribution, over the WHOLE lead book.
 *
 * `client/src/pages/leads.tsx` derived the tier mix, the total and the
 * "overdue for follow-up" count from the rows of the page on screen and
 * labelled the result "{n} total". Each figure here is one org-scoped
 * aggregate over every live lead the list itself could page through, with the
 * list's row predicate (not soft-deleted) and its assigned-only narrowing.
 *
 * The score is `leadRepo.computedScoreSql`, the SQL mirror of the nurturer's
 * score that the stage-filtered list already pages by;
 * `tests/unit/leadScoreSqlLockstep.realdb.test.ts` pins the two together.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { leads } from "@shared/schema";
import {
  FOLLOW_UP_OVERDUE_AFTER_DAYS,
  LEAD_QUALITY_TIER_FLOORS,
  type LeadQualityDistribution,
} from "@shared/leads/leadQualityTiers";
import { leadRepo } from "./leadRepo";

export async function leadQualityDistribution(
  orgId: number,
  filters?: { assignedTo?: number | null },
): Promise<LeadQualityDistribution> {
  const conditions: SQL[] = [eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`];
  if (filters?.assignedTo === null) {
    conditions.push(sql`${leads.assignedTo} IS NULL`);
  } else if (filters?.assignedTo !== undefined) {
    conditions.push(eq(leads.assignedTo, filters.assignedTo));
  }

  const score = leadRepo.computedScoreSql();
  const lastContact = sql`coalesce(${leads.lastContactedAt}, ${leads.createdAt})`;
  const overdue = sql`(${lastContact} IS NULL OR floor(extract(epoch from (now() - ${lastContact})) / 86400) > ${FOLLOW_UP_OVERDUE_AFTER_DAYS})`;
  const { A, B, C } = LEAD_QUALITY_TIER_FLOORS;

  // Counts only: the projection names no contact column (the purpose-ledger
  // census reads a brace-free count projection as no person read).
  const total = sql<string>`count(*)`;
  const tierA = sql<string>`count(*) filter (where ${score} >= ${A})`;
  const tierB = sql<string>`count(*) filter (where ${score} >= ${B} and ${score} < ${A})`;
  const tierC = sql<string>`count(*) filter (where ${score} >= ${C} and ${score} < ${B})`;
  const tierD = sql<string>`count(*) filter (where ${score} < ${C})`;
  const overdueCount = sql<string>`count(*) filter (where ${overdue})`;

  const [row] = await db
    .select({ total, a: tierA, b: tierB, c: tierC, d: tierD, overdue: overdueCount })
    .from(leads)
    .where(and(...conditions));

  return {
    total: Number(row?.total ?? 0),
    tiers: { A: Number(row?.a ?? 0), B: Number(row?.b ?? 0), C: Number(row?.c ?? 0), D: Number(row?.d ?? 0) },
    overdue: Number(row?.overdue ?? 0),
  };
}
