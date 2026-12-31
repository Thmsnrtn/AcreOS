import type { Express, Request, Response } from "express";
import { appOrigin } from "./utils/appOrigin";
import { autoRenewalTermsText, AUTO_RENEWAL_TERMS_VERSION } from "@shared/billing/autoRenewalTerms";
import express from "express";
import { getOrganization, getClerkAuth, type AuthenticatedRequest } from "./types/request";
import { storage, db } from "./storage";
import { cancellationSurveys, refundRequests, stripeProcessedEvents } from "@shared/schema";
import { eq, desc } from "drizzle-orm";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { getAllUsageLimits, type SubscriptionTier, TIER_LIMITS } from "./services/usageLimits";
import { idempotencyMiddleware } from "./middleware/idempotency";
import { logger } from "./utils/logger";
import { Errors, sendError } from "./utils/errors";
import { refusedOr } from "./utils/refusedOr";
import { requirePermission } from "./utils/permissions";
import { auditFromRequest, actorFromRequest, AuditActions } from "./utils/auditLog";
import { customerAuditFromRequest, CustomerAuditActions } from "./utils/customerAudit";
import { z } from "zod";
import { lenderServicingPhase } from "./services/borrower/servicingPhase";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { countActiveServicedNotes } from "./services/billing/activeServicedNotes";
import {
  OtherStripeAccountConnectedError,
  OTHER_STRIPE_ACCOUNT_CONNECTED_COPY,
  StripeNotConfiguredError,
  STRIPE_NOT_CONFIGURED_COPY,
  TrialAlreadyUsedError,
  TRIAL_ALREADY_USED_COPY,
} from "./services/billing/billingRefusals";

/**
 * The one answer for a failed Stripe Connect call. RangeMeridian's own Stripe key not
 * being set is a 503 with fixed copy, another account connected meanwhile is a
 * 409 with fixed copy; anything else is a logged 500. No
 * caught error's own text reaches the caller (census slice 43).
 */
function answerStripeConnectFailure(res: Response, err: unknown): void {
  if (err instanceof StripeNotConfiguredError) {
    return Errors.serviceUnavailable(res, STRIPE_NOT_CONFIGURED_COPY);
  }
  if (err instanceof OtherStripeAccountConnectedError) {
    return Errors.conflict(res, OTHER_STRIPE_ACCOUNT_CONNECTED_COPY, { reason: "other_account_connected" });
  }
  Errors.internal(res, err);
}

export function registerBillingRoutes(app: Express): void {
  const api = app;

  // CREDITS AND USAGE METERING
  // ============================================
  
  api.get("/api/credits/balance", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { creditService } = await import("./services/credits");
      const org = req.organization;
      const balance = await creditService.getBalance(org.id);
      res.json({ balance });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/credits/transactions", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { creditService } = await import("./services/credits");
      const org = req.organization;
      const limit = Math.min(100, parseInt(req.query.limit as string) || 50);
      const transactions = await creditService.getTransactionHistory(org.id, limit);
      res.json(transactions);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/usage/summary", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { usageMeteringService } = await import("./services/credits");
      const org = req.organization;
      const month = req.query.month as string || clock.now().toISOString().slice(0, 7);
      const summary = await usageMeteringService.getUsageSummary(org.id, month);
      res.json(summary);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/usage/records", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { usageMeteringService } = await import("./services/credits");
      const org = req.organization;
      const limit = Math.min(100, parseInt(req.query.limit as string) || 50);
      const records = await usageMeteringService.getRecentUsage(org.id, limit);
      res.json(records);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/usage/rates", isAuthenticated, async (req, res) => {
    try {
      const { usageMeteringService } = await import("./services/credits");
      const { USAGE_ACTION_TYPES } = await import("@shared/schema");
      const dbRates = await usageMeteringService.getAllRates();
      
      const rates = Object.entries(USAGE_ACTION_TYPES).map(([key, value]) => {
        const dbRate = dbRates.find((r: any) => r.actionType === key);
        return {
          actionType: key,
          displayName: value.name,
          unitCostCents: dbRate?.unitCostCents || value.defaultCostCents,
        };
      });
      
      res.json(rates);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  const usageEstimateSchema = z.object({
    actionType: z.string().min(1, "actionType is required"),
    quantity: z.number().int().positive().optional().default(1),
  });

  api.post("/api/usage/estimate", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { usageMeteringService, creditService } = await import("./services/credits");
      const { USAGE_ACTION_TYPES } = await import("@shared/schema");
      const org = req.organization;
      const parsed = usageEstimateSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { actionType, quantity } = parsed.data;

      const validActionType = actionType as keyof typeof USAGE_ACTION_TYPES;
      if (!USAGE_ACTION_TYPES[validActionType]) {
        return Errors.badRequest(res, "Invalid action type");
      }

      const cost = await usageMeteringService.calculateCost(validActionType, quantity);
      const balance = await creditService.getBalance(org.id);
      
      res.json({
        actionType,
        quantity,
        unitCostCents: cost / quantity,
        totalCostCents: cost,
        currentBalance: balance,
        insufficientCredits: balance < cost,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // ============================================
  // DERIVED FREE-TASTE ALLOWANCES (founder decisions 2026-07-28, #2 + #6)
  // ============================================
  //
  // Each plan's monthly included allowance of platform sends/lookups is
  // DERIVED, never hand-set: whatever quantity costs the platform ≤ ~20% of
  // that plan's monthly price, computed from the real per-unit provider
  // costs already in code. The derivation itself lives in the pure
  // shared/billing/allowanceEngine.ts; this endpoint supplies the VERIFIED
  // unit costs (sources below — never invented numbers) and returns the full
  // derivation inputs so the founder can audit the math.
  //
  // FOUNDER/INTERNAL-FACING for now: this powers the founder cost panel.
  // Customer-facing display of allowances is a separate reviewed change —
  // do not wire this response into customer UI without that review.
  api.get("/api/billing/allowances", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      if (!org.isFounder) {
        return Errors.forbidden(res, "Founder only");
      }

      const { deriveAllowances, formatAllowanceSummary, ALLOWANCE_RAIL_WEIGHTS } =
        await import("@shared/billing/allowanceEngine");
      const { TIERS, TIER_PRICES_CENTS } = await import("@shared/billing/tier-pricing");

      // ── Verified per-unit platform costs (cents) — sources, not guesses ──
      //
      // Letters: LOB_LETTER_COST in server/services/mailProvider.ts ($0.85),
      // read via its exported getProviderInfo() so a future Lob price change
      // there flows through here automatically.
      const { getProviderInfo, MailProvider } = await import("./services/mailProvider");
      const letterCents = Math.round(getProviderInfo().costs[MailProvider.LOB].letter * 100);

      // Data lookups: the provider registry's paid providers each publish
      // costPerLookupCents(category) (regrid / batchdata / attom category
      // tables). Category costs range 3¢–20¢ (Regrid 10–15¢ per record since D1a); we derive the allowance at the
      // MAXIMUM published category cost across the paid providers, so the
      // included count can never cost more than budgeted regardless of which
      // lookup mix the customer actually uses (round down, never overpromise).
      const { regridProvider } = await import("./services/providers/regrid-provider");
      const { batchdataProvider } = await import("./services/providers/batchdata-provider");
      const { attomProvider } = await import("./services/providers/attom-provider");
      const paidProviders = [regridProvider, batchdataProvider, attomProvider];
      let dataLookupCents = 0;
      for (const provider of paidProviders) {
        for (const category of provider.categories) {
          dataLookupCents = Math.max(dataLookupCents, provider.costPerLookupCents(category));
        }
      }

      // Email: USAGE_ACTION_TYPES.email_sent.defaultCostCents in
      // shared/schema.ts (1¢ / email) — the platform's canonical metered
      // email unit cost, also used by the campaign send path.
      const { USAGE_ACTION_TYPES } = await import("@shared/schema");
      const emailCents = USAGE_ACTION_TYPES.email_sent.defaultCostCents;

      const unitCosts = { dataLookupCents, letterCents, emailCents };
      const unitCostSources = {
        letterCents: {
          cents: letterCents,
          source: "server/services/mailProvider.ts LOB_LETTER_COST via getProviderInfo()",
        },
        dataLookupCents: {
          cents: dataLookupCents,
          source:
            "max costPerLookupCents(category) across paid providers " +
            "(regrid-provider / batchdata-provider / attom-provider CATEGORY_COSTS)",
        },
        emailCents: {
          cents: emailCents,
          source: "shared/schema.ts USAGE_ACTION_TYPES.email_sent.defaultCostCents",
        },
      };

      const tiers: Record<string, unknown> = {};
      for (const tier of TIERS) {
        const derived = deriveAllowances({
          planPriceCents: TIER_PRICES_CENTS[tier].priceMonthlyCents,
          unitCosts,
        });
        tiers[tier] = {
          displayName: TIER_PRICES_CENTS[tier].displayName,
          ...derived,
          summary: formatAllowanceSummary(derived),
        };
      }

      res.json({
        derivedNotHandSet: true,
        rulings: ["founder-decisions-2026-07-28 #2", "founder-decisions-2026-07-28 #6"],
        marginFraction: 0.2,
        weights: ALLOWANCE_RAIL_WEIGHTS,
        unitCostSources,
        tiers,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // T6: Idempotency on payment mutations to prevent duplicate charges
  const creditPurchaseSchema = z.object({
    packId: z.string().min(1, "packId is required"),
  });

  api.post("/api/credits/purchase", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), idempotencyMiddleware, async (req, res) => {
    try {
      const { stripeService } = await import("./stripeService");
      const { CREDIT_PACKS } = await import("@shared/schema");
      const org = req.organization;
      const parsed = creditPurchaseSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { packId } = parsed.data;

      if (!CREDIT_PACKS[packId as keyof typeof CREDIT_PACKS]) {
        return Errors.badRequest(res, "Invalid credit pack ID");
      }
      
      const pack = CREDIT_PACKS[packId as keyof typeof CREDIT_PACKS];
      
      let customerId = org.stripeCustomerId;
      if (!customerId) {
        // NOT A TRANSACTION, AND IT NEVER COULD BE.
        //
        // This was wrapped in withTransaction() under a comment promising the
        // Stripe customer creation and the org update were "atomic". Three
        // things were wrong with that. The callback took no `tx`, so the UPDATE
        // ran on the global pool — outside the transaction the wrapper opened.
        // A Stripe API call is not a Postgres statement and cannot roll back
        // whatever happens next. And the wrapper held one of the pool's five
        // connections on an open BEGIN for the duration of an outbound HTTP
        // request, while the body reached back into the same pool for a second
        // one: five concurrent callers wedge the whole process for
        // connectionTimeoutMillis, and every other request on the machine —
        // any route, any org — stalls with them.
        //
        // The honest version is the straight line. If the UPDATE fails the
        // Stripe customer is orphaned and the next attempt creates another;
        // the fix for THAT is an idempotency key on createCustomer, not a
        // transaction that cannot include it.
        const user = req.user;
        const customer = await stripeService.createCustomer(
          user.email || '',
          user.id,
          org.name
        );
        await storage.updateOrganization(org.id, { stripeCustomerId: customer.id });
        customerId = customer.id;
      }

      const session = await stripeService.createCreditPurchaseCheckout(
        customerId,
        packId,
        pack.priceCents,
        pack.name,
        // Stripe fills in the session, so the page can look for THIS purchase.
        `${appOrigin(req, org.id)}/settings?credits=success&checkout={CHECKOUT_SESSION_ID}`,
        `${appOrigin(req, org.id)}/settings?credits=cancelled`,
        { 
          organizationId: String(org.id),
          type: 'credit_purchase',
          packId,
          amountCents: String(pack.amountCents),
        },
        // One purchase intent per client action (stripeService.creditCheckoutIdempotencyKey).
        req.get('Idempotency-Key') ?? null,
      );
      
      res.json({ checkoutUrl: session.url });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Get auto-top-up settings. cardOnFile is resolved live from Stripe (the
  // SetupIntent flow below is what puts a card there); when Stripe is
  // unconfigured we say so honestly instead of guessing.
  api.get("/api/credits/auto-top-up", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const org = req.organization;
      let cardOnFile = false;
      let cardBrand: string | null = null;
      let cardLast4: string | null = null;
      let stripeConfigured = true;
      if (org.stripeCustomerId) {
        try {
          const { getUncachableStripeClient } = await import("./stripeClient");
          const stripe = await getUncachableStripeClient();
          const pms = await stripe.paymentMethods.list({ customer: org.stripeCustomerId, type: "card", limit: 1 });
          const pm = pms?.data?.[0];
          if (pm?.card) {
            cardOnFile = true;
            cardBrand = pm.card.brand ?? null;
            cardLast4 = pm.card.last4 ?? null;
          }
        } catch {
          stripeConfigured = false;
        }
      } else {
        try {
          const { getUncachableStripeClient } = await import("./stripeClient");
          await getUncachableStripeClient();
        } catch {
          stripeConfigured = false;
        }
      }
      res.json({
        enabled: org.autoTopUpEnabled || false,
        // `??`, as in checkAutoTopUp: a stored 0 is shown as 0, never as the
        // default the charge path would not use.
        thresholdCents: org.autoTopUpThresholdCents ?? 200,
        amountCents: org.autoTopUpAmountCents ?? 2500,
        // D2: the permanent per-charge ceiling, so the UI can show it.
        hardCapCents: 50_000,
        cardOnFile,
        cardBrand,
        cardLast4,
        stripeConfigured,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // D2 — card-on-file step 1: create a SetupIntent (usage: off_session) so
  // the client can collect a card with Stripe Elements. Creates the Stripe
  // customer if the org doesn't have one yet.
  api.post("/api/credits/auto-top-up/setup-intent", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const org = req.organization;
      const { getUncachableStripeClient } = await import("./stripeClient");
      let stripe;
      try {
        stripe = await getUncachableStripeClient();
      } catch {
        return Errors.serviceUnavailable(res, "Billing isn't configured yet — card setup is unavailable right now.");
      }

      let customerId = org.stripeCustomerId;
      if (!customerId) {
        const { stripeService } = await import("./stripeService");
        // NOT A TRANSACTION, AND IT NEVER COULD BE.
        //
        // This was wrapped in withTransaction() under a comment promising the
        // Stripe customer creation and the org update were "atomic". Three
        // things were wrong with that. The callback took no `tx`, so the UPDATE
        // ran on the global pool — outside the transaction the wrapper opened.
        // A Stripe API call is not a Postgres statement and cannot roll back
        // whatever happens next. And the wrapper held one of the pool's five
        // connections on an open BEGIN for the duration of an outbound HTTP
        // request, while the body reached back into the same pool for a second
        // one: five concurrent callers wedge the whole process for
        // connectionTimeoutMillis, and every other request on the machine —
        // any route, any org — stalls with them.
        //
        // The honest version is the straight line. If the UPDATE fails the
        // Stripe customer is orphaned and the next attempt creates another;
        // the fix for THAT is an idempotency key on createCustomer, not a
        // transaction that cannot include it.
        const user = req.user;
        const customer = await stripeService.createCustomer(user.email || "", user.id, org.name);
        await storage.updateOrganization(org.id, { stripeCustomerId: customer.id });
        customerId = customer.id;
      }

      const setupIntent = await stripe.setupIntents.create({
        customer: customerId,
        usage: "off_session",
        payment_method_types: ["card"],
        metadata: { organizationId: String(org.id), kind: "auto_top_up_card" },
      });
      res.json({ clientSecret: setupIntent.client_secret });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // D2 — card-on-file step 2: after the client confirms the SetupIntent,
  // register the resulting payment method as the customer's default so the
  // off-session auto-top-up charge can find it.
  const paymentMethodSchema = z.object({ paymentMethodId: z.string().min(1) });
  api.post("/api/credits/auto-top-up/payment-method", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const parsed = paymentMethodSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const org = req.organization;
      if (!org.stripeCustomerId) {
        return Errors.badRequest(res, "No billing profile yet — create the card setup first.");
      }
      const { getUncachableStripeClient } = await import("./stripeClient");
      let stripe;
      try {
        stripe = await getUncachableStripeClient();
      } catch {
        return Errors.serviceUnavailable(res, "Billing isn't configured yet — card setup is unavailable right now.");
      }

      // Verify the payment method actually belongs to this org's customer
      // (the SetupIntent attached it) before making it the default —
      // otherwise any authenticated org could point itself at a foreign pm id.
      const pm = await stripe.paymentMethods.retrieve(parsed.data.paymentMethodId);
      if (!pm || (pm as any).customer !== org.stripeCustomerId) {
        return Errors.badRequest(res, "That card isn't attached to your billing profile.");
      }

      await stripe.customers.update(org.stripeCustomerId, {
        invoice_settings: { default_payment_method: parsed.data.paymentMethodId },
      });
      res.json({ ok: true, cardBrand: (pm as any).card?.brand ?? null, cardLast4: (pm as any).card?.last4 ?? null });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Update auto-top-up settings
  // Risk-money audit M12 (#1099): 0 used to be accepted and then silently
  // replaced by the $2.00 / $25.00 defaults, and an amount under Stripe's 50¢
  // minimum was accepted and then failed at charge time with an "action
  // needed" email. Refused here instead. The $500 ceiling is the permanent
  // per-action hard-stop executeAutoTopUp also applies.
  const autoTopUpSchema = z.object({
    enabled: z.boolean(),
    thresholdCents: z.number().int().min(1, "The threshold must be above zero").optional(),
    amountCents: z
      .number()
      .int()
      .min(50, "Stripe cannot charge less than $0.50")
      .max(50_000, "An automatic top-up cannot exceed $500")
      .optional(),
  });

  api.post("/api/credits/auto-top-up", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { usageMeteringService } = await import("./services/credits");
      const org = req.organization;
      const parsed = autoTopUpSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { enabled, thresholdCents, amountCents } = parsed.data;

      await usageMeteringService.updateAutoTopUpSettings(
        org.id,
        enabled === true,
        thresholdCents,
        amountCents
      );

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "billing_auto_top_up",
          entityId: org.id,
          changes: { after: { enabled: enabled === true, thresholdCents, amountCents }, fields: ["enabled", "thresholdCents", "amountCents"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      // Phase 3 Week 11 — autopay state change is a sensitive event.
      await auditFromRequest(req, {
        action: AuditActions.BILLING_AUTOPAY_TOGGLED,
        target: { type: "billing", id: org.id },
        metadata: { enabled: enabled === true, thresholdCents, amountCents },
      });

      // Tahoe / Beatrice — customer-visible security activity.
      void customerAuditFromRequest(req, {
        organizationId: org.id,
        action: CustomerAuditActions.BILLING_AUTOPAY_TOGGLED,
        category: "billing",
        targetLabel: "Auto top-up",
        metadata: { enabled: enabled === true, thresholdCents, amountCents },
      });

      res.json({ success: true });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // ============================================
  // STRIPE SUBSCRIPTION
  // ============================================
  
  api.get("/api/stripe/products", async (req, res) => {
    try {
      const { stripeService } = await import("./stripeService");
      const rows = await stripeService.listProductsWithPrices();
      // Filter to RangeMeridian subscription products only. The Stripe account
      // also carries unrelated products (Foundry, Doc Fee, county lots,
      // etc.); without this filter the settings/billing page renders
      // them as if they were subscription tiers. Tagged via
      // metadata.acreos_product = "true" by
      // scripts/setup-stripe-subscription-products.ts.
      const acreosOnly = rows.filter((row: any) => row.product_metadata?.acreos_product === "true");
      const result = acreosOnly.map((row: any) => ({
        id: row.product_id,
        name: row.product_name,
        description: row.product_description,
        active: row.product_active,
        metadata: row.product_metadata,
        prices: (row.prices || []).map((p: any) => ({
          id: p.price_id,
          unit_amount: p.unit_amount,
          currency: p.currency,
          recurring: p.recurring,
          active: p.price_active,
          metadata: p.price_metadata,
        })),
      }));
      res.json(result);
    } catch (err) {
      // Stripe unconfigured/unreachable: FAIL (503, not a silent empty
      // catalog) — the billing page's designed degraded state is the
      // "Couldn't load plans" error card with a working retry, and
      // billing-upgrade-journey.spec.ts pins that contract. An empty-array
      // response here made the plans section render blank-but-"healthy",
      // which is less honest than the error card. 503 replaces the old
      // raw 500 (same client behavior; truthful status).
      logger.warn(
        "[billing] /api/stripe/products unavailable",
        err instanceof Error ? err : undefined,
      );
      Errors.serviceUnavailable(res, "Plan catalog is unavailable right now.");
    }
  });

  const stripeCheckoutSchema = z.object({
    priceId: z.string().min(1, "priceId is required"),
  });

  // ── Vertical catalog (founder decision 2026-10-18) ─────────────────────
  // Verticals are INCLUDED profiles, not paid add-ons: a customer's
  // subscription price is determined ONLY by tier (Starter/Pro/Scale).
  // This endpoint lists EVERY vertical, selectable or waitlisted, so the
  // pricing page can tell the truth about all five verticals instead of
  // hiding the frozen ones. There is no price and no checkout for a
  // vertical — selection is free and tracked in org_vertical_packs.
  //
  // Auth: the catalog is public — /pricing renders for logged-out prospects,
  // mirroring GET /api/stripe/products (the tier catalog above). When the
  // request carries a Clerk session we run the standard isAuthenticated →
  // getOrCreateOrg chain so `selected` reflects the org's real
  // org_vertical_packs rows; an anonymous request gets selected: false on
  // every vertical.
  const listVerticals = async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { VERTICAL_PACKS, isVerticalSelectable } = await import("@shared/billing/tier-pricing");

      // Anonymous catalog requests carry no org (the global Request
      // augmentation types `organization` as always-present, but this
      // endpoint also serves logged-out prospects).
      const orgId: number | undefined = req.organization?.id;

      // Selected-vertical detection follows the schema's own contract (see
      // orgVerticalPacks in shared/schema.ts): selected when
      // status='active' AND (cancel_at IS NULL OR cancel_at > now()).
      const selectedKeys = new Set<string>();
      if (orgId) {
        const { orgVerticalPacks } = await import("@shared/schema");
        const rows = await db
          .select({
            packKey: orgVerticalPacks.packKey,
            status: orgVerticalPacks.status,
            cancelAt: orgVerticalPacks.cancelAt,
          })
          .from(orgVerticalPacks)
          .where(eq(orgVerticalPacks.organizationId, orgId));
        const now = clock.now();
        for (const row of rows) {
          if (row.status === "active" && (!row.cancelAt || row.cancelAt > now)) {
            selectedKeys.add(row.packKey);
          }
        }
      }

      const verticals = Object.values(VERTICAL_PACKS).map((pack) => {
        const selectable = isVerticalSelectable(pack.key);
        return {
          key: pack.key,
          name: pack.displayName,
          tagline: pack.tagline,
          features: pack.features,
          businessTypeId: pack.businessTypeId,
          selectable,
          // Honest waitlist framing in plain words. The vertical stays
          // VISIBLE — the landing promises these verticals — it just isn't
          // selectable until its vertical passes the honesty bar.
          waitlistReason: selectable
            ? null
            : "On the waitlist until this vertical is production-ready",
          selected: selectedKeys.has(pack.key),
        };
      });

      // `authenticated` lets the public pricing page route anonymous
      // prospects to signup instead of firing a selection that would 401.
      res.json({ authenticated: Boolean(orgId), verticals });
    } catch (error) {
      Errors.internal(res, error);
    }
  };

  api.get("/api/verticals", (req, res, next) => {
    // Session present → the standard authenticated chain (so `selected` is
    // real). No session at all → serve the catalog anonymously rather than
    // 401-ing a logged-out prospect on the public pricing page.
    const hasSession =
      Boolean(getClerkAuth(req)?.userId) ||
      (req.headers.cookie ?? "").includes("__session");
    if (!hasSession) {
      return void listVerticals(req as AuthenticatedRequest, res);
    }
    isAuthenticated(req, res, (err?: unknown) => {
      if (err) return next(err);
      void getOrCreateOrg(req, res, (err2?: unknown) => {
        if (err2) return next(err2);
        void listVerticals(req as AuthenticatedRequest, res);
      });
    });
  });

  // ── Vertical selection (founder decision 2026-10-18) ────────────────────
  // Selecting a vertical is free and included in every tier. It upserts the
  // org_vertical_packs row as selected (status='active', priceCents=0 — the
  // purchase columns are vestigial; see the schema comment). Idempotent on
  // (organization, packKey).
  const verticalSelectSchema = z.object({
    packKey: z.enum(["note_investor", "buy_and_hold", "fix_and_flipper", "subdivision", "wholesale"]),
  });

  api.post("/api/verticals/select", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { VERTICAL_PACKS, isVerticalSelectable } = await import("@shared/billing/tier-pricing");
      const { orgVerticalPacks } = await import("@shared/schema");
      const org = req.organization;
      const parsed = verticalSelectSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { packKey } = parsed.data;
      const pack = VERTICAL_PACKS[packKey];
      if (!pack) {
        return Errors.badRequest(res, `Unknown vertical '${packKey}'.`);
      }
      // Waitlisted verticals are NOT selectable — a `roadmap` vertical
      // isn't production-ready, so it can't tailor the workspace yet.
      if (!isVerticalSelectable(packKey)) {
        return Errors.forbidden(
          res,
          `${pack.displayName} isn't available yet — this vertical is on the waitlist. We'll open it up when it's production-ready.`,
        );
      }
      await db
        .insert(orgVerticalPacks)
        .values({
          organizationId: org.id,
          packKey,
          status: "active",
          activatedAt: clock.now(),
          priceCents: 0, // included profile — never billed
          activatedBy: req.user?.id ?? null,
          notes: "Selected as an included vertical profile (founder decision 2026-10-18)",
        })
        .onConflictDoUpdate({
          target: [orgVerticalPacks.organizationId, orgVerticalPacks.packKey],
          set: {
            status: "active",
            activatedAt: clock.now(),
            cancelledAt: null,
            cancelAt: null,
            priceCents: 0,
            activatedBy: req.user?.id ?? null,
            updatedAt: clock.now(),
          },
        });
      return res.json({ ok: true, selected: packKey });
    } catch (err) {
      logger.error("[billing] vertical select failed", err instanceof Error ? err : undefined);
      return Errors.internal(res, err);
    }
  });

  api.post("/api/verticals/deselect", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { orgVerticalPacks } = await import("@shared/schema");
      const { and, eq } = await import("drizzle-orm");
      const org = req.organization;
      const parsed = verticalSelectSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { packKey } = parsed.data;
      await db
        .update(orgVerticalPacks)
        .set({ status: "cancelled", cancelledAt: clock.now(), updatedAt: clock.now() })
        .where(and(eq(orgVerticalPacks.organizationId, org.id), eq(orgVerticalPacks.packKey, packKey)));
      return res.json({ ok: true, deselected: packKey });
    } catch (err) {
      logger.error("[billing] vertical deselect failed", err instanceof Error ? err : undefined);
      return Errors.internal(res, err);
    }
  });

  api.post("/api/stripe/checkout", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), idempotencyMiddleware, async (req, res) => {
    try {
      const { stripeService } = await import("./stripeService");
      const org = req.organization;
      const parsed = stripeCheckoutSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { priceId } = parsed.data;

      // ONE SUBSCRIPTION PER ORG (risk-money audit M1, #1099). A plan card's
      // "Upgrade" / "Switch" button lands here, and a `mode: subscription`
      // Checkout on a customer who already has one opens a SECOND
      // subscription: both bill, the org row names only the newest, and the
      // in-app cancel and pause never reach the older one. So a customer with
      // a live subscription at Stripe changes plans in the billing portal, on
      // the subscription they have. Read from Stripe, not the org row: the
      // row names at most one and can be stale. If Stripe cannot be read this
      // fails, rather than guessing "none" and opening a second.
      if (org.stripeCustomerId) {
        const live = await stripeService.liveSubscriptions(org.stripeCustomerId);
        if (live.length > 0) {
          const portal = await stripeService.createCustomerPortalSession(
            org.stripeCustomerId,
            `${appOrigin(req, org.id)}/settings`,
          );
          return res.json({ url: portal.url, existingSubscription: true });
        }
      }

      let customerId = org.stripeCustomerId;
      if (!customerId) {
        // NOT A TRANSACTION, AND IT NEVER COULD BE.
        //
        // This was wrapped in withTransaction() under a comment promising the
        // Stripe customer creation and the org update were "atomic". Three
        // things were wrong with that. The callback took no `tx`, so the UPDATE
        // ran on the global pool — outside the transaction the wrapper opened.
        // A Stripe API call is not a Postgres statement and cannot roll back
        // whatever happens next. And the wrapper held one of the pool's five
        // connections on an open BEGIN for the duration of an outbound HTTP
        // request, while the body reached back into the same pool for a second
        // one: five concurrent callers wedge the whole process for
        // connectionTimeoutMillis, and every other request on the machine —
        // any route, any org — stalls with them.
        //
        // The honest version is the straight line. If the UPDATE fails the
        // Stripe customer is orphaned and the next attempt creates another;
        // the fix for THAT is an idempotency key on createCustomer, not a
        // transaction that cannot include it.
        const user = req.user;
        const customer = await stripeService.createCustomer(
          user.email,
          user.id,
          org.name
        );
        await storage.updateOrganization(org.id, { stripeCustomerId: customer.id });
        customerId = customer.id;
      }

      // Check if organization is eligible for 14-day free trial (first subscription only).
      // A15-09: any prior grant counts — trialUsed (set by every grant path
      // since the cure) OR a trialStartedAt from a pre-cure creation grant.
      // Keying on trialUsed alone stacked a Stripe trial on top of the
      // in-app creation trial for orgs created before the cure.
      const trialDays = org.trialUsed || org.trialStartedAt ? undefined : 14;
      
      // Look up active promo for this price (match by tier name in Stripe product metadata)
      // and detect yearly billing to opt the session into ACH (Pillar 8.5).
      let checkoutOptions: { couponId?: string; allowPromoCodes?: boolean; enableAch?: boolean; renewalTerms?: string } = {};
      let renewalFacts: { planName: string; priceCents: number; interval: "year" | "month"; currency: string } | null = null;
      try {
        const price = await stripeService.getPrice(priceId);
        const tierFromMeta = (price?.metadata?.tier || price?.metadata?.plan) as string | undefined;
        if (tierFromMeta) {
          const pricingCfg = await storage.getPricingConfigForTier(tierFromMeta.toLowerCase());
          const now = clock.now();
          if (pricingCfg?.stripeCouponId && pricingCfg.promoEndsAt && pricingCfg.promoEndsAt > now) {
            checkoutOptions.couponId = pricingCfg.stripeCouponId;
          } else if (pricingCfg?.allowPromoCodes) {
            checkoutOptions.allowPromoCodes = true;
          }
        }
        // Pillar 8.5 — yearly plans accept ACH in addition to card. ACH
        // costs ~$0.80 flat vs ~$20+ in card fees on a $700 annual seat.
        const recurringInterval = (price as any)?.recurring?.interval;
        if (recurringInterval === 'year') {
          checkoutOptions.enableAch = true;
        }
        // The automatic-renewal terms beside the pay button (Cal. Bus. &
        // Prof. Code § 17602(a)(1)), from the price being bought.
        if ((recurringInterval === 'year' || recurringInterval === 'month') && typeof price?.unit_amount === 'number') {
          renewalFacts = {
            planName: (tierFromMeta ? tierFromMeta.charAt(0).toUpperCase() + tierFromMeta.slice(1) : "RangeMeridian"),
            priceCents: price.unit_amount,
            interval: recurringInterval,
            currency: price.currency ?? "usd",
          };
          checkoutOptions.renewalTerms = autoRenewalTermsText({ ...renewalFacts, trialDays });
        }
      } catch {
        // Non-fatal: proceed without promo
      }

      const session = await stripeService.createCheckoutSession(
        customerId,
        priceId,
        `${appOrigin(req, org.id)}/settings?subscription=success`,
        `${appOrigin(req, org.id)}/settings?subscription=cancelled`,
        {
          organizationId: String(org.id),
          // Consent verification (§ 17602(a)(6)): which terms were shown.
          ...(checkoutOptions.renewalTerms && renewalFacts
            ? {
                auto_renewal_terms_version: AUTO_RENEWAL_TERMS_VERSION,
                auto_renewal_plan: renewalFacts.planName,
                auto_renewal_price_cents: String(renewalFacts.priceCents),
                auto_renewal_interval: renewalFacts.interval,
                auto_renewal_currency: renewalFacts.currency,
                auto_renewal_trial_days: String(trialDays ?? 0),
              }
            : {}),
        },
        trialDays,
        checkoutOptions
      );

      res.json({ url: session.url });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/stripe/portal", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { stripeService } = await import("./stripeService");
      const org = req.organization;
      
      if (!org.stripeCustomerId) {
        return Errors.badRequest(res, "No subscription found");
      }
      
      const session = await stripeService.createCustomerPortalSession(
        org.stripeCustomerId,
        `${appOrigin(req, org.id)}/settings`
      );
      
      res.json({ url: session.url });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/stripe/subscription", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { stripeService } = await import("./stripeService");
      const org = req.organization;
      
      if (!org.stripeCustomerId) {
        return res.json({ subscription: null });
      }
      
      // Every LIVE subscription, not only active/trialing ones: a failed
      // renewal is `past_due`, and answering null for it hid the very buttons
      // the payment-failed email sends the customer here to press.
      const live = await stripeService.liveSubscriptions(org.stripeCustomerId);
      const subscription =
        live.find((s) => s.id === org.stripeSubscriptionId) ??
        live.find((s) => s.status === "active" || s.status === "trialing") ??
        live[0];
      if (!subscription) {
        return res.json({ subscription: null });
      }

      const { subscriptionPeriod } = await import("./stripeClient");
      const period = subscriptionPeriod(subscription);
      res.json({
        subscription: {
          ...subscription,
          period,
          ends_at:
            subscription.cancel_at ??
            (subscription.cancel_at_period_end ? period?.end ?? null : null),
        },
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // STRIPE CONNECT (User Payment Acceptance)
  // ============================================

  const connectLinkSchema = z.object({
    email: z.string().email().optional(),
    businessName: z.string().optional(),
    /** The lender has seen the account they had before, and wants another one. */
    differentAccount: z.boolean().optional(),
  });

  api.post("/api/stripe/connect/link", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { stripeConnectService } = await import("./services/stripeConnect");
      const org = req.organization;
      const user = req.user;

      const parsed = connectLinkSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }

      const email = user?.email || parsed.data.email;
      const businessName = org.name || parsed.data.businessName;

      if (!email) {
        return Errors.badRequest(res, "Email is required");
      }

      const existing = await storage.getOrganizationIntegration(org.id, "stripe_connect");

      if (existing?.credentials?.stripeConnectAccountId) {
        const accountLink = await stripeConnectService.createOnboardingLink(
          existing.credentials.stripeConnectAccountId
        );
        return res.json({
          accountId: existing.credentials.stripeConnectAccountId,
          onboardingUrl: accountLink.url,
          isExisting: true
        });
      }

      // Founder decision 2026-12-30: the account they had before is offered
      // first. A page opened before the disconnect doesn't know to ask.
      if (!parsed.data.differentAccount && (await storage.getFormerStripeAccounts(org.id)).length > 0) {
        return Errors.conflict(
          res,
          "You had a Stripe account connected before. Choose whether to reconnect it or connect a different one.",
          { reason: "had_an_account_before" },
        );
      }

      const result = await stripeConnectService.createConnectedAccount(org.id, email, businessName);

      try {
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "stripe_connect_account",
          entityId: org.id,
          changes: { after: { email, businessName }, fields: ["email", "businessName"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(result);
    } catch (err: any) {
      logger.error("Stripe Connect link error", err instanceof Error ? err : undefined);
      answerStripeConnectFailure(res, err);
    }
  });

  // The Stripe accounts this organization had connected before, to offer back.
  api.get("/api/stripe/connect/former", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { formerStripeAccountOffers } = await import("./services/stripeReconnect");
      res.json({ accounts: await formerStripeAccountOffers(getOrganization(req).id) });
    } catch (err) {
      logger.error("Stripe Connect former accounts error", err instanceof Error ? err : undefined);
      answerStripeConnectFailure(res, err);
    }
  });

  // `formerAccount` names our own record of the account, looked up inside the
  // caller's organization. A Stripe account id is never taken from the browser.
  const reconnectSchema = z.object({ formerAccount: z.number().int().positive() }).strict();

  api.post("/api/stripe/connect/reconnect", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const parsed = reconnectSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const org = getOrganization(req);
      const { reconnectStripeAccount } = await import("./services/stripeReconnect");
      const result = await reconnectStripeAccount(org.id, parsed.data.formerAccount);
      if (!result.ok) {
        if (result.reason === "not_found") return Errors.notFound(res, "Stripe account");
        if (result.reason === "unknown") return Errors.serviceUnavailable(res, result.message);
        return Errors.conflict(res, result.message, { reason: result.reason });
      }
      if (result.changed) {
        try {
          await storage.createAuditLogEntry({
            organizationId: org.id,
            userId: req.user?.id?.toString() || null,
            action: "update",
            entityType: "stripe_connect_account",
            entityId: org.id,
            changes: { after: { stripeAccountId: result.accountId }, fields: ["reconnected"] },
            ipAddress: req.ip || null,
            userAgent: req.headers["user-agent"] || null,
            metadata: { stripeAccountId: result.accountId, notesOnAutopay: result.autopay.on },
          });
        } catch (e) {
          logger.warn("Stripe reconnect was not written to the audit log", { metadata: { organizationId: org.id, error: e instanceof Error ? e.message : String(e) } });
        }
      }
      res.json({ last4: result.last4, autopay: result.autopay, needsInformation: result.needsInformation, onboardingUrl: result.onboardingUrl });
    } catch (err) {
      logger.error("Stripe Connect reconnect error", err instanceof Error ? err : undefined);
      answerStripeConnectFailure(res, err);
    }
  });

  api.get("/api/stripe/connect/status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { stripeConnectService } = await import("./services/stripeConnect");
      const org = req.organization;
      
      const status = await stripeConnectService.getOrganizationConnectStatus(org.id);
      res.json(status);
    } catch (err: any) {
      logger.error("Stripe Connect status error", err instanceof Error ? err : undefined);
      answerStripeConnectFailure(res, err);
    }
  });

  api.post("/api/stripe/connect/refresh", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { stripeConnectService } = await import("./services/stripeConnect");
      const org = req.organization;
      
      const integration = await storage.getOrganizationIntegration(org.id, "stripe_connect");
      
      if (!integration?.credentials?.stripeConnectAccountId) {
        return Errors.badRequest(res, "No Stripe Connect account found");
      }
      
      await stripeConnectService.updateAccountStatus(org.id, integration.credentials.stripeConnectAccountId);
      const status = await stripeConnectService.getOrganizationConnectStatus(org.id);
      
      res.json(status);
    } catch (err: any) {
      logger.error("Stripe Connect refresh error", err instanceof Error ? err : undefined);
      answerStripeConnectFailure(res, err);
    }
  });

  api.post("/api/stripe/connect/disconnect", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const { stripeConnectService } = await import("./services/stripeConnect");
      const org = req.organization;

      const { paymentLinksStillOn, paymentLinksChecked } = await stripeConnectService.disconnectAccount(org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "stripe_connect_account",
          entityId: org.id,
          changes: { before: { organizationId: org.id }, fields: ["disconnected"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true, paymentLinksStillOn, paymentLinksChecked });
    } catch (err: any) {
      logger.error("Stripe Connect disconnect error", err instanceof Error ? err : undefined);
      answerStripeConnectFailure(res, err);
    }
  });

  // ── CUSTOMER MONEY, not RangeMeridian revenue ────────────────────────────────
  // The endpoint below collects money that belongs to the ORG's own customers
  // (a borrower's note payment). Per the founder ruling of 2026-07-29 ("be the
  // rail, not the provider") it charges on the ORG'S OWN connected account,
  // RangeMeridian takes no fee, and no funds transit RangeMeridian's balance. An org with no
  // connected processor is REFUSED with the reason and a route to connect one
  // — never quietly charged onto the platform account. Everything else in
  // this file (subscriptions, seats, credits, verticals, top-ups, dunning) is
  // RangeMeridian-as-vendor and is deliberately unchanged.
  //
  // `POST /api/stripe/connect/payment-intent` was removed 2026-09-27
  // (DEFECT-0116 / DEFECT-0119): its only caller was an "Accept payment" modal
  // that sent CENTS while this route multiplied by 100 again — a hundredfold
  // charge — and had no Stripe.js confirm flow, so it could not complete a
  // payment at all. The Payment Link below is the lender's card rail.

  /** The note, when this lender may still make payment links; otherwise the answer is sent. */
  const noteForPaymentLink = async (req: Request, res: Response) => {
    const org = getOrganization(req);
    const note = await storage.getNote(org.id, Number(routeParam(req.params.noteId)));
    if (!note) {
      Errors.notFound(res, "Note");
      return null;
    }
    // The 90-day borrower wind-down (ruling 2026-09-29 #3, DEFECT-0106):
    // once it is over, RangeMeridian mints no new way for a borrower to pay it.
    // This route is a GET, so the pause gate lets a cancelled lender reach it.
    const servicing = await lenderServicingPhase(org.id);
    if (servicing.phase === "ended") {
      Errors.badRequest(
        res,
        `Your subscription ended on ${servicing.endedAt.toISOString().slice(0, 10)} and RangeMeridian stopped taking borrower payments on ${servicing.windDownEndsAt.toISOString().slice(0, 10)}. Collect from your borrowers directly, or resubscribe to restore payment links.`,
        { reason: "lender_servicing_ended" },
      );
      return null;
    }
    return note;
  };

  // What a payment link would ask for, or why it would be refused. Read by the
  // finance screen before the lender makes one.
  api.get("/api/stripe/connect/payment-link/:noteId/amount", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const note = await noteForPaymentLink(req, res);
      if (!note) return;
      const { notePaymentLinkAsk, NotePaymentLinkRefused } = await import("./services/borrower/notePaymentLink");
      try {
        res.json({ ...(await notePaymentLinkAsk(note)), refusal: null });
      } catch (refusal) {
        if (!(refusal instanceof NotePaymentLinkRefused)) throw refusal;
        res.json({ amountCents: null, refusal: { reason: refusal.reason, message: refusal.message } });
      }
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Asks for what the borrower portal asks for, on the same rules, and leaves
  // one link out per note (services/borrower/notePaymentLink.ts).
  api.get("/api/stripe/connect/payment-link/:noteId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { CustomerMoneyRefusedError } = await import("./services/stripeConnect");
      const { makeNotePaymentLink, NotePaymentLinkRefused } = await import("./services/borrower/notePaymentLink");
      const note = await noteForPaymentLink(req, res);
      if (!note) return;
      try {
        const link = await refusedOr(NotePaymentLinkRefused, makeNotePaymentLink(note.organizationId, note.id));
        if (link instanceof NotePaymentLinkRefused) {
          return sendError(res, link.status, link.reason.toUpperCase(), link.message, { reason: link.reason });
        }
        res.json({
          paymentLink: link.url,
          paymentLinkId: link.paymentLinkId,
          amount: link.amountCents / 100,
          amountCents: link.amountCents,
          reused: link.reused,
        });
      } catch (refusal) {
        if (refusal instanceof CustomerMoneyRefusedError) {
          return Errors.badRequest(res, refusal.message, { reason: refusal.reason });
        }
        throw refusal;
      }
    } catch (err) {
      logger.error("Stripe payment link error", err instanceof Error ? err : undefined);
      answerStripeConnectFailure(res, err);
    }
  });

  // ============================================
  // STRIPE CONNECT WEBHOOK
  // ============================================
  
  // ============================================
  // FREE TRIAL
  // ============================================

  api.get("/api/trial/status", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { trialService } = await import("./services/trialService");
      const org = getOrganization(req);
      const status = await trialService.getTrialStatus(org.id);
      res.json(status);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  const trialStartSchema = z.object({
    tier: z.enum(["starter", "pro"]).optional().default("starter"),
  });

  api.post("/api/trial/start", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { trialService } = await import("./services/trialService");
      const org = getOrganization(req);
      const parsed = trialStartSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const tier = parsed.data.tier;
      const status = await trialService.startTrial(org.id, tier);
      res.json(status);
    } catch (error: unknown) {
      if (error instanceof TrialAlreadyUsedError) {
        return sendError(res, 409, "CONFLICT", TRIAL_ALREADY_USED_COPY, { reason: "trial_already_used" });
      }
      Errors.internal(res, error);
    }
  });

  api.post("/api/trial/expire-check", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { trialService } = await import("./services/trialService");
      const org = getOrganization(req);
      if (!org.isFounder) {
        return Errors.forbidden(res, "Founder only");
      }
      const expired = await trialService.expireTrials();
      res.json({ expired });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // ============================================
  // SELF-SERVE CANCELLATION
  // ============================================

  // Pre-cancellation: get usage stats for retention offer
  api.get("/api/subscription/cancellation-context", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const org = req.organization;
      // getAllUsageLimits(organizationId, options) — the tier is resolved
      // internally; the second argument is UsageLimitOptions, not a tier.
      const limits = await getAllUsageLimits(org.id, { isFounder: req.isFounder });

      // Network-loss context: the org's OWN aggregate standing in the data
      // network (percentile, counties reached, properties contributed). The
      // cancellation dialog reframes churn as "going blind" on the benchmarks
      // this org currently sees. `contributing` is the truthful opt-out
      // signal — an org that has contributed nothing has no standing to lose,
      // so the dialog must show neutral copy rather than imply visibility it
      // never had (Beatrice cross-cut). This is the org's OWN aggregate
      // standing only — never a window into other orgs' raw data.
      let dataNetwork:
        | {
            propertiesContributed: number;
            countiesReached: number;
            dealsCompleted: number;
            percentileRank: number | null;
            contributing: boolean;
          }
        | null = null;
      try {
        const { getDataContributionMetrics } = await import("./services/dataNetworkVisibility");
        const metrics = await getDataContributionMetrics(org.id);
        dataNetwork = {
          propertiesContributed: metrics.propertiesContributed,
          countiesReached: metrics.countiesReached,
          dealsCompleted: metrics.dealsCompleted,
          percentileRank: metrics.percentileRank,
          // A contributor is an org that opted in (ruling 2026-09-29 #11) and
          // has data to contribute — not merely one that has properties.
          contributing: metrics.contributing && metrics.propertiesContributed > 0,
        };
      } catch (metricsErr) {
        // Non-fatal: cancellation flow must not break if metrics are
        // unavailable. The dialog falls back to omitting the network section.
        logger.warn(
          `[cancellation-context] data-network metrics unavailable for org ${org.id}`,
          metricsErr instanceof Error ? metricsErr : undefined,
        );
      }

      res.json({
        currentTier: org.subscriptionTier,
        usage: limits,
        memberSince: org.createdAt,
        dataNetwork,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Submit cancellation survey + trigger cancellation via Stripe portal
  api.post("/api/subscription/cancel", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const org = req.organization;
      const userId = req.user?.id;

      const schema = z.object({
        // Optional (Cal. Bus. & Prof. Code § 17602(d)(1)): a survey may be
        // offered, never required to cancel.
        reason: z.enum(["too_expensive", "not_using", "missing_features", "switching_competitor", "other"]).optional(),
        feedback: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }

      // Save survey. The self-serve cancellation dialog only ever presents a
      // DOWNGRADE alternative (when a lower paid tier exists) — it does NOT
      // offer a pause. Pause is a distinct flow (POST /api/subscription/pause)
      // that records its own survey row with offered_pause = true /
      // accepted_pause = true. Hardcoding offered_pause = true here inflated
      // the founder save-rate denominator with pause offers that never
      // happened; record it truthfully as false for this path.
      if (parsed.data.reason) {
        await db.insert(cancellationSurveys).values({
          organizationId: org.id,
          userId,
          reason: parsed.data.reason,
          feedback: parsed.data.feedback,
          previousTier: org.subscriptionTier,
          offeredPause: false,
          acceptedPause: false,
        });
      }

      // Renoir audit-log: record the user-initiated cancel intent. The
      // Stripe webhook will follow up with the confirmed cancellation event;
      // capturing intent here gives us a reason linkage even if the user
      // never returns from the portal to confirm.
      try {
        const { recordSubscriptionHistoryEvent } = await import("./routes-subscription");
        await recordSubscriptionHistoryEvent({
          organizationId: org.id,
          eventType: "canceled",
          tier: org.subscriptionTier || null,
          billingInterval: org.billingInterval || null,
          priceCents: null,
          metadata: {
            source: "self_serve_cancel_intent",
            reason: parsed.data.reason,
          },
        });
      } catch { /* non-fatal */ }

      // Phase 3 Week 11 — emit a sensitive-action audit event for plan
      // changes. The Stripe webhook is the source of truth for the
      // *confirmed* cancellation; this row captures the user-initiated
      // intent independent of webhook delivery.
      await auditFromRequest(req, {
        action: AuditActions.BILLING_PLAN_SWITCHED,
        target: { type: "billing", id: org.id },
        metadata: {
          op: "self_serve_cancel_intent",
          previousTier: org.subscriptionTier,
          reason: parsed.data.reason,
        },
      });

      // Tahoe / Beatrice — customer-visible security activity.
      void customerAuditFromRequest(req, {
        organizationId: org.id,
        action: CustomerAuditActions.BILLING_SUBSCRIPTION_CANCELLED,
        category: "billing",
        targetLabel: "Subscription",
        metadata: {
          op: "self_serve_cancel_intent",
          previousTier: org.subscriptionTier,
          reason: parsed.data.reason,
        },
      });

      // Cancel HERE, at will and immediately (Cal. Bus. & Prof. Code
      // § 17602(d)(1)): the subscription stops renewing and ends at the close
      // of the paid period. This used to hand the customer to the Stripe
      // portal to cancel a second time — a further step between the click
      // and the cancellation. The portal remains only for a customer with no
      // subscription id on file.
      if (org.stripeSubscriptionId) {
        const { stripeService } = await import("./stripeService");
        const sub: any = await stripeService.cancelAtPeriodEnd(org.stripeSubscriptionId);
        const endsAtSec = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end ?? null;
        return res.json({ cancelled: true, endsAt: endsAtSec ? new Date(endsAtSec * 1000).toISOString() : null });
      }
      if (org.stripeCustomerId) {
        const { stripeService } = await import("./stripeService");
        const session = await stripeService.createCustomerPortalSession(
          org.stripeCustomerId,
          `${appOrigin(req, org.id)}/settings?tab=billing`
        );
        return res.json({ portalUrl: session.url });
      }

      // Free tier — nothing to cancel
      return Errors.badRequest(res, "No active subscription to cancel");
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // SELF-SERVE PAUSE (Tahoe E11 — cancellation 4th rung)
  // ============================================
  //
  // POST /api/subscription/pause
  // Body: { days: 30 | 60 | 90, reason: <same enum as cancel>, feedback? }
  //
  // The cancellation dialog presents pause BEFORE the confirm-cancel screen
  // ("Need a break?" before "Are you sure?"). Stripe handles the billing
  // mechanics via subscription.pause_collection with `keep_as_draft` and a
  // `resumes_at` matching the end of the chosen window. We also flip an
  // org-level `subscriptionPaused = true` guard so the mutation-route
  // middleware can 402 writes in real time — Stripe's collection-pause
  // alone wouldn't gate API access.
  //
  // We log a `cancellation_surveys` row with `accepted_pause = true` so the
  // /founder/customers/cancellation-reasons surface can show the save rate
  // (Sub-2 dependency). The row is the canonical SAVE record — no
  // `recordSubscriptionHistoryEvent('canceled')` is written because the
  // subscription isn't cancelled.
  api.post(
    "/api/subscription/pause",
    isAuthenticated,
    getOrCreateOrg,
    requirePermission("canManageBilling"),
    idempotencyMiddleware,
    async (req, res) => {
      try {
        const org = req.organization;
        const userId = req.user?.id;

        const schema = z.object({
          days: z.union([z.literal(30), z.literal(60), z.literal(90)]),
          reason: z.enum([
            "too_expensive",
            "not_using",
            "missing_features",
            "switching_competitor",
            "other",
          ]),
          feedback: z.string().max(2000).optional(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.issues);
        }

        if (!org.stripeSubscriptionId) {
          return Errors.badRequest(res, "No active subscription to pause");
        }
        if (org.subscriptionPaused) {
          return Errors.badRequest(res, "Subscription is already paused", {
            subscriptionPauseEndsAt: org.subscriptionPauseEndsAt,
          });
        }

        const now = clock.now();
        const pauseEnds = new Date(now.getTime() + parsed.data.days * 24 * 60 * 60 * 1000);
        const resumesAtUnix = Math.floor(pauseEnds.getTime() / 1000);

        // Best-effort Stripe pause. If Stripe fails, we don't flip the org
        // flag — better to leave the user un-paused than to leave us in a
        // state where billing continues but the app blocks them.
        try {
          const { stripeService } = await import("./stripeService");
          await stripeService.pauseSubscription(org.stripeSubscriptionId, resumesAtUnix);
        } catch (err) {
          logger.error(
            `[subscription/pause] Stripe pause failed for org ${org.id}`,
            err instanceof Error ? err : undefined,
          );
          return Errors.internal(res, err);
        }

        // Org-level pause guard. The webhook will follow up with
        // customer.subscription.paused and re-affirm this state with the
        // Stripe-confirmed `resumes_at`.
        await storage.updateOrganization(org.id, {
          subscriptionPaused: true,
          subscriptionPausedAt: now,
          subscriptionPauseEndsAt: pauseEnds,
          subscriptionPauseReason: parsed.data.reason,
        });

        // Save-rate row for the founder surface. `accepted_pause = true`
        // marks this as a save; `acceptedDowngrade` stays false.
        await db.insert(cancellationSurveys).values({
          organizationId: org.id,
          userId,
          reason: parsed.data.reason,
          feedback: parsed.data.feedback,
          previousTier: org.subscriptionTier,
          offeredPause: true,
          acceptedPause: true,
          pauseDays: parsed.data.days,
        });

        // Best-effort: informs the customer, never gates the pause. The
        // helper degrades to null on failure. Servicing writes on these notes
        // stay open while paused (subscriptionPauseGate carve-out).
        const activeServicingNotes = await countActiveServicedNotes(org.id);

        await auditFromRequest(req, {
          action: AuditActions.BILLING_PLAN_SWITCHED,
          target: { type: "billing", id: org.id },
          metadata: {
            op: "self_serve_pause",
            activeServicingNotes,
            pauseDays: parsed.data.days,
            pauseEndsAt: pauseEnds.toISOString(),
            reason: parsed.data.reason,
          },
        });

        return res.json({
          paused: true,
          pauseDays: parsed.data.days,
          pauseEndsAt: pauseEnds.toISOString(),
          activeServicingNotes,
          servicingContinuesWhilePaused: true,
        });
      } catch (err) {
        Errors.internal(res, err);
      }
    },
  );

  // ============================================
  // SELF-SERVE REFUND REQUESTS
  // ============================================

  api.post("/api/subscription/refund-request", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;

      const schema = z.object({
        reason: z.string().min(1).max(500),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }

      // The whole intake — first-charge targeting, the §5A eligibility rule,
      // the brakes, the shared executor — lives in the service so the support
      // inbox creates requests through the same path.
      const { requestGuaranteeRefund } = await import("./services/refunds/requestGuaranteeRefund");
      const result = await requestGuaranteeRefund({
        organization: { id: org.id, name: org.name, stripeCustomerId: org.stripeCustomerId ?? null, stripeSubscriptionId: org.stripeSubscriptionId ?? null },
        userId: req.user?.id,
        reason: parsed.data.reason,
        actor: actorFromRequest(req),
      });

      if (result.kind === "no_billing_account") return Errors.badRequest(res, "No billing account found");
      if (result.kind === "no_charges") return Errors.badRequest(res, "No charges found for this account");
      return res.json({ status: result.status, amountCents: result.amountCents, message: result.message });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Get refund request status
  api.get("/api/subscription/refund-requests", isAuthenticated, getOrCreateOrg, requirePermission("canManageBilling"), async (req, res) => {
    try {
      const org = req.organization;
      const rows = await db.select().from(refundRequests)
        .where(eq(refundRequests.organizationId, org.id))
        .orderBy(desc(refundRequests.createdAt))
        .limit(10);
      // The customer's view keeps the shape it always had (plus deniedReason,
      // the decision they are owed). Brake codes, eligibility verdicts, retry
      // bookkeeping and the SLA clock are internal; an "uncertain" outcome is
      // honestly "processing" from the customer's side.
      const requests = rows.map((r) => ({
        id: r.id,
        organizationId: r.organizationId,
        userId: r.userId,
        stripeChargeId: r.stripeChargeId,
        stripePaymentIntentId: r.stripePaymentIntentId,
        amountCents: r.amountCents,
        reason: r.reason,
        status: r.status === "uncertain" ? "processing" : r.status,
        autoApproved: r.autoApproved,
        processedAt: r.processedAt,
        processedBy: r.processedBy,
        stripeRefundId: r.stripeRefundId,
        createdAt: r.createdAt,
        deniedReason: r.deniedReason,
      }));
      res.json({ requests });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

}


/**
 * POST /api/stripe/connect/webhook — events from lenders' OWN connected Stripe
 * accounts (account status, borrower direct charges and their refunds). It
 * records what happened on the customer's account; it moves no money and no
 * funds transit RangeMeridian (be the rail, not the provider — 2026-07-29).
 *
 * Registered by `registerRoutes` BEFORE the `/api` session catch-all: Stripe
 * carries no session, and behind the catch-all every delivery was 401'd before
 * the signature check ran. Authenticated by Stripe's signature over the raw
 * body (STRIPE_CONNECT_WEBHOOK_SECRET), fail closed. Pinned by
 * tests/unit/inboundWebhooksReachAnonymously.test.ts.
 */
export function registerStripeConnectWebhookRoute(app: Express): void {
  app.post("/api/stripe/connect/webhook", express.raw({ type: "application/json" }), async (req, res) => {
    try {
      const { stripeConnectService } = await import("./services/stripeConnect");
      const Stripe = require("stripe").default;
      const { STRIPE_API_VERSION } = await import("./stripeClient");

      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
        apiVersion: STRIPE_API_VERSION,
        maxNetworkRetries: 3,
      });
      const sig = req.headers["stripe-signature"] as string;
      // Connect webhooks use a separate endpoint secret from standard webhooks
      const webhookSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET;

      if (!webhookSecret) {
        logger.warn("Stripe Connect webhook secret not configured (set STRIPE_CONNECT_WEBHOOK_SECRET)", {});
        return Errors.badRequest(res, "Webhook secret not configured");
      }

      if (!sig) {
        logger.warn("Missing Stripe signature header", {});
        return Errors.badRequest(res, "Missing Stripe signature");
      }

      let event: any;

      try {
        // Verify over the EXACT bytes Stripe signed. The global express.json
        // parser (server/index.ts) runs first for application/json and keeps
        // those bytes as req.rawBody, leaving req.body an object that the
        // route-level express.raw then skips — and constructEvent refuses an
        // object outright. A Buffer req.body (raw parser won) is used as is.
        // Never re-serialise: that changes the bytes and fails the signature.
        const rawPayload: Buffer | undefined = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.isBuffer(req.rawBody)
            ? req.rawBody
            : undefined;
        if (!rawPayload) {
          logger.error("Stripe Connect webhook: raw body unavailable — refusing", {});
          return Errors.badRequest(res, "Webhook Error: raw body unavailable");
        }
        event = stripe.webhooks.constructEvent(rawPayload, sig, webhookSecret);
      } catch (err: any) {
        logger.error("Webhook signature verification failed", { error: err.message });
        return Errors.badRequest(res, `Webhook Error: ${err.message}`);
      }

      logger.info("Stripe Connect webhook event received", {
        eventType: event.type,
        eventId: event.id,
        timestamp: event.created,
      });

      // Idempotency (audit F-20-1/F-20-3): atomically CLAIM the event before
      // processing — INSERT ... ON CONFLICT DO NOTHING RETURNING. Only the
      // instance whose insert wins proceeds; a concurrent redelivery gets no
      // row back and skips (replaces the racy SELECT-then-INSERT). Critically,
      // if the handler THROWS we RELEASE the claim and rethrow so Stripe
      // redelivers — the previous code marked the event processed in a
      // `finally` that ran even on failure, so a transient DB error left the
      // borrower charged but the note never updated, with no retry. The
      // platform webhook already claims-then-releases; this is its twin.
      let claimed = false;
      try {
        const claimRows = await db
          .insert(stripeProcessedEvents)
          .values({ stripeEventId: event.id, eventType: event.type })
          .onConflictDoNothing()
          .returning({ id: stripeProcessedEvents.id });
        claimed = claimRows.length > 0;
      } catch {
        // Table may not exist yet during migration — process without the
        // idempotency guarantee rather than dropping the event.
        claimed = true;
      }
      if (!claimed) {
        logger.info(`[connect-webhook] Skipping duplicate event: ${event.id} (${event.type})`);
        return res.status(200).json({ received: true, duplicate: true });
      }

      try {
        await stripeConnectService.handleWebhookEvent(event);
      } catch (handlerErr) {
        // Release the claim so Stripe's bounded retry can re-claim and
        // reprocess instead of the event being lost as a "duplicate".
        try {
          await db
            .delete(stripeProcessedEvents)
            .where(eq(stripeProcessedEvents.stripeEventId, event.id));
        } catch (relErr) {
          logger.error(
            `[connect-webhook] Failed to release claim for ${event.id} after handler error`,
            relErr instanceof Error ? relErr : undefined,
          );
        }
        throw handlerErr; // → outer catch → 500 → Stripe redelivers
      }

      logger.info("Stripe Connect webhook event processed", {
        eventType: event.type,
        eventId: event.id,
      });

      res.status(200).json({ received: true });
    } catch (err: any) {
      logger.error("Stripe Connect webhook processing error", {
        error: err.message,
        stack: err.stack,
      });
      Errors.internal(res, err);
    }
  });
}
