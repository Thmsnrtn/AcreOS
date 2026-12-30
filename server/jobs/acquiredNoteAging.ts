/**
 * Acquired-note aging sweep — the daily job that gives the acquired book an
 * aging truth it has never had.
 *
 * WHAT WAS BROKEN
 * ---------------
 * Nothing in this repo ever wrote `'late'` or `'default'` to
 * `acquired_notes.status`. The ONLY automatic status write anywhere was
 * `paid_off` in server/routes-notes.ts (the payoff branch of the payment
 * recorder). So a note six months down and a note paid current rendered
 * identically on every surface — same badge, same colour, same list position.
 * The delinquency columns existed and stayed at their defaults forever.
 *
 * WHAT THIS JOB DOES, PER NOTE
 * ----------------------------
 *   1. Recomputes `nextPaymentDate` from the note's OWN facts via
 *      `deriveNextPaymentDate` (paid-through, first-payment anchor, due day,
 *      maturity cap). Deliberately keeps a PAST date past — being overdue is
 *      the signal, and rolling it forward is the fabrication this whole
 *      structural build exists to remove.
 *   2. Recomputes `daysDelinquent` + `delinquencyStatus` via
 *      `computeNoteDelinquency`, which counts from the DUE DATE. Grace is a
 *      term about FEES, not a redefinition of delinquency — it governs step 7
 *      and nothing else (corrected 2026-07-30; counting after grace delayed the
 *      RESPA §1024.39 day-36 obligation by the grace period).
 *   3. Derives `status` from the band: performing ⇄ late ⇄ default.
 *   4. Writes back ONLY the fields that actually changed, and skips the UPDATE
 *      entirely when nothing did. A no-op write per note per day is pure write
 *      amplification on a table the whole book reads.
 *   5. Emits `payment.missed` (the existing typed workflow emitter) on a REAL
 *      worsening transition — never on a re-run, never on a recovery.
 *   6. Calls `flagEarlyIntervention` at the RESPA §1024.39 day-36 gate. That
 *      module was correct and had ZERO production callers because nothing in
 *      the system could hand it a `daysDelinquent`. This job is its caller.
 *   7. Computes the late-fee ADVISORY and counts it. Charges nothing.
 *
 * THREE RULES THAT ARE NOT NEGOTIABLE
 * -----------------------------------
 *   • TERMINAL STATES ARE TERMINAL. A `paid_off` or `sold` note is never
 *     touched — not its status, not its delinquency, not its dates. The book
 *     is done with it and an aging sweep resurrecting a sold note as "late"
 *     would be a fabricated obligation against a borrower who owes us nothing.
 *   • UNKNOWN IS NOT LATE. When `deriveNextPaymentDate` returns null it means
 *     "we do not know" (bad/absent import facts) or "paid through maturity".
 *     Neither is delinquency. We clear the unsupported stored date so the UI
 *     renders an honest blank, and we assert NOTHING about delinquency or
 *     status — the delinquency columns are NOT NULL and have no "unknown"
 *     value, so the least-wrong action is to leave the last thing we actually
 *     knew in place rather than stamp "current" over a note we cannot read.
 *   • NO MONEY MOVES. Founder ruling #15 (be the rail, not the provider) plus
 *     the rentals precedent: a late fee is a PROPOSAL an operator confirms on
 *     their own rails, never an automatic charge. This job inserts no fee row,
 *     touches no ledger, and moves nothing. `lateFeeAdvisories` in the summary
 *     is a count of notes where a fee WOULD be assessable — that is all.
 *
 * A NOTE ON THE JOB ROSTER (deliberate, and now closed)
 * -----------------------------------------------------
 * This module owns its own process/start pair on the shared runtime, the same
 * convention as achAutopayRun.ts / workflowDelayResume.ts, because
 * runScheduledJobs.ts is under a strictly-DOWN line-count ratchet — growing it
 * with another job's wiring would push that ratchet the wrong way. It takes the
 * job lock under the literal `"acquired_note_aging"`.
 *
 * That name IS in `JOB_ROSTER` (server/jobs/jobRegistry.ts, daily interval,
 * non-critical) and this file IS in jobRosterCoverage.test.ts's SCANNED_FILES,
 * so the deadman can page on this job going dark and the coverage test holds
 * the two in sync. If the lock literal above ever changes, change the roster
 * row with it — the roster key and the `withJobLock` literal are the same
 * string by contract, and nothing but that test enforces it.
 */

import { and, asc, eq, inArray, not } from "drizzle-orm";
import { noteGracePeriodDays } from "@shared/notes/delinquency";
import { ENDED_NOTE_STATUSES, OPEN_ACQUIRED_NOTE_STATUSES, isEndedNoteStatus, type OpenAcquiredNoteStatus } from "@shared/notes/acquiredNoteStatus";
import { db } from "../db";
import { acquiredNotes } from "@shared/schema/notes-vertical";
import { logger } from "../utils/logger";
import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";
import {
  computeNoteDelinquency,
  deriveNextPaymentDate,
  lateFeeAssessable,
  type AcquiredNoteScheduleFacts,
  type NoteDelinquencyStatus,
} from "../services/notes/acquiredNoteSchedule";
import {
  EARLY_INTERVENTION_TRIGGER_DAY,
  flagEarlyIntervention,
} from "../services/respa/earlyIntervention";
import { emitDurablePaymentEvent } from "../services/workflow-engine";
import { recordLadderStageIfEntered } from "../services/notes/delinquencyLadder";
import type { OutboxExecutor } from "../services/workflowOutbox";
import { tellTeamPaymentsMissed, type MissedPayment } from "../services/teamNotices";
import { clock } from "../utils/clock";

/** The lock / roster key. */
export const ACQUIRED_NOTE_AGING_JOB_NAME = "acquired_note_aging";

/** The three statuses this job is allowed to move a note between. */
export const AGEABLE_NOTE_STATUSES = OPEN_ACQUIRED_NOTE_STATUSES;
export type AgeableNoteStatus = OpenAcquiredNoteStatus;

/**
 * Band → status. `late` once the borrower is past due at all; `default`
 * only at `default_candidate` (31+ days past due), which is the same
 * threshold the originated book uses. Shared with the payment path in
 * server/routes-notes.ts so a payment that clears arrears and the nightly
 * sweep can never disagree about what "late" means.
 */
export function noteStatusForDelinquency(
  band: NoteDelinquencyStatus,
): AgeableNoteStatus {
  if (band === "current") return "performing";
  if (band === "default_candidate") return "default";
  return "late";
}

/** True when a status transition is a WORSENING one (the only kind we announce). */
export function isWorseningTransition(
  from: string,
  to: AgeableNoteStatus,
): boolean {
  const rank: Record<string, number> = { performing: 0, late: 1, default: 2 };
  const a = rank[from];
  const b = rank[to];
  if (a === undefined || b === undefined) return false;
  return b > a;
}

/** The columns the sweep reads. Narrow on purpose — no TINs, no jsonb. */
export interface AgingNoteRow {
  id: string;
  organizationId: number;
  noteNumber: string | null;
  status: string;
  currentBalanceCents: number;
  paymentDueDay: number | null;
  originationDate: string | null;
  maturityDate: string | null;
  /** NOT NULL on the table, but nullable here so a malformed row is skipped
   *  rather than throwing mid-sweep. It is load-bearing: a note acquired long
   *  after origination has servicing history AcreOS never saw, and the
   *  schedule module refuses a date rather than inventing one. */
  acquisitionDate: string | null;
  firstPaymentDate: string | null;
  paidThroughDate: string | null;
  nextPaymentDate: string | null;
  gracePeriodDays: number | null;
  lateFeeCents: number | null;
  daysDelinquent: number | null;
  delinquencyStatus: string | null;
}

export interface AgingWriteback {
  nextPaymentDate?: string | null;
  daysDelinquent?: number;
  delinquencyStatus?: NoteDelinquencyStatus;
  status?: AgeableNoteStatus;
}

export interface AgingPlan {
  /** Non-null when the sweep declines to act, with the reason. */
  skipReason: string | null;
  /** Fields that genuinely differ from what is stored. Empty ⇒ no UPDATE. */
  changes: AgingWriteback;
  /** True when `changes` is non-empty. */
  changed: boolean;
  /** The derived due date (null = we do not know / paid through maturity). */
  nextPaymentDate: string | null;
  daysDelinquent: number;
  delinquencyStatus: NoteDelinquencyStatus;
  /** Post-sweep status. Equals the stored status when nothing flips. */
  status: string;
  /** Set only on a REAL status change. */
  transition: { from: string; to: AgeableNoteStatus; worsening: boolean } | null;
  lateFeeAdvisory: { assessable: boolean; reason: string } | null;
  /**
   * False when the note's record states no grace period.
   *
   * The aging sweep measures such a note against ZERO days — deliberate, and
   * NOT the choice the document generators make (see `noteGracePeriodDays`):
   * an internal aging signal can be re-derived, a signed instrument cannot.
   * Surfaced here rather than logged inside, because this function is pure
   * by design and a caller that wants to log it can.
   */
  graceStated: boolean;
}

/**
 * The whole decision, as a pure function. No db, no clock, no logger — so
 * every rule above is directly testable and `asOf` is an argument rather than
 * a mocked global.
 */
export function planNoteAging(note: AgingNoteRow, asOf: Date): AgingPlan {
  const stored = {
    daysDelinquent: note.daysDelinquent ?? 0,
    delinquencyStatus: (note.delinquencyStatus ??
      "current") as NoteDelinquencyStatus,
    status: note.status,
    nextPaymentDate: note.nextPaymentDate ?? null,
  };
  const inert: AgingPlan = {
    graceStated: noteGracePeriodDays(note.gracePeriodDays) !== null,
    skipReason: null,
    changes: {},
    changed: false,
    nextPaymentDate: stored.nextPaymentDate,
    daysDelinquent: stored.daysDelinquent,
    delinquencyStatus: stored.delinquencyStatus,
    status: stored.status,
    transition: null,
    lateFeeAdvisory: null,
  };

  // RULE 1 — terminal states are terminal.
  if (isEndedNoteStatus(note.status)) {
    return { ...inert, skipReason: `terminal status '${note.status}'` };
  }

  // Nothing owed is nothing late. A payment that clears the balance closes the
  // note, but one can still sit open at $0 (its balance typed to zero, or its
  // last payment recorded before that rule), and it was marked late every month.
  if (note.currentBalanceCents <= 0) {
    const settled = { nextPaymentDate: null, daysDelinquent: 0, delinquencyStatus: "current" as const };
    const status = (AGEABLE_NOTE_STATUSES as readonly string[]).includes(note.status) ? "performing" as const : null;
    const changes: AgingWriteback = {};
    if (stored.nextPaymentDate !== null) changes.nextPaymentDate = null;
    if (stored.daysDelinquent !== 0) changes.daysDelinquent = 0;
    if (stored.delinquencyStatus !== "current") changes.delinquencyStatus = "current";
    if (status && status !== note.status) changes.status = status;
    return {
      ...inert,
      ...settled,
      changes,
      changed: Object.keys(changes).length > 0,
      status: status ?? note.status,
      transition: changes.status ? { from: note.status, to: changes.status, worsening: false } : null,
    };
  }

  // The schedule module needs coherent facts; a note missing origination,
  // maturity or a due day cannot produce a date and must not produce a guess.
  //
  // This is the SECOND undeterminable branch, and it gets exactly the same
  // treatment as RULE 2 below: we clear the stored `nextPaymentDate`. Returning
  // an untouched `inert` here left the last-written date on the row, so a note
  // that LOST coherent facts (a bad edit, a re-import that dropped a column)
  // kept serving a date derived from facts that no longer exist as current
  // server truth — a stale number rendered as a fact, which is the fabrication
  // this build exists to remove. Reporting `nextPaymentDate: null` also makes
  // the note reach `summary.undeterminable`, so it shows up in the job's log
  // line instead of being silently invisible.
  //
  // We deliberately do NOT clear `daysDelinquent` / `delinquencyStatus`: those
  // columns are NOT NULL and the band union has no "unknown" member, so
  // zeroing them would stamp the word "current" over a note we cannot read.
  // The least-wrong action is to leave the last thing actually known in place.
  if (
    note.paymentDueDay == null ||
    note.originationDate == null ||
    note.maturityDate == null ||
    note.acquisitionDate == null
  ) {
    const missingFactChanges: AgingWriteback = {};
    if (stored.nextPaymentDate !== null) missingFactChanges.nextPaymentDate = null;
    return {
      ...inert,
      skipReason: "note is missing schedule facts",
      changes: missingFactChanges,
      changed: Object.keys(missingFactChanges).length > 0,
      nextPaymentDate: null,
    };
  }

  const facts: AcquiredNoteScheduleFacts = {
    paymentDueDay: note.paymentDueDay,
    firstPaymentDate: note.firstPaymentDate,
    originationDate: note.originationDate,
    maturityDate: note.maturityDate,
    paidThroughDate: note.paidThroughDate,
    // Acquisition is load-bearing, not decoration: a note bought years after
    // it was originated carries servicing history AcreOS never saw, and the
    // schedule module refuses a date rather than asserting one.
    acquisitionDate: note.acquisitionDate,
  };

  const nextPaymentDate = deriveNextPaymentDate(facts, asOf);
  const changes: AgingWriteback = {};

  // RULE 2 — unknown is not late. Clear an unsupported stored date so the UI
  // renders an honest blank, then assert nothing about delinquency or status.
  if (nextPaymentDate === null) {
    if (stored.nextPaymentDate !== null) changes.nextPaymentDate = null;
    return {
      ...inert,
      skipReason: "no derivable next payment date — unknown is not late",
      changes,
      changed: Object.keys(changes).length > 0,
      nextPaymentDate: null,
    };
  }

  // ONE resolver for this term across the servicing engine and the documents.
  // These read `?? 0` while `documents.ts` and `routes-documents.ts` read
  // `|| 10`, so the same note was a zero-day grace period for delinquency
  // scoring and a ten-day one in the instrument the borrower signed.
  //
  // `null` (the record states no term) still measures as ZERO here, which is
  // deliberate and is NOT the same choice the documents make: aging is an
  // internal signal that can be re-derived, while a signed instrument cannot.
  // It is logged so an unstated term is visible rather than assumed.
  const statedGrace = noteGracePeriodDays(note.gracePeriodDays);
  const gracePeriodDays = statedGrace ?? 0;
  const { daysDelinquent, delinquencyStatus } = computeNoteDelinquency({
    nextPaymentDate,
    gracePeriodDays,
    asOf,
  });

  // The sweep only moves a note between the three ageable statuses. Anything
  // else stored (a value some future migration introduces) is left alone
  // rather than force-fitted into a band this job invented.
  const ageable = (AGEABLE_NOTE_STATUSES as readonly string[]).includes(
    note.status,
  );
  const targetStatus = noteStatusForDelinquency(delinquencyStatus);
  const statusChanged = ageable && targetStatus !== note.status;

  if (nextPaymentDate !== stored.nextPaymentDate) {
    changes.nextPaymentDate = nextPaymentDate;
  }
  if (daysDelinquent !== stored.daysDelinquent) {
    changes.daysDelinquent = daysDelinquent;
  }
  if (delinquencyStatus !== stored.delinquencyStatus) {
    changes.delinquencyStatus = delinquencyStatus;
  }
  if (statusChanged) changes.status = targetStatus;

  return {
    graceStated: statedGrace !== null,
    skipReason: null,
    changes,
    changed: Object.keys(changes).length > 0,
    nextPaymentDate,
    daysDelinquent,
    delinquencyStatus,
    status: statusChanged ? targetStatus : note.status,
    transition: statusChanged
      ? {
          from: note.status,
          to: targetStatus,
          worsening: isWorseningTransition(note.status, targetStatus),
        }
      : null,
    lateFeeAdvisory: lateFeeAssessable({
      nextPaymentDate,
      gracePeriodDays,
      lateFeeCents: note.lateFeeCents ?? 0,
      asOf,
    }),
  };
}

export interface AcquiredNoteAgingSummary {
  scanned: number;
  updated: number;
  transitioned: number;
  earlyInterventionFlagged: number;
  lateFeeAdvisories: number;
  /** Notes whose facts could not produce a due date — surfaced, not hidden. */
  undeterminable: number;
  /** Delinquency-ladder stage entries recorded this run (evidence rows only). */
  ladderStagesRecorded: number;
  errors: number;
  organizations: number;
}

const EMPTY_SUMMARY = (): AcquiredNoteAgingSummary => ({
  scanned: 0,
  updated: 0,
  transitioned: 0,
  earlyInterventionFlagged: 0,
  lateFeeAdvisories: 0,
  undeterminable: 0,
  ladderStagesRecorded: 0,
  errors: 0,
  organizations: 0,
});

/**
 * `payment.missed` for a note that aged into a worse status, staged durably on
 * the status write's own transaction (DEFECT-0114). A staging failure rolls
 * the status back with it, so the next sweep sees the transition again.
 *
 * `entityId` is 0 because `acquired_notes` is uuid-keyed while
 * the payment event's entityId is numeric — the same convention as
 * server/routes-notes.ts. The real key travels as `data.noteId`.
 *
 * Only WORSENING transitions are announced. A recovery to `performing` is not
 * a `payment.received`: no money arrived in this job, and emitting a receipt
 * for a payment nobody made is exactly the fabrication the constitution bans.
 */
const UUID_KEYED_NOTE_ENTITY_ID = 0;

export async function emitAgingTransitionEvent(
  note: AgingNoteRow,
  plan: AgingPlan,
  executor: OutboxExecutor,
): Promise<void> {
  if (!plan.transition || !plan.transition.worsening) return;
  // Durable (DEFECT-0114): staged on the SAME transaction as the status write,
  // so the new status and the collection trigger commit together or not at
  // all. It used to be an unawaited in-memory emit after the commit, which a
  // crash lost while the persisted status stopped the next sweep re-emitting.
  await emitDurablePaymentEvent(
    "payment.missed",
    note.organizationId,
    UUID_KEYED_NOTE_ENTITY_ID,
    {
      source: "acquired_note_aging",
      noteId: note.id,
      noteNumber: note.noteNumber ?? null,
      dueDate: plan.nextPaymentDate,
      daysLate: plan.daysDelinquent,
      delinquencyStatus: plan.delinquencyStatus,
      previousStatus: plan.transition.from,
      noteStatus: plan.transition.to,
    },
    { executor },
  );
}

/**
 * One sweep over every non-terminal acquired note, ordered by org so the log
 * and any future per-org batching read naturally.
 *
 * `asOf` is injectable so "what does the book look like on 2026-03-01?" is a
 * test rather than a mocked clock.
 */
export async function runAcquiredNoteAgingSweep(options?: {
  asOf?: Date;
}): Promise<AcquiredNoteAgingSummary> {
  const asOf = options?.asOf ?? clock.now();
  const summary = EMPTY_SUMMARY();

  const rows: AgingNoteRow[] = await db
    .select({
      id: acquiredNotes.id,
      organizationId: acquiredNotes.organizationId,
      noteNumber: acquiredNotes.noteNumber,
      status: acquiredNotes.status,
      currentBalanceCents: acquiredNotes.currentBalanceCents,
      paymentDueDay: acquiredNotes.paymentDueDay,
      originationDate: acquiredNotes.originationDate,
      maturityDate: acquiredNotes.maturityDate,
      acquisitionDate: acquiredNotes.acquisitionDate,
      firstPaymentDate: acquiredNotes.firstPaymentDate,
      paidThroughDate: acquiredNotes.paidThroughDate,
      nextPaymentDate: acquiredNotes.nextPaymentDate,
      gracePeriodDays: acquiredNotes.gracePeriodDays,
      lateFeeCents: acquiredNotes.lateFeeCents,
      daysDelinquent: acquiredNotes.daysDelinquent,
      delinquencyStatus: acquiredNotes.delinquencyStatus,
    })
    .from(acquiredNotes)
    // Terminal notes are excluded in SQL as well as in `planNoteAging` — the
    // pure guard is the correctness boundary, this is the cost one.
    .where(not(inArray(acquiredNotes.status, [...ENDED_NOTE_STATUSES])))
    .orderBy(asc(acquiredNotes.organizationId));

  const orgs = new Set<number>();
  const newlyMissed: MissedPayment[] = [];

  for (const note of rows) {
    summary.scanned++;
    orgs.add(note.organizationId);
    try {
      const plan = planNoteAging(note, asOf);
      let ladderStage: string | null = null;

      // The note states no grace period, so this sweep measured it against
      // ZERO days. The instruments generated for the same note decline to
      // state a term at all (see `noteGracePeriodDays`), and that asymmetry is
      // deliberate — but it must be visible, because it means the borrower's
      // aging is being computed on an assumption the paperwork will not make.
      if (!plan.graceStated) {
        logger.info("note_grace_period_unstated", {
          metadata: {
            noteId: note.id,
            organizationId: note.organizationId,
            assumedForAging: 0,
          },
        });
      }

      if (plan.changed) {
        // The status write and (for a worsening transition) the workflow
        // hand-off commit together — see emitAgingTransitionEvent.
        await db.transaction(async (tx) => {
          await tx
            .update(acquiredNotes)
            .set({ ...plan.changes, updatedAt: clock.now() })
            .where(
              and(
                eq(acquiredNotes.id, note.id),
                eq(acquiredNotes.organizationId, note.organizationId),
              ),
            );
          if (plan.transition && !plan.skipReason) {
            await emitAgingTransitionEvent(note, plan, tx);
          }
          // Delinquency ladder (Notes V2 Leg 1): a stage ENTRY, recorded on
          // this same transaction so it commits or rolls back with the status
          // write it describes. Reads this plan's own daysDelinquent (no second
          // derivation), writes one note_events row or nothing, sends nothing,
          // and never records default review (an operator act). Refuses
          // undeterminable and terminal notes itself.
          ladderStage = await recordLadderStageIfEntered({ note, plan, asOf }, tx);
        });
        summary.updated++;
      }

      if (plan.skipReason) {
        // Both undeterminable branches of `planNoteAging` (no derivable date,
        // and missing schedule facts) report `nextPaymentDate: null`, so both
        // land here and show up in the job's log line. The third skip reason
        // (terminal status) cannot reach this loop at all — those rows are
        // excluded in SQL above — so it never inflates this count.
        if (plan.nextPaymentDate === null) summary.undeterminable++;
        continue;
      }

      // Delinquency ladder (Notes V2 Leg 1), for a note whose stored aging did
      // not change this run (its stage can still differ from the last one
      // recorded, e.g. the first run after the ladder began recording). When
      // the aging DID change, the entry was written inside the status
      // transaction above. Undeterminable notes never reach this line.
      if (!plan.changed) ladderStage = await recordLadderStageIfEntered({ note, plan, asOf });
      if (ladderStage) summary.ladderStagesRecorded++;

      if (plan.transition) {
        summary.transitioned++;
        // The status has committed, so the next run sees no change and tells nobody twice.
        if (plan.transition.worsening && plan.nextPaymentDate) {
          newlyMissed.push({
            orgId: note.organizationId,
            noteId: note.id,
            dueDate: plan.nextPaymentDate,
            daysLate: plan.daysDelinquent,
            marked: plan.transition.to,
          });
        }
        // The workflow hand-off was staged inside the status transaction above,
        // so the worker can only drain it once that status has committed.
        logger.info("[acquiredNoteAging] status transition", {
          metadata: {
            organizationId: note.organizationId,
            noteId: note.id,
            from: plan.transition.from,
            to: plan.transition.to,
            daysDelinquent: plan.daysDelinquent,
          },
        });
      }

      // RESPA §1024.39(a): the servicer must attempt live contact no later
      // than the 36th day of delinquency. The module enforces the gate itself
      // (and its own per-cycle idempotency); we pre-gate on the SAME exported
      // constant so a sub-36-day note costs zero queries.
      if (plan.daysDelinquent >= EARLY_INTERVENTION_TRIGGER_DAY) {
        const outcome = await flagEarlyIntervention({
          organizationId: note.organizationId,
          loanId: note.id,
          loanType: "acquired_note",
          daysDelinquent: plan.daysDelinquent,
          cycleAnchor: asOf,
        });
        if (outcome.fired) summary.earlyInterventionFlagged++;
      }

      // ADVISORY ONLY — counted, never charged. No fee row is inserted, no
      // ledger is touched, no money moves (founder ruling #15).
      if (plan.lateFeeAdvisory?.assessable) summary.lateFeeAdvisories++;
    } catch (err) {
      summary.errors++;
      logger.error(
        "[acquiredNoteAging] note failed",
        err instanceof Error ? err : undefined,
        { noteId: note.id, organizationId: note.organizationId },
      );
    }
  }

  await tellTeamPaymentsMissed(newlyMissed);

  summary.organizations = orgs.size;
  logger.info("[acquiredNoteAging] sweep complete", { metadata: { ...summary } });
  return summary;
}

// ── Scheduling ──────────────────────────────────────────────────────────────
// Daily: delinquency moves in days, and the day-36 RESPA gate is a day gate.
// An hourly sweep would re-read the whole book 24× to observe the same answer.

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** Under the daily interval so a crashed run cannot wedge the lane. */
const AGING_LOCK_TTL_SECONDS = 23 * 60 * 60;
/** Past the minute-cadence jobs, so a boot loop cannot hammer the book. */
const AGING_STARTUP_DELAY_MS = 180_000;

async function processAcquiredNoteAging(): Promise<void> {
  try {
    const s = await runAcquiredNoteAgingSweep();
    log(
      `Acquired-note aging: scanned=${s.scanned}, updated=${s.updated}, ` +
        `transitioned=${s.transitioned}, earlyIntervention=${s.earlyInterventionFlagged}, ` +
        `lateFeeAdvisories=${s.lateFeeAdvisories}, undeterminable=${s.undeterminable}, ` +
        `errors=${s.errors}`,
      "note-aging",
    );
  } catch (err) {
    // Never rethrow: withJobLock records the failure, and a throw here would
    // only make the interval lane noisy without aging anything.
    log(`Acquired-note aging error: ${err}`, "note-aging");
    logger.error(
      "[acquiredNoteAging] sweep failed",
      err instanceof Error ? err : undefined,
    );
  }
}

/** Registered from runScheduledJobs.ts. Daily, single-flight via the job lock. */
export function startAcquiredNoteAgingJob(): void {
  log("Starting acquired-note aging sweep (daily)", "note-aging");

  setTimeout(() => {
    withJobLock(
      "acquired_note_aging",
      AGING_LOCK_TTL_SECONDS,
      processAcquiredNoteAging,
    ).catch((err) => log(`Initial acquired-note aging failed: ${err}`, "note-aging"));
  }, AGING_STARTUP_DELAY_MS);

  trackInterval(() => {
    withJobLock(
      "acquired_note_aging",
      AGING_LOCK_TTL_SECONDS,
      processAcquiredNoteAging,
    ).catch((err) => log(`Acquired-note aging failed: ${err}`, "note-aging"));
  }, ONE_DAY_MS);
}
