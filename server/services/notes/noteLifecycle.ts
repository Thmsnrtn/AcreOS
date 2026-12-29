/**
 * What happens to a BOUGHT note when its story changes: its terms are
 * modified, it is sold, foreclosed or written off, its paid-through date was
 * wrong, or an ending was a mistake.
 *
 * Every change here locks the note, writes the note and its append-only history
 * (`note_field_observations`, old value beside the new one) in ONE transaction,
 * and never picks an open note's status by hand: `reAge` asks the nightly aging
 * rule (`planNoteAging`), the same one the payment route's status comes from.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { acquiredNotes, noteFieldObservations, noteLossMitCases, organizations } from "@shared/schema";
import type { AcquiredNote, LossMitStatus, NoteLossMitCase } from "@shared/schema/notes-vertical";
import { CASE_OUTCOME_ENDS_NOTE, isEndedNoteStatus, noteStatusLabel, type EndedNoteStatus, type NoteEnding } from "@shared/notes/acquiredNoteStatus";
import { NOTE_TAPE_FIELD } from "@shared/notes/noteTapeFields";
import { formatCents } from "@shared/finance/cents";
import { calendarDayIn, parseCalendarDate } from "@shared/dates/calendar";
import { db, withTransaction } from "../../db";
import { clock } from "../../utils/clock";
import { emitAgingTransitionEvent, planNoteAging } from "../../jobs/acquiredNoteAging";
import { isUuidShape } from "../notePaymentMath";
import { nextPaymentVerdict } from "./acquiredNoteSchedule";
import { acquiredNoteAccrualStart, MODIFICATION_VIA } from "./acquiredNoteHistory";

type Tx = Parameters<Parameters<typeof withTransaction>[0]>[0];
type NoteUpdate = Partial<typeof acquiredNotes.$inferInsert>;

/** A change that was refused. Nothing was written. */
export interface Refused {
  ok: false;
  kind: "not_found" | "conflict" | "refused";
  message: string;
  details?: Record<string, unknown>;
}
type Outcome<T> = ({ ok: true } & T) | Refused;

const refuse = (message: string, details?: Record<string, unknown>): Refused => ({ ok: false, kind: "refused", message, details });
const NOT_FOUND: Refused = { ok: false, kind: "not_found", message: "Note" };
const saidStatus = (status: string) => noteStatusLabel(status).toLowerCase();

interface Actor {
  orgId: number;
  noteId: string;
  /** The signed-in person making the change. */
  actor: string;
}

/** Today where the organization is. Read in the caller's transaction. */
async function orgDay(tx: Tx, orgId: number): Promise<string> {
  const [org] = await tx.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  return calendarDayIn(clock.now(), org?.timezone).toISOString().slice(0, 10);
}

async function lockNote(tx: Tx, orgId: number, noteId: string): Promise<AcquiredNote | null> {
  const [note] = await tx
    .select()
    .from(acquiredNotes)
    .where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)))
    .limit(1)
    .for("update");
  return note ?? null;
}

async function writeNote(tx: Tx, note: AcquiredNote, update: NoteUpdate): Promise<AcquiredNote> {
  const [after] = await tx
    .update(acquiredNotes)
    .set({ ...update, updatedAt: clock.now() })
    .where(and(eq(acquiredNotes.id, note.id), eq(acquiredNotes.organizationId, note.organizationId)))
    .returning();
  return after;
}

interface Recorded {
  field: string;
  value: string | number | null;
  previous?: string | number | null;
}

/** One history row per changed fact. A null value reads "asked, and not known". */
async function record(tx: Tx, who: Actor, rows: Recorded[], how: { via: string; basis: string; asOf?: string; ref?: Record<string, unknown> }): Promise<void> {
  if (rows.length === 0) return;
  const asOf = how.asOf ?? (await orgDay(tx, who.orgId));
  await tx.insert(noteFieldObservations).values(
    rows.map((r) => ({
      organizationId: who.orgId,
      noteId: who.noteId,
      field: r.field,
      kind: r.value === null ? ("searched_none" as const) : ("value" as const),
      value: r.value,
      source: "edit" as const,
      sourceRef: { via: how.via, ...how.ref, ...(r.previous === undefined ? {} : { previous: r.previous }) },
      asOf,
      confidence: "high" as const,
      confidenceBasis: how.basis,
      decayClass: r.field in NOTE_TAPE_FIELD ? NOTE_TAPE_FIELD[r.field as keyof typeof NOTE_TAPE_FIELD].decay : "months",
      recordedBy: who.actor,
    })),
  );
}

/**
 * Next due date, days late and status from the note's own facts, by the nightly
 * rule. An ended note comes back unchanged. When no due date can be stated the
 * status is left alone (unknown is not late), except when the note is paid
 * through its last installment: then nothing on the schedule is late.
 */
function reAge(note: AcquiredNote): { update: NoteUpdate; plan: ReturnType<typeof planNoteAging>; paidThroughMaturity: boolean } {
  const asOf = clock.now();
  const plan = planNoteAging(note, asOf);
  const verdict = nextPaymentVerdict(note, asOf);
  const paidThroughMaturity = !isEndedNoteStatus(note.status) && verdict.date === null && verdict.reason === "paid_through_maturity";
  return {
    plan,
    paidThroughMaturity,
    update: paidThroughMaturity
      ? { nextPaymentDate: null, daysDelinquent: 0, delinquencyStatus: "current", status: "performing" }
      : plan.changes,
  };
}

// ── The end of a note ───────────────────────────────────────────────────────

const VIA_ENDED = "note ended";

/**
 * End the note. Its balance, due date and days late stay as they were, as
 * history: readers ask `isEndedNoteStatus`, they do not infer it from a blank.
 */
async function endNote(tx: Tx, who: Actor, note: AcquiredNote, status: EndedNoteStatus, ref: Record<string, unknown>, asOf?: string): Promise<AcquiredNote> {
  const after = await writeNote(tx, note, { status });
  await record(tx, who, [{ field: "status", value: status, previous: note.status }], {
    via: VIA_ENDED,
    basis: "recorded by the signed-in operator when the note ended",
    asOf,
    ref,
  });
  return after;
}

export async function markNoteSold(input: Actor & { saleDate: string; salePriceCents: number | null; reason: string | null }): Promise<Outcome<{ note: AcquiredNote }>> {
  return withTransaction(async (tx) => {
    const note = await lockNote(tx, input.orgId, input.noteId);
    if (!note) return NOT_FOUND;
    if (isEndedNoteStatus(note.status)) return refuse(`This note is already ${saidStatus(note.status)}. Reopen it first if that is wrong.`);
    if (input.saleDate > (await orgDay(tx, input.orgId))) return refuse("The sale date is in the future. Mark the note sold once the sale has closed.", { field: "saleDate" });
    if (input.saleDate < note.acquisitionDate) return refuse("The sale date is before you bought this note.", { field: "saleDate" });
    const after = await endNote(tx, input, note, "sold", { reason: input.reason }, input.saleDate);
    await record(
      tx,
      input,
      [
        { field: "saleDate", value: input.saleDate },
        { field: "salePrice", value: input.salePriceCents },
      ],
      { via: VIA_ENDED, basis: "entered by the signed-in operator when marking the note sold", asOf: input.saleDate },
    );
    return { ok: true, note: after };
  });
}

/** What the history says about how a note ended; null for an open note. */
export async function readNoteEnding(orgId: number, noteId: string, status: string): Promise<NoteEnding | null> {
  if (!isEndedNoteStatus(status)) return null;
  const rows = await db
    .select()
    .from(noteFieldObservations)
    .where(
      and(
        eq(noteFieldObservations.organizationId, orgId),
        eq(noteFieldObservations.noteId, noteId),
        eq(noteFieldObservations.source, "edit"),
        inArray(noteFieldObservations.field, ["status", "saleDate", "salePrice"]),
      ),
    )
    .orderBy(desc(noteFieldObservations.observedAt));
  const latest = rows.find((r) => r.field === "status");
  const ended = latest?.value === status && latest.sourceRef.via === VIA_ENDED ? latest : undefined;
  // The sale's own rows carry the same transaction clock as the status row.
  const sale = (field: string) =>
    status === "sold" && ended ? rows.find((r) => r.field === field && r.observedAt.getTime() === ended.observedAt.getTime())?.value : undefined;
  const saleDate = sale("saleDate");
  const salePrice = sale("salePrice");
  return {
    status,
    recordedAt: ended?.observedAt.toISOString() ?? null,
    reason: typeof ended?.sourceRef.reason === "string" ? ended.sourceRef.reason : null,
    caseOutcome: (ended?.sourceRef.caseOutcome as LossMitStatus | undefined) ?? null,
    saleDate: typeof saleDate === "string" ? saleDate : null,
    salePriceCents: typeof salePrice === "number" ? salePrice : null,
  };
}

/**
 * Why no payoff can be quoted on this note, or null when one can. A foreclosed
 * or written-off balance is history and a sold note's payoff is the buyer's to
 * quote. A paid-off note quotes its zero balance.
 */
export function endedNoteHasNoPayoff(status: string): string | null {
  if (!isEndedNoteStatus(status) || status === "paid_off") return null;
  return `This note is ${saidStatus(status)}, so there is no payoff to quote. Reopen it first if that is wrong.`;
}

/** The same answer for a caller that has not read the note yet. A carried note, or none, is not refused here. */
export async function payoffRefusal(orgId: number, noteId: string): Promise<string | null> {
  if (!isUuidShape(noteId)) return null;
  const [note] = await db
    .select({ status: acquiredNotes.status })
    .from(acquiredNotes)
    .where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)))
    .limit(1);
  return note ? endedNoteHasNoPayoff(note.status) : null;
}

// ── Paid-through and first payment date ─────────────────────────────────────

/** A paid-through date must fall inside the note's life. */
function paidThroughProblem(note: AcquiredNote, date: string): string | null {
  return date < note.originationDate || date > note.maturityDate
    ? "The paid-through date must be between the note's origination and maturity."
    : null;
}

export async function correctPaidThrough(
  input: Actor & { paidThroughDate?: string; firstPaymentDate?: string; reason: string },
): Promise<Outcome<{ note: AcquiredNote }>> {
  return withTransaction(async (tx) => {
    const note = await lockNote(tx, input.orgId, input.noteId);
    if (!note) return NOT_FOUND;
    if (isEndedNoteStatus(note.status)) return refuse(`This note is ${saidStatus(note.status)}, so nothing on it is due. Reopen it first if that is wrong.`);
    const { paidThroughDate, firstPaymentDate } = input;
    if (firstPaymentDate) {
      if (note.firstPaymentDate) return refuse("This note already has a first payment date on record.", { field: "firstPaymentDate" });
      if (firstPaymentDate < note.originationDate || firstPaymentDate > note.maturityDate) {
        return refuse("The first payment date must be between the note's origination and maturity.", { field: "firstPaymentDate" });
      }
      // On its own, a first payment from before the purchase would read as years
      // of missed payments nobody has checked.
      if (firstPaymentDate < note.acquisitionDate && !paidThroughDate && !note.paidThroughDate) {
        return refuse("Payments on this note started before you bought it. Also enter the date it is paid through, or it would show as behind since the first payment.", {
          field: "paidThroughDate",
        });
      }
    }
    if (paidThroughDate) {
      const problem = paidThroughProblem(note, paidThroughDate);
      if (problem) return refuse(problem, { field: "paidThroughDate" });
    }
    const facts: NoteUpdate = {};
    const history: Recorded[] = [];
    for (const [field, value] of [["paidThroughDate", paidThroughDate], ["firstPaymentDate", firstPaymentDate]] as const) {
      if (!value || value === note[field]) continue;
      facts[field] = value;
      history.push({ field, value, previous: note[field] });
    }
    if (history.length === 0) return refuse("That is already the date on record. Nothing was changed.", { field: "paidThroughDate" });
    const { update, plan } = reAge({ ...note, ...facts } as AcquiredNote);
    const after = await writeNote(tx, note, { ...facts, ...update });
    await record(tx, input, history, { via: "paid-through correction", basis: "corrected by the signed-in operator, with a reason", ref: { reason: input.reason } });
    // Same hand-off the nightly sweep makes when a note turns out to be later than recorded.
    await emitAgingTransitionEvent(note, plan, tx);
    return { ok: true, note: after };
  });
}

/**
 * Undo an ending. The status is not chosen: the note goes back on the schedule
 * and the aging rule says whether it is performing, late or in default.
 */
export async function reopenNote(input: Actor & { paidThroughDate?: string; reason: string }): Promise<Outcome<{ note: AcquiredNote }>> {
  return withTransaction(async (tx) => {
    const note = await lockNote(tx, input.orgId, input.noteId);
    if (!note) return NOT_FOUND;
    if (!isEndedNoteStatus(note.status)) return refuse("This note is already open.");
    if (note.currentBalanceCents <= 0) {
      return refuse(
        "This note has no balance left, so there is nothing to reopen. If the payoff bounced, record that payment as bounced and the note reopens with its balance.",
      );
    }
    const { paidThroughDate } = input;
    if (paidThroughDate) {
      const problem = paidThroughProblem(note, paidThroughDate);
      if (problem) return refuse(problem, { field: "paidThroughDate" });
    }
    const open = { ...note, status: "performing", paidThroughDate: paidThroughDate ?? note.paidThroughDate };
    const { update, plan } = reAge(open);
    if (!paidThroughDate && plan.nextPaymentDate === null) {
      return refuse("Enter the date this note is paid through, so we can work out what is due now.", { field: "paidThroughDate", needs: "paidThroughDate" });
    }
    const after = await writeNote(tx, note, { status: "performing", paidThroughDate: open.paidThroughDate, ...update });
    const history: Recorded[] = [{ field: "status", value: after.status, previous: note.status }];
    if (open.paidThroughDate !== note.paidThroughDate) history.push({ field: "paidThroughDate", value: open.paidThroughDate, previous: note.paidThroughDate });
    await record(tx, input, history, {
      via: "note reopened",
      basis: "reopened by the signed-in operator; the status was worked out from the paid-through date",
      ref: { reason: input.reason },
    });
    await emitAgingTransitionEvent({ ...note, status: "performing" }, plan, tx);
    return { ok: true, note: after };
  });
}

// ── Closing a loss-mit case ─────────────────────────────────────────────────

/** New terms from a modification. A term left out stays as it is. */
export interface ModifiedTerms {
  interestRateBps?: number;
  paymentAmountCents?: number;
  maturityDate?: string;
  nextPaymentDate?: string;
  /** The day the new terms start. Left out: the day interest is paid up to. */
  effectiveDate?: string;
}

const lastDayOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
const monthNumber = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7));

/**
 * Put a modification's terms on the note, or say why not.
 *
 * ONE RATE AT A TIME. A payoff is balance × the note's rate × the days since
 * interest was last paid, so a rate that starts later than that day would
 * reprice days that belong to the old one. The start of a new RATE is therefore
 * the day interest is paid up to, and nothing else is accepted.
 *
 * A new due date restarts the schedule there (`firstPaymentDate`) and leaves
 * paid-through alone: moving paid-through would say interest was paid that
 * was not.
 */
async function applyModification(
  tx: Tx,
  who: Actor,
  note: AcquiredNote,
  terms: ModifiedTerms,
  ref: Record<string, unknown>,
): Promise<Refused | { ok: true; note: AcquiredNote; changed: string[] }> {
  const field = (name: string) => ({ field: `terms.${name}` });
  const settledTo = (await acquiredNoteAccrualStart(tx, who.orgId, note)).toISOString().slice(0, 10);
  const newRate = terms.interestRateBps !== undefined && terms.interestRateBps !== note.interestRateBps ? terms.interestRateBps : undefined;
  const start = terms.effectiveDate ?? settledTo;
  if (newRate !== undefined && settledTo === note.originationDate) {
    const verdict = nextPaymentVerdict(note, clock.now());
    if (verdict.date === null && verdict.reason === "history_predates_acquisition") {
      return refuse(
        "This note has no paid-through date on file, so we can't tell which days belong to the old rate. Correct the paid-through date on the note first.",
        field("interestRateBps"),
      );
    }
  }
  if (newRate !== undefined && start !== settledTo) {
    return refuse(
      `A new rate has to start on ${settledTo}, the day interest on this note is paid up to. To start it later, first record the payment that covers interest up to that day.`,
      { ...field("effectiveDate"), mustBe: settledTo },
    );
  }
  if (newRate === undefined && start !== settledTo && start > (await orgDay(tx, who.orgId))) {
    return refuse("The new terms take effect when you save them, so the start date can't be in the future.", field("effectiveDate"));
  }
  if (start < note.originationDate) return refuse("The start date is before this note was made.", field("effectiveDate"));

  const maturity = terms.maturityDate ?? note.maturityDate;
  if (terms.maturityDate && terms.maturityDate !== note.maturityDate && maturity <= start) {
    return refuse("The new maturity date must be after the new terms start.", field("maturityDate"));
  }
  if (note.paidThroughDate && maturity < note.paidThroughDate) {
    return refuse("The new maturity date is before the date this note is paid through.", field("maturityDate"));
  }

  if (note.paymentEscrowCents !== null && (terms.paymentAmountCents ?? note.paymentAmountCents) < note.paymentEscrowCents) {
    return refuse(
      `This note says ${formatCents(note.paymentEscrowCents)} of its payment is escrow, which is more than the new payment. Correct the escrow on the note first.`,
      field("paymentAmountCents"),
    );
  }

  const update: NoteUpdate = {};
  const history: Recorded[] = [];
  const set = (column: keyof AcquiredNote & keyof NoteUpdate, observed: string, value: string | number) => {
    const previous = note[column] as string | number | null;
    if (value === previous) return;
    Object.assign(update, { [column]: value });
    history.push({ field: observed, value, previous });
  };
  if (newRate !== undefined) set("interestRateBps", "interestRate", newRate);
  if (terms.paymentAmountCents !== undefined) set("paymentAmountCents", "paymentAmount", terms.paymentAmountCents);
  if (maturity !== note.maturityDate) {
    // The term moves by the same number of months as the maturity date.
    const months = monthNumber(maturity) - monthNumber(note.maturityDate);
    set("maturityDate", "maturityDate", maturity);
    set("termMonths", "termMonths", Math.max(1, note.termMonths + months));
    if (note.remainingTermMonths !== null) set("remainingTermMonths", "remainingTermMonths", Math.max(1, note.remainingTermMonths + months));
  }

  const nextDue = terms.nextPaymentDate;
  if (nextDue && nextDue !== note.nextPaymentDate) {
    if (nextDue > maturity) return refuse("The next due date is after the note matures.", field("nextPaymentDate"));
    if (note.paidThroughDate && nextDue <= note.paidThroughDate) {
      return refuse(`This note is paid through ${note.paidThroughDate}, so the next due date must be after that.`, field("nextPaymentDate"));
    }
    if (nextDue < note.originationDate) return refuse("The next due date is before this note was made.", field("nextPaymentDate"));
    const due = parseCalendarDate(nextDue);
    if (!due) return refuse("Enter a real date for the next due date.", field("nextPaymentDate"));
    // A note due the 31st is due the 30th in a short month: that is the same due day.
    const sameDueDay = due.getUTCDate() === Math.min(note.paymentDueDay, lastDayOfMonth(due));
    if (!sameDueDay) set("paymentDueDay", "paymentDueDay", due.getUTCDate());
    set("firstPaymentDate", "firstPaymentDate", nextDue);
    history.push({ field: "nextPaymentDate", value: nextDue, previous: note.nextPaymentDate });
  }

  const aged = reAge({ ...note, ...update } as AcquiredNote);
  if (nextDue && !aged.paidThroughMaturity && aged.plan.nextPaymentDate !== nextDue) {
    return refuse("That next due date doesn't fit this note's schedule. Check the paid-through date on the note first.", field("nextPaymentDate"));
  }
  const after = await writeNote(tx, note, { ...update, ...aged.update });
  await emitAgingTransitionEvent(note, aged.plan, tx);
  await record(tx, who, history, {
    via: MODIFICATION_VIA,
    basis: "entered by the signed-in operator when the loan was modified",
    asOf: start,
    // What was paid before the change was paid on the old terms (the 1098 reads this).
    ref: { ...ref, paidThroughDate: note.paidThroughDate, paymentEscrowCents: note.paymentEscrowCents },
  });
  return { ok: true, note: after, changed: history.map((h) => h.field) };
}

export interface CasePatch {
  status?: LossMitStatus;
  state?: string;
  scraActiveDuty?: boolean;
  scraCheckedAt?: Date;
  summary?: string;
}

/**
 * Update a loss-mit case. Closing it is what tells the note how the story
 * ended, so the case and the note change together or not at all.
 */
export async function updateLossMitCase(
  input: Omit<Actor, "noteId"> & { caseId: string; patch: CasePatch; terms?: ModifiedTerms },
): Promise<Outcome<{ case: NoteLossMitCase; note: AcquiredNote | null; changedTerms: string[] }>> {
  const { orgId, actor, caseId, patch, terms } = input;
  const mine = and(eq(noteLossMitCases.id, caseId), eq(noteLossMitCases.organizationId, orgId));
  return withTransaction(async (tx) => {
    const [before] = await tx.select().from(noteLossMitCases).where(mine).limit(1).for("update");
    if (!before) return { ok: false, kind: "not_found", message: "Case" };
    if (before.status !== "open" && patch.status !== undefined && patch.status !== before.status) {
      return {
        ok: false,
        kind: "conflict",
        message: "This case is already closed with a different outcome. If that outcome was wrong, reopen the note if it ended, then open a new case.",
      };
    }
    const closing = before.status === "open" && patch.status !== undefined && patch.status !== "open" ? patch.status : null;
    if (terms && closing !== "closed_modified") return refuse("New terms can only be saved while closing a case as modified.");

    let note: AcquiredNote | null = null;
    let changedTerms: string[] = [];
    if (closing) {
      const who: Actor = { orgId, noteId: before.noteId, actor };
      const locked = await lockNote(tx, orgId, before.noteId);
      if (!locked) return NOT_FOUND;
      note = locked;
      const ref = { caseId, caseOutcome: closing };
      if (closing === "closed_modified") {
        if (!terms) return refuse("Enter the note's new terms to close this case as modified.", { field: "terms", needs: "terms" });
        if (isEndedNoteStatus(locked.status)) return refuse(`This note is ${saidStatus(locked.status)}, so its terms can't be changed. Reopen it first if that is wrong.`);
        const modified = await applyModification(tx, who, locked, terms, ref);
        if (!modified.ok) return modified;
        note = modified.note;
        changedTerms = modified.changed;
      } else {
        const ends = CASE_OUTCOME_ENDS_NOTE[closing];
        // A note that already ended keeps how it ended; the case still closes.
        if (ends && !isEndedNoteStatus(locked.status)) note = await endNote(tx, who, locked, ends, ref);
      }
    }
    const [after] = await tx
      .update(noteLossMitCases)
      .set({ ...patch, ...(closing ? { closedAt: clock.now() } : {}), updatedAt: clock.now() })
      .where(mine)
      .returning();
    return { ok: true, case: after, note, changedTerms };
  });
}
