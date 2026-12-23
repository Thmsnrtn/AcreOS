/**
 * The account's activity, as one person may see it. A member limited to their
 * assigned leads is not shown an entry about someone else's lead, or one that
 * came out of someone else's support ticket. Everyone else gets the page as it
 * is stored.
 */
import { storage } from "../storage";
import type { ActivityLogEntry } from "@shared/schema";
import { entriesVisibleTo, visiblePage, type LeadViewer } from "./noticeLeadScope";
import { withoutTicketsNotOpenedBy } from "./support/ticketAccess";

type ActivityEntry = Parameters<typeof entriesVisibleTo>[2][number];

/** Of these entries, the ones a limited member may see. */
export async function activityVisibleTo<T extends ActivityEntry>(orgId: number, viewer: LeadViewer, entries: T[]): Promise<T[]> {
  if (!viewer.scope) return entries;
  return entriesVisibleTo(orgId, viewer, await withoutTicketsNotOpenedBy(orgId, viewer.userId, entries));
}

export function activityForViewer(
  orgId: number,
  viewer: LeadViewer,
  page: { entityType?: string; limit?: number; offset?: number },
): Promise<ActivityLogEntry[]> {
  return visiblePage(
    viewer,
    { limit: page.limit || 50, offset: page.offset || 0 },
    (limit, offset) => storage.getActivityFeed(orgId, { entityType: page.entityType, limit, offset, leadScope: viewer.scope }),
    (entries) => activityVisibleTo(orgId, viewer, entries),
  );
}
