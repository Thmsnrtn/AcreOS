import type { Express, Response } from "express";
import { storage, db } from "./storage";
import { z } from "zod";
import { eq, and, desc } from "drizzle-orm";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { alertingService } from "./services/alerting";
import { usageMeteringService, creditService } from "./services/credits";
import { callTranscripts } from "@shared/schema";
import { requireAdminOrAbove, requirePermission } from "./utils/permissions";
import { requireLadderFlag } from "./middleware/featureGate";
import { registerAIOperationsRoutes } from "./routes-ai-operations";
import { logger } from "./utils/logger";
import { isTwilioAccountSid, twilioAccountUrl } from "./utils/twilioIds";
import { Errors, sendErrorWithFields } from "./utils/errors";
import { refusedOr } from "./utils/refusedOr";
import { answerWriteFailure } from "./utils/writeFailure";
import {
  verifyTwilioSignature,
  verifyOrgTwilioCallCallback,
  verifyInboundTwilioSms,
  type VerifiedTwilioInbound,
} from "./middleware/twilioSignature";
import { idempotencyMiddleware } from "./middleware/idempotency";
import { twilioRecordingAudioUrl } from "./utils/twilioRecordingUrl";
import { withIdempotency } from "./services/webhook-idempotency";
import { poolDebit, refundPoolDebit, poolRefusalDetails } from "./services/creditPool";
import {
  readIntegrationCredentials,
  sealIntegrationCredentials,
} from "./services/integrationCredentials";
import { clock } from "./utils/clock";
import { assignedLeadScopeForRequest, leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";
import { rowsInLeadScope } from "./storage/leadScope";
import { routeParam } from "./utils/routeParams";
import { assertEntityBelongsToOrg } from "./utils/orgScope";

/**
 * P9-2d (coordinator ruling, Option A): the single-key settings routes
 * cannot form the twilio vault tuple, so a twilio save there is rejected
 * with this pointer to the surfaces that take the full credential.
 */
const TWILIO_FULL_CREDENTIAL_POINTER =
  "Twilio needs the full credential (account SID, auth token, phone number) — save via SMS settings (POST /api/sms/config) or the BYOK hub.";

/**
 * P9-2e: the single-key settings route cannot form the SES credential bag
 * (access key ID + secret access key), so an aws_ses save there is
 * rejected with this pointer to the surfaces that take the full bag.
 */
const SES_POINTER =
  "AWS SES needs the full credential bag (access key ID + secret access key) — save via POST /api/integrations/aws_ses or the BYOK hub (channel 'ses').";

const smsSendSchema = z.object({
  to: z.string().trim().min(7, "Phone number is required"),
  message: z.string().min(1, "Message is required"),
  /** DEFECT-0104: what the operator is sending decides the consent question. */
  purpose: z.enum(["prospecting", "servicing", "reply"]).default("prospecting"),
  leadId: z.number().int().positive().optional(),
  noteId: z.number().int().positive().optional(),
});

export async function registerMiscRoutes(app: Express): Promise<void> {
  const api = app;

  // LEAD QUALIFICATION & ALERTS
  // ============================================

  const leadQualificationService = await import("./services/leadQualification");

  api.get("/api/alerts", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { priority, limit } = req.query;
      const alerts = await leadQualificationService.getPendingAlerts(org.id, {
        priority: priority as string,
        limit: limit ? parseInt(limit as string) : undefined,
      });
      res.json(alerts);
    } catch (error: any) {
      logger.error("Get alerts error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/alerts/:id/acknowledge", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const id = parseInt(routeParam(req.params.id));
      const { actionTaken } = req.body;
      // `id` is a raw URL segment. The org comes from getOrCreateOrg, exactly
      // as the GET /api/alerts sibling above already does — before 2026-08-16
      // this handler resolved the org and then never used it, so the write
      // crossed tenants on a guessed integer.
      await leadQualificationService.acknowledgeAlert(org.id, id, user.id, actionTaken);
      res.json({ success: true });
    } catch (error) {
      answerWriteFailure(res, error, "alert");
    }
  });

  api.post("/api/alerts/:id/dismiss", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      // Same raw URL segment, same org source, same reason as the acknowledge
      // sibling above — see dismissAlert's own header for why this one needed a
      // second pass.
      await leadQualificationService.dismissAlert(org.id, id);
      res.json({ success: true });
    } catch (error) {
      answerWriteFailure(res, error, "alert");
    }
  });

  api.get("/api/leads/:id/intent-score", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const leadId = parseInt(routeParam(req.params.id));
      const score = await leadQualificationService.calculateLeadIntentScore(org.id, leadId);
      res.json(score);
    } catch (error: any) {
      logger.error("Get lead intent score error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/leads/:id/analyze-message", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const leadId = parseInt(routeParam(req.params.id));
      const { message, conversationId } = req.body;
      if (!Number.isInteger(leadId) || !(await assertEntityBelongsToOrg("lead", leadId, org.id))) return Errors.notFound(res, "Lead");
      const signals = await leadQualificationService.analyzeMessageForSignals(
        org.id,
        leadId,
        conversationId,
        message
      );
      res.json(signals);
    } catch (error) {
      answerWriteFailure(res, error, "lead signal");
    }
  });

  api.get("/api/leads/:id/suggested-response", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const leadId = parseInt(routeParam(req.params.id));
      // A segment that isn't an integer names no lead; asking the database
      // would only turn it into a driver error.
      if (!Number.isInteger(leadId)) return Errors.notFound(res, "Lead");
      const { propertyId } = req.query;
      const response = await leadQualificationService.generateSuggestedResponse(
        org.id,
        leadId,
        propertyId ? parseInt(propertyId as string) : undefined
      );
      res.json({ response });
    } catch (error) {
      if (error instanceof leadQualificationService.LeadNotFoundError) {
        return Errors.notFound(res, "Lead");
      }
      // Anything else is a server fault (the lead read, the message read,
      // the AI call): logged, answered generically.
      Errors.internal(res, error);
    }
  });

  api.post("/api/check-hot-leads", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const hotLeadIds = await rowsInLeadScope(
        org.id,
        await assignedLeadScopeForRequest(req),
        await leadQualificationService.checkForHotLeads(org.id),
        (id) => id,
      );
      res.json({ hotLeads: hotLeadIds.length, leadIds: hotLeadIds });
    } catch (error: any) {
      logger.error("Check hot leads error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // BROWSER AUTOMATION queue routes — RETIRED 2026-08-30
  // ============================================
  // The six /api/browser-automation/* routes fronted a job QUEUE whose
  // processor was never started anywhere: every POST returned a 'queued'
  // receipt for work that would never run — a success that was only an
  // acknowledgment. Zero client callers (verified: no reference in
  // client/src). Adversarially re-proved before removal, with the queue
  // chain deleted from browserAutomation.ts in the same commit. The LIVE
  // browser automation stays: Pax's browse_web tool and the
  // browserResearchSkill, which run jobs inline through the service.

  // ============================================
  // SMS MESSAGING
  // ============================================

  const smsServiceModule = await import("./services/smsService");

  api.get("/api/sms/config", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const config = await smsServiceModule.checkTwilioConfiguration(org.id);
      res.json(config);
    } catch (error: any) {
      logger.error("Check SMS config error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/sms/config", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const { accountSid, authToken, fromPhoneNumber } = req.body;
      
      if (!accountSid || !authToken || !fromPhoneNumber) {
        return Errors.badRequest(res, "Account SID, Auth Token, and Phone Number are required");
      }

      const { PhoneNumberRefused } = await import("./services/sms/orgPhoneNumbers");
      const result = await refusedOr(PhoneNumberRefused, smsServiceModule.saveTwilioCredentials(
        org.id,
        accountSid,
        authToken,
        fromPhoneNumber
      ));
      
      if (result instanceof PhoneNumberRefused) return Errors.badRequest(res, result.message);
      if (!result.success) {
        return Errors.badRequest(res, String(result.error ?? "Bad request"));
      }
      
      res.json({ success: true });
    } catch (error) {
      answerWriteFailure(res, error, "SMS configuration");
    }
  });

  api.post("/api/sms/send", isAuthenticated, getOrCreateOrg, idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = smsSendSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { to, message, purpose, leadId, noteId } = parsed.data;

      // ── TCPA gate ────────────────────────────────────────────────────
      // Even ad-hoc sends from a logged-in operator go through the consent
      // gate. It lives at the choke point (sendOrgSMS), keyed on the PURPOSE
      // the operator declares (DEFECT-0104): a solicitation needs every lead
      // at the number to have consented — a number with no lead record is
      // refused, not waved through as "transactional"; a servicing text must
      // name its note and go to that note's borrower; a reply needs an
      // inbound from the number in the last 24 hours. This route used to run
      // its own first-match scan of every lead in the org, and allowed an
      // unmatched number on area-code quiet hours alone.
      const cleanTo = to.replace(/\D/g, "").slice(-10);

      // Someone limited to their assigned leads may not text another lead by
      // typing the number, nor a note's borrower who is one. Before the pool
      // is drawn, so nothing is charged for a text that is refused.
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { leadId, noteId, to: cleanTo }))) return Errors.notFound(res, "Lead");

      // Lens 3 (Pricing Coherence) — debit the pool BEFORE we call Twilio so
      // the gauge in the client doesn't show free SMS. Idempotency key is
      // route + org + dest + minute-bucket so an accidental double-click
      // doesn't double-bill (the Idempotency-Key middleware above already
      // collapses replays, but we belt-and-brace here because pool draws
      // are ledger inserts).
      const smsDebitKey = `sms:send:${org.id}:${cleanTo}:${Math.floor(clock.nowMs() / 60000)}`;
      const smsDebit = await poolDebit({
        organizationId: org.id,
        action: "sms_outbound",
        units: 1,
        externalEventId: smsDebitKey,
        notes: `SMS to ${cleanTo}`,
        isFounder: req.isFounder,
      });

      // Tier 1I — pool refusals are surfaced, never swallowed.
      if (!smsDebit.allowed) {
        return Errors.limitExceeded(res, poolRefusalDetails("sms_outbound", smsDebit));
      }

      // The pool was drawn before the send. A send that THROWS (a fault in the
      // consent read that opens sendOrgSMS — everything after it answers with
      // a result instead) never reached the carrier, so the draw is returned
      // before the fault propagates. It used to propagate with the pool still
      // charged for a text that was never sent. The refund is keyed on the
      // same debit key as the result-refusal refund below, and refundPoolDebit
      // is idempotent per key and capped at the original, so the two paths can
      // never return more than was drawn.
      let result: Awaited<ReturnType<typeof smsServiceModule.sendOrgSMS>>;
      try {
        result = await smsServiceModule.sendOrgSMS({
          organizationId: org.id,
          to,
          message,
          purpose,
          leadId,
          noteId,
        });
      } catch (sendError) {
        if (smsDebit.debitedCents > 0) {
          await refundPoolDebit({
            organizationId: org.id,
            originalEventId: smsDebitKey,
            amountCents: smsDebit.debitedCents,
            reason: "SMS send faulted before reaching the carrier",
          });
        }
        throw sendError;
      }

      if (!result.success) {
        // Refund the pool draw — the message never went out.
        if (smsDebit.debitedCents > 0) {
          await refundPoolDebit({
            organizationId: org.id,
            originalEventId: smsDebitKey,
            amountCents: smsDebit.debitedCents,
            reason: `SMS send failed: ${result.error}`,
          });
        }
        if (smsServiceModule.isSmsGateRefusal(result.error)) {
          return Errors.forbidden(res, result.error);
        }
        return Errors.badRequest(res, String(result.error ?? "Bad request"));
      }

      // Surface the pool deduction so the client can update the gauge
      // optimistically without a separate /credits/summary round-trip.
      res.json({
        ...result,
        creditPool: {
          debitedCents: smsDebit.debitedCents,
          remaining: smsDebit.remaining,
          poolMonthly: smsDebit.poolMonthly,
        },
      });
    } catch (error) {
      // The body already passed smsSendSchema and every refusal above answers
      // on its own, so what reaches here is a server fault (the pool ledger,
      // the send path): logged, answered generically.
      Errors.internal(res, error);
    }
  });

  api.post("/api/leads/:leadId/sms", isAuthenticated, getOrCreateOrg, idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const leadId = parseInt(routeParam(req.params.leadId));
      const { message } = req.body;

      if (!Number.isInteger(leadId)) {
        return Errors.notFound(res, "Lead");
      }
      if (!message) {
        return Errors.badRequest(res, "Message is required");
      }

      // ── TCPA gate ────────────────────────────────────────────────────
      const lead = await storage.getLead(org.id, leadId);
      if (!lead) {
        return Errors.notFound(res, "Lead");
      }
      const { canSendViaChannel, isWithinQuietHoursForLead } = await import(
        "./services/tcpaCompliance"
      );
      const consent = canSendViaChannel(lead, "sms");
      if (!consent.allowed) {
        return Errors.forbidden(res, `TCPA blocked: ${consent.reason}`);
      }
      const qh = isWithinQuietHoursForLead(lead as any);
      if (qh.blocked) {
        return Errors.forbidden(res, `TCPA quiet hours: ${qh.reason}`);
      }

      // An answer inside an inbound thread is a reply; anything else from
      // this box is outreach to the lead (DEFECT-0104). The choke point
      // re-checks whichever question the purpose asks.
      const answering =
        !!lead.phone &&
        (await storage.latestInboundSmsFrom(org.id, lead.phone, new Date(clock.nowMs() - 24 * 60 * 60 * 1000))) !== null;
      const result = await smsServiceModule.sendSMSToLead(org.id, leadId, message, user.id, {
        purpose: answering ? "reply" : "prospecting",
      });

      if (!result.success) {
        return Errors.badRequest(res, String(result.error ?? "Bad request"));
      }

      res.json(result);
    } catch (error) {
      // The lead, its consent and the message were checked above; what
      // reaches here is a server fault: logged, answered generically.
      Errors.internal(res, error);
    }
  });

  // ============================================
  // JOB QUEUE
  // ============================================
  
  // Create a new job
  api.post("/api/jobs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { jobQueueService } = await import("./services/jobQueue");
      const { type, payload, maxAttempts, scheduledFor } = req.body;
      
      // Validate job type
      const validTypes = ["email", "webhook", "payment_sync", "notification"];
      if (!validTypes.includes(type)) {
        return Errors.badRequest(
          res,
          `Invalid job type. Supported types: ${validTypes.join(", ")}`,
        );
      }
      
      // Validate payload is provided
      if (!payload || typeof payload !== "object") {
        return Errors.badRequest(res, "Payload is required and must be an object");
      }
      
      // Create job
      const job = jobQueueService.addJob(type, payload, {
        maxAttempts,
        scheduledFor: scheduledFor ? new Date(scheduledFor) : undefined,
      });
      
      res.json(job);
    } catch (error: any) {
      Errors.internal(res, error);
    }
  });
  
  // stats — registered BEFORE /api/jobs/:id so the literal path wins (2026-07-11 route-order sweep).
  // Get job queue statistics (admin only)
  api.get("/api/jobs/stats", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req, res) => {
    try {
      const { jobQueueService } = await import("./services/jobQueue");
      const stats = jobQueueService.getStats();
      
      res.json(stats);
    } catch (error: any) {
      Errors.internal(res, error);
    }
  });

  // Get job status by ID
  api.get("/api/jobs/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { jobQueueService } = await import("./services/jobQueue");
      const job = jobQueueService.getJobStatus(routeParam(req.params.id));
      
      if (!job) {
        return Errors.notFound(res, "Job");
      }
      
      res.json(job);
    } catch (error: any) {
      Errors.internal(res, error);
    }
  });
  
  // Get recent jobs (admin only)
  api.get("/api/jobs", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req, res) => {
    try {
      const { jobQueueService } = await import("./services/jobQueue");
      const limit = Math.min(100, parseInt(req.query.limit as string) || 50);
      const jobs = jobQueueService.getRecentJobs(limit);
      
      res.json({
        total: jobs.length,
        jobs,
        stats: jobQueueService.getStats(),
      });
    } catch (error: any) {
      Errors.internal(res, error);
    }
  });
  

  // ============================================
  // BYOK (BRING YOUR OWN KEY) SETTINGS
  // ============================================

  // Get integration statuses for BYOK services
  api.get("/api/settings/integrations/status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const services = ["lob", "regrid", "twilio", "sendgrid", "rapidapi", "aws_ses"];
      
      const statuses = await Promise.all(
        services.map(async (service) => {
          const integration = await storage.getOrganizationIntegration(org.id, service);
          // Reads whichever shape the key is stored in. This panel used to read
          // the plaintext field only, so it reported "not configured" for any
          // key set through POST /api/integrations/:provider — and, once keys
          // are encrypted at rest, would have reported it for every key.
          const creds = readIntegrationCredentials<{ apiKey?: string }>(
            integration,
            org.id,
            `${service} status`,
          );
          // P9-2a: regrid status resolves vault-first (a vault-only key has
          // no legacy row); other services keep the legacy read.
          // P9-2b: lob status resolves vault-first the same way.
          // P9-2c: sendgrid status resolves vault-first the same way.
          // P9-2f: rapidapi status resolves vault-first the same way.
          // P9-2d: twilio status resolves vault-first the same way — its
          // legacy field is authToken and its vault value IS the tuple
          // "<accountSid>:<authToken>:<phoneNumber>", so the masked key
          // is the token parsed out of the tuple (the resolver's legacy
          // fallback already returns the bare authToken).
          let apiKey = creds?.apiKey;
          if (service === "regrid" || service === "lob" || service === "sendgrid" || service === "twilio" || service === "rapidapi") {
            const { resolveProviderCredential } = await import("./services/providers/resolveProviderCredential");
            const resolved = await resolveProviderCredential(org.id, {
              channel: service === "lob" ? "lob" : service === "sendgrid" ? "sendgrid" : service === "twilio" ? "twilio" : service === "rapidapi" ? "rapidapi" : "regrid",
              legacyProvider: service,
              legacyField: service === "twilio" ? "authToken" : "apiKey",
            });
            if (service === "twilio") {
              if (resolved) {
                const parts = resolved.split(":");
                apiKey = parts.length === 3 && parts.every(Boolean) ? parts[1] : resolved;
              } else {
                apiKey = undefined;
              }
            } else {
              apiKey = resolved ?? undefined;
            }
          }
          // P9-2e: aws_ses status resolves vault-first via its JSON bag
          // (channel 'ses', the vault name for the legacy 'aws_ses'
          // provider); the displayed key is the accessKeyId, reported
          // only when the bag carries both secret-bearing fields — the
          // same gate the send path applies. The legacy fallback reads
          // the same fields out of the legacy bag.
          if (service === "aws_ses") {
            const { readSesVaultBag } = await import("./services/providers/sesCredential");
            const sesBag = await readSesVaultBag(org.id);
            if (sesBag) {
              apiKey = sesBag.accessKeyId;
            } else {
              const legacySes = readIntegrationCredentials<{ accessKeyId?: string; secretAccessKey?: string }>(
                integration,
                org.id,
                "aws_ses status",
              );
              apiKey = legacySes?.accessKeyId && legacySes?.secretAccessKey ? legacySes.accessKeyId : undefined;
            }
          }
          return {
            provider: service,
            isConfigured: !!apiKey,
            maskedKey: apiKey
              ? apiKey.slice(0, 3) + "..." + apiKey.slice(-4)
              : undefined,
            lastValidatedAt: integration?.lastValidatedAt?.toISOString(),
            validationError: integration?.validationError,
          };
        })
      );
      
      res.json(statuses);
    } catch (error: any) {
      logger.error("Error fetching integration statuses", error);
      Errors.internal(res, new Error('Failed to fetch integration statuses'));
    }
  });

  // Save API key for a service
  api.post("/api/settings/save-api-key", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const { service, apiKey } = req.body;

      if (service === "twilio") return Errors.badRequest(res, TWILIO_FULL_CREDENTIAL_POINTER);
      if (service === "aws_ses") return Errors.badRequest(res, SES_POINTER);

      if (!service || !apiKey) {
        return Errors.badRequest(res, "Service and API key are required");
      }

      // Validate service is one of the allowed ones
      const allowedServices = ["lob", "regrid", "twilio", "sendgrid", "rapidapi"];
      if (!allowedServices.includes(service)) {
        return Errors.badRequest(res, "Invalid service");
      }

      // P9-2a write freeze: a regrid key saved here lands in the canonical
      // vault via setByokCredential — never in the legacy store.
      // P9-2b: lob is frozen the same way.
      // P9-2c: sendgrid is frozen the same way.
      // P9-2f: rapidapi is frozen the same way.
      if (service === "regrid" || service === "lob" || service === "sendgrid" || service === "rapidapi") {
        const { setByokCredential } = await import("./services/byok/key-vault");
        await setByokCredential({ organizationId: org.id, channel: service === "lob" ? "lob" : service === "sendgrid" ? "sendgrid" : service === "rapidapi" ? "rapidapi" : "regrid", plaintext: apiKey });
        return res.json({ success: true, message: `${service} API key saved successfully` });
      }

      // Save the integration. upsertOrganizationIntegration handles both the
      // create and update paths internally (keyed on organizationId+provider).
      const existing = await storage.getOrganizationIntegration(org.id, service);

      // This route wrote the key IN THE CLEAR, while POST /api/integrations
      // encrypted the same key for the same five providers. It is a credential:
      // it is sealed, like every other credential in this column.
      //
      // The merge is onto the DECRYPTED bag rather than onto `existing.
      // credentials`, which is what the previous version could not do — it
      // merged onto the raw column, so an org with an envelope ended up with
      // both shapes and two halves of the codebase reading different keys.
      const merged = {
        ...(readIntegrationCredentials(existing, org.id, `${service} save`) ?? {}),
        apiKey,
      };

      await storage.upsertOrganizationIntegration({
        organizationId: org.id,
        provider: service,
        isEnabled: true,
        credentials: sealIntegrationCredentials(merged, org.id),
        lastValidatedAt: clock.now(),
        validationError: null,
      });

      res.json({ success: true, message: `${service} API key saved successfully` });
    } catch (error: any) {
      logger.error("Error saving API key", error);
      Errors.internal(res, error);
    }
  });

  // Validate Lob API key
  api.post("/api/settings/validate-lob", isAuthenticated, async (req, res) => {
    try {
      const { apiKey } = req.body;

      if (!apiKey) {
        return sendErrorWithFields(res, 400, "API_KEY_REQUIRED", "API key is required", {
          valid: false,
        });
      }

      // Make a simple API call to verify the key works
      const response = await fetch("https://api.lob.com/v1/addresses", {
        headers: {
          Authorization: `Basic ${Buffer.from(apiKey + ":").toString("base64")}`,
        },
      });

      res.json({ valid: response.ok });
    } catch (error) {
      logger.error("Lob validation error", error);
      res.json({ valid: false });
    }
  });

  // Validate Regrid API key
  api.post("/api/settings/validate-regrid", isAuthenticated, async (req, res) => {
    try {
      const { apiKey } = req.body;

      if (!apiKey) {
        return sendErrorWithFields(res, 400, "API_KEY_REQUIRED", "API key is required", {
          valid: false,
        });
      }

      // Verify the key against a REAL endpoint. The old URL (api.regrid.com/v1)
      // was the wrong host+version and 404'd, so this always returned
      // valid:false even for good keys. Use the same v2 selector path the real
      // lookups use; 401/403 means the key is bad, 2xx means it works.
      const response = await fetch(
        "https://app.regrid.com/api/v2/parcels/address?query=1600%20Pennsylvania%20Ave%20NW,%20Washington,%20DC&limit=1",
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );

      res.json({ valid: response.ok });
    } catch (error) {
      logger.error("Regrid validation error", error);
      res.json({ valid: false });
    }
  });

  // Validate Twilio API key (Account SID + Auth Token)
  api.post("/api/settings/validate-twilio", isAuthenticated, async (req, res) => {
    try {
      const { apiKey } = req.body;

      if (!apiKey) {
        return sendErrorWithFields(res, 400, "API_KEY_REQUIRED", "API key is required", {
          valid: false,
        });
      }

      // The org's OWN Twilio account: "SID:TOKEN". There is no platform
      // fallback — a bare token used to be tried against AcreOS's own
      // TWILIO_ACCOUNT_SID, which is a platform credential this route must
      // never lend (customers bring their own accounts), and a probe of it.
      // The SID goes into the request path, so its shape is checked first.
      const [sid, token] = typeof apiKey === "string" ? apiKey.split(":") : [];
      if (!isTwilioAccountSid(sid) || !token) {
        return res.json({ valid: false, message: "Enter your Twilio Account SID and Auth Token as SID:TOKEN (the SID starts with AC)." });
      }

      const response = await fetch(twilioAccountUrl(sid), {
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
        },
      });

      res.json({ valid: response.ok });
    } catch (error) {
      logger.error("Twilio validation error", error);
      res.json({ valid: false });
    }
  });

  // Validate SendGrid API key (read-only scopes check — does NOT send email)
  api.post("/api/settings/validate-sendgrid", isAuthenticated, async (req, res) => {
    try {
      const { apiKey } = req.body;

      if (!apiKey) {
        return sendErrorWithFields(res, 400, "API_KEY_REQUIRED", "API key is required", {
          valid: false,
        });
      }

      // Use a read-only endpoint to verify the key — GET /v3/scopes
      const response = await fetch("https://api.sendgrid.com/v3/scopes", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      });

      res.json({ valid: response.ok });
    } catch (error) {
      logger.error("SendGrid validation error", error);
      res.json({ valid: false });
    }
  });

  // Validate RapidAPI Property Lines key
  api.post("/api/settings/validate-rapidapi", isAuthenticated, async (req, res) => {
    try {
      const { apiKey } = req.body;

      if (!apiKey) {
        return sendErrorWithFields(res, 400, "API_KEY_REQUIRED", "API key is required", {
          valid: false,
        });
      }

      // Make a simple API call to verify the key works
      const response = await fetch("https://property-lines.p.rapidapi.com/get_all_us_state_boundaries", {
        method: "GET",
        headers: {
          "x-rapidapi-host": "property-lines.p.rapidapi.com",
          "x-rapidapi-key": apiKey,
        },
      });

      res.json({ valid: response.ok });
    } catch (error) {
      logger.error("RapidAPI validation error", error);
      res.json({ valid: false });
    }
  });

  registerAIOperationsRoutes(api);

  // ============================================
  // TAX OPTIMIZER ROUTES (T79)
  // ============================================

  // A tax year the rate tables on file do not cover is refused (400, with the
  // table years), never computed on stale brackets (taxOptimizer.ts). So is an
  // estimate for a deal that isn't a sale, and a report with no known gain.
  async function refuseUncoveredTaxYear(res: Response, err: unknown): Promise<boolean> {
    const { TaxEstimateRefusedError, TaxTableNotOnFileError, TAX_TABLE_YEARS } = await import("./services/taxOptimizer");
    if (!(err instanceof TaxEstimateRefusedError || err instanceof TaxTableNotOnFileError)) return false;
    Errors.badRequest(res, err.message, {
      reason: err.reason,
      ...(err instanceof TaxTableNotOnFileError ? { requestedYear: err.requestedYear, tableYears: TAX_TABLE_YEARS } : {}),
    });
    return true;
  }

  // GET /api/tax-optimizer/position — year-end tax position analysis
  api.get("/api/tax-optimizer/position", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const taxYear = req.query.year ? parseInt(req.query.year as string) : clock.now().getFullYear();
      const { taxOptimizerService } = await import("./services/taxOptimizer");
      const position = await taxOptimizerService.analyzeYearEndPosition(org.id, taxYear);
      res.json(position);
    } catch (err: any) {
      if (await refuseUncoveredTaxYear(res, err)) return;
      logger.error("Tax optimizer error", err);
      Errors.internal(res, err);
    }
  });

  // GET /api/tax-optimizer/deal/:dealId — quick tax estimate for a deal
  api.get("/api/tax-optimizer/deal/:dealId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = parseInt(routeParam(req.params.dealId));
      const { taxOptimizerService } = await import("./services/taxOptimizer");
      const estimate = await taxOptimizerService.estimateDealTax(org.id, dealId);
      res.json(estimate);
    } catch (err: any) {
      if (await refuseUncoveredTaxYear(res, err)) return;
      Errors.internal(res, err);
    }
  });

  // POST /api/tax-optimizer/report — AI-generated tax planning report
  api.post("/api/tax-optimizer/report", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const taxYear = req.body.taxYear || clock.now().getFullYear();
      const { taxOptimizerService } = await import("./services/taxOptimizer");
      const report = await taxOptimizerService.generateTaxPlanningReport(org.id, taxYear);
      res.json({ report, taxYear });
    } catch (err: any) {
      if (await refuseUncoveredTaxYear(res, err)) return;
      Errors.internal(res, err);
    }
  });

  // GET /api/tax-optimizer/dealer-classification — dealer vs. investor
  // status assessment per §1221(a)(1). Audit-defense oriented.
  // Optional query: hoursLast12, exclusiveRealEstate (true|false)
  api.get("/api/tax-optimizer/dealer-classification", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const hoursLast12 = req.query.hoursLast12
        ? parseInt(String(req.query.hoursLast12), 10)
        : null;
      const exclusiveRealEstate =
        req.query.exclusiveRealEstate === "true"
          ? true
          : req.query.exclusiveRealEstate === "false"
          ? false
          : null;
      const { classifyDealerVsInvestor } = await import("./services/dealerInvestorClassifier");
      const result = await classifyDealerVsInvestor({
        orgId: org.id,
        selfReportedHoursLast12: Number.isFinite(hoursLast12 as number) ? hoursLast12 : null,
        exclusiveRealEstate,
      });
      res.json(result);
    } catch (err: any) {
      logger.error("Dealer classification error", err);
      Errors.internal(res, err);
    }
  });

  // POST /api/tax-optimizer/re-professional — §469(c)(7) test.
  // Body: { realEstateHoursThisYear, totalWorkHoursThisYear, hasMaterialParticipationLog }
  api.post("/api/tax-optimizer/re-professional", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const realEstateHoursThisYear = Number(req.body?.realEstateHoursThisYear ?? 0);
      const totalWorkHoursThisYear = Number(req.body?.totalWorkHoursThisYear ?? 0);
      const hasMaterialParticipationLog = Boolean(req.body?.hasMaterialParticipationLog);
      if (!Number.isFinite(realEstateHoursThisYear) || realEstateHoursThisYear < 0) {
        return Errors.badRequest(res, "realEstateHoursThisYear must be a non-negative number");
      }
      if (!Number.isFinite(totalWorkHoursThisYear) || totalWorkHoursThisYear < 0) {
        return Errors.badRequest(res, "totalWorkHoursThisYear must be a non-negative number");
      }
      const { evaluateRealEstateProfessional } = await import("./services/dealerInvestorClassifier");
      const result = evaluateRealEstateProfessional({
        realEstateHoursThisYear,
        totalWorkHoursThisYear,
        hasMaterialParticipationLog,
      });
      res.json(result);
    } catch (err: any) {
      logger.error("RE-professional test error", err);
      Errors.internal(res, err);
    }
  });

  // ============================================
  // INVESTOR VERIFICATION ROUTES (T82)
  // ============================================

  // Investor profiles exist to populate the cross-org investor directory —
  // a MARKETPLACE under the ~25-customer expansion ladder (founder decision
  // 2026-10-20 #4). Every profile route is ladder-gated, fails closed.
  const investorNetworkLadder = requireLadderFlag("feature_marketplace");

  // GET /api/investor-profiles/my — get or create own investor profile
  api.get("/api/investor-profiles/my", isAuthenticated, getOrCreateOrg, investorNetworkLadder, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const { db: database } = await import("./db");
      const { investorProfiles } = await import("@shared/schema");
      const { eq } = await import("drizzle-orm");
      const [profile] = await database
        .select()
        .from(investorProfiles)
        .where(eq(investorProfiles.organizationId, org.id));
      res.json({ profile: profile || null });
    } catch (err: any) {
      Errors.internal(res, err);
    }
  });

  // POST /api/investor-profiles — create/update investor profile
  api.post("/api/investor-profiles", isAuthenticated, getOrCreateOrg, investorNetworkLadder, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const body = req.body;
      const { db: database } = await import("./db");
      const { investorProfiles } = await import("@shared/schema");
      const { eq, and } = await import("drizzle-orm");

      const [existing] = await database
        .select()
        .from(investorProfiles)
        .where(eq(investorProfiles.organizationId, org.id));

      // A profile's tenant and owner are not editable by the caller.
      // `...body` was spread straight into the update, and — worse — into the
      // insert AFTER `organizationId: org.id`, so a request carrying
      // `organizationId` OVERRODE the server's own value and filed the profile
      // under another organization. Same class as the campaign-reassignment
      // hole fixed in 6c8bd244 (2026-09-04).
      // The body supplies only the customer-editable columns
      // (investorProfileEdits, an allowlist): the row's id, tenant key and
      // timestamps, and the platform's verification and reputation fields,
      // are never taken from it.
      const { investorProfileEdits } = await import("./services/marketplace");
      const safeBody = investorProfileEdits(body);

      if (existing) {
        const [updated] = await database
          .update(investorProfiles)
          .set({ ...safeBody, updatedAt: clock.now() })
          .where(
            and(
              eq(investorProfiles.id, existing.id),
              eq(investorProfiles.organizationId, org.id),
            ),
          )
          .returning();
        res.json({ profile: updated });
      } else {
        const [created] = await database
          .insert(investorProfiles)
          // The server's own fields come AFTER the spread, so they win. The
          // cast is only to satisfy Drizzle's overload — `safeBody` carries
          // customer-editable columns only.
          .values({
            ...safeBody,
            organizationId: org.id,
            userId: user?.id || "unknown",
            verificationStatus: "pending",
            createdAt: clock.now(),
            updatedAt: clock.now(),
          } as unknown as typeof investorProfiles.$inferInsert)
          .returning();
        res.json({ profile: created });
      }
    } catch (err: any) {
      Errors.internal(res, err);
    }
  });

  // POST /api/investor-profiles/verify — submit verification documents
  api.post("/api/investor-profiles/verify", isAuthenticated, getOrCreateOrg, investorNetworkLadder, async (req, res) => {
    try {
      const org = req.organization;
      const { verificationType, documentUrl, selfAttestation } = req.body;
      const { db: database } = await import("./db");
      const { investorProfiles } = await import("@shared/schema");
      const { eq } = await import("drizzle-orm");

      // Simple self-attestation verification (production would integrate with Stripe Identity or Persona).
      // TODO(tsc): investor_profiles has no verificationStatus/verificationData
      // columns. Mapping status to the boolean isVerified column and storing the
      // document URL in verificationDocuments. A richer verification-metadata
      // column is needed to persist verificationType/reviewStatus.
      const [updated] = await database
        .update(investorProfiles)
        .set({
          isVerified: Boolean(selfAttestation),
          verificationDocuments: documentUrl ? [documentUrl] : [],
          verifiedAt: selfAttestation ? clock.now() : null,
          updatedAt: clock.now(),
        })
        .where(eq(investorProfiles.organizationId, org.id))
        .returning();

      res.json({
        success: true,
        profile: updated,
        message: selfAttestation
          ? "Identity verified via self-attestation. Investor badge enabled."
          : "Verification documents submitted for review (1-2 business days).",
      });
    } catch (err: any) {
      Errors.internal(res, err);
    }
  });

  // GET /api/investor-profiles/directory — browse verified investors in marketplace
  api.get("/api/investor-profiles/directory", isAuthenticated, getOrCreateOrg, investorNetworkLadder, async (req, res) => {
    try {
      const { db: database } = await import("./db");
      const { investorProfiles } = await import("@shared/schema");
      const { eq, and } = await import("drizzle-orm");
      // SEC (2026-09-04): PROJECT, do not ship the row. A cross-org directory
      // of verified investors is the feature — but `select()` with no
      // projection also shipped the private half of the table to every
      // authenticated user of every org: `verificationDocuments`, the
      // identity-verification document URLs written by
      // POST /api/investor-profiles/verify, plus `organizationId` and
      // `lastActiveAt`. The schema even labels the split ("Public info" /
      // "Verification"); the query ignored it.
      //
      // The columns below are the "Public info", "Specialization" and
      // "Reputation" blocks. Adding a column to this table must not add it to
      // this response — that is the whole point of naming them.
      const profiles = await database
        .select({
          id: investorProfiles.id,
          displayName: investorProfiles.displayName,
          bio: investorProfiles.bio,
          location: investorProfiles.location,
          website: investorProfiles.website,
          specialties: investorProfiles.specialties,
          preferredStates: investorProfiles.preferredStates,
          investmentRange: investorProfiles.investmentRange,
          isVerified: investorProfiles.isVerified,
          verifiedAt: investorProfiles.verifiedAt,
          dealsClosed: investorProfiles.dealsClosed,
          avgResponseTimeHours: investorProfiles.avgResponseTimeHours,
          reliabilityScore: investorProfiles.reliabilityScore,
          rating: investorProfiles.rating,
          reviewCount: investorProfiles.reviewCount,
        })
        .from(investorProfiles)
        .where(eq(investorProfiles.isVerified, true))
        .limit(50);
      res.json({ profiles, count: profiles.length });
    } catch (err: any) {
      Errors.internal(res, err);
    }
  });

  // ============================================

}


/**
 * Twilio's server-to-server callbacks: inbound SMS (replies AND STOP
 * opt-outs), outbound delivery status, call-recording status.
 *
 * Registered by `registerRoutes` BEFORE the `/api` session catch-all
 * (`app.use('/api', isAuthenticated, getOrCreateOrg, …)`), never from
 * `registerMiscRoutes`, which runs after it. Twilio carries no session: behind
 * the catch-all every callback was answered 401 before its signature check
 * ran, and under E2E test auth the catch-all's org resolution ran inside the
 * provider's callback. Each route authenticates itself with Twilio's
 * signature (fail closed) and takes its org only from what that check
 * resolved. Pinned by tests/unit/inboundWebhooksReachAnonymously.test.ts.
 */
export async function registerTwilioWebhookRoutes(app: Express): Promise<void> {
  const api = app;
  const smsServiceModule = await import("./services/smsService");

  api.post("/api/webhooks/twilio/sms", verifyInboundTwilioSms, async (req, res) => {
    try {
      const { From, To, Body, MessageSid } = req.body;

      if (!From || !Body || !MessageSid) {
        return res.status(400).send("Invalid webhook payload");
      }

      // Pillar 9.5 — dedup by MessageSid. Twilio retries on 5xx and on
      // any timeout >15s; without this dedup, transient processing slow-
      // downs caused duplicate inbound-SMS rows in the messages table.
      const dedupCheck = await withIdempotency(
        "twilio",
        MessageSid,
        "sms.inbound",
        async () => "ok",
      );
      if (dedupCheck.duplicate) {
        logger.debug(`[Twilio Webhook] duplicate inbound SMS ${MessageSid} — already processed`);
        return res.status(200).send("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>");
      }

      logger.info(`[Twilio Webhook] Incoming SMS from ${From} to ${To}: ${Body.substring(0, 50)}...`);

      // The org is the one verifyInboundTwilioSms resolved from the `To`
      // number across EVERY place a number can be configured (BYOK vault,
      // purchased numbers, tracking pool) and whose own token
      // — or the platform's — verified the signature. It is never re-derived
      // here: a second, narrower lookup is how BYO numbers went unmatched.
      const verified = res.locals.twilioInbound as VerifiedTwilioInbound | undefined;
      const matchingOrg =
        verified?.organizationId != null ? { organizationId: verified.organizationId } : null;

      if (matchingOrg) {
        try {
          // Check for STOP/START opt keywords BEFORE storing the message
          const { processOptKeyword } = await import("./services/tcpaCompliance");
          const optResult = await processOptKeyword(
            matchingOrg.organizationId,
            From,
            Body,
            MessageSid
          );

          if (optResult.action === 'opt_out') {
            logger.info(`[Twilio Webhook] Opt-out received from ${From} — lead ${optResult.leadId ?? "(none matched)"} opted out`);
            if (optResult.leadId == null) {
              // No lead row to mark do-not-contact. Record the text itself
              // (as an unattached inbound) so the reply gate sees the opt-out
              // as this number's latest message and refuses to answer it
              // (DEFECT-0104). Best-effort: the confirmation still goes out.
              try {
                await smsServiceModule.handleIncomingSMS(matchingOrg.organizationId, From, To, Body, MessageSid);
              } catch (recordErr) {
                logger.error(
                  "[Twilio Webhook] could not record an unmatched opt-out",
                  recordErr instanceof Error ? recordErr : undefined,
                  { metadata: { organizationId: matchingOrg.organizationId, messageSid: MessageSid } },
                );
              }
            }
            // Respond with TCPA-required opt-out confirmation message
            res.status(200).send(
              '<?xml version="1.0" encoding="UTF-8"?><Response><Message>You have been unsubscribed and will receive no further messages. Reply START to re-subscribe.</Message></Response>'
            );
            return;
          }
          // A carrier-level "YES" (optResult.action === 'carrier_opt_in') is
          // recorded by processOptKeyword but does NOT re-subscribe the lead
          // inside AcreOS; it falls through and is stored as an ordinary reply.
          if (optResult.action === 'opt_in') {
            logger.info(`[Twilio Webhook] START keyword received from ${From} — lead ${optResult.leadId} opted in`);
            res.status(200).send(
              '<?xml version="1.0" encoding="UTF-8"?><Response><Message>You have been re-subscribed. Reply STOP at any time to unsubscribe.</Message></Response>'
            );
            return;
          }

          const inboundResult = await smsServiceModule.handleIncomingSMS(
            matchingOrg.organizationId,
            From,
            To,
            Body,
            MessageSid
          );
          logger.info(`[Twilio Webhook] Inbound SMS stored for org ${matchingOrg.organizationId}`);

          // TTFM companion metric — the org's first seller response.
          // Opt-keyword traffic (STOP/START) returned above, and W1.4 gates
          // on a MATCHED lead — an unattached reply from an unknown number
          // isn't proof a seller responded. Idempotent FIRST-occurrence.
          if (inboundResult.leadId) {
            try {
              const { recordActivationEventAsync } = await import("./services/activation");
              recordActivationEventAsync({
                orgId: matchingOrg.organizationId,
                userId: null,
                eventName: "first_seller_response",
                eventValue: { channel: "sms", leadId: inboundResult.leadId },
              });
            } catch { /* non-fatal */ }
          }
        } catch (inboundError: any) {
          logger.error("[Twilio Webhook] Error storing inbound SMS", undefined, { metadata: { detail: inboundError.message } });
        }
      } else {
        logger.info("[Twilio Webhook] No matching organization found for phone", { metadata: { detail: To } });
      }

      res.status(200).send("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>");
    } catch (error: any) {
      logger.error("Twilio webhook error", error);
      res.status(500).send("Webhook processing error");
    }
  });

  // POST /api/webhooks/twilio/sms-status
  // Twilio posts delivery status updates for outbound messages here.
  api.post("/api/webhooks/twilio/sms-status", verifyTwilioSignature, async (req, res) => {
    res.status(200).send("OK");
    const { MessageSid, MessageStatus, ErrorCode, ErrorMessage } = req.body;
    if (!MessageSid || !MessageStatus) return;

    // Pillar 9.5 — dedup by (MessageSid + MessageStatus). The same SMS
    // can transition through multiple statuses (sent → delivered) so we
    // include the status to distinguish each transition.
    const dedup = await withIdempotency(
      "twilio",
      `${MessageSid}:${MessageStatus}`,
      "sms.status",
      async () => "ok",
    );
    if (dedup.duplicate) return;

    try {
      const { messages } = await import("@shared/schema");
      const { eq } = await import("drizzle-orm");
      const statusMap: Record<string, string> = {
        sent: 'sent',
        delivered: 'delivered',
        failed: 'failed',
        undelivered: 'failed',
        read: 'delivered',
      };
      const mappedStatus = statusMap[MessageStatus] || MessageStatus;
      await db.update(messages)
        .set({ status: mappedStatus, updatedAt: clock.now() } as any)
        .where(eq(messages.externalId, MessageSid));

      if (ErrorCode) {
        logger.warn(`[Twilio] SMS ${MessageSid} error ${ErrorCode}: ${ErrorMessage}`);
      }
    } catch (err: any) {
      logger.error("[Twilio SMS Status] Update failed", err);
    }
  });

  // POST /api/webhooks/twilio/call-status/:orgId/:leadId/:leg
  // Click-to-call status (W3.9). Verified with the org's OWN Twilio token and
  // AccountSid; writes only to that org's lead, only for a call AcreOS started.
  api.post("/api/webhooks/twilio/call-status/:orgId/:leadId/:leg", verifyOrgTwilioCallCallback, async (req, res) => {
    try {
      const leg = routeParam(req.params.leg);
      const leadId = Number(routeParam(req.params.leadId));
      if ((leg !== "operator" && leg !== "lead") || !Number.isInteger(leadId)) return Errors.badRequest(res, "Unknown call leg");
      const { organizationId } = res.locals.twilioCallCallback as { organizationId: number };
      const { recordCallStatus } = await import("./services/clickToCall");
      await recordCallStatus({ organizationId, leadId, leg, body: (req.body ?? {}) as Record<string, unknown> });
      res.sendStatus(204);
    } catch (err) {
      return Errors.internal(res, err as Error);
    }
  });

  // POST /api/webhooks/twilio/call-confirm/:orgId/:leadId
  // Click-to-call keypress (W3.9). Verified like call-status. Answers TwiML:
  // the lead is dialled only when the operator pressed 1; anything else —
  // including an error here — hangs up, so a failure never dials the lead.
  api.post("/api/webhooks/twilio/call-confirm/:orgId/:leadId", verifyOrgTwilioCallCallback, async (req, res) => {
    const HANGUP = "<Response><Hangup/></Response>";
    try {
      const { confirmOperatorLeg } = await import("./services/clickToCall");
      const leadId = Number(routeParam(req.params.leadId));
      const { organizationId } = res.locals.twilioCallCallback as { organizationId: number };
      const twiml = Number.isInteger(leadId) && leadId > 0
        ? (await confirmOperatorLeg({ organizationId, leadId, body: (req.body ?? {}) as Record<string, unknown> })).twiml
        : HANGUP;
      res.type("text/xml").send(twiml);
    } catch (err) {
      logger.error("[clickToCall] confirm callback failed — hanging up, lead not dialled", err instanceof Error ? err : undefined);
      res.type("text/xml").send(HANGUP);
    }
  });

  // POST /api/webhooks/twilio/recording-status
  // Twilio posts here when a call recording is ready.
  // Looks up the pending transcript by CallSid, then triggers Whisper transcription.
  api.post("/api/webhooks/twilio/recording-status", verifyTwilioSignature, async (req, res) => {
    // Always respond 200 immediately so Twilio doesn't retry
    res.status(200).send("OK");

    const { CallSid, RecordingUrl, RecordingSid, RecordingStatus } = req.body;

    if (RecordingStatus !== "completed" || !RecordingUrl || !CallSid) return;

    // Pillar 9.5 — dedup by RecordingSid (Twilio's globally-unique id for
    // the recording). Falls back to CallSid when RecordingSid is absent
    // — older Twilio API versions on legacy accounts.
    const recordingDedup = await withIdempotency(
      "twilio",
      RecordingSid || `call:${CallSid}`,
      "recording.complete",
      async () => "ok",
    );
    if (recordingDedup.duplicate) {
      logger.debug(`[Twilio Recording] duplicate recording-status ${RecordingSid ?? CallSid}`);
      return;
    }

    try {
      // Only a recording on Twilio's own API host is ever downloaded; the URL
      // is rebuilt on that host (as the .mp3 the transcriber reads) or refused.
      const audioUrl = twilioRecordingAudioUrl(RecordingUrl);
      if (!audioUrl) {
        logger.warn("[Twilio Recording] RecordingUrl is not a Twilio recording — not fetched", {
          metadata: { callSid: CallSid },
        });
        return;
      }

      // Find the transcript that corresponds to this call
      const [transcript] = await db
        .select()
        .from(callTranscripts)
        .where(eq(callTranscripts.callId, CallSid))
        .limit(1);

      if (!transcript) {
        logger.info(`[Twilio Recording] No transcript found for CallSid ${CallSid}`);
        return;
      }

      // Update the audioUrl on the transcript record
      await db
        .update(callTranscripts)
        .set({ audioUrl })
        .where(eq(callTranscripts.id, transcript.id));

      // Trigger Whisper transcription asynchronously
      const { voiceCallAIService } = await import("./services/voiceCallAI");
      voiceCallAIService.transcribeCall(transcript.id, audioUrl).catch((err: any) => {
        logger.error(`[Twilio Recording] Whisper transcription failed for transcript ${transcript.id}`, err);
      });

      logger.info(`[Twilio Recording] Queued transcription for transcript ${transcript.id} (CallSid ${CallSid})`);
    } catch (error: any) {
      logger.error("[Twilio Recording] Webhook error", error);
    }
  });
}
