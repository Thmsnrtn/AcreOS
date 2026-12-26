/**
 * Today's lead figures, over the WHOLE lead book (DEFECT-0171).
 *
 * Today read getLeads() — the 5000-row capped list, NEWEST first — and derived
 * from it the follow-up suggestions (the three leads waiting longest), the
 * hero badge's stalled-lead count, and the morning brief's "not contacted in
 * 14 days" and "new in 24h" counts. Past 5000 leads the oldest were never
 * seen, and the oldest are exactly the ones waiting longest: the follow-up
 * list named fresher leads and every stale count came up short.
 *
 * Each figure is one org-scoped query with the capped getter's row predicate
 * (live rows only), so Today no longer loads a lead book per request at all.
 * The derivations are the ones Today applied to the loaded rows, unchanged.
 */
import { and, asc, count, desc, eq, gte, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { leads, type Lead } from "@shared/schema";
import { TERMINAL_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { leadNotOptedOutSql } from "../services/leadContactability";
import { realLead } from "../services/onboarding/sampleFilters";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A lead in one of these is not one to contact (the queue's stalled-lead rule). */
const OPEN_LEAD_EXCLUDED_STATUSES: readonly string[] = [...TERMINAL_LEAD_STATUSES, "converted"];

export interface TodayLeadFigures {
  /** The (at most) three open, contactable leads uncontacted longest — never-contacted first. */
  staleFollowUps: Lead[];
  /** Open leads uncontacted for 14+ days (or never): the hero badge's share. */
  stalledLeads: number;
  /** The same, real leads only (sample sources excluded): the brief's count. */
  realUncontacted14d: number;
  /** Real leads created in the 24 hours up to now. */
  realCreated24h: number;
  /** Whether the org holds at least one live lead. */
  hasAnyLead: boolean;
}

const live = (orgId: number, scope?: AssignedLeadScope) =>
  and(eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`, inLeadScope(scope)) as SQL;
/** Not a "Try with sample data" lead: the one sample-lineage rule (sampleFilters). */
const realSource = realLead();

/** `scope` narrows every figure to one team member's assigned leads. */
export async function todayLeadFigures(orgId: number, now: Date, scope?: AssignedLeadScope): Promise<TodayLeadFigures> {
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
  const fortnightAgo = new Date(now.getTime() - 14 * DAY_MS);
  const dayAgo = new Date(now.getTime() - DAY_MS);
  // A never-contacted lead ranks as 999 days waiting, as Today always ranked it.
  const neverAsOld = new Date(now.getTime() - 999 * DAY_MS);
  const daysWaiting = sql`floor(extract(epoch from (${now}::timestamp - coalesce(${leads.lastContactedAt}, ${neverAsOld}::timestamp))) / 86400)`;
  const uncontacted14 = sql`(${leads.lastContactedAt} IS NULL OR ${leads.lastContactedAt} < ${fortnightAgo})`;
  const open = notInArray(leads.status, [...OPEN_LEAD_EXCLUDED_STATUSES]);

  const [staleFollowUps, [counts]] = await Promise.all([
    db
      .select()
      .from(leads)
      .where(
        and(
          live(orgId, scope),
          notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]),
          leadNotOptedOutSql(),
          or(sql`${leads.lastContactedAt} IS NULL`, lte(leads.lastContactedAt, weekAgo)),
        ) as SQL,
      )
      .orderBy(desc(daysWaiting), desc(leads.createdAt), asc(leads.id))
      .limit(3),
    db
      .select({
        any: count(),
        stalled: sql<string>`count(*) filter (where ${open} AND ${uncontacted14})`,
        realUncontacted: sql<string>`count(*) filter (where ${realSource} AND ${open} AND ${uncontacted14})`,
        realCreated: sql<string>`count(*) filter (where ${realSource} AND ${and(gte(leads.createdAt, dayAgo), lte(leads.createdAt, now))})`,
      })
      .from(leads)
      .where(live(orgId, scope)),
  ]);

  return {
    staleFollowUps,
    stalledLeads: Number(counts?.stalled ?? 0),
    realUncontacted14d: Number(counts?.realUncontacted ?? 0),
    realCreated24h: Number(counts?.realCreated ?? 0),
    hasAnyLead: Number(counts?.any ?? 0) > 0,
  };
}
