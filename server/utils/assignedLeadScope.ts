/**
 * Whose leads a person may see, as ONE value every read can apply
 * (`inLeadScope`, storage/leadScope.ts).
 *
 * The rule itself lives in `resolveViewOnlyAssignedLeads` (permissions.ts) and
 * reaches callers as `permissionContext.permissions.viewOnlyAssignedLeads`.
 * This file only turns that answer into the predicate a query needs, so a
 * REST route and a Pax tool narrow a read the same way:
 *
 *   undefined          the whole organization's leads
 *   { assignedTo: n }  only leads whose `leads.assigned_to` is team member n
 *
 * An UNASSIGNED lead is not in a restricted person's scope, as in
 * assignedLeadGate.ts and assignedLeadScopeGate.ts.
 */
import type { Organization } from "@shared/schema";
import type { AssignedLeadScope } from "../storage/leadScope";
import type { LeadViewer } from "../services/noticeLeadScope";
import { getOrganization, getUserId, type AuthenticatedRequest } from "../types/request";
import { getUserPermissionContext, type UserPermissionContext } from "./permissions";

/** team_members ids start at 1, so this scope matches no lead at all. */
const NO_LEADS: AssignedLeadScope = { assignedTo: 0 };

function assignedLeadScopeOf(
  context: Pick<UserPermissionContext, "permissions" | "teamMemberId"> | null | undefined,
): AssignedLeadScope | undefined {
  if (!context?.permissions.viewOnlyAssignedLeads) return undefined;
  return typeof context.teamMemberId === "number" ? { assignedTo: context.teamMemberId } : NO_LEADS;
}

/**
 * The scope of the person making this request. Resolves the membership itself,
 * so a route cannot forget `attachPermissionContext()` and read "no
 * restriction" out of an absent context. A failed membership read throws: the
 * route answers an error, never the whole book.
 */
export async function assignedLeadScopeForRequest(req: AuthenticatedRequest): Promise<AssignedLeadScope | undefined> {
  const context = req.permissionContext ?? (await getUserPermissionContext(req.user, getOrganization(req))) ?? undefined;
  if (context) req.permissionContext = context;
  return assignedLeadScopeOf(context);
}

/** The person making this request, as the reads that filter by what a row is about need them. */
export async function leadViewerForRequest(req: AuthenticatedRequest): Promise<LeadViewer> {
  const scope = await assignedLeadScopeForRequest(req);
  return scope ? { scope, userId: getUserId(req) } : {};
}

/**
 * The scope of a person Pax is acting for, where there is no request.
 *
 *   - no person (the org's own automation, an MCP key) → the whole org, the
 *     rule executeTool already applies to unidentified callers;
 *   - the organization's owner → the whole org (an owner is never restricted);
 *   - anyone else → their effective permission; a name on no active membership
 *     (a removed member's scheduled prompt, a placeholder id) sees no leads.
 */
export async function assignedLeadScopeForUser(
  org: Organization,
  userId: string | null | undefined,
): Promise<AssignedLeadScope | undefined> {
  if (!userId || org.ownerId === userId) return undefined;
  const context = await getUserPermissionContext({ id: userId }, org);
  return context ? assignedLeadScopeOf(context) : NO_LEADS;
}

/**
 * Who a new lead goes to when nobody chose and no rule did: the person adding
 * it, if they see only the leads assigned to them (they could not open it
 * afterwards); otherwise nobody. For a request, and for a person Pax acts for.
 */
export async function newLeadAssignee(req: AuthenticatedRequest): Promise<number | undefined> {
  return (await assignedLeadScopeForRequest(req))?.assignedTo || undefined;
}

export async function newLeadAssigneeForUser(org: Organization, userId: string | null | undefined): Promise<number | undefined> {
  return (await assignedLeadScopeForUser(org, userId))?.assignedTo || undefined;
}
