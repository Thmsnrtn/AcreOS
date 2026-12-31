/**
 * Team-readiness routes — Phase 5 §5 (per-seat pricing, lead assignment
 * rules, Slack/Teams integrations, offer-approval queue).
 *
 * All endpoints under /api/team-readiness/* are admin-or-above gated unless
 * documented otherwise. The server is the source of truth for tier limits;
 * the client must round-trip through these endpoints to mutate state.
 *
 * The per-rep "manager dashboard" read (GET /rep-performance) was deleted
 * 2026-11-06 (W2-TEAM): no screen reached it, it duplicated the live team
 * dashboard (GET /api/team/performance, Analytics → Team), and it labelled
 * purchase prices as revenue.
 */

import type { Express } from "express";
import { z } from "zod";
import { and, asc, desc, eq, ne, sql, inArray } from "drizzle-orm";
import { db, storage } from "./storage";
import {
  organizations,
  teamMembers,
  leadAssignmentRules,
  orgIntegrationsSlack,
  offerApprovals,
  offers,
} from "@shared/schema";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireAdminOrAbove } from "./utils/permissions";
import { Errors } from "./utils/errors";
import { effectiveTierFor, isOnTrial } from "./services/effectiveTier";
import { logger } from "./utils/logger";
import {
  TIER_PRICES_CENTS,
  tierForSubscriptionTier,
  type Tier,
  type BillingInterval,
} from "@shared/billing/tier-pricing";
import {
  totalMonthlyBillCents,
  seatAddonCents,
  describeSeatPricing,
  effectiveSeatAllowance,
  planAdmitsSeats,
  seatRuleFor,
  billableExtraSeats,
} from "@shared/billing/seats";
import type { AuthenticatedRequest } from "./types/request";
import { refuseSeatPurchase } from "./utils/firstRunRefusals";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

/** Most pending offer approvals the queue lists at once, oldest first. */
const OFFER_APPROVAL_PENDING_CAP = 500;
/** Most decided offer approvals the "Recently decided" history lists. */
const OFFER_APPROVAL_DECIDED_CAP = 200;

// ─── Validation schemas ─────────────────────────────────────────────────────
const upsertRuleSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().min(1).max(120),
  ruleType: z.enum(["round_robin", "territory", "random"]),
  priority: z.number().int().min(0).max(10000).default(100),
  territoryFilter: z.object({
    states: z.array(z.string()).optional(),
    counties: z.array(z.string()).optional(),
    // null as well as absent: that is how a rule without a location is stored,
    // and the editor sends back the rule it read.
  }).nullish(),
  weightedAssignees: z.array(z.object({
    teamMemberId: z.number().int().positive(),
    weight: z.number().int().min(1).max(100).default(1),
  })).min(1),
  isDefault: z.boolean().default(false),
  isActive: z.boolean().default(true),
});

const slackIntegrationSchema = z.object({
  provider: z.enum(["slack", "teams"]).default("slack"),
  webhookUrl: z.string().url(),
  channelName: z.string().optional(),
  eventTypes: z.array(z.string()).default(["deal_closed", "big_lead_arrived"]),
  isActive: z.boolean().default(true),
});

const setSeatCountSchema = z.object({
  seatCount: z.number().int().min(1).max(500),
});

const offerThresholdSchema = z.object({
  requiresApprovalOffersOver: z.number().nonnegative().nullable(),
});

const approvalDecisionSchema = z.object({
  decision: z.enum(["approved", "declined"]),
  notes: z.string().max(2000).optional(),
});

// ─── Registration ───────────────────────────────────────────────────────────
export function registerTeamReadinessRoutes(app: Express): void {
  // ── Per-seat pricing ───────────────────────────────────────────────────
  app.get(
    "/api/team-readiness/billing-summary",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const tier = tierForSubscriptionTier(org.subscriptionTier);
        const interval = (org.billingInterval as BillingInterval) || "monthly";
        const seatCount = effectiveSeatAllowance(org.subscriptionTier, org.seatCount, org.additionalSeats);
        const rule = seatRuleFor(org.subscriptionTier);

        if (!tier) {
          // Nothing is billed on Free or during a trial. The trial's included
          // seats (Pro's) are usable, so say so instead of "upgrade to add".
          const onTrial = isOnTrial(org);
          const trialTier = effectiveTierFor(org);
          return res.json({
            tier: null,
            onTrial,
            seatCount: onTrial ? effectiveSeatAllowance(trialTier, org.seatCount, org.additionalSeats) : seatCount,
            interval,
            description: onTrial
              ? `Your trial includes ${seatRuleFor(trialTier).includedSeats} seats until it ends. Nothing is billed.`
              : "Free tier — upgrade to add seats.",
            baseCents: 0,
            seatAddonCents: 0,
            totalCents: 0,
            canAddMoreSeats: false,
          });
        }

        return res.json({
          tier,
          seatCount,
          interval,
          description: describeSeatPricing(tier, org.seatCount, interval),
          baseCents: TIER_PRICES_CENTS[tier].priceMonthlyCents,
          seatAddonCents: seatAddonCents(tier, org.seatCount, interval),
          totalCents: totalMonthlyBillCents(tier, org.seatCount, interval),
          includedSeats: rule.includedSeats,
          maxSeats: rule.maxSeats,
          perSeatCents: TIER_PRICES_CENTS[tier].priceMonthlyPerSeatCents,
          canAddMoreSeats: planAdmitsSeats(org.subscriptionTier, seatCount + 1),
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/team-readiness/seat-count",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const parsed = setSeatCountSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const tier = tierForSubscriptionTier(org.subscriptionTier);
        if (!tier) return Errors.forbidden(res, "Free tier cannot add seats — upgrade required");
        if (!planAdmitsSeats(org.subscriptionTier, parsed.data.seatCount)) {
          return Errors.forbidden(
            res,
            `Tier ${tier} is capped at ${seatRuleFor(org.subscriptionTier).maxSeats} seat(s).`,
          );
        }
        // Billable seats (beyond the plan's included ones) are added by
        // support today, exactly as the seat purchase route says. The stored
        // seat_count is what the add-on sync below bills, so this route may
        // lower it, or keep it within the included seats or the count already
        // on file — never raise it into new billable seats.
        if (
          billableExtraSeats(org.subscriptionTier, parsed.data.seatCount) >
          billableExtraSeats(org.subscriptionTier, org.seatCount)
        ) {
          return refuseSeatPurchase(res, org.subscriptionTier);
        }

        await db
          .update(organizations)
          .set({ seatCount: parsed.data.seatCount, updatedAt: clock.now() })
          .where(eq(organizations.id, org.id));

        // Stripe subscription update is delegated to the existing
        // server/stripeService — we record the desired state here and the
        // billing reconciler picks it up on next webhook tick. This keeps
        // the route fast even when Stripe is unreachable.
        try {
          const { syncSeatAddon } = await import("./services/billing/seatBilling");
          await syncSeatAddon(org.id, parsed.data.seatCount).catch((e) => {
            logger.warn("syncSeatAddon failed (non-fatal)", { error: (e as Error).message });
          });
        } catch { /* non-fatal */ }

        return res.json({ ok: true, seatCount: parsed.data.seatCount });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── Pre-flight check before sending an invite ─────────────────────────
  app.get(
    "/api/team-readiness/invite-preflight",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        // Whether the next invite fits is a limit: the tier in effect answers.
        const planTier = effectiveTierFor(org);
        const tier = tierForSubscriptionTier(planTier);
        const seatCount = effectiveSeatAllowance(planTier, org.seatCount, org.additionalSeats);

        // Count active members to know the next seat the invite will fill.
        const [{ count: activeCount }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.organizationId, org.id),
              eq(teamMembers.isActive, true),
            ),
          );

        const requestedSeat = activeCount + 1;
        const admits = planAdmitsSeats(planTier, requestedSeat);
        const needsUpgrade = !admits;
        const needsSeatPurchase = admits && requestedSeat > seatCount;

        return res.json({
          tier,
          seatCount,
          activeMembers: activeCount,
          requestedSeat,
          needsUpgrade,
          needsSeatPurchase,
          additionalMonthlyCents: tier
            ? seatAddonCents(tier, requestedSeat, (org.billingInterval as BillingInterval) || "monthly") -
              seatAddonCents(tier, seatCount, (org.billingInterval as BillingInterval) || "monthly")
            : 0,
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── Lead assignment rules ──────────────────────────────────────────────
  app.get(
    "/api/team-readiness/lead-assignment-rules",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const rows = await db
          .select()
          .from(leadAssignmentRules)
          .where(eq(leadAssignmentRules.organizationId, org.id))
          .orderBy(asc(leadAssignmentRules.priority));
        return res.json({ rules: rows });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/team-readiness/lead-assignment-rules",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const parsed = upsertRuleSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const data = parsed.data;

        // A rule may only name this organization's own team members. The
        // assigner re-filters to active members at assignment time, but a
        // rule row must never hold another organization's member ids.
        // Inactive members of THIS org are allowed: re-saving a rule that
        // still lists someone since deactivated must not fail.
        const namedIds = [...new Set(data.weightedAssignees.map((a) => a.teamMemberId))];
        const ownIds = new Set(
          (
            await db
              .select({ id: teamMembers.id })
              .from(teamMembers)
              .where(and(eq(teamMembers.organizationId, org.id), inArray(teamMembers.id, namedIds)))
          ).map((m) => m.id),
        );
        if (namedIds.some((id) => !ownIds.has(id))) {
          return Errors.badRequest(res, "Every assignee must be a member of your team.");
        }

        if (data.id) {
          const [updated] = await db
            .update(leadAssignmentRules)
            .set({
              name: data.name,
              ruleType: data.ruleType,
              priority: data.priority,
              territoryFilter: data.territoryFilter ?? null,
              weightedAssignees: data.weightedAssignees,
              isDefault: data.isDefault,
              isActive: data.isActive,
              updatedAt: clock.now(),
            })
            .where(
              and(
                eq(leadAssignmentRules.id, data.id),
                eq(leadAssignmentRules.organizationId, org.id),
              ),
            )
            .returning();
          if (!updated) return Errors.notFound(res, "Rule");
          return res.json({ rule: updated });
        }

        const [created] = await db
          .insert(leadAssignmentRules)
          .values({
            organizationId: org.id,
            name: data.name,
            ruleType: data.ruleType,
            priority: data.priority,
            territoryFilter: data.territoryFilter ?? null,
            weightedAssignees: data.weightedAssignees,
            isDefault: data.isDefault,
            isActive: data.isActive,
          })
          .returning();

        return res.status(201).json({ rule: created });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.delete(
    "/api/team-readiness/lead-assignment-rules/:id",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const id = Number.parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid rule id");
        const [deleted] = await db
          .delete(leadAssignmentRules)
          .where(
            and(
              eq(leadAssignmentRules.id, id),
              eq(leadAssignmentRules.organizationId, org.id),
            ),
          )
          .returning();
        if (!deleted) return Errors.notFound(res, "Rule");
        return res.json({ ok: true });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/team-readiness/lead-assignment-rules/test",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const sample = z
          .object({ state: z.string().optional(), county: z.string().optional() })
          .safeParse(req.body);
        if (!sample.success) return Errors.validationFailed(res, sample.error.issues);

        // dryRun: a test reports who WOULD get the lead and takes no
        // round-robin turn — it must not change who gets the next real lead.
        const { assignLead } = await import("./services/leadAssigner");
        const teamMemberId = await assignLead(org.id, sample.data, { dryRun: true });
        return res.json({ teamMemberId });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── Slack / Teams integrations ─────────────────────────────────────────
  app.get(
    "/api/team-readiness/slack-integrations",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const rows = await db
          .select()
          .from(orgIntegrationsSlack)
          .where(eq(orgIntegrationsSlack.organizationId, org.id));
        // Redact webhookUrl in list view — only the host is useful for UI.
        const redacted = rows.map((r) => ({
          ...r,
          webhookUrl: r.webhookUrl ? maskWebhookUrl(r.webhookUrl) : null,
        }));
        return res.json({ integrations: redacted });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/team-readiness/slack-integrations",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const parsed = slackIntegrationSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const data = parsed.data;
        // Upsert on (org, provider).
        const [existing] = await db
          .select()
          .from(orgIntegrationsSlack)
          .where(
            and(
              eq(orgIntegrationsSlack.organizationId, org.id),
              eq(orgIntegrationsSlack.provider, data.provider),
            ),
          );

        let row;
        if (existing) {
          [row] = await db
            .update(orgIntegrationsSlack)
            .set({
              webhookUrl: data.webhookUrl,
              channelName: data.channelName ?? null,
              eventTypes: data.eventTypes,
              isActive: data.isActive,
              updatedAt: clock.now(),
            })
            .where(and(eq(orgIntegrationsSlack.id, existing.id), eq(orgIntegrationsSlack.organizationId, org.id)))
            .returning();
        } else {
          [row] = await db
            .insert(orgIntegrationsSlack)
            .values({
              organizationId: org.id,
              provider: data.provider,
              webhookUrl: data.webhookUrl,
              channelName: data.channelName ?? null,
              eventTypes: data.eventTypes,
              isActive: data.isActive,
            })
            .returning();
        }

        return res.status(existing ? 200 : 201).json({
          integration: { ...row!, webhookUrl: maskWebhookUrl(row!.webhookUrl) },
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.delete(
    "/api/team-readiness/slack-integrations/:id",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const id = Number.parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
        const [deleted] = await db
          .delete(orgIntegrationsSlack)
          .where(
            and(
              eq(orgIntegrationsSlack.id, id),
              eq(orgIntegrationsSlack.organizationId, org.id),
            ),
          )
          .returning();
        if (!deleted) return Errors.notFound(res, "Integration");
        return res.json({ ok: true });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── Offer-approval threshold + queue ──────────────────────────────────
  app.put(
    "/api/team-readiness/offer-approval-threshold",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const parsed = offerThresholdSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        await db
          .update(organizations)
          .set({
            requiresApprovalOffersOver: parsed.data.requiresApprovalOffersOver === null
              ? null
              : String(parsed.data.requiresApprovalOffersOver),
            updatedAt: clock.now(),
          })
          .where(eq(organizations.id, org.id));

        return res.json({ ok: true, threshold: parsed.data.requiresApprovalOffersOver });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.get(
    "/api/team-readiness/offer-approvals",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        // The queue is every pending approval, oldest first, up to
        // OFFER_APPROVAL_PENDING_CAP; `pendingBeyond` says how many more wait.
        // The history is the most recently decided approvals. Until
        // 2026-12-21 both came from one list of the 200 newest rows of any
        // status, so a pending approval older than 200 newer rows left the
        // queue and the page read "all caught up" while it still held the offer.
        const pending = await db
          .select()
          .from(offerApprovals)
          .where(and(eq(offerApprovals.organizationId, org.id), eq(offerApprovals.status, "pending")))
          .orderBy(asc(offerApprovals.createdAt), asc(offerApprovals.id))
          .limit(OFFER_APPROVAL_PENDING_CAP);
        const pendingCount = sql<number>`count(*)::int`;
        const [{ n: pendingTotal }] = await db
          .select({ n: pendingCount })
          .from(offerApprovals)
          .where(and(eq(offerApprovals.organizationId, org.id), eq(offerApprovals.status, "pending")));
        const decided = await db
          .select()
          .from(offerApprovals)
          .where(and(eq(offerApprovals.organizationId, org.id), ne(offerApprovals.status, "pending")))
          .orderBy(sql`${offerApprovals.decidedAt} desc nulls last`, desc(offerApprovals.id))
          .limit(OFFER_APPROVAL_DECIDED_CAP);
        return res.json({
          approvals: [...pending, ...decided],
          pendingBeyond: Math.max(0, Number(pendingTotal) - pending.length),
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // How many offers on ONE lead or ONE property are waiting for approval
  // (founder ruling 2026-12-21: the offer-approval page is reached from the
  // lead and opportunity detail views). Same admin gate as the queue it
  // links to, so a member who could not open the page is never shown the link.
  const pendingForQuery = z
    .object({
      leadId: z.coerce.number().int().positive().optional(),
      propertyId: z.coerce.number().int().positive().optional(),
    })
    .refine((q) => (q.leadId === undefined) !== (q.propertyId === undefined), {
      message: "Give exactly one of leadId or propertyId",
    });
  app.get(
    "/api/team-readiness/offer-approvals/pending-for",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const parsed = pendingForQuery.safeParse(req.query);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
        const target =
          parsed.data.leadId !== undefined
            ? eq(offers.leadId, parsed.data.leadId)
            : eq(offers.propertyId, parsed.data.propertyId!);
        const [{ n }] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(offerApprovals)
          .innerJoin(offers, eq(offers.id, offerApprovals.offerId))
          .where(
            and(
              eq(offerApprovals.organizationId, org.id),
              eq(offers.organizationId, org.id),
              eq(offerApprovals.status, "pending"),
              target,
            ),
          );
        return res.json({ pending: Number(n) });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/team-readiness/offer-approvals/:id/decision",
    isAuthenticated,
    getOrCreateOrg,
    requireAdminOrAbove(),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const id = Number.parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
        const parsed = approvalDecisionSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const reviewerId = (req as AuthenticatedRequest).user?.id ?? null;

        const [existing] = await db
          .select()
          .from(offerApprovals)
          .where(
            and(
              eq(offerApprovals.id, id),
              eq(offerApprovals.organizationId, org.id),
            ),
          );
        if (!existing) return Errors.notFound(res, "Approval");
        if (existing.status !== "pending") {
          return Errors.badRequest(res, `Approval already ${existing.status}`);
        }

        const [updated] = await db
          .update(offerApprovals)
          .set({
            status: parsed.data.decision,
            reviewerId,
            reviewerNotes: parsed.data.notes ?? null,
            decidedAt: clock.now(),
          })
          .where(and(eq(offerApprovals.id, id), eq(offerApprovals.organizationId, org.id)))
          .returning();

        // Sync linked offer status: approved → "approved", declined → "draft".
        if (parsed.data.decision === "approved") {
          await db
            .update(offers)
            .set({ status: "approved", updatedAt: clock.now() })
            .where(and(eq(offers.id, existing.offerId), eq(offers.organizationId, org.id)));
        } else {
          await db
            .update(offers)
            .set({ status: "draft", updatedAt: clock.now() })
            .where(and(eq(offers.id, existing.offerId), eq(offers.organizationId, org.id)));
        }

        // Audit-log every approval/decline (Phase 5 §5 Part E #18).
        await storage
          .createAuditLogEntry({
            organizationId: org.id,
            userId: reviewerId,
            action: parsed.data.decision === "approved" ? "approve" : "decline",
            entityType: "offer_approval",
            entityId: existing.id,
            changes: { after: { status: parsed.data.decision }, fields: ["status"] },
            ipAddress: req.ip || null,
            userAgent: req.headers["user-agent"] || null,
            metadata: {
              offerId: existing.offerId,
              thresholdAmount: existing.thresholdAmount,
              offerAmount: existing.offerAmount,
              notes: parsed.data.notes ?? null,
            },
          })
          .catch((e) => logger.warn("audit log failed", { error: (e as Error).message }));

        return res.json({ approval: updated });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function maskWebhookUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return "***";
  }
}
