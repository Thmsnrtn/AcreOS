/**
 * Changing the steps of a sequence that people are already part-way through.
 *
 * An enrollment holds its place as a number: `current_step` is the number of
 * the last step dealt with, and the next one is the step after it. So a change
 * to the steps and the places of everyone enrolled are one write. The edit
 * dialog used to delete every step and add them again, one request each: an
 * enrollment that came due in between found no step and was marked completed,
 * and a step added or removed early on moved everyone to the wrong message.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  campaignSequences, sequenceEnrollments, sequenceSteps,
  type CampaignSequence, type InsertCampaignSequence, type InsertSequenceStep, type SequenceEnrollment, type SequenceStep,
} from "@shared/schema";
import { db } from "../db";
import { clock } from "../utils/clock";
import { omitProtectedFields } from "../utils/updatePayload";

type StepWords = Omit<InsertSequenceStep, "sequenceId" | "stepNumber">;
/** `id` names the saved step this still is; without one it is a new step. */
export type SequenceStepDraft = StepWords & { id?: number };

/**
 * The enrollment's new place: the last of the steps it has dealt with that is
 * still there. A step added before that place is not sent to it, and no step
 * is sent to it twice; a step added after it is.
 */
function placeAfter(place: number, saved: SequenceStep[], numberOf: ReadonlyMap<number, number>): number {
  return Math.max(0, ...saved.filter((s) => s.stepNumber <= place).map((s) => numberOf.get(s.id) ?? 0));
}

/**
 * One step can't be taken out on its own while people are enrolled. A page
 * opened before the one-save dialog shipped still saves by deleting every step
 * and adding them again: moving people's places with each delete left everyone
 * at the start, so they were sent the sequence again from its first message.
 */
export class StepRemovalRefused extends Error {}

/** Makes the sequence's steps exactly `next(saved)`, in that order, numbered from 1, in one transaction. */
async function changeSteps(
  organizationId: number,
  sequenceId: number,
  next: (saved: SequenceStep[]) => Array<SequenceStepDraft | { id: number }>,
  fields: Partial<InsertCampaignSequence> = {},
  onlyWhenNobodyIsEnrolled = false,
): Promise<CampaignSequence | undefined> {
  return db.transaction(async (tx) => {
    // Also puts two saves of one sequence in line.
    const [sequence] = await tx.update(campaignSequences)
      .set({ ...omitProtectedFields(fields), updatedAt: clock.now() })
      .where(and(eq(campaignSequences.id, sequenceId), eq(campaignSequences.organizationId, organizationId)))
      .returning();
    if (!sequence) return undefined;
    const live = and(eq(sequenceEnrollments.sequenceId, sequence.id), inArray(sequenceEnrollments.status, ["active", "paused"]));
    if (onlyWhenNobodyIsEnrolled) {
      const [enrolled] = await tx.select({ id: sequenceEnrollments.id }).from(sequenceEnrollments).where(live).limit(1);
      if (enrolled) throw new StepRemovalRefused();
    }

    const saved = await tx.select().from(sequenceSteps)
      .where(eq(sequenceSteps.sequenceId, sequence.id))
      .orderBy(asc(sequenceSteps.stepNumber), asc(sequenceSteps.id));
    const savedIds = new Set(saved.map((s) => s.id));
    const numberOf = new Map<number, number>();
    let stepNumber = 0;
    for (const { id, ...words } of next(saved)) {
      stepNumber++;
      // An id that is not one of this sequence's steps is a step someone else
      // removed meanwhile (or never ours): its words are kept as a new step.
      if (id !== undefined && savedIds.has(id) && !numberOf.has(id)) {
        numberOf.set(id, stepNumber);
        await tx.update(sequenceSteps)
          .set({ ...omitProtectedFields(words), stepNumber, updatedAt: clock.now() })
          .where(and(eq(sequenceSteps.id, id), eq(sequenceSteps.sequenceId, sequence.id)));
      } else if ("content" in words) {
        await tx.insert(sequenceSteps).values({ ...(words as StepWords), sequenceId: sequence.id, stepNumber });
      }
    }
    const gone = saved.filter((s) => !numberOf.has(s.id)).map((s) => s.id);
    if (gone.length > 0) {
      await tx.delete(sequenceSteps).where(and(eq(sequenceSteps.sequenceId, sequence.id), inArray(sequenceSteps.id, gone)));
    }

    const places = await tx.selectDistinct({ place: sequenceEnrollments.currentStep }).from(sequenceEnrollments).where(live);
    const moved = places.map(({ place }) => [place, placeAfter(place, saved, numberOf)] as const).filter(([from, to]) => from !== to);
    if (moved.length > 0) {
      // One statement: moving 1 to 2 and then 2 to 3 would move the first people twice.
      const to = sql.join(moved.map(([from, place]) => sql`when ${from} then ${place}::integer`), sql` `);
      await tx.update(sequenceEnrollments)
        .set({ currentStep: sql`case ${sequenceEnrollments.currentStep} ${to} else ${sequenceEnrollments.currentStep} end`, updatedAt: clock.now() })
        .where(and(live, inArray(sequenceEnrollments.currentStep, moved.map(([from]) => from))));
    }
    return sequence;
  });
}

/**
 * A new sequence and its whole list of steps, in one transaction. The dialog
 * used to send the sequence and then one request per step: a failure part-way
 * left a short sequence that was already on, and trying again made a second.
 */
export function createSequenceWithSteps(fields: InsertCampaignSequence, steps: SequenceStepDraft[]): Promise<CampaignSequence> {
  return db.transaction(async (tx) => {
    const [sequence] = await tx.insert(campaignSequences).values(fields).returning();
    await tx.insert(sequenceSteps)
      .values(steps.map(({ id: _notSavedYet, ...words }, i) => ({ ...words, sequenceId: sequence.id, stepNumber: i + 1 })));
    return sequence;
  });
}

/** One save of the edit dialog: the sequence's own fields and its whole list of steps. */
export function saveSequenceWithSteps(
  organizationId: number,
  sequenceId: number,
  fields: Partial<InsertCampaignSequence>,
  steps: SequenceStepDraft[],
): Promise<CampaignSequence | undefined> {
  return changeSteps(organizationId, sequenceId, () => steps, fields);
}

export async function removeStep(organizationId: number, stepId: number, sequenceId?: number): Promise<void> {
  const [step] = await db.select({ sequenceId: sequenceSteps.sequenceId }).from(sequenceSteps)
    .innerJoin(campaignSequences, eq(sequenceSteps.sequenceId, campaignSequences.id))
    .where(and(eq(sequenceSteps.id, stepId), eq(campaignSequences.organizationId, organizationId)));
  if (!step || (sequenceId !== undefined && step.sequenceId !== sequenceId)) return;
  await changeSteps(organizationId, step.sequenceId, (saved) => saved.filter((s) => s.id !== stepId).map((s) => ({ id: s.id })), {}, true);
}

/** The named steps in the order given, then any step not named, as it was. */
export async function reorderSteps(organizationId: number, sequenceId: number, stepIds: number[]): Promise<void> {
  await changeSteps(organizationId, sequenceId, (saved) => {
    const ids = saved.map((s) => s.id);
    const named = stepIds.filter((id, i) => ids.includes(id) && stepIds.indexOf(id) === i);
    return [...named, ...ids.filter((id) => !named.includes(id))].map((id) => ({ id }));
  });
}

/** Where an enrollment stands now, with the steps it is counted against: one statement, so never half of an edit. */
export async function readEnrollmentPlace(
  organizationId: number,
  enrollmentId: number,
): Promise<{ status: SequenceEnrollment["status"]; currentStep: number; steps: SequenceStep[] } | undefined> {
  const rows = await db.select({ status: sequenceEnrollments.status, currentStep: sequenceEnrollments.currentStep, step: sequenceSteps })
    .from(sequenceEnrollments)
    .innerJoin(campaignSequences, eq(sequenceEnrollments.sequenceId, campaignSequences.id))
    .leftJoin(sequenceSteps, eq(sequenceSteps.sequenceId, campaignSequences.id))
    .where(and(eq(sequenceEnrollments.id, enrollmentId), eq(campaignSequences.organizationId, organizationId)))
    .orderBy(asc(sequenceSteps.stepNumber), asc(sequenceSteps.id));
  if (rows.length === 0) return undefined;
  return { status: rows[0].status, currentStep: rows[0].currentStep, steps: rows.flatMap((r) => (r.step ? [r.step] : [])) };
}
