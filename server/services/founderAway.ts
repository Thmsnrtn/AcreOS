/**
 * Safe when away — the founder's away posture (self-operation, 2026-12-18).
 *
 * If the founder has shown no activity for a configurable period, the system
 * enters AWAY posture: customers keep being served normally, but consequential
 * autonomous actions that would otherwise stand in for the founder's sign-off
 * are HELD for the founder — not guessed, not applied by default. Today that is:
 *   - the decision_default_apply job (decisionDefaults.ts) — holds every class
 *     not explicitly marked "OK while I'm away";
 *   - the autonomous decision executor (autonomousDecisionExecutor.ts) — holds
 *     every card, at the same gate position as its Pax-pause kill switch.
 * Witness grants are NOT held: a grant is the founder's own, bounded, expiring
 * step-away delegation, issued for exactly this situation.
 *
 * Away is COMPUTED from recorded founder-activity signals, never stored, so it
 * ends on the founder's next activity with no write and no stale flag:
 *   route   — audit_events rows `mfa.pass` / target_type `route`: the MFA
 *             gate on /api/founder/* (requireClerkMFA, mounted in routes.ts)
 *             writes one for every request that reaches a founder handler —
 *             filtered to the founder's own user ids and emails;
 *   sign_in — user_sign_in_locations.last_seen_at for the founder's user ids
 *             (bumped once per new session by the login-anomaly detector);
 *   decision— decisions_inbox_items.resolved_at where resolved_by = 'founder';
 *   audit   — founder_audit.created_at for rows written by a founder id.
 *
 * DIRECTION OF ERROR: a signal that cannot be read is ignored, which can only
 * make the last activity OLDER — toward holding. No readable signal at all, or
 * no activity ever recorded, is treated as away (fail closed).
 *
 * The domain pause in founderControls.ts was considered and deliberately NOT
 * reused for this: pausing a domain rejects its pending actions and stops its
 * customer-facing work, which is the opposite of "customers continue to be
 * served normally". Holding reuses the executor's per-item pause-gate pattern
 * instead (paxPause), with the hold stamped on the card so the founder sees it.
 */
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../db";
import {
  auditEvents,
  decisionsInboxItems,
  founderAudit,
  userSignInLocations,
} from "@shared/schema";
import { HELD_FOR_FOUNDER_BUNDLE_KEY } from "@shared/decisions/defaultApply";
import {
  FOUNDER_AWAY_AFTER_DAYS_DEFAULT,
  FOUNDER_AWAY_AFTER_DAYS_KEY,
  clampAwayAfterDays,
  computeAwayStatus,
  type AwayStatus,
  type FounderActivitySource,
  type HeldForFounder,
  type HeldItem,
  type HoldingSubsystem,
} from "@shared/decisions/awayPosture";
import { getFounderEmails, getFounderUserIds } from "./founder";
import { getSetting, setSetting } from "./settings";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";


export type { AwayStatus } from "@shared/decisions/awayPosture";

// ── configuration ───────────────────────────────────────────────────────────

export async function setAwayAfterDays(days: number, by: string): Promise<number> {
  const value = clampAwayAfterDays(days);
  // setSetting writes the founder_audit before/after row itself.
  await setSetting({ key: FOUNDER_AWAY_AFTER_DAYS_KEY, value, founderId: by, note: `away after ${value} days` });
  return value;
}

// ── the posture ─────────────────────────────────────────────────────────────

async function readSignal<T>(
  name: FounderActivitySource,
  unread: FounderActivitySource[],
  read: () => Promise<T>,
): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    unread.push(name);
    logger.warn(`[founderAway] ${name} signal unreadable — ignored (errs toward away)`, {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
}

function asDate(v: unknown): Date | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * The founder's away posture, read from the recorded signals. Never throws.
 *
 * Rendered through heldForYouLines() (shared/decisions/awayPosture.ts) by the
 * Letter (GET /api/founder/letter/held), the Decisions door and the 7am
 * briefing. NOTE: any founder request is itself activity (requireClerkMFA
 * records `mfa.pass` first), so a founder surface always reads `away: false`;
 * the briefing email is the reader that can see the founder away.
 */
export async function awayStatus(): Promise<AwayStatus> {
  const unread: FounderActivitySource[] = [];
  const platform = unscopedForPlatformOps(
    "founder away posture: founder-activity signals are platform-level founder state, not tenant data",
  );

  let awayAfterDays = FOUNDER_AWAY_AFTER_DAYS_DEFAULT;
  try {
    awayAfterDays = clampAwayAfterDays(
      await getSetting<number>(FOUNDER_AWAY_AFTER_DAYS_KEY, FOUNDER_AWAY_AFTER_DAYS_DEFAULT),
    );
  } catch (err) {
    logger.warn("[founderAway] away period unreadable — using the default", {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
  }

  const founderIds = await getFounderUserIds().catch(() => [] as string[]);
  const founderEmails = getFounderEmails();

  const route =
    founderIds.length || founderEmails.length
      ? await readSignal("route", unread, async () => {
          const who = [
            ...(founderIds.length ? [inArray(auditEvents.actorUserId, founderIds)] : []),
            ...(founderEmails.length ? [inArray(auditEvents.actorEmail, founderEmails)] : []),
          ];
          const [row] = await platform
            .select({ at: auditEvents.createdAt })
            .from(auditEvents)
            .where(and(eq(auditEvents.action, "mfa.pass"), eq(auditEvents.targetType, "route"), or(...who)))
            .orderBy(desc(auditEvents.createdAt))
            .limit(1);
          return asDate(row?.at ?? null);
        })
      : null;

  const signIn = founderIds.length
    ? await readSignal("sign_in", unread, async () => {
        const [row] = await db
          .select({ at: sql<Date | null>`max(${userSignInLocations.lastSeenAt})` })
          .from(userSignInLocations)
          .where(inArray(userSignInLocations.userId, founderIds));
        return asDate(row?.at);
      })
    : null;

  const decision = await readSignal("decision", unread, async () => {
    const [row] = await platform
      .select({ at: sql<Date | null>`max(${decisionsInboxItems.resolvedAt})` })
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.resolvedBy, "founder"));
    return asDate(row?.at);
  });

  const audit = founderIds.length
    ? await readSignal("audit", unread, async () => {
        const [row] = await db
          .select({ at: sql<Date | null>`max(${founderAudit.createdAt})` })
          .from(founderAudit)
          .where(inArray(founderAudit.founderId, founderIds));
        return asDate(row?.at);
      })
    : null;

  return computeAwayStatus(
    {
      route,
      sign_in: signIn,
      decision,
      audit,
    },
    awayAfterDays,
    clock.nowMs(),
    unread,
  );
}

// ── the held queue ──────────────────────────────────────────────────────────

/**
 * The organization the card was READ with, as a write predicate. A card
 * about an org matches only that org; a platform card (no org) matches only
 * a platform card. Every by-id write this module and decisionDefaults.ts make
 * to a founder inbox card carries it, so a stamp lands on the card the caller
 * read and never on a row that resolves by id alone.
 */
export function sameInboxCardOrganization(organizationId: number | null) {
  return organizationId == null
    ? isNull(decisionsInboxItems.organizationId)
    : eq(decisionsInboxItems.organizationId, organizationId);
}

export type { HeldItem, HoldingSubsystem } from "@shared/decisions/awayPosture";

/**
 * Stamp a pending card as held for the founder. The stamp is provenance only:
 * the card stays pending, untouched otherwise, and its updatedAt is left alone
 * so no age-based clock restarts.
 */
export async function markHeldForFounder(
  card: { id: number; organizationId: number | null },
  by: HoldingSubsystem,
  reason: string,
): Promise<void> {
  const stamp = { heldAt: clock.now().toISOString(), by, reason: reason.slice(0, 300) };
  // The founder inbox is a platform-level queue (cards about every org,
  // answered by the founder) — a platform op by design, reason logged.
  await unscopedForPlatformOps("founder away: stamping a held-for-founder note on a founder decision-inbox card")
    .update(decisionsInboxItems)
    .set({
      contextBundle: sql`coalesce(${decisionsInboxItems.contextBundle}, '{}'::jsonb) || jsonb_build_object(${HELD_FOR_FOUNDER_BUNDLE_KEY}::text, ${JSON.stringify(stamp)}::jsonb)`,
    })
    .where(and(
      eq(decisionsInboxItems.id, card.id),
      sameInboxCardOrganization(card.organizationId),
      eq(decisionsInboxItems.status, "pending"),
    ));
}

/**
 * Pending cards the system held for the founder since `sinceIso` (the start of
 * the current away period — pass awayStatus().lastActivityAt; null = all
 * stamped cards still pending). Never throws; a failed read returns null so
 * the caller can say "not measured" rather than "0 held".
 *
 * Read by the Letter (GET /api/founder/letter/held), the Decisions door and
 * the 7am briefing, beside awayStatus(), and rendered through heldForYouLines().
 */
export async function heldForFounder(sinceIso: string | null): Promise<HeldForFounder> {
  try {
    const rows = await unscopedForPlatformOps(
      "founder held queue: cards the system held for the founder are platform-wide founder state; every reader is founder-gated",
    )
      .select({
        id: decisionsInboxItems.id,
        itemType: decisionsInboxItems.itemType,
        recommendedActionLabel: decisionsInboxItems.recommendedActionLabel,
        contextBundle: decisionsInboxItems.contextBundle,
      })
      .from(decisionsInboxItems)
      .where(
        and(
          eq(decisionsInboxItems.status, "pending"),
          isNotNull(decisionsInboxItems.contextBundle),
          sql`${decisionsInboxItems.contextBundle} ? ${HELD_FOR_FOUNDER_BUNDLE_KEY}`,
        ),
      )
      .orderBy(desc(decisionsInboxItems.urgencyScore))
      .limit(200);
    const sinceMs = sinceIso ? new Date(sinceIso).getTime() : null;
    const items: HeldItem[] = [];
    for (const r of rows) {
      const stamp = (r.contextBundle as Record<string, unknown> | null)?.[HELD_FOR_FOUNDER_BUNDLE_KEY] as
        | { heldAt?: unknown; by?: unknown; reason?: unknown }
        | undefined;
      if (!stamp || typeof stamp.heldAt !== "string") continue;
      if (sinceMs != null && Number.isFinite(sinceMs) && new Date(stamp.heldAt).getTime() < sinceMs) continue;
      items.push({
        id: r.id,
        itemType: r.itemType,
        recommendedActionLabel: r.recommendedActionLabel,
        heldAt: stamp.heldAt,
        heldBy: stamp.by === "autonomous_executor" ? "autonomous_executor" : "decision_default_apply",
        reason: typeof stamp.reason === "string" ? stamp.reason : "",
      });
    }
    return { count: items.length, items };
  } catch (err) {
    logger.warn("[founderAway] held-queue read failed", {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
}
