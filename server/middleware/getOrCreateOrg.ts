import type { Request, Response, NextFunction, CookieOptions } from "express";
import { storage, db } from "../storage";
import { withTransaction } from "../db";
import { ensureActiveOwnerRow } from "../services/orgOwnerRow";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { organizations, teamMembers } from "@shared/schema";
import { signupSignals } from "@shared/schema";
import type { Organization } from "@shared/schema";
import crypto from "crypto";
import { isFounderEmail } from "../services/founder";
import { logger } from "../utils/logger";
import { Errors, sendError } from "../utils/errors";
import { signupLimiter } from "./authPathLimits";
import { computeReqIpBucket, recordSignalsNotEmitted } from "./botSignals";
import { subscriptionPauseGate } from "./subscriptionPauseGate";
import { viewerReadOnlyGate } from "./viewerReadOnlyGate";
import { assignedLeadScopeGate } from "./assignedLeadScopeGate";
import { dunningAccessGate } from "./dunningAccessGate";
import { getClerkAuth } from "../types/request";
import { clock } from "../utils/clock";
import { COMPANY_CHANGED, PAGE_COMPANY_HEADER } from "@shared/pageCompany";

/**
 * Cookie name + options for the per-session "active organization" override.
 * Set by POST /api/auth/switch-organization (Reyna §2 — VA workflow).
 * httpOnly so JS can't read it; sameSite=lax so it survives in-app navigation
 * but won't leak on cross-site POSTs; 30-day TTL so the user's choice
 * survives logout cycles.
 */
export const ACTIVE_ORG_COOKIE = "acreos_active_org";
export const ACTIVE_ORG_COOKIE_OPTS: CookieOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

/**
 * Founder email — gets enterprise tier and unlimited access.
 *
 * This used to be a LOCAL copy whose own comment said it was "matching the same
 * logic as server/services/founder.ts". It was not, in the way copies never are:
 * it read FOUNDER_EMAIL and FOUNDER_EMAILS and knew nothing of FOUNDER_USER_IDS,
 * so a founder identified by Clerk id — the identity-stable one, per that
 * service's header — did not get founder treatment on the middleware that runs
 * ahead of nearly every org-scoped request.
 *
 * The same omission, from the same kind of copy, was in routes-beta.ts's local
 * founder shim. Imported now; `services/founder.ts` has no imports of its own,
 * so there is no cycle and nothing to pay on the hot path.
 *
 * Note it stays EMAIL-only here on purpose: this middleware resolves an
 * organization from a user record and has no Clerk id in hand. `isAuthenticated`
 * already sets `req.isFounder` via the full `isFounderIdentity` check, which is
 * what authorization uses; this flag drives tier/limit treatment for the org.
 */

/** Provisionings in flight on this process, by user id (see getOrCreateOrg). */
const inflightProvisioning = new Map<string, Promise<void>>();

/**
 * Middleware to get or create an organization for the authenticated user.
 * Attaches `req.organization` and `req.organizationId` for downstream handlers.
 *
 * Must be placed AFTER `isAuthenticated` in the middleware chain.
 */
export async function getOrCreateOrg(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    return sendError(res, 401, "UNAUTHORIZED", "Unauthorized");
  }

  const user = req.user;
  const userId = user.id;
  const userEmail = user.email;

  if (!userId) {
    logger.warn("No user ID found in session", { source: "getOrCreateOrg" });
    return sendError(res, 401, "UNAUTHORIZED", "Invalid user session");
  }

  const isFounder = isFounderEmail(userEmail);

  let org: any = undefined;

  // Reyna §2 — honor the active-org cookie set by /api/auth/switch-organization,
  // but only if the user is still a verified active member of that org.
  // A revoked seat cannot keep operating in someone else's org by holding
  // onto a stale cookie.
  const activeOrgCookieRaw = req.cookies?.[ACTIVE_ORG_COOKIE];
  const activeOrgCookieId = activeOrgCookieRaw ? Number(activeOrgCookieRaw) : NaN;
  if (Number.isFinite(activeOrgCookieId) && activeOrgCookieId > 0) {
    try {
      const [candidate] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, activeOrgCookieId))
        .limit(1);
      if (candidate) {
        if (candidate.ownerId === userId) {
          org = candidate;
        } else {
          const [member] = await db
            .select()
            .from(teamMembers)
            .where(
              and(
                eq(teamMembers.organizationId, candidate.id),
                eq(teamMembers.userId, userId),
                eq(teamMembers.isActive, true),
              ),
            )
            .limit(1);
          if (member) org = candidate;
        }
      }
    } catch {
      /* non-fatal — fall through to default resolution. */
    }
  }

  // A company the person picked is the one they open, whatever state it is in.
  const picked = !!org;
  if (!org) {
    org = await storage.getOrganizationByOwner(userId);
  }

  // Cycle 14: if the user doesn't own any org but is an active team
  // member of one (invited seat user), use that org instead of
  // spinning up a fresh shadow org. Prevents seat users from
  // accidentally landing in a personal sandbox after accepting an
  // invite.
  // The same for someone whose own company was made for them at sign-in and
  // never set up: on a new device, with no choice remembered, they open the
  // team they joined. Their own company stays, under the company switcher.
  const neverSetUp = !picked && !!org && !org.onboardingCompleted && !org.stripeSubscriptionId && !org.isFounder;
  if (!org || neverSetUp) {
    try {
      const memberships = await db
        .select()
        .from(teamMembers)
        .where(eq(teamMembers.userId, userId));
      const active = memberships.find((m) => m.isActive && m.organizationId !== org?.id);
      if (active) {
        const [inviteOrg] = await db
          .select()
          .from(organizations)
          .where(eq(organizations.id, active.organizationId))
          .limit(1);
        if (inviteOrg) org = inviteOrg;
      }
    } catch {
      /* non-fatal; fall through to shadow-org creation below */
    }
  }

  // A page says which company it was loaded for (client/src/lib/page-company.ts).
  // When that is no longer the one open, its change is refused here, before
  // anything is written or a company is made. A request that names none, such as
  // an older open tab or another program, is served as it always was.
  const pageCompany = req.headers?.[PAGE_COMPANY_HEADER];
  if (pageCompany !== undefined && pageCompany !== String(org?.id ?? "")) {
    return sendError(res, 409, COMPANY_CHANGED, "This page was showing another company. Reload it before saving.");
  }

  // A signup's first screen fires its queries in parallel, and each of them
  // arrives here with no org. Without coalescing, every one ran the signup
  // rate limit (5 per email per hour — a new user's own first page could 429
  // itself and burn its signup quota) and then created an org of its own
  // (issue #359). Requests that find a provisioning already in flight on this
  // process wait for it and take its result; the advisory lock in the
  // transaction below covers requests on other machines.
  if (!org) {
    const pending = inflightProvisioning.get(userId);
    if (pending) {
      await pending;
      org = await storage.getOrganizationByOwner(userId);
    }
  }

  if (!org) {
    let settleProvisioning!: () => void;
    inflightProvisioning.set(userId, new Promise<void>((r) => (settleProvisioning = r)));
    try {
      // Phase 0 traffic-readiness — this is the REAL signup-completion path
      // in this codebase. There is no /api/register handler; Clerk creates
      // the user upstream, then the first authenticated request flows here
      // and we provision the org. So the signup rate-limit + bot-signal
      // capture must run on THIS branch — not on the (dead) /api/register
      // mount the index.ts wiring used to advertise. See provisionUser
      // below for the helper that encapsulates these checks.
      const provisionResult = await provisionUser(req, res, {
        userId,
        userEmail,
        isFounder,
      });
      if (provisionResult.shortCircuited) return;

      // Phase 0 traffic-readiness — OFAC + sanctioned-country screening before
      // we ever stand up the org. Founder bypasses (the check skips when
      // isFounder=true is already known). Failure mode is fail-open: a downed
      // sanctions table never blocks legitimate signups. See
      // server/services/sanctionsList.ts.
      if (!isFounder) {
        try {
          const { checkSignup } = await import("../services/sanctionsList");
          const candidateName =
            (user.firstName ? `${user.firstName} ${user.lastName ?? ""}`.trim() : "") || user.email || "";
          const candidateCountry =
            (user as { country?: string | null }).country ??
            (req.headers["cf-ipcountry"] as string | undefined) ??
            (req.headers["x-vercel-ip-country"] as string | undefined) ??
            "";
          const block = await checkSignup({ name: candidateName, country: candidateCountry });
          if (block.matched) {
            logger.warn("[getOrCreateOrg] signup blocked by sanctions check", {
              source: "getOrCreateOrg",
              metadata: {
                userId,
                email: userEmail,
                reason: block.reason,
                country: candidateCountry || null,
              },
            });
            return sendError(res, 403, "SANCTIONS_BLOCK", block.message);
          }
        } catch (err) {
          // Sanctions module unavailable: log + continue (fail open).
          logger.warn("[getOrCreateOrg] sanctions screening unavailable — failing open", {
            metadata: { error: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      // DEFECT-0021: Wrap org creation + team member creation in a transaction
      // so we never end up with an org that has no owner team member.
      const displayName = user.firstName || user.email || "User";
      const slug = `org-${userId}-${clock.nowMs()}`;
      const now = clock.now();
      // Trial duration must match the landing page promise. Landing copy
      // says "free for 14 days" (client/src/pages/landing/copy.ts hero.cta1)
      // and the Stripe checkout path already passes `trial_period_days: 14`
      // (server/routes-billing.ts:319). The in-app trial granted on org
      // creation was 7 days — a Soren-P0 mismatch that broke the promise
      // for any user who hit the app before billing.
      const TRIAL_DURATION_DAYS = 14;
      const trialEnds = new Date(now.getTime() + TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000);

      // One org per signup, however many requests arrive at once. A new user's
      // first screen fires its queries in parallel, and every one of them
      // reached this branch having found no org — so each created one (four
      // orgs, inside 70 ms, for one user, measured on the customer-journey
      // audit, issue #359). The per-user advisory lock serialises the
      // provisioning transactions, and the re-check inside it hands every
      // request after the first the org the first one created.
      const provisioned = await withTransaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`org_provision:${userId}`}))`);
        const [alreadyProvisioned] = await tx
          .select()
          .from(organizations)
          .where(eq(organizations.ownerId, userId))
          .orderBy(asc(organizations.id))
          .limit(1);
        if (alreadyProvisioned) return { org: alreadyProvisioned, created: false };

        const [newOrg] = await tx.insert(organizations).values({
          name: `${displayName}'s Organization`,
          slug,
          ownerId: userId,
          subscriptionTier: isFounder ? "enterprise" : "free",
          subscriptionStatus: "active",
          trialStartedAt: isFounder ? null : now,
          trialEndsAt: isFounder ? null : trialEnds,
          // A15-09: the creation grant IS this org's one trial. It must set
          // trialUsed, or the org can stack two more full 14-day trials on
          // top of it — POST /api/trial/start refuses only on trialUsed, and
          // Stripe checkout adds trial_period_days only when !trialUsed.
          // One org, one trial, whichever path grants it first.
          trialUsed: true,
          isFounder,
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          utmContent: null,
        }).returning();

        // Add user as owner team member — through the one owner-row writer
        // (DEFECT-0265 (1)), so every owner_id write carries its active row.
        await ensureActiveOwnerRow(tx, { organizationId: newOrg.id, userId, displayName });

        return { org: newOrg, created: true };
      });
      org = provisioned.org;

      // Creation telemetry belongs to the request that created the org; a
      // request that waited on the lock and found it reports nothing.
      if (provisioned.created) {
        if (isFounder) {
          logger.info(`Founder organization created`, { source: "getOrCreateOrg", metadata: { email: userEmail } });
        }

        // Phase 3 Week 14 — Activation telemetry. First (and only) org_created
        // event for this organisation. Fire-and-forget; never blocks request.
        try {
          const { recordActivationEventAsync } = await import("../services/activation");
          recordActivationEventAsync({
            orgId: org.id,
            userId,
            eventName: "org_created",
            eventValue: { isFounder, source: "getOrCreateOrg" },
          });
        } catch {
          /* non-fatal; telemetry failures must not break org creation */
        }

        // Pillar E / E5 — Lifecycle firehose. Same event, unified table.
        // Powers cohort retention + LTV endpoints. Fire-and-forget.
        try {
          const { recordLifecycleEvent } = await import("../services/lifecycleEvents");
          void recordLifecycleEvent({
            organizationId: org.id,
            userId,
            eventType: "signup.created",
            stage: "signup",
            metadata: { isFounder, source: "getOrCreateOrg" },
            sourceTable: "organizations",
            sourceId: String(org.id),
          });
        } catch {
          /* non-fatal */
        }

        // S2 (Stage 2) — real sign-up starts the 30-day onboarding journey. This
        // is the ONLY org-creation path real users take; startJourney was wired
        // only to storage.createOrganization, which nothing calls, so no real
        // customer ever got a journey. Idempotent; fire-and-forget; never blocks
        // the request. The founder's own org is not a customer.
        if (!isFounder) {
          const newOrgId = org.id;
          void import("../services/onboardingAutonomy")
            .then(({ startJourney }) => startJourney(newOrgId))
            .catch((err) =>
              logger.warn(`[onboarding] startJourney failed for org ${newOrgId}: ${err instanceof Error ? err.message : String(err)}`),
            );
        }

        // The default chart of accounts, for the same reason as startJourney:
        // its only seeding call was in storage.createOrganization, which
        // nothing calls, so no real org had a chart and every recognition GL
        // post threw (2026-10-21 G4 run). Founder orgs get one too, so this
        // sits outside the !isFounder guard. Idempotent; fire-and-forget. The
        // GL path also seeds an empty chart on first use
        // (recognitionWorker.resolveAccounts).
        const seededOrgId = org.id;
        void import("../services/chartOfAccountsSeed")
          .then(({ seedChartOfAccountsForOrg }) => seedChartOfAccountsForOrg(seededOrgId))
          .catch((err) =>
            logger.warn(`[chartOfAccountsSeed] failed for org ${seededOrgId}: ${err instanceof Error ? err.message : String(err)}`),
          );
      }
    } finally {
      inflightProvisioning.delete(userId);
      settleProvisioning();
    }
  } else if (isFounder && !org.isFounder) {
    // Upgrade existing org to founder status
    await db
      .update(organizations)
      .set({
        isFounder: true,
        subscriptionTier: "enterprise",
        subscriptionStatus: "active",
      })
      .where(eq(organizations.id, org.id));

    org = {
      ...org,
      isFounder: true,
      subscriptionTier: "enterprise",
      subscriptionStatus: "active",
    };
    logger.info(`Founder organization upgraded to enterprise`, { source: "getOrCreateOrg", metadata: { email: userEmail } });
  }

  // Set typed properties on the request
  req.organization = org;
  req.organizationId = org.id;
  // Legacy alias — will be removed once all route files use AuthenticatedRequest
  (req as Request & { org?: Organization }).org = org;
  // The page reads it to know which company it is showing.
  res.setHeader(PAGE_COMPANY_HEADER, String(org.id));

  // Activity heartbeat: stamp lastActiveAt so churn/health signals reflect real
  // last-seen time (it was never written, so every org read as "no activity" /
  // high churn risk). Throttled to ~15 min and fire-and-forget — never block or
  // fail the request on a heartbeat write miss.
  const HEARTBEAT_MS = 15 * 60 * 1000;
  const lastActiveTs = org.lastActiveAt ? new Date(org.lastActiveAt).getTime() : 0;
  if (clock.nowMs() - lastActiveTs > HEARTBEAT_MS) {
    db.update(organizations)
      .set({ lastActiveAt: clock.now() })
      .where(eq(organizations.id, org.id))
      .catch((e) =>
        logger.warn("Activity heartbeat write failed (non-fatal)", {
          source: "getOrCreateOrg",
          orgId: org.id,
          error: e instanceof Error ? e.message : String(e),
        }),
      );
  }

  // RS-5: fire-and-forget new-location detector. Bounded by an in-memory
  // Set keyed on sessionId so it touches the DB at most once per session
  // per process — not on every authenticated request.
  // RS-6: same memo pattern, detects an email change in Clerk vs our
  // local DB row and alerts both addresses.
  try {
    const sessionId = getClerkAuth(req)?.sessionId ?? null;
    const ip = req.ip ?? null;
    const userAgent = (req.headers["user-agent"] as string) ?? null;
    void import("../services/loginAnomalyDetector").then((m) =>
      m.recordAndAlertIfNew({
        userId,
        sessionId,
        ip,
        userAgent,
        headers: req.headers as Record<string, any>,
      }).catch(() => {/* fail-open */}),
    ).catch(() => {/* fail-open */});
    void import("../services/emailChangeDetector").then((m) =>
      m.detectAndAlertEmailChange({
        userId,
        clerkUserId: (user as any).clerkUserId ?? null,
        sessionId,
        ip,
        userAgent,
      }).catch(() => {/* fail-open */}),
    ).catch(() => {/* fail-open */});
  } catch {/* fail-open */}

  // Tahoe E11 — subscription-pause mutation gate. getOrCreateOrg is the
  // single chokepoint that sets req.organization across every org-scoped
  // route, so the pause gate is delegated here rather than mounted globally
  // (there is no global /api org middleware — org is attached per-route).
  // The gate no-ops on reads, on the exempt prefix allow-list, and on
  // un-paused orgs; otherwise it 402s. It either calls next() or responds.
  // W4.4: the dunning read-only gate chains the same way — pause gate
  // first, then dunning; both either respond or call through.
  // W4.4: the dunning read-only gate chains the same way. The VIEWER read-only
  // gate chains third, for the same stated reason — `viewer` is documented in
  // roleGuard.ts as "read-only across the CRM" and nothing enforced it, and a
  // role-level rule belongs at the one chokepoint rather than on sixty handlers
  // where the sixty-first would be open by default.
  //
  // The ASSIGNED-LEAD scope gate chains fourth, as the CONTINUATION of the
  // viewer gate: by-id lead routes are scoped to the caller's assigned leads
  // when they are restricted to them (a VA by default). Same reason again —
  // the lead-id routes span a dozen files, so the rule lives at the chokepoint.
  return subscriptionPauseGate(req, res, () =>
    dunningAccessGate(req, res, () => {
      void viewerReadOnlyGate(req, res, () => {
        void assignedLeadScopeGate(req, res, next);
      });
    }),
  );
}

/**
 * provisionUser — the "new-user about to be provisioned" branch helper.
 *
 * Why this lives in getOrCreateOrg.ts: signup in this codebase has no
 * dedicated POST handler. Clerk creates the user upstream and we discover
 * "this is a brand-new user" on the FIRST authenticated request that
 * reaches getOrCreateOrg without finding an existing org. That branch is
 * the single chokepoint where signup-time hardening MUST run:
 *
 *   1. Signup rate-limit (dual-lane: email + /24 IP-bucket; cellular-NAT
 *      safe per memory/feedback_rate_limit_ip_keying.md). If limited,
 *      we return 429 Errors.limitExceeded and SHORT-CIRCUIT so no org
 *      or team_member row is ever created. The Clerk user record itself
 *      will remain orphaned for one cycle — acceptable, since it carries
 *      no AcreOS-side state until provisioning completes.
 *
 *   2. Bot-signal cross-reference: if the client emitted to
 *      POST /api/auth/signup-signals during the Clerk widget interaction,
 *      we'll find a row keyed by sha256(email) within the last hour.
 *      If we don't, we persist a row with `signals-not-emitted` in
 *      reasons so the audit can count the gap rather than silently
 *      missing.
 *
 * Returns {shortCircuited: true} if a response was already written (caller
 * must early-return). Returns {shortCircuited: false} on pass-through so
 * caller continues with sanctions check + org creation.
 */
async function provisionUser(
  req: Request,
  res: Response,
  ctx: { userId: string; userEmail: string | undefined | null; isFounder: boolean },
): Promise<{ shortCircuited: boolean }> {
  // Founder bypass — Tom signing up in dev/staging shouldn't trip an
  // empty signup_signals row or fight the rate limit.
  if (ctx.isFounder) return { shortCircuited: false };

  const email = (ctx.userEmail || "").toLowerCase().trim();

  // ── 1. Signup rate-limit ────────────────────────────────────────────────
  // We invoke the dual-lane signupLimiter middleware programmatically. It
  // already handles cellular-NAT safety (/24 IP-bucket secondary lane) and
  // writes the 429 response via Errors.limitExceeded when tripped. We give
  // it a controlled "body" override so the email lane key resolves to the
  // Clerk-resolved email (req.body is empty on these GET requests).
  const limiterReq = Object.create(req) as Request;
  (limiterReq as Request & { body: Record<string, unknown> }).body = { email };

  const limiterOutcome = await new Promise<"passed" | "blocked">((resolve) => {
    let settled = false;
    const settle = (v: "passed" | "blocked") => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    // The limiter writes res directly on block; we treat the absence of
    // a next() callback within a short window as "blocked". Mirrors the
    // pattern dualLaneLimiter itself uses internally.
    void Promise.resolve(
      signupLimiter(limiterReq, res, () => settle("passed")),
    )
      .then(() => {
        if (!settled) {
          // Inspect res.headersSent / statusCode to detect block.
          if (res.headersSent || res.statusCode === 429) {
            settle("blocked");
          } else {
            settle("passed");
          }
        }
      })
      .catch(() => settle("passed")); // fail-open
  });

  if (limiterOutcome === "blocked") {
    logger.warn("[provisionUser] signup blocked by signupLimiter", {
      source: "provisionUser",
      metadata: { userId: ctx.userId, email },
    });
    return { shortCircuited: true };
  }

  // ── 2. Bot-signal cross-reference ───────────────────────────────────────
  // Look for a signup_signals row written by POST /api/auth/signup-signals
  // in the last hour, keyed by sha256(email). If absent, persist a row
  // with signals-not-emitted so the audit knows the client never fired
  // the sideband POST (vs. silently missing).
  try {
    if (email) {
      const emailHash = crypto.createHash("sha256").update(email).digest("hex");
      const oneHourAgo = new Date(clock.nowMs() - 60 * 60 * 1000);
      const [existing] = await db
        .select({ id: signupSignals.id })
        .from(signupSignals)
        .where(
          and(
            eq(signupSignals.emailHash, emailHash),
            gt(signupSignals.capturedAt, oneHourAgo),
          ),
        )
        .limit(1);
      if (!existing) {
        void recordSignalsNotEmitted({
          email,
          userId: ctx.userId,
          userAgent: (req.headers["user-agent"] as string) ?? null,
          ipBucket: computeReqIpBucket(req),
        });
      }
    }
  } catch (err) {
    // Non-fatal — signal capture is observability, not a gate.
    logger.warn("[provisionUser] signup_signals cross-reference failed", {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
  }

  return { shortCircuited: false };
}

// Re-export for testing without going through the full getOrCreateOrg path.
export const _provisionUserForTests = provisionUser;
// Helper to silence unused-import lint on Errors when limiter doesn't trip
// (Errors is referenced through Errors.limitExceeded inside dualLaneLimiter
// via the signupLimiter middleware we invoke programmatically).
void Errors;
