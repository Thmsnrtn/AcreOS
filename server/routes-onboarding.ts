/**
 * T215 — Onboarding Routes
 *
 * POST /api/onboarding/complete    — mark onboarding complete + save preferences
 * GET  /api/onboarding/status      — get onboarding status for current user
 * POST /api/onboarding/skip        — skip onboarding wizard
 * GET  /api/onboarding/checklist-status — the checklist's done-signals, computed
 *                                        from real org rows (no stored ticks)
 * POST /api/onboarding/step-entered  — record a wizard step entry
 * POST /api/onboarding/path-selected — record the chosen onboarding path
 * PATCH /api/onboarding/progress     — record a wizard step completion
 *
 * The checklist ITEMS are client data (client/src/data/onboarding-checklist-
 * data.ts, served as /onboarding-checklist.json); there is no checklist
 * GET route and no per-item mark-done route.
 */

import { Router, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { onboardingService } from "./services/onboarding";
import { evaluateBusinessTypeAdoptionForRequest } from "./services/businessTypeMaturityGuard";
import { storage } from "./storage";
import { logger } from "./utils/logger";
import { db } from "./db";
import { users, organizations } from "@shared/schema";
import {
  derivePersona,
  isBusinessType,
  BUSINESS_TYPE_TO_INVESTOR_TYPE,
  type BusinessType,
  type NoteRole,
} from "@shared/models/persona-mapping";
import { Errors } from "./utils/errors";
import { mayChangeOrganizationType, withoutOrgLevelKeys } from "./middleware/roleGuard";
import { getOrganizationId, type AuthenticatedRequest } from "./types/request";
import { seedSampleDataForOrg } from "./services/onboarding/sampleSeeder";
import { clock } from "./utils/clock";

const router = Router();

const NOTE_ROLES: readonly NoteRole[] = ["invest", "originate", "service"];
function isNoteRole(value: unknown): value is NoteRole {
  return typeof value === "string" && (NOTE_ROLES as readonly string[]).includes(value);
}

// THE single POST /api/onboarding/complete code path. The old duplicate in
// routes-organization.ts was removed — this router mounts at /api/onboarding
// before registerOrganizationRoutes runs, so this handler always won anyway;
// now it is the only one.
router.post("/complete", async (req: Request, res: Response) => {
  try {
    const { user, organization: org } = req as AuthenticatedRequest;

    // Support both v1 (flat fields) and v2 (formData wrapper) formats
    const body = req.body || {};
    const formData = body.formData || body;

    // businessType: validated against the SHARED 15-value registry (which
    // includes subdivider — previously orphaned server-side). An explicitly
    // provided invalid value is a 400, not a silent land_flipper fallback.
    // The legacy v1 fallback of reading formData.investorType only applies
    // when that value actually IS a businessType (it is usually the coarse
    // land/notes/both fork, which must not be rejected).
    const providedBusinessType = formData.businessType ?? body.businessType;
    if (providedBusinessType !== undefined && providedBusinessType !== null && !isBusinessType(providedBusinessType)) {
      return Errors.badRequest(res, `Unknown businessType: ${String(providedBusinessType)}`);
    }
    const businessType: BusinessType | undefined =
      providedBusinessType ??
      (isBusinessType(formData.investorType) ? formData.investorType : undefined);

    const orgName = formData.orgName || body.orgName;
    const inviteEmails = formData.inviteEmails || body.inviteEmails || [];
    const goals = formData.goals || body.goals || [];
    // noteRole: previously read for persona derivation but DROPPED from the
    // persisted onboardingData — a reset+re-run lost the originate/service
    // fork. Persist it alongside businessType.
    const rawNoteRole = formData.noteRole ?? body.noteRole;
    const noteRole: NoteRole | undefined = isNoteRole(rawNoteRole) ? rawNoteRole : undefined;

    // Store onboarding preferences before completing. Keys are only written
    // when the request actually carries them — a re-run that omits
    // businessType/noteRole must NOT clobber the stored values (the old code
    // wrote `businessType: undefined`, which JSON-serialization dropped,
    // silently losing the org's persisted type).
    const existingData = (org.onboardingData as Record<string, unknown>) || {};
    // What the ORGANIZATION is (type, note role, name) moves only for its
    // owner or an owner/admin member (DEFECT-0237; audit of 224a5c0 — this
    // route let any member who finished onboarding rewrite the org's type).
    // A member still gets their own persona from their answer below.
    const mayMoveOrg = await mayChangeOrganizationType(org.id, user?.id, org.ownerId ?? null);
    // FD1 maturity gate (issue #1099): completing onboarding cannot move the
    // org INTO a registry_only type it is not already on. Only the org-moving
    // path is gated — a member who cannot move the org keeps today's
    // behaviour exactly (their own persona still follows their answer; the
    // org's type is untouched either way). Refused before any write, so a
    // refused completion leaves no partial onboarding state behind.
    if (mayMoveOrg && businessType) {
      const adoption = await evaluateBusinessTypeAdoptionForRequest(
        req,
        org,
        existingData.businessType as string | undefined,
        businessType,
        "POST /api/onboarding/complete",
      );
      if (!adoption.allowed) {
        return Errors.unprocessable(res, adoption.message);
      }
    }
    const orgBusinessType = mayMoveOrg ? businessType : undefined;
    const onboardingData: Record<string, unknown> = {
      ...existingData,
      ...(orgBusinessType ? { businessType: orgBusinessType } : {}),
      ...(noteRole && mayMoveOrg ? { noteRole } : {}),
      ...(orgName && mayMoveOrg ? { orgName } : {}),
      inviteEmails: Array.isArray(inviteEmails) ? inviteEmails : [],
      goals: Array.isArray(goals) ? goals : [],
      ...(body.path ? { path: body.path } : {}),
      userName: user?.firstName || user?.email,
    };

    // What did not save is reported, not swallowed (quality directive
    // 2026-09-29): /complete answered `success: true` after any of these
    // failed, and the wizard finished over a workspace that was not set up.
    const incomplete: string[] = [];
    try {
      await storage.updateOrganization(org.id, {
        onboardingData: onboardingData as typeof org.onboardingData,
      });
    } catch (updateErr) {
      logger.warn("Non-fatal: failed to save onboarding data", {
        error: updateErr instanceof Error ? updateErr.message : String(updateErr),
      });
      incomplete.push("workspace details");
    }

    // Safety-net persona + investorType reconcile. The client also PUTs
    // /api/me/persona at step 0 (which reconciles all three fields); this
    // catches the case where that call failed (offline, 401-recovery race,
    // or dropped by the Promise.allSettled) and the user is closing out the
    // wizard with users.persona still on its "land_investor" default and
    // organizations.investorType never set. Derives all three from the
    // request's businessType so the sidebar/checklist/vocabulary stay
    // consistent. Runs ONLY when the request explicitly carries a
    // businessType — completing a re-run without picking a type never
    // changes persona.
    if (user?.id && businessType) {
      try {
        const investorChoice = formData.investorType || body.investorType;
        const effectiveNoteRole =
          noteRole ?? (isNoteRole(existingData.noteRole) ? existingData.noteRole : "invest");
        const persona = derivePersona(businessType, investorChoice, effectiveNoteRole);
        await db
          .update(users)
          .set({ persona, updatedAt: clock.now() })
          .where(eq(users.id, user.id));
        if (mayMoveOrg) {
          await db
            .update(organizations)
            .set({ investorType: BUSINESS_TYPE_TO_INVESTOR_TYPE[businessType] })
            .where(eq(organizations.id, org.id));
        }
      } catch (personaErr) {
        logger.warn("Non-fatal: failed to derive/persist persona+investorType", {
          error: personaErr instanceof Error ? personaErr.message : String(personaErr),
        });
        incomplete.push("your role and business type");
      }
    }

    // Flip the durable completion flag BEFORE the slowest, most failure-prone
    // work (onboarding bounce, 2026-11-05, RC-3). It used to be the last
    // write, behind the sample-data seed, so a seed that hung or a process
    // that died mid-seed left an org that had finished the wizard with no
    // completion record. Ordering only: a seed failure is still reported as
    // incomplete ("sample data", success: false), exactly as before.
    await onboardingService.completeOnboarding(org.id);

    // Opt-in sample data via the idempotent persona-aware seeder (replaces
    // the old inline non-idempotent seeding that lived in completeOnboarding).
    // `seedSampleData` defaults to true to preserve the prior behavior of
    // /complete (which always seeded); clients opt OUT by sending false.
    const seedFlag = body.seedSampleData ?? formData.seedSampleData;
    const shouldSeed = seedFlag === undefined ? true : seedFlag === true;
    let sampleData: { seeded: boolean; counts: Record<string, number> } | undefined;
    if (shouldSeed) {
      const storedBusinessType = existingData.businessType as string | undefined;
      const seedBusinessType =
        orgBusinessType ?? (isBusinessType(storedBusinessType) ? storedBusinessType : "land_flipper");
      try {
        sampleData = await seedSampleDataForOrg(String(org.id), seedBusinessType, {
          userId: user?.id,
        });
      } catch (seedErr) {
        // Sample data failure must not block completing onboarding.
        logger.warn("Non-fatal: sample data seeding failed", {
          error: seedErr instanceof Error ? seedErr.message : String(seedErr),
        });
        incomplete.push("sample data");
      }
    }

    res.json({
      success: incomplete.length === 0,
      completed: true,
      organizationUpdated: mayMoveOrg,
      ...(incomplete.length > 0 ? { incomplete } : {}),
      ...(sampleData ? { sampleData } : {}),
    });
  } catch (err) {
    // Every refusal this handler means to give is returned above, in its own
    // words (an unknown businessType, the maturity gate). What reaches here is
    // a fault — the membership check, the maturity read, or the durable
    // completion write failing — and answers a logged 500. It answered a 400
    // in the fault's own words, telling a new customer their request was bad
    // when the database was.
    Errors.internal(res, err);
  }
});

router.get("/status", async (req: Request, res: Response) => {
  try {
    const { organization: org } = req as AuthenticatedRequest;
    const status = await onboardingService.getOnboardingStatus(org.id);
    res.json(status);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Skipping is honest: it marks onboarding complete with a `skipped: true`
// marker in onboardingData, seeds NOTHING, and fabricates no progress —
// no sample rows, no completedSteps, no persona changes.
router.post("/skip", async (req: Request, res: Response) => {
  try {
    const { organization: org } = req as AuthenticatedRequest;
    const existingData = (org.onboardingData as Record<string, unknown>) || {};
    const nextData: Record<string, unknown> = {
      ...existingData,
      skipped: true,
      skippedAt: clock.now().toISOString(),
    };
    await storage.updateOrganization(org.id, {
      onboardingData: nextData as typeof org.onboardingData,
    });
    await onboardingService.completeOnboarding(org.id);
    res.json({ skipped: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Onboarding checklist completion is derived, not stored: the
// /checklist-status endpoint below computes it directly from real org
// activity (leads, imports, campaigns, deals, payments, parcel lookups).
// There is intentionally no per-item mutation endpoint — items complete by
// the user actually doing the work, never by a manual "mark done" toggle.

// ============================================================================
// Checklist status — single endpoint for the GettingStartedChecklist component
// Returns the completion state behind every checklist step
// ============================================================================
router.get("/checklist-status", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const orgId = org?.id;
    if (!orgId) {
      return Errors.unauthorized(res);
    }

    const { db } = await import("./storage");
    const {
      leads, campaigns, deals, notes, payments, acquiredNotes, notePayments, noteAcquisitions, taxCertificates,
      properties, mailShipments, byokCredentials, rentalLeases, scenarios,
    } = await import("@shared/schema");
    const { eq, sql, and, inArray, isNull, isNotNull } = await import("drizzle-orm");
    // "Items complete by the user actually doing the work" — so the sample
    // book seeded by "Try with sample data" is not the work (DEFECT-0137), and
    // neither is a record the customer has since deleted.
    const { realLead, realProperty, realDeal, realNote, realPayment, realTaxCertificate, realRentalLease, realPropertyScenario } = await import("./services/onboarding/sampleFilters");
    const { liveProperty, liveDeal } = await import("./storage/liveBook");
    const { liveNote } = await import("./storage/liveNotes");
    const realLeadP = realLead();
    const notSampleProperty = realProperty();
    const dealNotOnSampleProperty = realDeal();
    const paymentNotOnSampleNote = realPayment();

    const [
      leadResult, importResult, campaignResult, dealResult, servicedPaymentResult, acquiredPaymentResult,
      propertyLookupResult, connectedServiceResult, commercialLeaseResult, underwriteResult,
      writtenNoteResult, acquiredNoteResult, noteAcquisitionResult, certificateResult,
    ] = await Promise.all([
      // hasLead: org has >= 1 lead
      db.select({ count: sql<number>`count(*)` }).from(leads).where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), realLeadP)).then(r => r[0]?.count > 0),
      // hasImport: a lead that came in from a file. Each importer stamps its own
      // source: the lead importer, the older one, and the delinquent tax roll. None
      // of them is the sample book's.
      db.select({ count: sql<number>`count(*)` }).from(leads).where(
        and(
          eq(leads.organizationId, orgId),
          inArray(leads.source, ["csv_import", "import", "tax_delinquent"]),
          isNull(leads.deletedAt),
        ),
      ).then(r => r[0]?.count > 0),
      // hasCampaign: the customer sent or queued something — a campaign that
      // is scheduled, active, completed or has sent a message, OR a queued
      // mail shipment. A DRAFT campaign does not count: the stock template
      // campaigns provisioned at onboarding (provisionTemplates) are drafts,
      // and a brand-new org read "send your first mailer" as done because of
      // them. The modern /outreach/mail/queue path (and the free-tier first
      // send, W2.1) writes mail_shipments without a campaigns row, so a
      // non-cancelled shipment counts as well: the modern
      // /outreach/mail/queue path (and the free-tier first send, W2.1) writes
      // mail_shipments without a campaigns row.
      Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(campaigns).where(
          sql`${campaigns.organizationId} = ${orgId} AND (${campaigns.status} IN ('scheduled', 'active', 'completed') OR coalesce(${campaigns.totalSent}, 0) > 0)`
        ).then(r => r[0]?.count > 0),
        db.select({ count: sql<number>`count(*)` }).from(mailShipments).where(
          sql`${mailShipments.organizationId} = ${orgId} AND ${mailShipments.status} != 'cancelled'`
        ).then(r => r[0]?.count > 0),
      ]).then(([byCampaign, byShipment]) => byCampaign || byShipment),
      // hasDeal: org has >= 1 deal
      db.select({ count: sql<number>`count(*)` }).from(deals).where(and(eq(deals.organizationId, orgId), liveDeal(), dealNotOnSampleProperty)).then(r => r[0]?.count > 0),
      // hasNotePayment: a payment on a note the lender wrote, or on one they
      // bought. The two books keep their payments in two tables.
      db.select({ count: sql<number>`count(*)` }).from(payments)
        .where(and(
          eq(payments.organizationId, orgId),
          paymentNotOnSampleNote,
          sql`EXISTS (SELECT 1 FROM ${notes} WHERE ${notes.id} = ${payments.noteId} AND ${notes.deletedAt} IS NULL)`,
        ))
        .then(r => r[0]?.count > 0),
      db.select({ count: sql<number>`count(*)` }).from(notePayments)
        .where(eq(notePayments.organizationId, orgId))
        .then(r => r[0]?.count > 0),
      // hasPropertyLookup: a parcel of the org's own is on file. That is what
      // the step asks for; the public data shows on that parcel's own page.
      // Opening a parcel on the map saves nothing, so it cannot tick the step.
      db.select({ count: sql<number>`count(*)` }).from(properties).where(
        and(eq(properties.organizationId, orgId), liveProperty(), notSampleProperty),
      ).then(r => r[0]?.count > 0),
      // R5 reshape: hasConnectedService — the org has connected at least one of
      // its own provider accounts (any non-revoked BYOK credential). Drives the
      // OPTIONAL "connect your services" first-run item (never a blocking aha).
      db.select({ count: sql<number>`count(*)` }).from(byokCredentials).where(
        and(eq(byokCredentials.organizationId, orgId), isNull(byokCredentials.revokedAt)),
      ).then(r => r[0]?.count > 0),
      // hasCommercialLease: the org recorded a lease WITH commercial terms (a
      // lease type is the commercial signal — there is no inferred flag) on a
      // property of its own; the sample strip's leases do not count.
      db.select({ count: sql<number>`count(*)` }).from(rentalLeases).where(
        and(eq(rentalLeases.organizationId, orgId), isNotNull(rentalLeases.leaseType), realRentalLease()),
      ).then(r => r[0]?.count > 0),
      // hasUnderwrite: the org froze a commercial underwrite on a property of
      // its own (POST /api/commercial/underwrite records the scenario).
      db.select({ count: sql<number>`count(*)` }).from(scenarios).where(
        and(
          eq(scenarios.organizationId, orgId),
          eq(scenarios.engineId, "commercial_underwrite"),
          eq(scenarios.subjectType, "property"),
          realPropertyScenario(),
        ),
      ).then(r => r[0]?.count > 0),
      // hasNote: a note is on file, written by the lender or bought.
      db.select({ count: sql<number>`count(*)` }).from(notes).where(
        and(eq(notes.organizationId, orgId), liveNote(), realNote()),
      ).then(r => r[0]?.count > 0),
      db.select({ count: sql<number>`count(*)` }).from(acquiredNotes).where(
        eq(acquiredNotes.organizationId, orgId),
      ).then(r => r[0]?.count > 0),
      // hasNoteDeal: a note in the buying pipeline, or a deal of any kind.
      db.select({ count: sql<number>`count(*)` }).from(noteAcquisitions).where(
        eq(noteAcquisitions.organizationId, orgId),
      ).then(r => r[0]?.count > 0),
      // hasCertificate: a tax certificate is on the redemption clock.
      db.select({ count: sql<number>`count(*)` }).from(taxCertificates).where(
        and(eq(taxCertificates.organizationId, orgId), realTaxCertificate()),
      ).then(r => r[0]?.count > 0),
    ]);

    res.json({
      hasLead: leadResult,
      hasImport: importResult,
      hasCampaign: campaignResult,
      hasDeal: dealResult,
      hasNotePayment: servicedPaymentResult || acquiredPaymentResult,
      hasPropertyLookup: propertyLookupResult,
      hasConnectedService: connectedServiceResult,
      hasCommercialLease: commercialLeaseResult,
      hasUnderwrite: underwriteResult,
      hasNote: writtenNoteResult || acquiredNoteResult,
      hasNoteDeal: noteAcquisitionResult || dealResult,
      hasCertificate: certificateResult,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// EPIC 9 "Instant Deal Hunt" (GET /instant-deal-hunt) was deleted 2026-09-28
// (DEFECT-0136). No client ever called it, and every opportunity it returned
// was built from defaults presented as facts: 5 acres and a $5,000 assessed
// value when the lead had none, 8 years owned, current value = assessed × 1.5,
// last sale = assessed × 0.3, resale = assessed × 0.8, and a "potential
// profit" from those. Refuse-not-fabricate: a surface that needs this answer
// uses the offer engine, which refuses without real comps.

// Track onboarding-v2 step ENTRY (paired with the existing /progress endpoint
// which records step completion). Together, entered + completed events let
// the funnel compute per-step bail rate as orgs_with_entered_N MINUS
// orgs_with_completed_N. Pre-condition for the C.2 redesign revisit trigger
// "per-step telemetry shows >50% bail rate at a single step."
//
// Idempotent (first-occurrence wins) per the activation_events unique
// constraint. Safe to call from a useEffect that fires on every step change.
router.post("/step-entered", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { step, path } = req.body || {};
    if (typeof step !== "number" || step < 1) {
      res.json({ recorded: false, reason: "step must be a positive number" });
      return;
    }
    const { recordActivationEventAsync, onboardingStepEnteredEvent } = await import("./services/activation");
    const userId = req.user?.id || req.user?.id || null;
    recordActivationEventAsync({
      orgId: org.id,
      userId,
      eventName: onboardingStepEnteredEvent(step),
      eventValue: { step, ...(path ? { path } : {}) },
    });
    // Pillar E / E5 — mirror into the lifecycle firehose.
    try {
      const { recordLifecycleEvent } = await import("./services/lifecycleEvents");
      void recordLifecycleEvent({
        organizationId: org.id,
        userId,
        eventType: `onboarding.step_${step}_entered`,
        stage: "onboarding",
        metadata: { step, ...(path ? { path } : {}) },
        sourceTable: "organizations",
        sourceId: String(org.id),
      });
    } catch { /* non-fatal */ }
    res.json({ recorded: true, step });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Track onboarding-v2 path selection (the Wave 12 land/notes/both fork).
// Fires once on first path pick. Drives the C.2 revisit trigger #3:
// "any notes/both customer reports onboarding friction" — without this we
// can't even tell which orgs took which fork.
router.post("/path-selected", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { path } = req.body || {};
    if (typeof path !== "string" || !path) {
      res.json({ recorded: false, reason: "path must be a non-empty string" });
      return;
    }
    const { recordActivationEventAsync } = await import("./services/activation");
    const userId = req.user?.id || req.user?.id || null;
    recordActivationEventAsync({
      orgId: org.id,
      userId,
      eventName: "onboarding_path_selected",
      eventValue: { path },
    });
    res.json({ recorded: true, path });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Track onboarding v2 step progress
router.patch("/progress", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { step, ...rawStepData } = req.body;
    // The organization's type and name are not a member's to set by
    // spreading them into progress (audit of 224a5c0).
    const mayMoveOrg = await mayChangeOrganizationType(org.id, req.user?.id, org.ownerId ?? null);
    const stepData = mayMoveOrg
      ? rawStepData
      : withoutOrgLevelKeys(rawStepData);
    // FD1 maturity gate (issue #1099; PR #1121 audit D1): for a mover, a
    // progress payload carrying a businessType is spread into onboardingData
    // by the update below — a type write, gated by the same adoption rule
    // as /complete. Without it the type could be set here and a later
    // /complete naming no type would seed for the stored registry_only
    // type. A refused adoption refuses the write whole (422, nothing
    // stored), the same shape as the other gated writers.
    const progressBusinessType = stepData.businessType;
    if (mayMoveOrg && typeof progressBusinessType === "string") {
      const adoption = await evaluateBusinessTypeAdoptionForRequest(
        req,
        org,
        (org.onboardingData as { businessType?: string } | null)?.businessType,
        progressBusinessType,
        "PATCH /api/onboarding/progress",
      );
      if (!adoption.allowed) {
        return Errors.unprocessable(res, adoption.message);
      }
    }
    const { db } = await import("./db");
    const { organizations } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    await db.update(organizations)
      .set({ onboardingStep: step || 0, onboardingData: { ...(org.onboardingData || {}), ...stepData }, updatedAt: clock.now() })
      .where(eq(organizations.id, org.id));

    // Phase 3 Week 14 — Activation telemetry. Each canonical step gets its
    // own first-occurrence event; subsequent visits are no-op'd by the
    // unique constraint. Step is 1-indexed against the wizard.
    if (typeof step === "number" && step > 0) {
      try {
        const { recordActivationEventAsync, onboardingStepCompletedEvent } = await import("./services/activation");
        const userId = req.user?.id || req.user?.id || null;
        recordActivationEventAsync({
          orgId: org.id,
          userId,
          eventName: onboardingStepCompletedEvent(step),
          eventValue: { step, stepData },
        });
        // Pillar E / E5 — mirror into the lifecycle firehose so cohort
        // retention + LTV endpoints see the engagement signal.
        const { recordLifecycleEvent } = await import("./services/lifecycleEvents");
        void recordLifecycleEvent({
          organizationId: org.id,
          userId,
          eventType: `onboarding.step_${step}_completed`,
          stage: "onboarding",
          metadata: { step, stepData },
          sourceTable: "organizations",
          sourceId: String(org.id),
        });
      } catch { /* non-fatal */ }
    }

    res.json({ saved: true, step });
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
