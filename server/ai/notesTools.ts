/**
 * Pax note tool family (Note promised bar item (c) — gap-sheet item N6).
 *
 * The note book already had `get_notes` (the two-book read, HYB-DEF-5/6),
 * but the ACQUISITION side of the loop — the pipeline an investor works
 * before a note is on book, the delinquency ladder for a note that stops
 * paying, and the workout analyses the operator has run — had no Pax
 * object tools. These tools wrap the SAME surfaces the REST routes use:
 *   - pipeline: the `note_acquisitions` rows behind
 *     GET /api/note-acquisitions (routes-note-acquisitions.ts), org-pinned.
 *   - ladder: `buildLadderView` (server/services/notes/delinquencyLadder),
 *     the builder behind GET /api/notes/:id/delinquency-ladder.
 *   - workout: `listWorkoutRuns` (server/services/notes/workoutAnalysis),
 *     the recorded runs behind the note's workout screen. Pax reads runs
 *     the operator already made — it never runs the engine itself, because
 *     a run's inputs are the operator's stated assumptions.
 *   - stage move: the same org-scoped stage write as
 *     PATCH /api/note-acquisitions/:id, minus the one stage that is not a
 *     move at all: "on_book" is the Promote door, which CREATES the
 *     acquired note from funding terms the operator enters. A stage move
 *     never promotes, and a promoted (on_book) row is archived — it does
 *     not move again.
 *
 * NOT here, by design (FD5): borrower contact of any kind — no reminder,
 * no payoff letter, no lien release, no notice. Those are sends or
 * documents the operator issues from the note's own screens. The
 * 1099-INT and S-1 fences are untouched. Nothing here charges anything:
 * a stage move records where the operator's own diligence stands.
 *
 * Support switch: BOTH. The four reads carry *_view variants on
 * executeSupportTool (supportAgent.ts) dispatching to these same shared
 * helpers — the land/commercial pattern — with resolver dispositions
 * recorded in scripts/resolver-dispositions.json (variant ×4;
 * write-pinned-absent for the stage move: writes never get a support
 * variant).
 *
 * Servicing arrangement (2026-12-04): `set_note_servicing_arrangement`
 * records who services ONE acquired note. That value is the operator's own
 * declaration and it decides whether AcreOS prepares periodic statements
 * for the note, so Pax never records it on its own word: the tool is in
 * APPROVAL_REQUIRED_TOOLS and only ever runs on the replay of an ask a
 * signed-in person approved. The write itself is the route's writer
 * (server/services/notes/servicingArrangement.ts), which appends the
 * provenance row naming who declared it and what it replaced.
 *
 * The organization always comes from the session (`orgId`), never from a
 * model-supplied argument.
 */
import { and, count, desc, eq } from "drizzle-orm";
import { acquiredNotes, noteAcquisitions, NOTE_ACQUISITION_STAGES, type NoteAcquisitionStage } from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import {
  SERVICING_ARRANGEMENT_EFFECT,
  SERVICING_ARRANGEMENT_OPTIONS,
  isServicingArrangement,
  servicingArrangementLabel,
} from "@shared/notes/servicingArrangement";
import { clock } from "../utils/clock";

export type NotesToolOutcome = { ok: true; data: Record<string, unknown> } | { ok: false; refusal: RefusalParts };

const LIST_CAP = 100;

const PIPELINE_NOT_COVERED =
  "It does not include notes already on the book (ask for your notes to see the serviced and acquired books), tape imports that were never saved as pipeline items, or any other account's pipeline.";
const LADDER_NOT_COVERED =
  "It does not include serviced notes this account originated (the ladder tracks the acquired book), borrower contact of any kind, or any other account's notes. A stage shown here is the note's recorded aging — it is not a notice to the borrower, and nothing has been sent.";
const WORKOUT_NOT_COVERED =
  "It does not include serviced notes, analyses for any other account's notes, or a fresh calculation: a workout run's figures are only as good as the inputs the operator stated when they ran it.";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(v: unknown): string | null {
  return typeof v === "string" && UUID_RE.test(v.trim()) ? v.trim() : null;
}

const badAcquisitionId = (): NotesToolOutcome => ({
  ok: false,
  refusal: {
    what: "That is not a pipeline item identifier",
    why: "Pipeline items are identified by the long identifier from the pipeline list, not a name or an address",
    unlock: "Ask me to list your note acquisition pipeline and use the identifier it shows",
  },
});

const noAcquisition = (): NotesToolOutcome => ({
  ok: false,
  refusal: {
    what: "No pipeline item with that identifier is in this account",
    why: "It may have been removed, or the identifier came from another account's list",
    unlock: "Ask me to list your note acquisition pipeline and pick the item you mean",
  },
});

const badNoteId = (): NotesToolOutcome => ({
  ok: false,
  refusal: {
    what: "That is not an acquired-note identifier",
    why: "Acquired notes are identified by the long identifier from your notes list; a whole number belongs to a serviced note, which this tool does not read",
    unlock: "Ask me for your notes and use the acquired note's identifier",
  },
});

const noAcquiredNote = (): NotesToolOutcome => ({
  ok: false,
  refusal: {
    what: "No acquired note with that identifier is in this account",
    why: "It may have been paid off and removed, or the identifier came from another account's list",
    unlock: "Ask me for your notes and pick the acquired one you mean",
  },
});

type AcquisitionRow = typeof noteAcquisitions.$inferSelect;

function shapeAcquisition(row: AcquisitionRow) {
  return {
    id: row.id,
    payerName: row.payerName,
    stage: row.stage,
    sourcedFrom: row.sourcedFrom ?? null,
    propertyCity: row.propertyAddress?.city ?? null,
    propertyState: row.propertyAddress?.state ?? null,
    proposedFaceValueCents: row.proposedFaceValueCents ?? null,
    proposedAcquisitionPriceCents: row.proposedAcquisitionPriceCents ?? null,
    bpoValueCents: row.bpoValueCents ?? null,
    interestRateBps: row.interestRateBps ?? null,
    termMonths: row.termMonths ?? null,
    fundingPool: row.fundingPoolId ?? null,
    promotedToNoteId: row.promotedToNoteId ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

async function loadAcquisition(orgId: number, acquisitionId: unknown) {
  const id = uuid(acquisitionId);
  if (id === null) return "bad_id" as const;
  const { db } = await import("../db");
  const [row] = await db
    .select()
    .from(noteAcquisitions)
    .where(and(eq(noteAcquisitions.id, id), eq(noteAcquisitions.organizationId, orgId)))
    .limit(1);
  return row ?? null;
}

async function loadAcquiredNote(orgId: number, noteId: unknown) {
  const id = uuid(noteId);
  if (id === null) return "bad_id" as const;
  const { db } = await import("../db");
  const [row] = await db
    .select()
    .from(acquiredNotes)
    .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
    .limit(1);
  return row ?? null;
}

/** This account's note-acquisition pipeline, most recently updated first. */
export async function paxGetNoteAcquisitions(orgId: number, args: { stage?: string }): Promise<NotesToolOutcome> {
  const { db } = await import("../db");
  const stage = typeof args.stage === "string" ? args.stage.trim() : "";
  const stageFilter = (NOTE_ACQUISITION_STAGES as readonly string[]).includes(stage) ? (stage as NoteAcquisitionStage) : null;
  const conditions = [eq(noteAcquisitions.organizationId, orgId)];
  if (stageFilter) conditions.push(eq(noteAcquisitions.stage, stageFilter));
  const rows = await db
    .select()
    .from(noteAcquisitions)
    .where(and(...conditions))
    .orderBy(desc(noteAcquisitions.updatedAt))
    .limit(LIST_CAP + 1);
  const shown = rows.slice(0, LIST_CAP);
  const capped = rows.length > LIST_CAP;
  // Stage totals are a SQL aggregate over the whole pipeline, never a
  // count of the capped list above (the paxBookCountsAreWhole rule).
  const stageCounts = await db
    .select({ stage: noteAcquisitions.stage, n: count() })
    .from(noteAcquisitions)
    .where(eq(noteAcquisitions.organizationId, orgId))
    .groupBy(noteAcquisitions.stage);
  const totalInPipeline = stageCounts.reduce((a, r) => a + Number(r.n), 0);
  return {
    ok: true,
    data: {
      coverage:
        `Coverage: this account's note-acquisition pipeline only — ${totalInPipeline} item${totalInPipeline === 1 ? "" : "s"} in the pipeline` +
        (stageFilter ? `, ${shown.length} shown at stage ${stageFilter}` : `, ${shown.length} shown, most recently updated first`) +
        `. ` +
        PIPELINE_NOT_COVERED +
        (capped ? ` The list is capped at ${LIST_CAP}; more exist.` : ""),
      stageCounts: Object.fromEntries(stageCounts.map((r) => [r.stage, Number(r.n)])),
      acquisitions: shown.map(shapeAcquisition),
    },
  };
}

/** One pipeline item, with its diligence checklist and the operator's notes. */
export async function paxGetNoteAcquisition(orgId: number, acquisitionId: unknown): Promise<NotesToolOutcome> {
  const row = await loadAcquisition(orgId, acquisitionId);
  if (row === "bad_id") return badAcquisitionId();
  if (!row) return noAcquisition();
  return {
    ok: true,
    data: {
      coverage:
        "Coverage: ONE pipeline item in THIS account, with the diligence checklist and internal notes recorded on it. " +
        PIPELINE_NOT_COVERED,
      acquisition: {
        ...shapeAcquisition(row),
        propertyAddress: row.propertyAddress ?? null,
        bpoOrderedAt: row.bpoOrderedAt ?? null,
        bpoReceivedAt: row.bpoReceivedAt ?? null,
        diligenceChecklist: row.diligenceChecklist ?? null,
        internalNotes: row.internalNotes ?? null,
        createdAt: row.createdAt ?? null,
      },
    },
  };
}

/** The delinquency ladder for one acquired note in this account. */
export async function paxGetNoteDelinquencyLadder(orgId: number, noteId: unknown): Promise<NotesToolOutcome> {
  const id = uuid(noteId);
  if (id === null) return badNoteId();
  const { buildLadderView } = await import("../services/notes/delinquencyLadder");
  const view = await buildLadderView(orgId, id);
  if (!view) return noAcquiredNote();
  return {
    ok: true,
    data: {
      coverage:
        "Coverage: the delinquency ladder for ONE acquired note in THIS account — its aging stage derived live from its next payment date, beside the stages recorded as it aged. " +
        LADDER_NOT_COVERED,
      noteId: view.noteId,
      onLadder: view.onLadder,
      reason: view.reason,
      current: view.current,
      recordedStages: view.recorded.map((r) => ({ stage: r.stage, label: r.label, priorStage: r.priorStage, eventDate: r.eventDate })),
      disagreement: view.disagreement,
      defaultReviewRecorded: view.defaultReview !== null,
      escalates: view.escalates,
    },
  };
}

/** The workout analyses recorded for one acquired note — latest run in full. */
export async function paxGetNoteWorkoutAnalysis(orgId: number, noteId: unknown): Promise<NotesToolOutcome> {
  const note = await loadAcquiredNote(orgId, noteId);
  if (note === "bad_id") return badNoteId();
  if (!note) return noAcquiredNote();
  const { listWorkoutRuns } = await import("../services/notes/workoutAnalysis");
  const runs = await listWorkoutRuns(orgId, note.id);
  const latest = runs.at(-1) ?? null;
  return {
    ok: true,
    data: {
      coverage:
        "Coverage: the workout analyses RECORDED for ONE acquired note in THIS account — runs the operator made on the note's workout screen from inputs they stated. " +
        WORKOUT_NOT_COVERED,
      noteId: note.id,
      noteNumber: note.noteNumber,
      status: note.status,
      runsRecorded: runs.length,
      latestRun: latest
        ? {
            runId: latest.runId,
            asOf: latest.asOf,
            recordedAt: latest.recordedAt,
            engineVersion: latest.engineVersion,
            status: latest.result.status,
            refusedFor: latest.result.refusedFor,
            paths: latest.result.paths.map((p) => ({
              path: p.path,
              label: p.label,
              status: p.status,
              npvCents: p.status === "computed" ? p.npvCents : null,
            })),
          }
        : null,
      noRunsNote: latest
        ? null
        : "No workout analysis has been run for this note yet. A run is made on the note's workout screen, where the operator states the inputs (discount rate, arrears, timelines, costs); Pax reads recorded runs and does not invent inputs.",
    },
  };
}

/**
 * Move one pipeline item to a new stage — the same org-scoped stage write
 * as PATCH /api/note-acquisitions/:id. Two fences the route's raw PATCH
 * does not need but a conversational door does:
 *   - "on_book" is refused: that stage is the Promote door, which creates
 *     the acquired note from funding terms. A stage move never creates a
 *     note, so it never lands a row on on_book.
 *   - an on_book row does not move: it is the archived record of a
 *     completed promotion, linked to its note.
 */
export async function paxMoveNoteAcquisitionStage(
  orgId: number,
  args: { acquisition_id?: unknown; stage?: unknown },
): Promise<NotesToolOutcome & { receipt?: { before: unknown; after: unknown; description: string } }> {
  const stage = typeof args.stage === "string" ? args.stage.trim() : "";
  if (!(NOTE_ACQUISITION_STAGES as readonly string[]).includes(stage)) {
    return {
      ok: false,
      refusal: {
        what: "That is not a pipeline stage",
        why: `Stages are: ${NOTE_ACQUISITION_STAGES.join(", ")}`,
        unlock: "Name one of those stages and ask again",
      },
    };
  }
  const target = stage as NoteAcquisitionStage;
  if (target === "on_book") {
    return {
      ok: false,
      refusal: {
        what: "That stage was not set",
        why: "On book is not a stage move — it is the promotion that creates the acquired note from the funding terms, and it happens on the pipeline item's own screen",
        unlock: "Open the pipeline item and use Promote when the note is funded; ask me to move it to any earlier stage instead",
      },
    };
  }
  const row = await loadAcquisition(orgId, args.acquisition_id);
  if (row === "bad_id") return badAcquisitionId();
  if (!row) return noAcquisition();
  if (row.stage === "on_book") {
    return {
      ok: false,
      refusal: {
        what: "That pipeline item no longer moves",
        why: "It was promoted to an acquired note, so the pipeline row is the archived record of that promotion",
        unlock: "Work the note itself from your notes list; the pipeline item stays as its record",
      },
    };
  }
  if (row.stage === target) {
    return {
      ok: true,
      data: {
        message: `That item is already at ${target}; nothing changed.`,
        acquisitionId: row.id,
        alreadyAtStage: true,
        acquisition: shapeAcquisition(row),
      },
    };
  }
  const { db } = await import("../db");
  const [updated] = await db
    .update(noteAcquisitions)
    .set({ stage: target, updatedAt: clock.now() })
    .where(and(eq(noteAcquisitions.id, row.id), eq(noteAcquisitions.organizationId, orgId)))
    .returning();
  if (!updated) return noAcquisition();
  return {
    ok: true,
    data: {
      message: `Moved the pipeline item for ${row.payerName} from ${row.stage} to ${target}. This records where the operator's diligence stands — nothing was sent to the seller or the borrower.`,
      acquisitionId: row.id,
      alreadyAtStage: false,
      acquisition: shapeAcquisition(updated),
    },
    receipt: {
      before: { acquisitionId: row.id, stage: row.stage },
      after: { acquisitionId: row.id, stage: target },
      description: `Moved note acquisition ${row.id} (${row.payerName}) from stage ${row.stage} to ${target}`,
    },
  };
}

/**
 * Record who services one acquired note — the approved replay only.
 *
 * The caller (executeTool) reaches this only with a human's tap; `userId` is
 * the person who tapped, and the provenance row is written in their name. A
 * call with nobody to name is refused: a declaration needs a declarer.
 */
export async function paxSetNoteServicingArrangement(
  orgId: number,
  userId: string | null | undefined,
  args: { note_id?: unknown; servicing_arrangement?: unknown },
): Promise<NotesToolOutcome> {
  const next = typeof args.servicing_arrangement === "string" ? args.servicing_arrangement.trim() : args.servicing_arrangement;
  if (!isServicingArrangement(next)) {
    return {
      ok: false,
      refusal: {
        what: "The servicing arrangement was not changed",
        why: `It has to be one of: ${SERVICING_ARRANGEMENT_OPTIONS.map((o) => `${o.value} (${o.label})`).join("; ")}`,
        unlock: "Say which of those describes who services the note and ask again",
      },
    };
  }
  const noteId = uuid(args.note_id);
  if (noteId === null) return badNoteId();
  if (!userId) {
    return {
      ok: false,
      refusal: {
        what: "The servicing arrangement was not changed",
        why: "Who services a note is the account's own declaration, and there was no signed-in person to record it for",
        unlock: "Sign in and approve the change, or set it on the note's own screen",
      },
    };
  }
  const { setAcquiredNoteServicingArrangement } = await import("../services/notes/servicingArrangement");
  const outcome = await setAcquiredNoteServicingArrangement({
    orgId,
    noteId,
    next,
    actor: userId,
    via: "Pax set_note_servicing_arrangement (approved ask)",
    confidenceBasis: "declared by the signed-in operator, who approved the change Pax prepared",
  });
  if (!outcome) return noAcquiredNote();
  if (!outcome.changed) {
    return {
      ok: true,
      data: {
        message: `That note is already marked "${servicingArrangementLabel(next)}"; nothing changed.`,
        noteId,
        servicingArrangement: next,
        previous: outcome.previous,
        changed: false,
      },
    };
  }
  return {
    ok: true,
    data: {
      message:
        `Recorded as approved: the note is now marked "${servicingArrangementLabel(next)}" (it was "${servicingArrangementLabel(outcome.previous)}"). ` +
        `${SERVICING_ARRANGEMENT_EFFECT} Nothing was sent to the borrower.`,
      noteId,
      servicingArrangement: next,
      previous: outcome.previous,
      changed: true,
    },
  };
}

/** Plain-words converter for the executor. */
export function notesOutcomeToResult(o: NotesToolOutcome): { success: boolean; data?: Record<string, unknown>; refusal?: RefusalParts; error?: string } {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
