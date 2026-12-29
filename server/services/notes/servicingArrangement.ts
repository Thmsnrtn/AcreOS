/**
 * The one writer for who services an acquired note.
 *
 * `acquired_notes.servicing_arrangement` is the operator's own declaration
 * (shared/notes/servicingArrangement.ts); the periodic-statement predicate
 * reads it and skips every note that is not 'self_serviced'. Two doors change
 * it — the per-note PATCH (server/routes-notes.ts) and Pax's
 * `set_note_servicing_arrangement` tool on its approved replay
 * (server/ai/notesTools.ts) — and both call this function, so the change and
 * its append-only provenance row cannot drift between them.
 *
 * The note is looked up AND updated under the caller's organization. A note
 * in another organization reads as "not found" and nothing is written. An
 * unchanged value writes nothing.
 */
import { and, eq } from "drizzle-orm";
import { acquiredNotes, noteFieldObservations } from "@shared/schema";
import type { ServicingArrangement } from "@shared/notes/servicingArrangement";
import { withTransaction } from "../../db";
import { clock } from "../../utils/clock";
import { orgTodayIso } from "../../utils/orgToday";

export interface SetServicingArrangementInput {
  orgId: number;
  noteId: string;
  next: ServicingArrangement;
  /** The signed-in person making the declaration. */
  actor: string;
  /** The door the declaration came through, recorded on the provenance row. */
  via: string;
  /** Why the ledger may treat the value as the operator's own. */
  confidenceBasis: string;
}

export type SetServicingArrangementOutcome = { previous: string; changed: boolean } | null;

export async function setAcquiredNoteServicingArrangement(
  input: SetServicingArrangementInput,
): Promise<SetServicingArrangementOutcome> {
  const { orgId, noteId, next, actor, via, confidenceBasis } = input;
  return withTransaction(async (tx) => {
    const [before] = await tx
      .select({ id: acquiredNotes.id, servicingArrangement: acquiredNotes.servicingArrangement })
      .from(acquiredNotes)
      .where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)))
      .limit(1);
    if (!before) return null;
    if (before.servicingArrangement === next) return { previous: before.servicingArrangement, changed: false };
    await tx
      .update(acquiredNotes)
      .set({ servicingArrangement: next, updatedAt: clock.now() })
      .where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)));
    await tx.insert(noteFieldObservations).values({
      organizationId: orgId,
      noteId,
      field: "servicingArrangement",
      kind: "value",
      value: next,
      source: "edit",
      sourceRef: { via, column: "servicingArrangement", previous: before.servicingArrangement },
      asOf: await orgTodayIso(orgId, clock.now(), tx),
      confidence: "high",
      confidenceBasis,
      decayClass: "years",
      recordedBy: actor,
    });
    return { previous: before.servicingArrangement, changed: true };
  });
}
