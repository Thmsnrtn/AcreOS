/**
 * The structural approval kernel (2026-06-10, Tier 1A elevation blueprint).
 *
 * Generalizes the T0-6 draft-bound approve-and-send (paxDraftService) from
 * "the one email draft" to EVERY approval-required tool. The contract:
 *
 *   1. executeTool (server/ai/tools.ts) consults APPROVAL_REQUIRED_TOOLS
 *      INSIDE itself. An invocation without the server-side
 *      `trustedApproval` option does not execute — it freezes the call here
 *      as a pending_actions row (tool + frozen args + sha256 content hash of
 *      the canonicalized args + expiry) and returns a pending artifact.
 *   2. The approve endpoint executes THAT row: org-checked, expiry-checked,
 *      content-hash re-verified against the frozen args, idempotent via the
 *      guarded pending→approved UPDATE (exactly one approval wins; the
 *      second tap returns the first result).
 *   3. Every kernel-executed send is recorded in the append-only pax_sends
 *      audit. There is no UPDATE path to pax_sends anywhere.
 *
 * Witnessed-send becomes unbypassable BY CONSTRUCTION: there is no code path
 * from a model tool call to a live send that does not pass through a human
 * tap on a frozen, hash-verified row. The model cannot set trustedApproval
 * (it is an ExecuteToolOptions field, never a tool arg), and `_approved`
 * arriving in args is stripped upstream as defense-in-depth.
 */

import { actionContentHash } from "../utils/actionContentHash";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import { pendingActions, paxSends, scheduledTasks, type PendingAction } from "@shared/schema";
import { logger } from "../utils/logger";
import { wsServer } from "../websocket";
import { dispatchForTool, type PaxAskOrigin, type PaxAskSourceRef } from "@shared/pax-controls";
import { clock } from "../utils/clock";
import type { LeadViewer } from "./noticeLeadScope";

/**
 * Tools that require an explicit human approval before execution
 * (communication + payment tools). Enforced inside executeTool itself — not
 * at call sites — so every caller (chat, streaming chat, vaService, app
 * intents, future surfaces) inherits the gate automatically.
 *
 * (Re-exported from server/ai/tools.ts for existing importers.)
 */
export const APPROVAL_REQUIRED_TOOLS: ReadonlySet<string> = new Set([
  "send_email",
  "send_sms",
  "send_gmail",
  "send_slack_message",
  "create_stripe_payment_link",
  // 2026-10-20: every connector executor that POSTs outward is a send.
  // trigger_zapier / trigger_make POST a model-composed payload (lead PII
  // included) to the customer's webhook, which can fan out to any of 6,000
  // apps; create_calendar_event POSTs an event that emails its attendees.
  // All three ran on Pax's word alone, classed as mere record changes.
  // connectorOutboundWritesRequireApproval.test.ts derives this from the
  // executor source, so a new POSTing executor cannot skip the tap.
  "trigger_zapier",
  "trigger_make",
  "create_calendar_event",
  // 2026-11-24: a rehab's exit decision and realized facts are write-once,
  // consequential records (fix-and-flip Pax family). They are not sends —
  // the tool sends nothing — but they must never be recorded on Pax's word
  // alone, so the tap gates them exactly like a send.
  "record_exit_facts",
  // 2026-12-04: who services an acquired note is the operator's own
  // declaration, and it decides whether periodic statements are prepared
  // for that note. Not a send — nothing leaves AcreOS — but it is never
  // recorded on Pax's word alone, so the tap gates it exactly like one.
  "set_note_servicing_arrangement",
  // 2026-12-22: a change to a saved subdivision plan's status, name or notes
  // (subdivider/developer Pax family). Not a send — nothing leaves AcreOS —
  // but a move to county_submitted or recorded starts the account's own
  // automations, so it is never recorded on Pax's word alone: the tap gates
  // it exactly like one.
  "record_subdivision_plan_change",
  // 2026-12-11: a change to a recorded creative-finance decision is a new
  // decision recorded through the terms-desk kit — the account's own call,
  // superseding its own earlier call as the latest on file. Not a send —
  // nothing leaves AcreOS — but it is never recorded on Pax's word alone,
  // so the tap gates it exactly like one.
  "record_creative_finance_decision_change",
]);

/** Pending approvals expire after 24 hours — stale drafts must be re-witnessed. */
export const PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

// ── Canonicalization + content hash ──────────────────────────────────────────

export { canonicalizeToolArgs, actionContentHash } from "../utils/actionContentHash";

// ── Channel / recipient derivation for the pax_sends audit ──────────────────

const TOOL_CHANNELS: Record<string, string> = {
  send_email: "email",
  send_gmail: "email",
  send_sms: "sms",
  send_slack_message: "slack",
  create_stripe_payment_link: "stripe",
  trigger_zapier: "zapier",
  trigger_make: "make",
  create_calendar_event: "calendar",
};

export function toolChannel(toolName: string): string {
  return TOOL_CHANNELS[toolName] ?? "other";
}

/** Best-effort recipient reference for the audit row (no new PII classes). */
export function toolRecipientRef(toolName: string, args: Record<string, unknown>): string | null {
  const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
  return (
    str(args.email) ??
    str(args.phone_number) ??
    str(args.to) ??
    str(args.channel) ??
    (typeof args.lead_id === "number" ? `lead:${args.lead_id}` : null)
  );
}

// ── Propose (the executeTool gate) ───────────────────────────────────────────

/**
 * Freeze an approval-required tool call as a pending_actions row. Reuses an
 * identical live pending row (same org + tool + content hash) instead of
 * minting a new approval target every time the model re-proposes the same
 * action in one conversation.
 */
export async function proposePendingAction(params: {
  organizationId: number;
  toolName: string;
  args: Record<string, unknown>;
  createdByUserId?: string | null;
  /** Which lane proposed it (PAX_ASK_ORIGINS). Rendered on the ask card in words. */
  origin?: PaxAskOrigin | null;
  /** The record the ask is about — frozen with the row (migration 0250). */
  sourceRef?: PaxAskSourceRef | null;
  /** Pax's own explanation, verbatim; never a number. */
  reason?: string | null;
}): Promise<PendingAction> {
  const contentHash = actionContentHash(params.toolName, params.args);
  const now = clock.nowMs();

  const existing = await db
    .select()
    .from(pendingActions)
    .where(
      and(
        eq(pendingActions.organizationId, params.organizationId),
        eq(pendingActions.toolName, params.toolName),
        eq(pendingActions.contentHash, contentHash),
        eq(pendingActions.status, "pending"),
      ),
    );

  const live = existing.find((row) => row.expiresAt && row.expiresAt.getTime() > now);
  if (live) return live;

  const inserted = await db
    .insert(pendingActions)
    .values({
      organizationId: params.organizationId,
      toolName: params.toolName,
      args: params.args,
      contentHash,
      status: "pending",
      expiresAt: new Date(now + PENDING_ACTION_TTL_MS),
      createdByUserId: params.createdByUserId ?? null,
      origin: params.origin ?? null,
      sourceRef: params.sourceRef ?? null,
      reason: typeof params.reason === "string" && params.reason.length > 0 ? params.reason : null,
    })
    .returning();

  logger.info("[approvalKernel] Pending action proposed", {
    metadata: {
      pendingActionId: inserted[0].id,
      organizationId: params.organizationId,
      toolName: params.toolName,
    },
  });

  // Review-queue plumbing (2026-09-02): nudge the org's pending-approval
  // badges to refetch live instead of waiting on their poll (same shape as
  // the inbox.unread publish in inboundEmailService). Org-scoped — the queue
  // is per-org. Fires only for a genuinely NEW row: a reused live duplicate
  // (above) changes nothing a badge counts. Best-effort: the row is already
  // persisted, so a WS failure must never fail the proposal.
  try {
    wsServer.broadcastToOrg(params.organizationId, "pending_action.created", { id: inserted[0].id });
  } catch (err) {
    logger.warn(
      "[approvalKernel] failed to publish pending_action.created over WebSocket (poll fallback remains)",
      err instanceof Error ? err : undefined,
    );
  }
  // "Waiting for your tap (N)" — the door badge and the pinned strip read the
  // COUNT (spec §4.5); the id-only event above is kept for its existing pin.
  await publishNeedsYou(params.organizationId);

  // The socket only reaches a tab that is OPEN. The notification lane is how
  // a customer who is not looking at the app finds out an ask is waiting —
  // their own tray row and, by their own preference, an email. This call was
  // the missing half of wave 1: notificationDispatcher.dispatchPaxAskEvent
  // named "the kernel on a genuinely NEW pending_actions row" as its caller
  // in its own header, and nothing called it, so the whole lane was built and
  // never fired (2026-09-04 central verification). Best-effort by the same
  // contract as the broadcast above: the ask is a fact already.
  try {
    const { dispatchPaxAskEvent } = await import("./notificationDispatcher");
    await dispatchPaxAskEvent({
      type: "pax:needs_you",
      orgId: params.organizationId,
      pendingActionId: inserted[0].id,
      count: await countPendingActions(params.organizationId),
    });
  } catch (err) {
    logger.warn(
      "[approvalKernel] pax:needs_you notification failed (the ask is queued regardless)",
      err instanceof Error ? err : undefined,
    );
  }

  return inserted[0];
}

// ── "Waiting for your tap" live count ────────────────────────────────────────

/** The one event name the badge, the strip and the queue invalidate on. */
const PAX_NEEDS_YOU_EVENT = "pax.needs_you";

/**
 * Publish the org's live ask count on its WebSocket channel. Called from
 * every transition that can change the count — propose, approve (executed
 * and lazy-expire), reject, revise, and the expiry sweep. Best-effort by
 * contract: the row transition is already persisted, and a badge that is
 * late is a poll away; a badge that FAILS the kernel would be a second
 * effect nobody asked for. Never throws.
 */
async function publishNeedsYou(organizationId: number): Promise<void> {
  try {
    const count = await countPendingActions(organizationId);
    // The count is the organization's. A member limited to their own leads has a
    // smaller list, so theirs carries no number and the client reads its own.
    const { usersToSkip } = await import("./noticeLeadScope");
    const limited = await usersToSkip(organizationId, null).catch(() => null);
    if (limited?.size === 0) return wsServer.broadcastToOrg(organizationId, PAX_NEEDS_YOU_EVENT, { count });
    if (limited) wsServer.broadcastToOrg(organizationId, PAX_NEEDS_YOU_EVENT, { count }, (userId) => !limited.has(userId));
    wsServer.broadcastToOrg(organizationId, PAX_NEEDS_YOU_EVENT, {}, limited ? (userId) => limited.has(userId) : undefined);
  } catch (err) {
    logger.warn(
      `[approvalKernel] failed to publish ${PAX_NEEDS_YOU_EVENT} over WebSocket (poll fallback remains)`,
      { orgId: organizationId, metadata: { error: err instanceof Error ? err.message : String(err) } },
    );
  }
}

// ── Review queue: list / count / expiry sweep ───────────────────────────────
//
// Customer-side plumbing for "what is waiting on a human tap right now"
// (autonomy clarity program, 2026-09-02). Expiry is written lazily (approve
// on a stale row, plus the daily sweep below), so `status = 'pending'` alone
// OVER-counts: a row past its TTL is not reviewable. Every reader therefore
// applies the live predicate itself — status AND expires_at > now() — the
// same discipline as the founder's listPendingHands. Both pending_actions
// indexes lead with organization_id, so each read is one index range.

/** The predicate every review-queue reader must apply (org + pending + unexpired). */
function livePendingPredicate(organizationId: number) {
  return and(
    eq(pendingActions.organizationId, organizationId),
    eq(pendingActions.status, "pending"),
    sql`${pendingActions.expiresAt} > now()`,
  );
}

const PENDING_LIST_DEFAULT_LIMIT = 50;
const PENDING_LIST_MAX_LIMIT = 200;

/** Live (pending, unexpired) actions for one org, newest first. */
export async function listPendingActions(
  organizationId: number,
  { limit = PENDING_LIST_DEFAULT_LIMIT }: { limit?: number } = {},
): Promise<PendingAction[]> {
  const cap = Number.isFinite(limit)
    ? Math.min(Math.max(1, Math.floor(limit)), PENDING_LIST_MAX_LIMIT)
    : PENDING_LIST_DEFAULT_LIMIT;
  return db
    .select()
    .from(pendingActions)
    .where(livePendingPredicate(organizationId))
    .orderBy(desc(pendingActions.createdAt))
    .limit(cap);
}

/** The live asks a member limited to their own leads may see. The rows, because the rule reads what each one names. */
async function liveAsksFor(organizationId: number, viewer: LeadViewer): Promise<PendingAction[]> {
  const { asksVisibleTo } = await import("./noticeLeadScope");
  return asksVisibleTo(organizationId, viewer, await db.select().from(pendingActions).where(livePendingPredicate(organizationId)));
}

/** Badge count: how many live actions await a tap in this org, or of those, how many `viewer` may see. Same predicate as the list. */
export async function countPendingActions(organizationId: number, viewer?: LeadViewer): Promise<number> {
  if (viewer?.scope) return (await liveAsksFor(organizationId, viewer)).length;
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(pendingActions)
    .where(livePendingPredicate(organizationId));
  return Number(row?.count ?? 0);
}

/**
 * Live actions awaiting a tap, counted per tool name — what the morning
 * brief's "what Pax prepared" section reads (server/services/
 * morningBriefSections.ts). Read-only, and the SAME predicate as the list and
 * the badge, so the brief can never name an ask the queue does not show.
 */
export async function countPendingActionsByTool(organizationId: number, viewer?: LeadViewer): Promise<Record<string, number>> {
  if (viewer?.scope) {
    const mine: Record<string, number> = {};
    for (const ask of await liveAsksFor(organizationId, viewer)) mine[ask.toolName] = (mine[ask.toolName] ?? 0) + 1;
    return mine;
  }
  const rows = await db
    .select({ toolName: pendingActions.toolName, count: sql<number>`count(*)::int` })
    .from(pendingActions)
    .where(livePendingPredicate(organizationId))
    .groupBy(pendingActions.toolName);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.toolName] = Number(r.count ?? 0);
  return out;
}

/**
 * Flip every pending row past its TTL to 'expired'. Deliberately cross-org
 * (a platform bookkeeping sweep, like the referral-maturity sweep — it
 * writes no org's data INTO another's; it only stamps a status the readers
 * already treat as expired). Guarded UPDATE on `status = 'pending'` so a
 * re-run finds nothing to flip — idempotent by construction. Returns the
 * number of rows flipped on THIS run.
 */
export async function sweepExpiredPendingActions(): Promise<number> {
  const flipped = await unscopedForPlatformOps(
    "pending-action expiry sweep: cross-org status stamp (pending -> expired past TTL); writes no org's data into another's",
  )
    .update(pendingActions)
    .set({ status: "expired" })
    .where(and(eq(pendingActions.status, "pending"), sql`${pendingActions.expiresAt} <= now()`))
    .returning({ id: pendingActions.id, organizationId: pendingActions.organizationId });
  // One count per org TOUCHED — never a cross-org broadcast, and nothing for
  // orgs the sweep did not change.
  const orgs = new Set<number>();
  for (const row of flipped) if (typeof row.organizationId === "number") orgs.add(row.organizationId);
  for (const orgId of orgs) await publishNeedsYou(orgId);
  return flipped.length;
}

/**
 * How long a claim may sit unfinished before the sweep calls it unknown.
 *
 * Generous on purpose: a slow send is not a dead process, and re-labelling a
 * live execution would be its own lie. Five minutes is longer than any
 * executor here takes and shorter than the gap between deploys.
 */
const STALE_CLAIM_MINUTES = 5;

/**
 * Find the claims nothing finished, and give them a name.
 *
 * `approvePendingAction` claims a row pending→approved and only THEN executes.
 * If the process dies in that window — a machine replaced mid-deploy, an OOM,
 * the uncaughtException handler calling process.exit — the row stays
 * `approved` forever. `livePendingPredicate` filters on `pending`, so the
 * queue and the badge skip it; the expiry sweep above only flips `pending`.
 * Nothing in this repository read or repaired an `approved` row. Observable
 * behaviour: the customer tapped Approve, the card disappeared, the message
 * was never sent, the badge was "correct", and no record of the failure
 * existed anywhere (2026-09-04 review, CONFIRMED).
 *
 * ── WHY NOT RELEASE IT BACK TO `pending` ────────────────────────────────────
 * Because the claim is the LAST thing we know. The executor may have died
 * before the send, during it, or after the provider accepted and before the
 * status write — and this kernel's sends carry no provider idempotency key, so
 * re-offering the ask means a second tap may send a second message to a real
 * counterparty. Between silently losing a send and silently duplicating one to
 * someone outside the company, the honest third answer is to say we do not
 * know: the row moves to `execution_unknown`, which is NOT in the live
 * predicate (so nothing re-offers it) and IS a loud error log per row.
 *
 * Re-arming these is a deliberate next step and needs the idempotency key
 * first — `contentHash` is already the natural one. Doing it before then would
 * trade a defect nobody can see for one a counterparty can.
 */
export async function sweepStaleApprovalClaims(): Promise<number> {
  const stranded = await unscopedForPlatformOps(
    "approval-claim sweep: cross-org status stamp (approved-but-unfinished -> execution_unknown); writes no org's data into another's",
  )
    .update(pendingActions)
    .set({ status: "execution_unknown" })
    .where(
      and(
        eq(pendingActions.status, "approved"),
        isNull(pendingActions.executedAt),
        sql`${pendingActions.claimedAt} IS NOT NULL`,
        // `make_interval` with a bound parameter rather than an interpolated
        // interval literal: no sql.raw, and the window stays a real constant
        // rather than a string spliced into SQL.
        sql`${pendingActions.claimedAt} < now() - make_interval(mins => ${STALE_CLAIM_MINUTES})`,
      ),
    )
    .returning({
      id: pendingActions.id,
      organizationId: pendingActions.organizationId,
      toolName: pendingActions.toolName,
    });

  for (const row of stranded) {
    logger.error(
      "[approvalKernel] A claimed approval was never finished — marked execution_unknown",
      undefined,
      {
        metadata: {
          pendingActionId: row.id,
          orgId: row.organizationId,
          toolName: row.toolName,
          note:
            "The process died between claiming this approval and completing it. Whether the " +
            "action reached its provider is unknown; it is NOT re-offered, because these sends " +
            "carry no idempotency key and a second tap could send twice.",
        },
      },
    );
  }
  return stranded.length;
}

/**
 * The artifact executeTool returns INSTEAD of executing. Shaped so the chat
 * UI can render an Approve/Reject card and so the model can tell the user a
 * human tap is required.
 */
export function pendingActionArtifact(row: PendingAction): Record<string, unknown> {
  return {
    pendingApproval: true,
    requiresApproval: true,
    pendingActionId: row.id,
    toolName: row.toolName,
    channel: toolChannel(row.toolName),
    args: row.args,
    contentHash: row.contentHash,
    expiresAt: row.expiresAt,
    note: "Action prepared and held for approval. Nothing executes until the user taps Approve — tell the user to review and approve it in the chat.",
  };
}

// ── Approve / reject ─────────────────────────────────────────────────────────

export type ToolExecutionResult = { success: boolean; data?: unknown; error?: string };

export type ApprovalOutcome =
  | { outcome: "not_found" }
  | { outcome: "expired" }
  | { outcome: "rejected" }
  | { outcome: "hash_mismatch" }
  | { outcome: "in_flight" }
  | { outcome: "already_executed"; action: PendingAction; result: Record<string, unknown> | null }
  | { outcome: "executed"; action: PendingAction; result: Record<string, unknown> }
  | { outcome: "execution_failed"; error: string }
  // The standing assignment that proposed this ask has been deleted. The ask
  // is withdrawn (terminal), never executed (RW-P3 slice 1, desk GO 7900710610).
  | { outcome: "withdrawn" };

/**
 * Approve and execute exactly one pending action.
 *
 * `execute` is injected by the route (it calls executeTool with
 * { trustedApproval: true }) so this module never imports the tool layer —
 * no import cycle, and the kernel's state machine is unit-testable against
 * the DB mock alone.
 *
 * Idempotency: the guarded pending→approved UPDATE means exactly one
 * approval claims the row. A second approve of an executed row returns the
 * stored result without re-executing.
 */
export async function approvePendingAction(params: {
  organizationId: number;
  pendingActionId: number;
  approvedByUserId?: string | null;
  execute: (toolName: string, args: Record<string, unknown>) => Promise<ToolExecutionResult>;
}): Promise<ApprovalOutcome> {
  const { organizationId, pendingActionId } = params;

  const rows = await db
    .select()
    .from(pendingActions)
    .where(and(eq(pendingActions.id, pendingActionId), eq(pendingActions.organizationId, organizationId)));
  const action = rows[0];
  if (!action) return { outcome: "not_found" };

  if (action.status === "rejected") return { outcome: "rejected" };
  if (action.status === "executed") {
    return { outcome: "already_executed", action, result: action.resultSummary ?? null };
  }
  if (action.status === "expired" || !action.expiresAt || action.expiresAt.getTime() <= clock.nowMs()) {
    if (action.status === "pending") {
      await db
        .update(pendingActions)
        .set({ status: "expired" })
        .where(
          and(
            eq(pendingActions.id, pendingActionId),
            eq(pendingActions.organizationId, organizationId),
            eq(pendingActions.status, "pending"),
          ),
        );
      await publishNeedsYou(organizationId);
    }
    return { outcome: "expired" };
  }

  // Re-verify the content hash against the frozen args. If the stored row
  // no longer hashes to its recorded contentHash, something tampered with
  // the frozen args after the human saw them — refuse.
  const recomputed = actionContentHash(action.toolName, action.args as Record<string, unknown>);
  if (recomputed !== action.contentHash) {
    logger.warn("[approvalKernel] Content hash mismatch on approval — refusing", {
      metadata: { pendingActionId, organizationId, toolName: action.toolName },
    });
    return { outcome: "hash_mismatch" };
  }

  // Atomic claim: exactly one approval transitions pending→approved.
  const claimed = await db
    .update(pendingActions)
    // `claimedAt` is what makes a stranded claim findable. Without it an
    // `approved` row that nothing finished is indistinguishable from one
    // claimed a millisecond ago, so no sweep could safely touch it.
    .set({
      status: "approved",
      approvedByUserId: params.approvedByUserId ?? null,
      claimedAt: clock.now(),
    })
    .where(
      and(
        eq(pendingActions.id, pendingActionId),
        eq(pendingActions.organizationId, organizationId),
        eq(pendingActions.status, "pending"),
      ),
    )
    .returning();

  if (claimed.length > 0) {
    // An ask a standing assignment proposed is that assignment's work. If the
    // assignment was deleted, the ask is withdrawn, not executed. Checked
    // AFTER the claim so a delete that lands while this tap is in flight is
    // either caught here or finds the row no longer pending; the delete side
    // withdraws every still-pending ask of the assignment
    // (withdrawAsksForDeletedAssignment).
    const assignmentId = askAssignmentId(action.sourceRef);
    if (assignmentId !== null && !(await assignmentExists(organizationId, assignmentId))) {
      await db
        .update(pendingActions)
        .set({
          status: "rejected",
          approvedByUserId: null,
          claimedAt: null,
          resultSummary: withdrawnSummary(assignmentId),
        })
        .where(
          and(
            eq(pendingActions.id, pendingActionId),
            eq(pendingActions.organizationId, organizationId),
            eq(pendingActions.status, "approved"),
          ),
        );
      await receiptWithdrawn(organizationId, [action], params.approvedByUserId ?? null);
      await publishNeedsYou(organizationId);
      return { outcome: "withdrawn" };
    }
  }

  if (claimed.length === 0) {
    // Lost the race. Re-read to see how it resolved.
    const reread = await db
      .select()
      .from(pendingActions)
      .where(and(eq(pendingActions.id, pendingActionId), eq(pendingActions.organizationId, organizationId)));
    const current = reread[0];
    if (current?.status === "executed") {
      return { outcome: "already_executed", action: current, result: current.resultSummary ?? null };
    }
    if (current?.status === "rejected") return { outcome: "rejected" };
    return { outcome: "in_flight" };
  }

  /**
   * Release a claim nothing came of, so the ask returns to the queue instead
   * of vanishing. `livePendingPredicate` counts only `pending`, and the
   * expiry sweep only flips `pending → expired`, so a row left in `approved`
   * is invisible to the queue, to the badge, to the sweep and to the
   * customer — permanently, with nothing sent.
   */
  const releaseClaim = async (): Promise<void> => {
    await db
      .update(pendingActions)
      .set({ status: "pending", approvedByUserId: null, claimedAt: null })
      .where(
        and(
          eq(pendingActions.id, pendingActionId),
          eq(pendingActions.organizationId, organizationId),
          eq(pendingActions.status, "approved"),
        ),
      );
    await publishNeedsYou(organizationId);
  };

  // Execute EXACTLY the frozen row.
  //
  // The claim above already moved the row to `approved`, so EVERY path out of
  // here must either finish it or release it. A returned failure was handled;
  // a THROWN one was not, and stranded the row forever (2026-09-04 review).
  // An executor that throws is the same class of event as one that returns
  // success:false — the codebase already answers that with "release it and
  // let the human retry", so a throw gets the same answer rather than a
  // worse one.
  let result: ToolExecutionResult;
  try {
    result = await params.execute(action.toolName, action.args as Record<string, unknown>);
  } catch (err) {
    await releaseClaim();
    logger.error(
      "[approvalKernel] Executor threw after the claim — released the ask back to the queue",
      err instanceof Error ? err : undefined,
    );
    return {
      outcome: "execution_failed",
      error: err instanceof Error ? err.message : "Tool execution failed",
    };
  }

  if (!result.success) {
    // Nothing actually sent — release the claim so the human can retry.
    await releaseClaim();
    return { outcome: "execution_failed", error: result.error ?? "Tool execution failed" };
  }

  const resultSummary: Record<string, unknown> = { success: true, data: result.data ?? null };
  const executedRows = await db
    .update(pendingActions)
    .set({ status: "executed", executedAt: clock.now(), resultSummary })
    .where(
      and(
        eq(pendingActions.id, pendingActionId),
        eq(pendingActions.organizationId, organizationId),
        eq(pendingActions.status, "approved"),
      ),
    )
    .returning();

  // Append-only audit of the executed send. INSERT only — by contract there
  // is no UPDATE path to pax_sends anywhere in the codebase.
  await db.insert(paxSends).values({
    organizationId,
    pendingActionId: action.id,
    toolName: action.toolName,
    channel: toolChannel(action.toolName),
    recipientRef: toolRecipientRef(action.toolName, action.args as Record<string, unknown>),
    contentHash: action.contentHash,
  });

  // Foundry move #3: persist a tamper-evident, principal-attributed proof-receipt
  // for this customer-Pax witnessed send too (same artifact the autopilot hands
  // emit), scoped to the org and attributed to the approving human. Non-fatal:
  // recordReceipt swallows its own errors — the send already happened.
  try {
    const { recordReceipt } = await import("./autopilot/proofReceiptStore");
    const { orgScope } = await import("./autopilot/tenantScope");
    await recordReceipt({
      actionKind: action.toolName,
      scope: orgScope(organizationId),
      payloadHash: action.contentHash,
      accountableHumanId: action.approvedByUserId ?? params.approvedByUserId ?? "unknown",
    });
  } catch { /* non-fatal — proof-receipt persistence must never block a send */ }

  // Tier 2C — server-side funnel truth. first_value_reached used to be a
  // client-side PostHog event fired when onboarding was marked complete —
  // i.e. "clicked through the wizard," not "got value." The witnessed send
  // (this append-only pax_sends row) is the real first-value moment: a human
  // approved and the platform executed an outbound action on their behalf.
  // recordActivationEvent is first-occurrence-idempotent on (org, eventName),
  // so only the org's FIRST witnessed send ever records it. Fire-and-forget.
  try {
    const { recordActivationEventAsync } = await import("./activation");
    recordActivationEventAsync({
      orgId: organizationId,
      userId: action.approvedByUserId ?? action.createdByUserId ?? null,
      eventName: "first_value_reached",
      eventValue: {
        source: "pax_witnessed_send",
        toolName: action.toolName,
        pendingActionId: action.id,
      },
    });
  } catch { /* non-fatal — funnel telemetry must never block a send */ }

  logger.info("[approvalKernel] Pending action executed after human approval", {
    metadata: { pendingActionId, organizationId, toolName: action.toolName },
  });

  await publishNeedsYou(organizationId);

  return { outcome: "executed", action: executedRows[0] ?? action, result: resultSummary };
}

// ── Withdraw (RW-P3 slice 1: revocation kills queued work) ─────────────────
//
// A standing assignment (a scheduled Pax prompt) parks its consequential
// steps as asks. Deleting the assignment used to leave those asks approvable
// for up to 24h: `sourceRef.scheduledTaskId` was written and read nowhere, so
// a tap after the delete still executed work the customer had revoked.
// Deleting an assignment now withdraws its pending asks; pausing one stops
// future runs only and leaves its parked asks for the operator (desk ruling,
// 7900710610).

/** The copy a withdrawn ask carries, and the answer to a tap on one. */
export const ASSIGNMENT_DELETED_MESSAGE =
  "This ask came from a standing assignment that has since been deleted, so it was withdrawn and will not run.";

/** The scheduled-task id an ask's frozen source names, or null. */
function askAssignmentId(sourceRef: PaxAskSourceRef | null | undefined): number | null {
  const id = sourceRef?.scheduledTaskId;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

async function assignmentExists(organizationId: number, scheduledTaskId: number): Promise<boolean> {
  const rows = await db
    .select({ id: scheduledTasks.id })
    .from(scheduledTasks)
    .where(and(eq(scheduledTasks.id, scheduledTaskId), eq(scheduledTasks.organizationId, organizationId)))
    .limit(1);
  return rows.length > 0;
}

function withdrawnSummary(scheduledTaskId: number): Record<string, unknown> {
  return { withdrawn: true, reason: ASSIGNMENT_DELETED_MESSAGE, scheduledTaskId };
}

/**
 * One attributed receipt per withdrawn ask ("What Pax did"). Never throws:
 * the withdrawal is already persisted, and a receipt that fails is logged by
 * recordPaxEffect itself.
 */
async function receiptWithdrawn(
  organizationId: number,
  rows: Array<Pick<PendingAction, "id" | "toolName" | "origin">>,
  userId: string | null,
): Promise<number> {
  if (rows.length === 0) return 0;
  try {
    const [{ recordPaxEffect }, { getPaxControls }, { groupForTool }] = await Promise.all([
      import("./paxReceipts"),
      import("./paxControls"),
      import("@shared/pax-controls"),
    ]);
    const controls = await getPaxControls(organizationId);
    let written = 0;
    for (const row of rows) {
      const result = await recordPaxEffect({
        orgId: organizationId,
        actor: "pax",
        origin: row.origin ?? "engine",
        group: groupForTool(row.toolName) ?? undefined,
        stance: controls.checkFailed ? null : controls.stance,
        tool: row.toolName,
        action: "ask_withdrawn",
        entityType: "pending_action",
        entityId: row.id,
        description: `${row.toolName.replace(/[_-]+/g, " ")} — withdrawn: its standing assignment was deleted`,
        after: { pendingActionId: row.id, status: "rejected", withdrawn: true },
        witnessed: false,
        userId,
      });
      if (result.written) written++;
    }
    return written;
  } catch (err) {
    logger.error(
      "[approvalKernel] Withdrawn asks could not be receipted (they are withdrawn regardless)",
      err instanceof Error ? err : undefined,
      { orgId: organizationId },
    );
    return 0;
  }
}

/**
 * Withdraw every still-pending ask a deleted standing assignment proposed.
 * A guarded `pending → rejected` update scoped by org AND the frozen
 * `sourceRef.scheduledTaskId`, so it can neither touch another org's asks nor
 * un-execute one already approved. Each withdrawn ask carries the reason and
 * gets a receipt. Returns how many were withdrawn by THIS call.
 */
export async function withdrawAsksForDeletedAssignment(params: {
  organizationId: number;
  scheduledTaskId: number;
  withdrawnByUserId?: string | null;
}): Promise<number> {
  const { organizationId, scheduledTaskId } = params;
  if (!Number.isInteger(organizationId) || organizationId <= 0) return 0;
  if (!Number.isInteger(scheduledTaskId) || scheduledTaskId <= 0) return 0;
  const withdrawn = await db
    .update(pendingActions)
    .set({ status: "rejected", resultSummary: withdrawnSummary(scheduledTaskId) })
    .where(
      and(
        eq(pendingActions.organizationId, organizationId),
        eq(pendingActions.status, "pending"),
        sql`(${pendingActions.sourceRef} ->> 'scheduledTaskId') = ${String(scheduledTaskId)}`,
      ),
    )
    .returning({ id: pendingActions.id, toolName: pendingActions.toolName, origin: pendingActions.origin });
  if (withdrawn.length > 0) {
    await receiptWithdrawn(organizationId, withdrawn, params.withdrawnByUserId ?? null);
    await publishNeedsYou(organizationId);
    logger.info("[approvalKernel] Withdrew asks of a deleted standing assignment", {
      orgId: organizationId,
      metadata: { scheduledTaskId, withdrawn: withdrawn.length },
    });
  }
  return withdrawn.length;
}

export type RejectionOutcome =
  | { outcome: "not_found" }
  | { outcome: "already_executed" }
  | { outcome: "rejected"; action: PendingAction };

/** Reject a pending action — terminal; the row can never execute afterwards. */
export async function rejectPendingAction(params: {
  organizationId: number;
  pendingActionId: number;
}): Promise<RejectionOutcome> {
  const { organizationId, pendingActionId } = params;

  const updated = await db
    .update(pendingActions)
    .set({ status: "rejected" })
    .where(
      and(
        eq(pendingActions.id, pendingActionId),
        eq(pendingActions.organizationId, organizationId),
        eq(pendingActions.status, "pending"),
      ),
    )
    .returning();

  if (updated.length > 0) {
    await publishNeedsYou(organizationId);
    return { outcome: "rejected", action: updated[0] };
  }

  const reread = await db
    .select()
    .from(pendingActions)
    .where(and(eq(pendingActions.id, pendingActionId), eq(pendingActions.organizationId, organizationId)));
  const current = reread[0];
  if (!current) return { outcome: "not_found" };
  if (current.status === "executed") return { outcome: "already_executed" };
  // Already rejected/expired — rejection is idempotent enough to report success.
  return { outcome: "rejected", action: current };
}

// ── Revise (Edit on the ask card, spec §4.5) ────────────────────────────────

export type RevisionOutcome =
  | { ok: true; newId: number }
  | { ok: false; reason: "not_found" | "not_pending" | "invalid_args"; details?: unknown };

/**
 * A JSON-schema tool definition, the shape both dispatch switches declare
 * (OpenAI function-calling format). Only the subset the definitions use.
 */
interface JsonSchemaNode {
  type?: string;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  enum?: readonly (string | number)[];
  items?: JsonSchemaNode;
  description?: string;
}

/**
 * Build a STRICT zod schema from a tool's JSON-schema parameters, so a
 * revised ask is validated against the tool's OWN definition: a key the
 * tool does not declare is refused, a required key that is missing is
 * refused, an enum value the tool does not offer is refused. Everything
 * the tool declares as optional stays optional. Unknown node shapes fall
 * back to `unknown` rather than refusing the whole edit.
 */
function zodFromToolParameters(node: JsonSchemaNode | undefined): z.ZodTypeAny {
  if (!node || typeof node !== "object") return z.unknown();
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const values = node.enum.filter((v): v is string => typeof v === "string");
    if (values.length === node.enum.length && values.length > 0) {
      return z.enum(values as [string, ...string[]]);
    }
    return z.union(node.enum.map((v) => z.literal(v)) as unknown as [z.ZodTypeAny, z.ZodTypeAny]);
  }
  switch (node.type) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "integer":
      return z.number().int();
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(zodFromToolParameters(node.items));
    case "object": {
      const required = new Set(node.required ?? []);
      const shape: Record<string, z.ZodTypeAny> = {};
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        const inner = zodFromToolParameters(child);
        shape[key] = required.has(key) ? inner : inner.optional();
      }
      return z.object(shape).strict();
    }
    default:
      return z.unknown();
  }
}

/** Frozen shape of the borrower ladder's ask (spec §4.4; frozen contract 2). */
const BORROWER_REMINDER_ARGS = z
  .object({
    reminderId: z.number().int().positive(),
    noteId: z.number().int().positive(),
    type: z.enum(["upcoming", "due", "late", "final_warning", "demand_letter"]),
  })
  .strict();

/**
 * The tool's own definition, looked up by the rail that runs the name. The
 * dispatch switches are imported lazily — they are large graphs, and both
 * import THIS module, so a static import here would be a cycle.
 */
async function toolArgsSchema(toolName: string): Promise<z.ZodTypeAny | null> {
  switch (dispatchForTool(toolName)) {
    case "executeTool": {
      const { toolDefinitions } = await import("../ai/tools");
      const def = (toolDefinitions as Record<string, { parameters?: JsonSchemaNode }>)[toolName];
      return def ? zodFromToolParameters(def.parameters) : null;
    }
    case "executeSupportTool": {
      const { supportToolDefinitions } = await import("../ai/supportAgent");
      const def = (supportToolDefinitions as Record<string, { parameters?: JsonSchemaNode }>)[toolName];
      return def ? zodFromToolParameters(def.parameters) : null;
    }
    case "finance_ladder":
      return BORROWER_REMINDER_ARGS;
    default:
      return null;
  }
}

/**
 * Edit → revise. Validates the human's args against the tool's own
 * definition, then in ONE transaction inserts the revised row (created by
 * the human, origin "revised", fresh content hash, same expiry policy) and
 * claims the old row pending→rejected with a guarded `WHERE status =
 * 'pending'` UPDATE whose resultSummary points at the new row. If the guard
 * claims nothing — the old row was approved, rejected, expired or already
 * revised by a concurrent tap — the transaction rolls back and the revised
 * row never exists: a double tap yields ONE new row, so one approval, so
 * one send. Approval of the new row replays through the kernel like any
 * other ask.
 */
export async function revisePendingAction(params: {
  organizationId: number;
  pendingActionId: number;
  userId: string;
  args: Record<string, unknown>;
}): Promise<RevisionOutcome> {
  const { organizationId, pendingActionId, userId } = params;

  const rows = await db
    .select()
    .from(pendingActions)
    .where(and(eq(pendingActions.id, pendingActionId), eq(pendingActions.organizationId, organizationId)));
  const current = rows[0];
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status !== "pending" || !current.expiresAt || current.expiresAt.getTime() <= clock.nowMs()) {
    return { ok: false, reason: "not_pending" };
  }

  const schema = await toolArgsSchema(current.toolName);
  if (!schema) {
    return { ok: false, reason: "invalid_args", details: `no definition for ${current.toolName}` };
  }
  const parsed = schema.safeParse(params.args);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_args",
      details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    };
  }
  const args = parsed.data as Record<string, unknown>;
  const contentHash = actionContentHash(current.toolName, args);

  class NotPendingError extends Error {}

  let newId: number;
  try {
    newId = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(pendingActions)
        .values({
          organizationId,
          toolName: current.toolName,
          args,
          contentHash,
          status: "pending",
          expiresAt: new Date(clock.nowMs() + PENDING_ACTION_TTL_MS),
          createdByUserId: userId,
          origin: "revised",
          sourceRef: current.sourceRef ?? null,
          reason: current.reason ?? null,
        })
        .returning({ id: pendingActions.id });

      const claimed = await tx
        .update(pendingActions)
        .set({ status: "rejected", resultSummary: { revisedTo: inserted.id } })
        .where(
          and(
            eq(pendingActions.id, pendingActionId),
            eq(pendingActions.organizationId, organizationId),
            eq(pendingActions.status, "pending"),
          ),
        )
        .returning({ id: pendingActions.id });
      if (claimed.length === 0) throw new NotPendingError("lost the revise race");
      return inserted.id;
    });
  } catch (err) {
    if (err instanceof NotPendingError) return { ok: false, reason: "not_pending" };
    throw err;
  }

  logger.info("[approvalKernel] Pending action revised", {
    metadata: { organizationId, pendingActionId, newId, toolName: current.toolName },
  });
  await publishNeedsYou(organizationId);
  return { ok: true, newId };
}
