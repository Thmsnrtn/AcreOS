/**
 * TCPA consent figures, over the WHOLE live lead book (DEFECT-0171).
 *
 * GET /api/compliance/tcpa/stats took its total and its "with consent" count
 * from getLeads() — the capped list, NEWEST first — while its "without
 * consent" and "opted out" counts came from uncapped reads that also counted
 * soft-deleted leads. Past the cap the total came up short; at any size the
 * parts were taken over a different population from the whole, so the
 * consent rate the compliance panel draws from them did not describe the book.
 *
 * Every figure here is one org-scoped aggregate over the same population: the
 * org's live leads (`deleted_at IS NULL`), the row predicate the lead list and
 * the capped getter use. No lead rows are loaded.
 */
import { and, count, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { leads } from "@shared/schema";
import { leadNotOptedOutSql } from "../services/leadContactability";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

export interface TcpaConsentFigures {
  /** Live leads in the org. */
  total: number;
  /** Live leads whose TCPA consent is recorded as given. */
  withConsent: number;
  /** Live leads whose TCPA consent is recorded as refused or not recorded. */
  withoutConsent: number;
  /** Live leads marked do-not-contact or carrying an opt-out date. */
  optedOut: number;
}

/** `scope` narrows the population to one team member's assigned leads, as the two lists are. */
export async function tcpaConsentFigures(orgId: number, scope?: AssignedLeadScope): Promise<TcpaConsentFigures> {
  const [row] = await db
    .select({
      total: count(),
      withConsent: sql<number>`count(*) filter (where ${leads.tcpaConsent} is true)`.mapWith(Number),
      withoutConsent: sql<number>`count(*) filter (where ${leads.tcpaConsent} is not true)`.mapWith(Number),
      optedOut: sql<number>`count(*) filter (where not ${leadNotOptedOutSql()})`.mapWith(Number),
    })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`, inLeadScope(scope)));
  return {
    total: Number(row?.total ?? 0),
    withConsent: Number(row?.withConsent ?? 0),
    withoutConsent: Number(row?.withoutConsent ?? 0),
    optedOut: Number(row?.optedOut ?? 0),
  };
}
