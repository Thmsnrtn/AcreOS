// paxNudges.ts — Proactive ambient intelligence for Pax
// Runs as a background job every 6 hours; generates insight cards per org.

import { db } from "../db";
import { eq, and, lt, isNull, count, desc, gte, or, lte, sql, notInArray } from "drizzle-orm";
import { realDeal, realLead } from "./onboarding/sampleFilters";
import {
  organizations, leads, properties, deals, tasks,
  paxNudges,
  type Organization,
} from "@shared/schema";
import { logger } from "../utils/logger";
import { orgMayActFilter } from "./orgOperating";
import { getPaxControls } from "./paxControls";
import { clock } from "../utils/clock";
import { orgToday } from "../utils/orgToday";
import { pushOrgEvent } from "./orgPushFanout";
import { aboutVisibleTo, nudgeSubject, visiblePage, type LeadViewer } from "./noticeLeadScope";

/**
 * Phone push for a freshly created nudge (autonomy gap slice 7).
 *
 * Only URGENT cards (priority 1) buzz a phone — the in-app card remains the
 * home for everything else, and a phone that buzzes for "you have 5 new leads
 * this month" gets its notifications switched off. Best-effort by
 * construction (`pushOrgEvent` never throws) and org-scoped. The body is the
 * card's own content, which names no more than the in-app card does.
 */
function pushUrgentNudge(
  orgId: number,
  nudge: { content: string; category?: string; entityType?: string; entityId?: unknown; priority?: number },
): Promise<boolean> {
  if ((nudge.priority ?? 99) > 1) return Promise.resolve(false);
  const id = Number(nudge.entityId);
  const hasId = Number.isInteger(id) && id > 0;
  const url =
    nudge.entityType === "deal" && hasId ? `/deals/${id}`
    : nudge.entityType === "lead" && hasId ? `/leads/${id}`
    : "/pax";
  return pushOrgEvent(orgId, {
    family: "pax_nudge",
    about: { kind: "payload", data: { entityType: nudge.entityType, entityId: nudge.entityId, content: nudge.content } },
    title: "Pax needs your attention",
    body: nudge.content,
    url,
    tag: `pax-nudge-${nudge.category ?? "card"}${hasId ? `-${id}` : ""}`,
  });
}

const MAX_NUDGES_PER_ORG = 5;

/** The open cards this person may see, most urgent first. */
export function openNudgesFor(orgId: number, viewer: LeadViewer, limit = 5): Promise<Array<typeof paxNudges.$inferSelect>> {
  const now = clock.now();
  return visiblePage(
    viewer,
    { limit },
    async (take, skip) => {
      const page = db.select().from(paxNudges)
        .where(and(
          eq(paxNudges.organizationId, orgId),
          isNull(paxNudges.dismissedAt),
          // Exclude snoozed nudges (snoozedUntil IS NULL OR snoozedUntil < NOW)
          or(isNull(paxNudges.snoozedUntil), lte(paxNudges.snoozedUntil, now)),
        ))
        .orderBy(paxNudges.priority, paxNudges.createdAt, paxNudges.id)
        .limit(take);
      return skip ? page.offset(skip) : page;
    },
    (cards) => aboutVisibleTo(orgId, viewer, cards, nudgeSubject),
  );
}

/** Whether this person may act on a card. One they may not see is, to them, one that is not there. */
export async function mayActOnNudge(orgId: number, viewer: LeadViewer, nudgeId: number): Promise<boolean> {
  if (!viewer.scope) return true;
  const card = await db.select().from(paxNudges).where(and(eq(paxNudges.organizationId, orgId), eq(paxNudges.id, nudgeId)));
  return (await aboutVisibleTo(orgId, viewer, card, nudgeSubject)).length > 0;
}

// Interval before regenerating nudges for an org (6 hours)
const REGEN_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function generateNudgesForOrg(org: Organization): Promise<void> {
  const orgId = org.id;
  const now = clock.now();

  // Clear old/expired nudges first (older than 24 hours and not dismissed)
  const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  await db.delete(paxNudges as any)
    .where(and(
      eq((paxNudges as any).organizationId, orgId),
      isNull((paxNudges as any).dismissedAt),
      lt((paxNudges as any).createdAt, cutoff),
      // Only delete nudges that are not currently snoozed
      or(
        isNull((paxNudges as any).snoozedUntil),
        lte((paxNudges as any).snoozedUntil, now)
      )
    ) as any);

  const nudgesToInsert: any[] = [];

  // ── Stale leads (no activity in 14+ days) ────────────────────────────────
  try {
    const staleCutoff = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    // Counted, not a LIMIT-10 page filtered afterwards (which capped the
    // number at 10 and dropped closed rows after the cap), and never the
    // sample book (DEFECT-0147).
    const [{ n: staleCount }] = await db.select({ n: count() })
      .from(leads)
      .where(and(
        eq(leads.organizationId, orgId),
        lt(leads.updatedAt as any, staleCutoff),
        notInArray(leads.status, ["closed", "converted", "lost"]),
        realLead(),
        isNull(leads.deletedAt),
      ));
    const staleN = Number(staleCount ?? 0);
    if (staleN >= 3) {
      nudgesToInsert.push({
        organizationId: orgId,
        content: `${staleN} leads haven't been contacted in 14+ days. Time to follow up?`,
        category: "stale_leads",
        entityType: "lead",
        priority: 2,
        actionPrompt: `/followup — I have ${staleN} stale leads. Prioritize them and draft outreach messages.`,
      });
    }
  } catch {}

  // ── Stuck deals (in same stage for 30+ days) ─────────────────────────────
  try {
    const stuckCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const stuckDeals = await db.select({ id: deals.id, status: deals.status, offerAmount: deals.offerAmount })
      .from(deals)
      .where(and(
        eq(deals.organizationId, orgId),
        lt(deals.updatedAt as any, stuckCutoff),
        notInArray(deals.status, ["closed", "lost", "cancelled"]),
        realDeal(),
      ))
      .limit(5);
    const activeStuck = stuckDeals;
    if (activeStuck.length > 0) {
      const topDeal = activeStuck[0];
      nudgesToInsert.push({
        organizationId: orgId,
        // No invented benchmark ("deals typically close in 21 days" was not
        // measured anywhere) — the fact alone is the nudge.
        content: `Deal #${topDeal.id} has been in "${topDeal.status}" for 30+ days — needs attention.`,
        category: "stuck_deal",
        entityType: "deal",
        entityId: topDeal.id,
        priority: 1,
        actionPrompt: `Analyze deal #${topDeal.id}. What's blocking progress and what should I do next?`,
      });
    }
  } catch {}

  // ── Overdue tasks ──────────────────────────────────────────────────────────
  try {
    const overdueTasks = await db.select({ id: tasks.id, title: tasks.title, dueDate: tasks.dueDate })
      .from(tasks)
      .where(and(
        eq(tasks.organizationId, orgId),
        lt(tasks.dueDate, await orgToday(orgId, now)),
        eq(tasks.status, "pending")
      ))
      .limit(5);
    if (overdueTasks.length >= 2) {
      nudgesToInsert.push({
        organizationId: orgId,
        content: `${overdueTasks.length} tasks are overdue. The oldest: "${overdueTasks[0]?.title}".`,
        category: "task_due",
        entityType: "task",
        entityId: overdueTasks[0]?.id,
        priority: 3,
        actionPrompt: `/tasks — I have ${overdueTasks.length} overdue tasks. Help me prioritize and tackle them.`,
      });
    }
  } catch {}

  // ── Pipeline health ───────────────────────────────────────────────────────
  try {
    const allDeals = await db.select({ id: deals.id, status: deals.status, offerAmount: deals.offerAmount })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), realDeal()));
    const activeDeals = allDeals.filter(d => !["closed", "lost", "cancelled"].includes(d.status ?? ""));
    const totalValue = activeDeals.reduce((s, d) => s + Number(d.offerAmount ?? 0), 0);
    if (activeDeals.length > 0 && totalValue > 0) {
      nudgesToInsert.push({
        organizationId: orgId,
        content: `You have ${activeDeals.length} active deals worth $${totalValue.toLocaleString()} in your pipeline. Run a pipeline analysis to identify the best opportunities.`,
        category: "opportunity",
        priority: 4,
        actionPrompt: `/pipeline — Analyze my current pipeline of ${activeDeals.length} deals. Which have the highest probability of closing and what should I focus on?`,
      });
    }
  } catch {}

  // ── Lead count milestone ──────────────────────────────────────────────────
  try {
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const newLeads = await db.select({ id: leads.id })
      .from(leads)
      .where(and(
        eq(leads.organizationId, orgId),
        gte(leads.createdAt as any, thirtyDaysAgo),
        realLead(),
        isNull(leads.deletedAt),
      ));
    if (newLeads.length >= 5) {
      nudgesToInsert.push({
        organizationId: orgId,
        content: `${newLeads.length} new leads added this month. Score and prioritize them to keep your pipeline fresh.`,
        category: "opportunity",
        // A count over the whole organization's leads, so it is about leads and no one of them.
        entityType: "lead",
        priority: 5,
        actionPrompt: `/score — I have ${newLeads.length} new leads this month. Score them and identify the best acquisition opportunities.`,
      });
    }
  } catch {}

  // Insert up to MAX_NUDGES_PER_ORG new nudges
  const toInsert = nudgesToInsert.slice(0, MAX_NUDGES_PER_ORG);
  if (toInsert.length > 0) {
    // This job regenerates cards every 6h, so a still-open urgent card would be
    // re-announced to the phone four times a day. Remember which categories
    // already had a live card inside the 24h window BEFORE inserting, and only
    // push the ones that are genuinely new. Best-effort: a failed lookup
    // means "assume already announced" (silence beats a repeat buzz).
    let alreadyLive = new Set<string>();
    let liveLookupOk = true;
    try {
      const live = await db.select({ category: paxNudges.category })
        .from(paxNudges)
        .where(and(
          eq(paxNudges.organizationId, orgId),
          isNull(paxNudges.dismissedAt),
          gte(paxNudges.createdAt, cutoff),
        ));
      alreadyLive = new Set(live.map((r) => String(r.category)));
    } catch {
      liveLookupOk = false;
    }

    await db.insert(paxNudges as any).values(toInsert);
    logger.info(`[PaxNudges] Generated ${toInsert.length} nudges for org ${orgId}`);

    if (liveLookupOk) {
      for (const n of toInsert) {
        if (alreadyLive.has(String(n.category))) continue;
        await pushUrgentNudge(orgId, n);
      }
    }
  }
}

// ── Event-driven nudge creation ───────────────────────────────────────────────

export async function handleDomainEvent(event: {
  organizationId: number;
  eventType: string;
  payload?: Record<string, any>;
}): Promise<void> {
  const { organizationId: orgId, eventType, payload = {} } = event;
  let nudge: any | null = null;

  try {
    switch (eventType) {
      case "payment.missed":
        nudge = {
          organizationId: orgId,
          content: `Payment missed${payload.leadName ? ` from ${payload.leadName}` : ""}. Dunning sequence auto-started — review now.`,
          category: "payment_missed",
          entityType: "deal",
          entityId: payload.dealId,
          priority: 1,
          actionPrompt: payload.dealId
            ? `Check the dunning status on deal ID ${payload.dealId} and suggest next steps.`
            : `/cashflow — A payment was just missed. Show me the delinquency overview.`,
        };
        break;

      case "lead.responded":
        nudge = {
          organizationId: orgId,
          content: `${payload.leadName ?? "A lead"} just replied to your message. Open conversation?`,
          category: "lead_response",
          entityType: "lead",
          entityId: payload.leadId,
          priority: 1,
          actionPrompt: payload.leadId
            ? `Lead ID ${payload.leadId} just responded. Review their message and draft a reply.`
            : `A lead just responded — help me draft a follow-up.`,
        };
        break;

      case "deal.deadline_approaching":
        nudge = {
          organizationId: orgId,
          content: `Closing deadline for "${payload.dealName ?? "a deal"}" is in ${payload.daysRemaining ?? 3} days.`,
          category: "deal_deadline",
          entityType: "deal",
          entityId: payload.dealId,
          priority: 1,
          actionPrompt: payload.dealId
            ? `Deal ID ${payload.dealId} has a closing deadline in ${payload.daysRemaining ?? 3} days. What needs to happen before close?`
            : `/pipeline — I have a deal closing soon. What needs attention?`,
        };
        break;

      case "lead.created":
        nudge = {
          organizationId: orgId,
          content: `New lead received${payload.source ? ` from ${payload.source}` : ""}${payload.leadName ? `: ${payload.leadName}` : ""}. Score them now?`,
          category: "new_lead",
          entityType: "lead",
          entityId: payload.leadId,
          priority: 2,
          actionPrompt: payload.leadId
            ? `A new lead just came in (ID: ${payload.leadId}). Score and qualify them.`
            : `/score — A new lead just came in. Help me prioritize them.`,
        };
        break;

      case "call_processing_completed":
        if (payload.summary || payload.actionItemCount > 0) {
          nudge = {
            organizationId: orgId,
            content: `Call processed${payload.actionItemCount ? ` — ${payload.actionItemCount} action item${payload.actionItemCount > 1 ? "s" : ""} extracted` : ""}. Review and follow up?`,
            category: "call_completed",
            entityType: "call_transcript",
            entityId: payload.transcriptId,
            priority: 2,
            actionPrompt: payload.transcriptId
              ? `I just finished a call (transcript ID: ${payload.transcriptId}). Summarize the key points and draft a follow-up email.`
              : `I just finished a call. Summarize the key points and draft a follow-up email.`,
          };
        }
        break;

      case "lead.opted_out":
        nudge = {
          organizationId: orgId,
          content: `${payload.leadName ?? "A lead"} replied STOP and has been opted out of SMS. Active sequences cancelled.`,
          category: "compliance",
          entityType: "lead",
          entityId: payload.leadId,
          priority: 1,
          actionPrompt: payload.leadId
            ? `Lead ID ${payload.leadId} opted out of SMS. Review their record and determine alternative follow-up.`
            : `A lead opted out of SMS. Review your active sequences for compliance.`,
        };
        break;

      default:
        return; // Unknown event type — no nudge
    }

    if (nudge) {
      await db.insert(paxNudges as any).values(nudge);

      // Push via SSE to connected clients
      try {
        const { pushObservationSSE } = await import("../routes-ai");
        await pushObservationSSE(orgId, { type: "nudge", ...nudge }, nudgeSubject(nudge));
      } catch {}

      // Phone push (urgent cards only; best-effort, never throws).
      await pushUrgentNudge(orgId, nudge);

      logger.info(`[PaxNudges] Event-driven nudge created for org ${orgId}: ${eventType}`);
    }
  } catch (err) {
    logger.error(`[PaxNudges] handleDomainEvent error (${eventType})`, err);
  }
}

export async function processPaxNudges(): Promise<void> {
  try {
    const allOrgs = await db.select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(orgMayActFilter())
      .limit(100);

    for (const org of allOrgs) {
      try {
        // ── Pax controls: the one reader (AUTONOMY_SPEC.md §4.4) ──────────
        // Nudges are cards, not actions, so the stance does not gate them —
        // but "no new cards until the pause lifts" is what the Pax page
        // promises, so a paused org is skipped for this tick and says so.
        // Fails CLOSED on a failed read.
        const controls = await getPaxControls(org.id);
        if (controls.paused) {
          logger.info(`[PaxNudges] Skipping org ${org.id} — Pax is paused`, {
            metadata: {
              reason: "skipped_paused",
              organizationId: org.id,
              pausedUntil: controls.pausedUntil?.toISOString() ?? null,
              checkFailed: controls.checkFailed,
            },
          });
          continue;
        }
        await generateNudgesForOrg(org as Organization);
      } catch (err) {
        logger.error(`[PaxNudges] Error for org ${org.id}`, err);
      }
    }
  } catch (err) {
    logger.error("[PaxNudges] Fatal error", err);
  }
}
