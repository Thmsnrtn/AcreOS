/**
 * The Focus List's candidates, read from the WHOLE lead book (DEFECT-0171).
 *
 * `GET /api/leads/focus` ranks the org's leads not contacted in the last 24h
 * by the nurturer's score and shows the top ten. It scored the capped list
 * (the newest 5000 leads), so in a larger book a lead the org had worked for
 * months (negotiating, engaged, contacted two days ago) could never reach
 * the list: only the 5000 newest leads were ever scored.
 *
 * This reads every live lead in the org that the route could show, with the
 * capped list's own predicate (a live lead in this org, optionally narrowed
 * to one assignee), plus the route's own "not contacted since" cut-off in
 * SQL. The score stays the nurturer's JS rule; the route still decides.
 * Rows come back newest first, the capped list's order, so ties in the
 * score sort exactly as before.
 */
import { and, asc, eq, gt, isNull, lt, or, type SQL } from "drizzle-orm";
import { db } from "../db";
import { leads, type Lead } from "@shared/schema";
import { readAllPages, WHOLE_BOOK_PAGE } from "./wholeBookReads";

export interface FocusCandidateFilters {
  /** As the capped list takes it: a member id, null for unassigned, or absent for everyone. */
  assignedTo?: number | null;
  /** Only leads never contacted, or last contacted strictly before this instant. */
  notContactedSince: Date;
}

export async function focusLeadCandidates(orgId: number, f: FocusCandidateFilters): Promise<Lead[]> {
  const conditions: SQL[] = [
    eq(leads.organizationId, orgId),
    or(isNull(leads.lastContactedAt), lt(leads.lastContactedAt, f.notContactedSince)) as SQL,
  ];
  if (f.assignedTo === null) {
    conditions.push(isNull(leads.assignedTo));
  } else if (f.assignedTo !== undefined) {
    conditions.push(eq(leads.assignedTo, f.assignedTo));
  }
  const rows = await readAllPages("leads", (afterId) =>
    db
      .select()
      .from(leads)
      .where(and(...conditions, isNull(leads.deletedAt), gt(leads.id, afterId)) as SQL)
      .orderBy(asc(leads.id))
      .limit(WHOLE_BOOK_PAGE),
  );
  return rows.sort((a, b) => {
    const t = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
    return t !== 0 ? t : b.id - a.id;
  });
}
