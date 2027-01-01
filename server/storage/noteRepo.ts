// Notes (owner-financing) + payments.
// Extracted from the god-class server/storage.ts. The amortization
// helpers live in storage.ts (calculateAmortizationSchedule /
// calculateMonthlyPayment) — they're imported here.

import { randomBytes } from "crypto";
import { omitProtectedFields } from "../utils/updatePayload";
import { and, desc, eq, count, sum, isNull } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db, withTransaction, type PrimaryDb } from "../db";
import {
  notes, payments,
  type Note, type InsertNote,
  type Payment,
} from "@shared/schema";
import { markRowsPaidBefore, scheduledDueDate } from "../services/notes/scheduleAnchor";
import type { DatabaseStorage } from "../storage";
import { LIST_READ_CAP, capListRead } from "./listCap";
import { calculateMonthlyPayment } from "@shared/notes/monthlyPayment";
import { clock } from "../utils/clock";
import { assertOwnedReferences, noteReferences } from "./ownedReferences";
import { liveNote } from "./liveNotes";
import { openNote } from "./openNotes";

// Amortization helpers — co-located with notes. createNote and the
// finance regenerate route (routes-finance.ts) both build through here. Original implementations lived in server/storage.ts
// pre-refactor; behavior is preserved verbatim.
export function calculateAmortizationSchedule(
  principal: number,
  annualRate: number,
  termMonths: number,
  monthlyPayment: number,
  startDate: Date,
  firstPaymentDate: Date | null = null,
): NonNullable<Note["amortizationSchedule"]> {
  const schedule: NonNullable<Note["amortizationSchedule"]> = [];
  let balance = principal;
  const monthlyRate = annualRate / 100 / 12;

  for (let i = 1; i <= termMonths && balance > 0; i++) {
    const interestPayment = balance * monthlyRate;
    const principalPayment = Math.min(monthlyPayment - interestPayment, balance);
    balance = Math.max(0, balance - principalPayment);

    const dueDate = scheduledDueDate({ startDate, firstPaymentDate }, i);

    schedule.push({
      paymentNumber: i,
      dueDate: dueDate.toISOString(),
      payment: monthlyPayment,
      principal: Number(principalPayment.toFixed(2)),
      interest: Number(interestPayment.toFixed(2)),
      balance: Number(balance.toFixed(2)),
      status: "pending",
    });
  }

  return schedule;
}

// Defined in shared/ so the screens show the payment this repo stores.
export { calculateMonthlyPayment };

/** The would-be row, as the activation gate reads it. A draft has no id yet. */
function gateNoteFromDraft(noteData: InsertNote): import("../services/notes/originationGate").GateNote {
  return {
    id: null,
    owningEntity: noteData.owningEntity,
    startDate: new Date(noteData.startDate),
    atrDetermination: noteData.atrDetermination,
    atrDeterminationCompleted: noteData.atrDeterminationCompleted,
    atrExemptionCode: noteData.atrExemptionCode,
  };
}

/**
 * The cure/reactivation refusal: a status → 'active' move with no ATR basis on
 * file. A class, not a coded plain Error, so the route that answers it reads
 * the one authored message (`ATR_CURE_REFUSAL_MESSAGE`) by type, never
 * whatever text a caught error carries. The `code` stays, so every
 * caller that matched on it keeps working. (2026-12-21, census sendError
 * raw-site slice.)
 */
export const ATR_CURE_REFUSAL_MESSAGE =
  "Cannot transition note.status to 'active' without an ATR determination or exemption code. " +
  "Per Reg Z §1026.43(c), creditors must make an ATR determination at or before consummation. " +
  "Call persistAtrDetermination first, or set atrExemptionCode to one of: " +
  "raw_land, business_purpose, commercial_borrower.";

export class AtrDeterminationRequired extends Error {
  readonly code = "ATR_DETERMINATION_REQUIRED" as const;
  constructor() {
    super(ATR_CURE_REFUSAL_MESSAGE);
    this.name = "AtrDeterminationRequired";
  }
}

/**
 * The pre-Leg-3 check, kept for a status → 'active' move that is NOT a first
 * activation (a cure or reactivation from late / delinquent / defaulted /
 * paid_off …), and for a row that does not exist (fails closed). Unchanged
 * semantics: an ATR flag or a recognized code on file (the update's own
 * values override the stored ones), else ATR_DETERMINATION_REQUIRED.
 */
function assertCureHasAtrBasis(
  existing: { atrDeterminationCompleted: boolean | null; atrExemptionCode: string | null } | undefined,
  updates: Partial<InsertNote>,
): void {
  const willHaveAtr =
    updates.atrDeterminationCompleted === true ||
    (updates.atrDeterminationCompleted === undefined && existing?.atrDeterminationCompleted === true);
  // drizzle-zod widens `updates.atrExemptionCode` to unknown (same gap that
  // requires the cast in updateNote's setValues). Narrow to string before the
  // membership check.
  const proposedExemptionRaw = updates.atrExemptionCode ?? existing?.atrExemptionCode ?? null;
  const proposedExemption = typeof proposedExemptionRaw === "string" ? proposedExemptionRaw : null;
  const willHaveExemption =
    proposedExemption !== null &&
    ["raw_land", "business_purpose", "commercial_borrower", "legacy"].includes(proposedExemption);
  if (!willHaveAtr && !willHaveExemption) {
    throw new AtrDeterminationRequired();
  }
}

/**
 * Moving the next payment date under a debit already on its way would put the
 * money on a month the borrower didn't pay. Sending the date the note already
 * has is not a change. The note's row is locked first (see deleteNote).
 */
async function refuseDueDateChangeWhileDebitClears(
  tx: PrimaryDb,
  id: number,
  organizationId: number | undefined,
  updates: Partial<InsertNote>,
): Promise<void> {
  if (updates.nextPaymentDate === undefined) return;
  const [note] = await tx
    .select({ id: notes.id, organizationId: notes.organizationId, nextPaymentDate: notes.nextPaymentDate })
    .from(notes)
    .where(and(eq(notes.id, id), organizationId === undefined ? undefined : eq(notes.organizationId, organizationId), liveNote()))
    .for("update");
  const day = (d: Date | null) => d && d.toISOString().slice(0, 10);
  if (!note || day(note.nextPaymentDate) === day(updates.nextPaymentDate && new Date(updates.nextPaymentDate))) return;
  const { noteIdsWithDebitClearing, DebitClearingRefusal } = await import("../services/notes/clearingDebits");
  if ((await noteIdsWithDebitClearing(note.organizationId, note.id, tx)).size > 0) throw new DebitClearingRefusal("change_due_date");
}

export const noteRepo = {
  // Notes (Financing)
  async getNotes(this: DatabaseStorage, orgId: number): Promise<Note[]> {
    // Audit F-10-2: was unbounded (OOM risk on a large note book). Bounded with
    // a LOUD cap — truncation is logged, never silent.
    const rows = await db.select().from(notes)
      .where(and(eq(notes.organizationId, orgId), liveNote()))
      .orderBy(desc(notes.createdAt))
      .limit(LIST_READ_CAP + 1);
    return capListRead(rows, LIST_READ_CAP, "getNotes", orgId);
  },

  async getNote(this: DatabaseStorage, orgId: number, id: number): Promise<Note | undefined> {
    const [note] = await db.select().from(notes)
      .where(and(eq(notes.organizationId, orgId), eq(notes.id, id), liveNote()));
    return note;
  },

  async getNoteByAccessToken(this: DatabaseStorage, accessToken: string): Promise<Note | undefined> {
    const [note] = await db.select().from(notes)
      .where(and(eq(notes.accessToken, accessToken), liveNote()));
    return note;
  },

  async createNote(
    this: DatabaseStorage,
    noteData: InsertNote,
    opts?: {
      /**
       * The CSV book-import entry marker (ruling R1). ONLY importNotesFromCSV
       * (server/services/importExport.ts) sets it: it is the one path allowed
       * to land `legacy` — grandfathering the pre-0099 book by construction.
       */
      viaImport?: boolean;
      /** recorded_by on the activation_gate_passed record (the session user, when a route has one). */
      recordedBy?: string;
    },
  ): Promise<Note> {
    // Reg-Z §1026.43 hard gate (Workstream A), now the Notes V2 Leg 3
    // activation gate (server/services/notes/originationGate.ts).
    //
    // A note row inserted with status='active' must pass the gate for the
    // would-be row: an ATR determination that is ON RECORD (a payload that
    // passes validateAtrDetermination, with the completed flag exactly true —
    // the bare flag alone no longer passes, founder decision 2026-11-05 §3.2)
    // or an exemption code the facts support, plus the seller-scoped counter
    // and creditor-threshold checks. A draft has no id, so it cannot have an
    // origination-facts or RMLO record of its own: no exclusion is claimed on
    // create and the terms checks do not fire. On a pass, the note and its
    // activation_gate_passed record are written in ONE transaction.
    //
    // The DB CHECK constraint (notes_atr_origination_gate, migration 0099)
    // still backstops the ATR half at the data layer.
    //
    // 'legacy' (ruling R1) may only be newly written by the CSV book import
    // (opts.viaImport) — on ANY status, because a stored legacy code skips the
    // activation gate later (updateNote), so a pending legacy draft would be a
    // gate-free route to 'active'. Imported legacy rows never reach the gate.
    // Servicing surfaces still flag 'legacy' for retroactive review; it is not
    // evidence of compliance.
    // A note may only point at its own organization's lead, property and deal
    // (tenancy audit TEN-2): the reports join through these columns.
    await assertOwnedReferences(noteData.organizationId, noteReferences(noteData));

    const requestedStatus = noteData.status ?? "active";
    let gate: typeof import("../services/notes/originationGate") | null = null;
    let activationInstant: Date | null = null;
    if (noteData.atrExemptionCode === "legacy" && opts?.viaImport !== true) {
      const { ActivationRefused } = await import("../services/notes/originationGate");
      throw new ActivationRefused([
        {
          check: "legacy_claimed",
          element: "exemptionCode",
          message:
            "The legacy exemption code is reserved for notes imported from the pre-gate book. It cannot be claimed for a new note.",
          curingFact:
            "Record an ability-to-repay determination under 12 CFR 1026.43(c), or a raw_land, business_purpose or commercial_borrower exemption the recorded facts support.",
        },
      ]);
    }
    const grandfatheredImport = noteData.atrExemptionCode === "legacy" && opts?.viaImport === true;
    if (requestedStatus === "active" && !grandfatheredImport) {
      gate = await import("../services/notes/originationGate");
      activationInstant = clock.now();
      // Count-independent refusals (ATR basis, unknown codes, bare flag)
      // are decided here, before any database round-trip.
      gate.preflightActivation(
        gate.impliedGateFacts(noteData.organizationId, gateNoteFromDraft(noteData), activationInstant.toISOString()).facts,
      );
    }

    // Calculate amortization if not provided
    let amortization: typeof notes.$inferInsert["amortizationSchedule"] = noteData.amortizationSchedule;
    if (!amortization && noteData.originalPrincipal && noteData.interestRate && noteData.termMonths) {
      const principal = Number(noteData.originalPrincipal);
      const rate = Number(noteData.interestRate);
      const term = noteData.termMonths;
      const payment = Number(noteData.monthlyPayment) || calculateMonthlyPayment(principal, rate, term);
      amortization = calculateAmortizationSchedule(
        principal,
        rate,
        term,
        payment,
        new Date(noteData.startDate),
        noteData.firstPaymentDate ? new Date(noteData.firstPaymentDate) : null,
      );
      // A note that enters the book already seasoned: the installments due
      // before its stated next payment were paid before it got here.
      if (noteData.nextPaymentDate) {
        amortization = markRowsPaidBefore(amortization, new Date(noteData.nextPaymentDate));
      }
    }

    // Maturity is the due date of the LAST scheduled payment, on the same
    // anchor the schedule uses (LWALK-OBS-1). start + term was right only
    // when the first payment fell one month after the start: with a later
    // first payment it landed before the final row, so the portfolio
    // projection (which stops at maturity) dropped the last payment and the
    // forecaster flagged the second-to-last as the balloon.
    const maturityDate = scheduledDueDate(
      {
        startDate: new Date(noteData.startDate),
        firstPaymentDate: noteData.firstPaymentDate ? new Date(noteData.firstPaymentDate) : null,
      },
      noteData.termMonths,
    );

    // Generate access token for borrower portal. SECURITY (2026-07 audit):
    // this token is the borrower portal's primary authenticator (loan PII,
    // balances, payments) — it MUST be CSPRNG. The old Date.now() +
    // Math.random() form was predictable/enumerable.
    //
    // Always minted here, never taken from the caller (risk-auth audit AUTH-9,
    // #1099): a create body could name its own token ("42"), and the unique
    // constraint made each attempt an existence test for other tokens.
    const accessToken = `note_${randomBytes(32).toString("hex")}`;

    // updatedAt has a DB default but drizzle's $inferInsert types it as
    // required; set it explicitly (equivalent to the default) so the value
    // object satisfies the insert type.
    // TODO(tsc): drizzle-zod (0.8) mis-infers the `atrDetermination` jsonb
    // column (its $type is `{…} | null`) as the loose recursive `Json` type
    // instead of the column's `$type` shape, so InsertNote['atrDetermination']
    // is wider than the column accepts. Schema is frozen; narrow back to the
    // column's own insert type (the runtime value already conforms — it is
    // validated by insertNoteSchema before reaching here).
    const insertValues: typeof notes.$inferInsert = {
      ...noteData,
      atrDetermination: noteData.atrDetermination as typeof notes.$inferInsert["atrDetermination"],
      // Same drizzle-zod inference gap as atrDetermination — narrow back to
      // the column's typed enum-or-null. Runtime values are validated by the
      // route-layer Zod schema before reaching the repo.
      atrExemptionCode: noteData.atrExemptionCode as typeof notes.$inferInsert["atrExemptionCode"],
      currentBalance: noteData.currentBalance || noteData.originalPrincipal,
      amortizationSchedule: amortization,
      maturityDate: maturityDate,
      // A stated next payment date is kept. This always wrote the first payment
      // date, so a loan imported mid-life read as late since its first month.
      // An explicit null (a paid-off note) stays null.
      nextPaymentDate: noteData.nextPaymentDate === undefined ? noteData.firstPaymentDate : noteData.nextPaymentDate,
      accessToken,
      updatedAt: clock.now(),
    };
    let newNote: Note;
    if (gate !== null && activationInstant !== null) {
      const activeGate = gate;
      const instant = activationInstant;
      newNote = await withTransaction(async (tx) => {
        const detail = await activeGate.evaluateActivation(tx, {
          organizationId: noteData.organizationId,
          note: gateNoteFromDraft(noteData),
          activationInstant: instant,
        });
        const [row] = await tx.insert(notes).values(insertValues).returning();
        await activeGate.recordActivationGatePassed(tx, {
          organizationId: noteData.organizationId,
          noteId: row.id,
          recordedBy: opts?.recordedBy?.trim() || "system:noteRepo.createNote",
          detail,
        });
        return row;
      });
    } else {
      [newNote] = await db.insert(notes).values(insertValues).returning();
    }

    await this.logActivity({
      organizationId: noteData.organizationId,
      action: "created",
      entityType: "note",
      entityId: newNote.id,
      description: `Note created for $${noteData.originalPrincipal}`,
    });

    return newNote;
  },

  async updateNote(
    this: DatabaseStorage,
    id: number,
    updates: Partial<InsertNote>,
    organizationId?: number,
    opts?: { /** recorded_by on the activation_gate_passed record. */ recordedBy?: string },
  ): Promise<Note> {
    const conditions = [eq(notes.id, id)];
    if (organizationId) conditions.push(eq(notes.organizationId, organizationId));

    // Re-pointing a note at a lead, property or deal: only its own
    // organization's (tenancy audit TEN-2). The owning org is the note's own,
    // read from the row when the caller did not pass it.
    const refs = noteReferences(updates);
    if (refs.some((r) => r.id !== null && r.id !== undefined)) {
      const [owner] = await db.select({ organizationId: notes.organizationId }).from(notes).where(and(...conditions, liveNote())).limit(1);
      if (owner) await assertOwnedReferences(owner.organizationId, refs);
    }

    // Ruling R1: `legacy` can never be newly claimed on an update — a stored
    // legacy code skips the activation gate, so writing one onto a pending
    // note would be a gate-free route to 'active'. (The PUT route's strict
    // schema already excludes every ATR field; this closes the repo method.)
    if (updates.atrExemptionCode === "legacy") {
      const [stored] = await db
        .select({ atrExemptionCode: notes.atrExemptionCode })
        .from(notes)
        .where(and(...conditions, liveNote()))
        .limit(1);
      if (stored?.atrExemptionCode !== "legacy") {
        const { ActivationRefused } = await import("../services/notes/originationGate");
        throw new ActivationRefused([
          {
            check: "legacy_claimed",
            element: "exemptionCode",
            message:
              "The legacy exemption code is reserved for notes imported from the pre-gate book. It cannot be newly claimed on an existing note.",
            curingFact:
              "Record an ability-to-repay determination under 12 CFR 1026.43(c), or a raw_land, business_purpose or commercial_borrower exemption the recorded facts support.",
          },
        ]);
      }
    }

    // Type the payload as drizzle's own update-set source. atrDetermination is
    // narrowed back to the column's type — see TODO(tsc) in createNote: a
    // drizzle-zod inference gap widens InsertNote['atrDetermination'] to `Json`.
    const setValues: PgUpdateSetSource<typeof notes> = {
      ...omitProtectedFields(updates),
      atrDetermination: updates.atrDetermination as typeof notes.$inferInsert["atrDetermination"],
      // Same drizzle-zod inference workaround as createNote — narrow to the
      // column's typed enum-or-null. Route-layer Zod validates before this.
      atrExemptionCode: updates.atrExemptionCode as typeof notes.$inferInsert["atrExemptionCode"],
      updatedAt: clock.now(),
    };

    // Reg-Z §1026.43 hard gate on status transitions to 'active'.
    //
    // FIRST activation (stored 'pending' → 'active') runs the Notes V2 Leg 3
    // activation gate on the would-be row, inside the same transaction as the
    // UPDATE (the row is locked FOR UPDATE; the activation_gate_passed record
    // commits or rolls back with it). A stored 'legacy' code is grandfathered
    // (R1) and skips the gate. Any other prior status moving to 'active' is a
    // servicing cure or reactivation, not a consummation: it keeps the
    // pre-Leg-3 check (an ATR flag or a recognized code on file) so the
    // failure is an actionable error instead of a Postgres 23514 violation.
    if (updates.status === "active") {
      return withTransaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(notes)
          .where(and(...conditions, liveNote()))
          .limit(1)
          .for("update");
        await refuseDueDateChangeWhileDebitClears(tx, id, organizationId, updates);
        if (existing && existing.status === "pending") {
          const effectiveCode = updates.atrExemptionCode !== undefined ? updates.atrExemptionCode : existing.atrExemptionCode;
          if (!(effectiveCode === "legacy" && existing.atrExemptionCode === "legacy")) {
            const { assertActivationAllowed } = await import("../services/notes/originationGate");
            await assertActivationAllowed(tx, {
              organizationId: existing.organizationId,
              note: {
                id: existing.id,
                owningEntity: updates.owningEntity !== undefined ? updates.owningEntity : existing.owningEntity,
                startDate: updates.startDate !== undefined ? new Date(updates.startDate) : existing.startDate,
                atrDetermination: updates.atrDetermination !== undefined ? updates.atrDetermination : existing.atrDetermination,
                atrDeterminationCompleted:
                  updates.atrDeterminationCompleted !== undefined
                    ? updates.atrDeterminationCompleted
                    : existing.atrDeterminationCompleted,
                atrExemptionCode: effectiveCode,
              },
              recordedBy: opts?.recordedBy?.trim() || "system:noteRepo.updateNote",
              activationInstant: clock.now(),
            });
          }
        } else {
          assertCureHasAtrBasis(existing, updates);
        }
        const [updated] = await tx.update(notes)
          .set(setValues)
          .where(and(...conditions))
          .returning();
        return updated;
      });
    }

    const write = async (executor: Pick<PrimaryDb, "update">) => {
      const [updated] = await executor.update(notes)
        .set(setValues)
        .where(and(...conditions))
        .returning();
      return updated;
    };
    if (updates.nextPaymentDate === undefined) return write(db);
    return withTransaction(async (tx) => {
      await refuseDueDateChangeWhileDebitClears(tx, id, organizationId, updates);
      return write(tx);
    });
  },

  /**
   * Soft delete (founder ruling 2026-12-15): the note leaves every book read
   * (`liveNote()`), but the row — and the payment ledger that references it —
   * stays. Payments are never cascade-deleted; the FK is ON DELETE RESTRICT
   * (migration 0330). Returns false when no live note matched (absent, other
   * org, or already deleted).
   *
   * Throws DebitClearingRefusal while an autopay debit on the note is clearing.
   * Autopay writes its claim first and then reads the note, so with the row
   * locked here one of the two always sees the other.
   */
  async deleteNote(this: DatabaseStorage, id: number, organizationId: number, deletedBy?: string | null): Promise<boolean> {
    const now = clock.now();
    const { noteIdsWithDebitClearing, DebitClearingRefusal } = await import("../services/notes/clearingDebits");
    return withTransaction(async (tx) => {
      const [locked] = await tx.select({ id: notes.id }).from(notes)
        .where(and(eq(notes.id, id), eq(notes.organizationId, organizationId), liveNote()))
        .for("update");
      if (!locked) return false;
      if ((await noteIdsWithDebitClearing(organizationId, id, tx)).size > 0) throw new DebitClearingRefusal("delete_note");
      await tx.update(notes).set({ deletedAt: now, deletedBy: deletedBy ?? null, updatedAt: now })
        .where(and(eq(notes.id, id), eq(notes.organizationId, organizationId), liveNote()));
      return true;
    });
  },

  /**
   * Hard delete of a seeder-recorded SAMPLE note (sample clear only). Never
   * touches payments: a sample note someone has posted a payment against is
   * refused by the RESTRICT foreign key, and the caller keeps it. So is one
   * with an autopay debit clearing, whose record would go with the note.
   */
  async purgeSampleNote(this: DatabaseStorage, id: number, organizationId: number): Promise<void> {
    const { noteIdsWithDebitClearing, DebitClearingRefusal } = await import("../services/notes/clearingDebits");
    await withTransaction(async (tx) => {
      const thisNote = and(eq(notes.id, id), eq(notes.organizationId, organizationId));
      await tx.select({ id: notes.id }).from(notes).where(thisNote).for("update");
      if ((await noteIdsWithDebitClearing(organizationId, id, tx)).size > 0) throw new DebitClearingRefusal("delete_note");
      await tx.delete(notes).where(thisNote);
    });
  },

  async getNoteCount(this: DatabaseStorage, orgId: number): Promise<number> {
    const [result] = await db.select({ count: count() }).from(notes)
      .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()));
    return result?.count || 0;
  },

  async getActiveNotesValue(this: DatabaseStorage, orgId: number): Promise<number> {
    const [result] = await db.select({ total: sum(notes.currentBalance) }).from(notes)
      .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()));
    return Number(result?.total) || 0;
  },

  // Payments
  async getPayments(this: DatabaseStorage, orgId: number, noteId?: number): Promise<Payment[]> {
    if (noteId) {
      return await db.select().from(payments)
        .where(and(eq(payments.organizationId, orgId), eq(payments.noteId, noteId)))
        .orderBy(desc(payments.paymentDate))
        .limit(2000);
    }
    return await db.select().from(payments)
      .where(eq(payments.organizationId, orgId))
      .orderBy(desc(payments.paymentDate))
      .limit(5000);
  },

};

export type NoteRepo = typeof noteRepo;

/**
 * First step of "Clear data": every note leaves the book at once, before any
 * row is deleted. Autopay takes no new payment on a deleted note, so a debit
 * can't start between the check and the deletes. Throws DebitClearingRefusal,
 * with nothing changed, while a debit on any of the notes is clearing.
 */
export async function retireNotesBeforeClear(organizationId: number): Promise<void> {
  const { noteIdsWithDebitClearing, DebitClearingRefusal } = await import("../services/notes/clearingDebits");
  await withTransaction(async (tx) => {
    const now = clock.now();
    await tx.update(notes).set({ deletedAt: now, updatedAt: now }).where(and(eq(notes.organizationId, organizationId), liveNote()));
    if ((await noteIdsWithDebitClearing(organizationId, undefined, tx)).size > 0) throw new DebitClearingRefusal("clear_records");
  });
}

/** Anything that can open a transaction: the pool, or a transaction (a savepoint). */
type SlotExecutor = Pick<typeof db, "transaction">;

/**
 * Put `sessionId` in the note's `pendingCheckoutSessionId` and return the
 * session it replaced (null when the slot was empty, or when no such note
 * exists in this org), in one transaction.
 *
 * The note row is locked (`FOR UPDATE`) before the slot is read, so a second
 * writer waits for the first to commit and then reads the first's session
 * as the one it replaced. Without the lock, both read the slot as it was
 * before either wrote.
 *
 * This is the ONE place a session id enters the slot
 * (`cardCheckoutGuard.test.ts` scans the server for any other). Re-exported
 * from `server/services/borrower/cardCheckoutGuard.ts`, where the routes take it.
 */
export async function swapCardCheckoutSlot(
  noteId: number,
  organizationId: number,
  sessionId: string,
  executor: SlotExecutor = db,
): Promise<string | null> {
  return executor.transaction(async (tx) => {
    const [row] = await tx
      .select({ replaced: notes.pendingCheckoutSessionId })
      .from(notes)
      .where(and(eq(notes.id, noteId), eq(notes.organizationId, organizationId), liveNote()))
      .for("update");
    if (!row) return null;
    await tx
      .update(notes)
      .set({ pendingCheckoutSessionId: sessionId, updatedAt: clock.now() })
      .where(and(eq(notes.id, noteId), eq(notes.organizationId, organizationId)));
    return row.replaced ?? null;
  });
}


/**
 * Name `to` as the payment link that is out for the note, only while the note
 * still names `from`. False means somebody else changed it first: the caller's
 * own link was never named, so the caller turns it off.
 */
export async function movePaymentLinkSlot(
  noteId: number,
  organizationId: number,
  from: string | null,
  to: string | null,
): Promise<boolean> {
  const moved = await db
    .update(notes)
    .set({ paymentLinkId: to, updatedAt: clock.now() })
    .where(
      and(
        eq(notes.id, noteId),
        eq(notes.organizationId, organizationId),
        from === null ? isNull(notes.paymentLinkId) : eq(notes.paymentLinkId, from),
        liveNote(),
      ),
    )
    .returning({ id: notes.id });
  return moved.length > 0;
}
