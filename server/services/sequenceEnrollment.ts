/**
 * Starting a follow-up sequence for a lead: when a person enrolls one, and when
 * a sequence is set to take new leads.
 *
 * The automatic start is for seller leads added ONE AT A TIME (founder decision
 * 2026-12-28): a big import could otherwise start hundreds of sequences at
 * once. So nothing listens for "a lead was created". Each place that adds a
 * single lead calls `enrollNewLead` itself, and `callers` in
 * tests/unit/sequenceEnrollment.realdb.test.ts lists them. Imports, the public
 * API and curb or photo captures (which have no owner's name yet) do not.
 */
import type { CampaignSequence, Lead, SequenceEnrollment } from "@shared/schema";
import { insertSequenceEnrollmentSchema } from "@shared/schema";
import { storage } from "../storage";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { leadHasOptedOut } from "./leadContactability";

type StartedEnrollment = { enrollment: SequenceEnrollment } | { refused: string };

/** Put a lead at the start of a sequence, its first step due after that step's delay. */
export async function startEnrollment(sequence: CampaignSequence, leadId: number): Promise<StartedEnrollment> {
  // The processor reads active sequences only, so an enrollment in one that
  // is switched off would sit there and send nothing.
  if (!sequence.isActive) {
    return { refused: "This sequence is switched off, so nothing would send. Edit it, turn it on, then enroll leads." };
  }
  const steps = await storage.getSequenceSteps(sequence.organizationId, sequence.id);
  const firstStep = steps.find((s) => s.stepNumber === 1);
  if (!firstStep) {
    return { refused: "This sequence has no steps, so there is nothing to send. Add a step, then enroll leads." };
  }
  const nextStepScheduledAt = clock.now();
  nextStepScheduledAt.setDate(nextStepScheduledAt.getDate() + firstStep.delayDays);
  const enrollment = await storage.createSequenceEnrollment(insertSequenceEnrollmentSchema.parse({
    sequenceId: sequence.id,
    leadId,
    status: "active",
    currentStep: 0,
    nextStepScheduledAt,
  }));
  return { enrollment };
}

/**
 * Start every sequence the organization set to take new leads, for one seller
 * lead that was just added. Never throws: the lead is saved either way. Every
 * step still passes the consent and opt-out checks when it is due.
 */
export async function enrollNewLead(lead: Lead): Promise<void> {
  if (lead.type !== "seller" || leadHasOptedOut(lead)) return;
  try {
    const sequences = await storage.getSequences(lead.organizationId);
    for (const sequence of sequences) {
      if (sequence.enrollmentTrigger === "new_lead") await startEnrollment(sequence, lead.id);
    }
  } catch (err) {
    logger.error("[sequences] a new lead could not be enrolled", err instanceof Error ? err : undefined, {
      organizationId: lead.organizationId,
      metadata: { leadId: lead.id },
    });
  }
}
