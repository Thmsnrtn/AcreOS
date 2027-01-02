/**
 * Sends a buyer blast, and finishes one that was cut off.
 *
 * Every email carries a key made from its recipient row, so the once-only
 * record (outward_actions) knows which ones went out. A blast whose server
 * restarted half-way is picked up again by `finishCutOffBlasts`, and only the
 * buyers who were never emailed are emailed. One whose answer was lost is never
 * sent again on a guess: it reads "may have been sent".
 */
import { and, count, eq, exists, gt, inArray, isNull, lt, not, or, sql } from "drizzle-orm";
import { buyerBlastRecipients, buyerBlasts, buyerProfiles, leads, organizations, outwardActions, properties } from "@shared/schema";
import { customerCopyToHtml } from "@shared/outreach/plainTextHtml";
import { db } from "../../db";
import { liveProperty } from "../../storage/liveBook";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";
import { assertWritablePatch } from "../../utils/patch";
import { sendEmail } from "../emailService";
import { leadNotOptedOutSql } from "../leadContactability";
import { offerabilityRefusal } from "../listability";
import { scheduledWorkMayRunFilter } from "../orgOperating";
import { taxHoldRefusal } from "../tax/landExit";
import { blastWarningAcknowledged, unattendedOfferRefusal } from "./offerCompliance";

/** Emails in flight at once. All 500 used to leave together, past most providers' rate limit. */
const AT_ONCE = 5;
/** A blast with no email out for this long is nobody's: its server is gone. */
const CUT_OFF_AFTER_MS = 5 * 60 * 1000;
/** An offer older than this is not news any more; what is left is not sent. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;

const WENT_OUT = ["sent", "delivered", "opened", "replied_interested", "replied_not_interested"] as const;
const UNKNOWN = "This email may have gone out, so it wasn't sent again.";
const keyOf = (recipientId: string) => `buyer-blast:${recipientId}`;

type Blast = typeof buyerBlasts.$inferSelect;
type Outcome = { status: "sent"; at: Date } | { status: "failed" | "unconfirmed"; why: string };

/**
 * Two senders can work on one blast, so the surer answer wins: an email that
 * went out replaces "not sent" and "may have been sent". A doubt replaces "not
 * sent" only while the once-only record still holds that doubt.
 */
function replaces(orgId: number, recipientId: string, status: Outcome["status"]) {
  if (status === "sent") return inArray(buyerBlastRecipients.status, ["queued", "unconfirmed", "failed"]);
  if (status === "failed") return inArray(buyerBlastRecipients.status, ["queued", "unconfirmed"]);
  return or(
    eq(buyerBlastRecipients.status, "queued"),
    and(eq(buyerBlastRecipients.status, "failed"), exists(db.select({ one: sql`1` }).from(outwardActions).where(and(
      eq(outwardActions.organizationId, orgId),
      eq(outwardActions.idempotencyKey, keyOf(recipientId)),
      inArray(outwardActions.status, ["in_flight", "ambiguous"]),
    )))),
  );
}

async function record(orgId: number, recipientId: string, outcome: Outcome): Promise<void> {
  const patch = outcome.status === "sent"
    ? { status: "sent" as const, sentAt: outcome.at, failureReason: null }
    : { status: outcome.status, failureReason: outcome.why };
  await db
    .update(buyerBlastRecipients)
    .set(assertWritablePatch(patch, "buyerBlastRecipients.record"))
    .where(and(
      eq(buyerBlastRecipients.organizationId, orgId),
      eq(buyerBlastRecipients.id, recipientId),
      replaces(orgId, recipientId, outcome.status),
    ));
}

/** What the once-only record says about these emails. One never handed over is not in it. */
async function claimsOf(orgId: number, recipientIds: string[]): Promise<Map<string, { status: string; at: Date; error: string | null }>> {
  const rows = await db
    .select({ key: outwardActions.idempotencyKey, status: outwardActions.status, done: outwardActions.completedAt, claimed: outwardActions.claimedAt, error: outwardActions.lastError })
    .from(outwardActions)
    .where(and(eq(outwardActions.organizationId, orgId), inArray(outwardActions.idempotencyKey, recipientIds.map(keyOf))));
  return new Map(rows.map((r) => [r.key, { status: r.status, at: r.done ?? r.claimed, error: r.error }]));
}

const isUnknown = (status: string | undefined) => status === "in_flight" || status === "ambiguous";

async function sendOne(blast: Blast, r: { id: string; email: string | null; buyerProfileId: number }): Promise<Outcome> {
  let why = "The email service returned no send result";
  try {
    const result = await sendEmail({
      to: r.email!,
      subject: blast.subject,
      html: customerCopyToHtml(blast.bodySnapshot ?? ""),
      organizationId: blast.organizationId,
      // Deal mail to the customer's buyer list: their own identity or not at all.
      purpose: "counterparty",
      idempotencyKey: keyOf(r.id),
    });
    // Only the transport's own `success: true` is a send.
    if (result?.success === true) return { status: "sent", at: clock.now() };
    why = result?.error ?? why;
  } catch (err) {
    why = err instanceof Error ? err.message : why;
  }
  const claim = (await claimsOf(blast.organizationId, [r.id])).get(keyOf(r.id));
  // The record also holds what another sender of this same email got for an answer.
  if (claim?.status === "succeeded") return { status: "sent", at: claim.at };
  return isUnknown(claim?.status) ? { status: "unconfirmed", why: UNKNOWN } : { status: "failed", why: claim?.error ?? why };
}

/** The counts and status a blast shows, from its recipients. */
async function settle(blast: Blast): Promise<Blast> {
  const rows = await db
    .select({ status: buyerBlastRecipients.status, n: count() })
    .from(buyerBlastRecipients)
    .where(and(eq(buyerBlastRecipients.organizationId, blast.organizationId), eq(buyerBlastRecipients.blastId, blast.id)))
    .groupBy(buyerBlastRecipients.status);
  const of = (...statuses: string[]) => rows.filter((r) => statuses.includes(r.status)).reduce((sum, r) => sum + Number(r.n), 0);
  const sentCount = of(...WENT_OUT);
  const failedCount = of("failed", "bounced");
  const done = of("queued") === 0;
  // A blast where nothing went out is "failed", never "sent" (W-DEF-1).
  const status = !done ? "queued" : sentCount === 0 && of("unconfirmed") === 0 ? "failed" : "sent";
  const [saved] = await db
    .update(buyerBlasts)
    .set({ status, sentCount, failedCount, completedAt: done ? blast.completedAt ?? clock.now() : null })
    .where(and(eq(buyerBlasts.organizationId, blast.organizationId), eq(buyerBlasts.id, blast.id)))
    .returning();
  return saved ?? { ...blast, status, sentCount, failedCount };
}

/** A blast that reached a buyer IS a contact: Buyer List Health reads it. Mail has left, so a failure here is only logged. */
async function stampLastContact(orgId: number, buyerIds: number[]): Promise<void> {
  if (buyerIds.length === 0) return;
  try {
    await db
      .update(buyerProfiles)
      .set({
        engagement: sql`CASE WHEN jsonb_typeof(${buyerProfiles.engagement}) = 'object' THEN ${buyerProfiles.engagement} ELSE '{}'::jsonb END || jsonb_build_object('lastContactDate', ${clock.now().toISOString()}::text)`,
      })
      .where(and(eq(buyerProfiles.organizationId, orgId), inArray(buyerProfiles.id, buyerIds)));
  } catch (err) {
    logger.error("buyerBlast.lastContact stamp failed", err instanceof Error ? err : undefined);
  }
}

/** Email every buyer of this blast who hasn't been. Safe to run twice, and beside another run. */
export async function sendBlast(organizationId: number, blastId: string): Promise<Blast | null> {
  const [found] = await db.select().from(buyerBlasts)
    .where(and(eq(buyerBlasts.organizationId, organizationId), eq(buyerBlasts.id, blastId)));
  if (!found) return null;
  let blast = found;
  for (;;) {
    const next = await db
      .select({ id: buyerBlastRecipients.id, email: buyerBlastRecipients.email, buyerProfileId: buyerBlastRecipients.buyerProfileId })
      .from(buyerBlastRecipients)
      .where(and(
        eq(buyerBlastRecipients.organizationId, organizationId),
        eq(buyerBlastRecipients.blastId, blastId),
        eq(buyerBlastRecipients.status, "queued"),
      ))
      .orderBy(sql`${buyerBlastRecipients.matchScore} DESC NULLS LAST`, buyerBlastRecipients.id)
      .limit(AT_ONCE);
    if (next.length === 0) return settle(blast);

    const claims = await claimsOf(organizationId, next.map((r) => r.id));
    // Asked again here, not only when the blast was made: it may be hours later.
    const stillWanted = new Set((await db
      .select({ id: buyerProfiles.id })
      .from(buyerProfiles)
      .innerJoin(leads, and(eq(leads.id, buyerProfiles.leadId), eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
      .where(and(
        eq(buyerProfiles.organizationId, organizationId),
        inArray(buyerProfiles.id, next.map((r) => r.buyerProfileId)),
        eq(buyerProfiles.isActive, true),
        leadNotOptedOutSql(),
      ))).map((b) => b.id));

    const reached: number[] = [];
    await Promise.all(next.map(async (r) => {
      const claim = claims.get(keyOf(r.id));
      const outcome: Outcome =
        claim?.status === "succeeded" ? { status: "sent", at: claim.at }
        : isUnknown(claim?.status) ? { status: "unconfirmed", why: UNKNOWN }
        : !stillWanted.has(r.buyerProfileId) ? { status: "failed", why: "They asked you to stop, or left your buyer list, before this was sent." }
        : await sendOne(blast, r);
      await record(organizationId, r.id, outcome);
      if (outcome.status === "sent") reached.push(r.buyerProfileId);
    }));
    await stampLastContact(organizationId, reached);
    blast = await settle(blast);
  }
}

/** Mark what is left of a blast that will not be finished. */
async function closeBlast(blast: Blast, why: string): Promise<void> {
  const left = await db
    .select({ id: buyerBlastRecipients.id })
    .from(buyerBlastRecipients)
    .where(and(
      eq(buyerBlastRecipients.organizationId, blast.organizationId),
      eq(buyerBlastRecipients.blastId, blast.id),
      eq(buyerBlastRecipients.status, "queued"),
    ));
  const claims = left.length === 0 ? new Map() : await claimsOf(blast.organizationId, left.map((r) => r.id));
  for (const r of left) {
    const claim = claims.get(keyOf(r.id));
    await record(blast.organizationId, r.id,
      claim?.status === "succeeded" ? { status: "sent", at: claim.at }
      : isUnknown(claim?.status) ? { status: "unconfirmed", why: UNKNOWN }
      : { status: "failed", why });
  }
  await settle(blast);
}

/** Finish the blasts whose server went away. Accounts that are paused or far past due wait. */
export async function finishCutOffBlasts(): Promise<{ finished: number; closed: number }> {
  const now = clock.nowMs();
  const quietSince = new Date(now - CUT_OFF_AFTER_MS);
  const due = await unscopedForPlatformOps("finishes every account's interrupted buyer blasts; each one is then sent inside its own account")
    .select({ blast: buyerBlasts })
    .from(buyerBlasts)
    .innerJoin(organizations, eq(organizations.id, buyerBlasts.organizationId))
    .where(and(
      eq(buyerBlasts.status, "queued"),
      lt(buyerBlasts.createdAt, quietSince),
      not(exists(db.select({ one: sql`1` }).from(buyerBlastRecipients).where(and(
        eq(buyerBlastRecipients.blastId, buyerBlasts.id),
        gt(buyerBlastRecipients.sentAt, quietSince),
      )))),
      scheduledWorkMayRunFilter(),
    ))
    .orderBy(buyerBlasts.createdAt)
    .limit(20);

  let finished = 0;
  let closed = 0;
  for (const { blast } of due) {
    try {
      const [property] = await db
        .select({ status: properties.status, state: properties.state })
        .from(properties)
        .where(and(eq(properties.organizationId, blast.organizationId), eq(properties.id, blast.propertyId), liveProperty()));
      const stop = blast.createdAt.getTime() < now - GIVE_UP_AFTER_MS
        ? "The send was interrupted and a day went by, so this email wasn't sent."
        : !property ? "The property was deleted before this was sent."
        : offerabilityRefusal(property.status)
          ?? (await taxHoldRefusal(blast.organizationId, blast.propertyId, "A buyer blast"))?.message
          ?? (await unattendedOfferRefusal(property, await blastWarningAcknowledged(blast)));
      if (stop) {
        await closeBlast(blast, stop);
        closed++;
      } else {
        await sendBlast(blast.organizationId, blast.id);
        finished++;
      }
    } catch (err) {
      logger.error("buyerBlast.finish failed", err instanceof Error ? err : undefined, { organizationId: blast.organizationId, metadata: { blastId: blast.id } });
    }
  }
  return { finished, closed };
}
