/**
 * Whose support ticket or case is this?
 *
 * A ticket is private to the person who opened it (founder ruling 2026-12-22,
 * issue #1043). A teammate, an owner and an admin of the same organization are
 * all someone else, and someone else gets exactly the answer a ticket that does
 * not exist gets: null here, `Errors.notFound` in the route. The opener is in
 * the query itself, so there is no row in hand to say more about.
 *
 * Every route that takes a ticket or case id asks one of these two first
 * (ticketRoutesCheckTheOpener.test.ts reads the route files and holds that).
 *
 * The founder reads any ticket, by the identity `isAuthenticated` proved
 * (`req.isFounder`) and not by the organization's founder flag: a teammate in
 * the founder's own organization is not the founder.
 */
import { and, desc, eq, inArray, isNull, or, type AnyColumn } from "drizzle-orm";
import { supportCases, supportTickets, type SupportCase } from "@shared/schema";
import { db } from "../../db";
import { getOrganizationId, getUserId, type AuthenticatedRequest } from "../../types/request";

type SupportTicket = typeof supportTickets.$inferSelect;

/** Postgres `serial`. Anything else is not the id of a row, so it is not asked for. */
const SERIAL_MAX = 2_147_483_647;
function rowId(raw: string): number | null {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return id > 0 && id <= SERIAL_MAX ? id : null;
}

/** The ticket, when the caller opened it or is the founder; otherwise null. */
export async function ticketForCaller(req: AuthenticatedRequest, rawId: string): Promise<SupportTicket | null> {
  const id = rowId(rawId);
  if (id === null) return null;
  const mine = and(
    eq(supportTickets.organizationId, getOrganizationId(req)),
    eq(supportTickets.userId, getUserId(req)),
  );
  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(req.isFounder === true ? eq(supportTickets.id, id) : and(eq(supportTickets.id, id), mine));
  return ticket ?? null;
}

/** The Help case, when the caller opened it; otherwise null. The founder answers cases under /api/admin/support. */
export async function caseForCaller(req: AuthenticatedRequest, rawId: string): Promise<SupportCase | null> {
  const id = rowId(rawId);
  if (id === null) return null;
  const [supportCase] = await db
    .select()
    .from(supportCases)
    .where(
      and(
        eq(supportCases.id, id),
        eq(supportCases.organizationId, getOrganizationId(req)),
        eq(supportCases.userId, getUserId(req)),
      ),
    );
  return supportCase ?? null;
}

/** The caller's own Help cases. `storage.getSupportCases` is the whole organization's, for founder figures only. */
export async function casesForCaller(req: AuthenticatedRequest, status?: string): Promise<SupportCase[]> {
  return db
    .select()
    .from(supportCases)
    .where(
      and(
        eq(supportCases.organizationId, getOrganizationId(req)),
        eq(supportCases.userId, getUserId(req)),
        status ? eq(supportCases.status, status) : undefined,
      ),
    )
    .orderBy(desc(supportCases.createdAt));
}

/** For rows written out of a ticket (`source_ticket_id`): none, or a ticket this person opened. */
export function notFromSomeoneElsesTicket(sourceTicketId: AnyColumn, userId: string) {
  return or(
    isNull(sourceTicketId),
    inArray(sourceTicketId, db.select({ id: supportTickets.id }).from(supportTickets).where(eq(supportTickets.userId, userId))),
  );
}

/**
 * The account's activity with a teammate's ticket taken out of it. What Pax
 * did to the account stays on the record for everyone; the ticket it was done
 * on, and what the step returned, are the opener's.
 */
export async function withoutOthersTickets<T extends { entityType: string; entityId: number }>(
  req: AuthenticatedRequest,
  rows: T[],
): Promise<T[]> {
  return withoutTicketsNotOpenedBy(getOrganizationId(req), getUserId(req), rows);
}

/** The same, where there is no request. */
export async function withoutTicketsNotOpenedBy<T extends { entityType: string; entityId: number }>(
  organizationId: number,
  userId: string,
  rows: T[],
): Promise<T[]> {
  const named = [...new Set(rows.filter((r) => r.entityType === "support_ticket").map((r) => r.entityId))];
  if (named.length === 0) return rows;
  const opened = await db
    .select({ id: supportTickets.id })
    .from(supportTickets)
    .where(
      and(
        eq(supportTickets.organizationId, organizationId),
        eq(supportTickets.userId, userId),
        inArray(supportTickets.id, named),
      ),
    );
  const mine = new Set(opened.map((t) => t.id));
  return rows.map((row) => {
    if (row.entityType !== "support_ticket" || mine.has(row.entityId)) return row;
    const shown = { ...row, entityType: "organization", entityId: organizationId };
    for (const detail of ["changes", "before", "after"]) if (detail in shown) Reflect.deleteProperty(shown, detail);
    return shown;
  });
}
