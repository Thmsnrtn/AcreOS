/**
 * Pax's lead list, read WHOLE (DEFECT-0171).
 *
 * `get_leads` (chat) and `get_leads_view` (support) filtered the capped lead
 * list — the newest 5000 — by status, type and county in JS. Past the cap a
 * filter could only find what the cap had kept, so "how many leads in Cochise
 * County" counted the newest slice of the book and never the old leads.
 *
 * This reads every live lead that can match. Status and type are exact
 * column matches, so SQL applies them. The county match is the tools' own
 * JS normalisation (trim, lower-case, drop a trailing "county"), and it stays
 * the only rule: SQL only narrows the rows to a SUPERSET of the matches —
 * every lead whose lower-cased county contains the wanted name — and the
 * caller applies the exact rule to what comes back. A county holding any
 * character outside printable ASCII is always passed through, because SQL's
 * lower() and JS's toLowerCase() are only guaranteed to agree on ASCII.
 *
 * The rows come back newest first (created, then id), the order the capped
 * list used, and a book past the whole-book ceiling is refused, never cut.
 */
import { and, asc, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { leads, type Lead } from "@shared/schema";
import { readAllPages, WHOLE_BOOK_PAGE } from "./wholeBookReads";
import { LIST_READ_CAP } from "./listCap";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

export interface PaxLeadFilters {
  status?: string;
  type?: string;
  /** The wanted county, ALREADY normalised by the caller's rule. */
  countyNormalized?: string;
}

/** `scope` narrows to one team member's assigned leads (assignedLeadScope.ts); undefined is the whole book. */
export async function leadsThatCanMatchForPax(orgId: number, f: PaxLeadFilters, scope?: AssignedLeadScope): Promise<Lead[]> {
  const conditions: SQL[] = [eq(leads.organizationId, orgId)];
  if (f.status) conditions.push(eq(leads.status, f.status));
  if (f.type) conditions.push(eq(leads.type, f.type));
  if (f.countyNormalized) {
    conditions.push(
      sql`(strpos(lower(${leads.county}), ${f.countyNormalized}) > 0 OR ${leads.county} ~ '[^ -~]')`,
    );
  }
  const rows = await readAllPages("leads", (afterId) =>
    db
      .select()
      .from(leads)
      .where(and(...conditions, inLeadScope(scope), isNull(leads.deletedAt), gt(leads.id, afterId)) as SQL)
      .orderBy(asc(leads.id))
      .limit(WHOLE_BOOK_PAGE),
  );
  return rows.sort((a, b) => {
    const t = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
    return t !== 0 ? t : b.id - a.id;
  });
}

/** At most this many leads are LISTED to the model — the capped list's own
 * bound, so the payload is no larger than before. The count covers all. */
export const PAX_LEAD_LIST_MAX = LIST_READ_CAP;
