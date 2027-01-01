/**
 * A first-run refusal says what unlocks it.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * Three refusals a new account meets early had no path forward:
 *   - Pax: `402 { error: "Insufficient credits", required, balance }` — no
 *     message, no link; the rail printed "Insufficient credits." and stopped.
 *   - Teammate invite on Pro: `402 seat_purchase_required` telling the owner to
 *     "increase your seat count from billing" — a control no page renders.
 *   - First campaign on Free: the rate-limit sentence (planLimitIsNotARateLimit
 *     covers that one, through the real gate).
 *
 * WHO is refused is an owner decision and is not changed here: no credit
 * amount, seat count, price or entitlement is touched. (Seats: the invite
 * check now admits a plan's INCLUDED seats — seatAllowanceIsCanonical.test.ts
 * — and the cases below were rewritten to that truth.) What is pinned is that
 * each refusal carries a machine-readable code, a sentence naming the plan or
 * action that unlocks it, and a `details.nextStep` link the client renders.
 *
 * The invite case runs through the REAL route handler, because the copy is
 * only true if it is the copy the route actually sends for the state that
 * produced it.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { refusePaxCredits, refuseCreditShortage, PAX_CREDITS_REQUIRED } from "../../server/utils/firstRunRefusals";
import { refusalFromBody } from "../../client/src/lib/refusal";
import { TIER_LIMITS } from "@shared/billing/tier-limits";

const ROOT = path.resolve(__dirname, "../..");

function mockRes() {
  const res = {
    statusCode: 200,
    body: null as null | { error: string; message: string; details: Record<string, any> },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.body = data as typeof res.body;
      return res;
    },
    getHeader: () => undefined,
  };
  return res;
}

/** Every href a refusal may send someone to — each is a real client route. */
const KNOWN_DESTINATIONS = /^(\/settings#account|\/settings\/byok|\/support|\/settings#billing(\?tier=(starter|pro|scale))?)$/;

describe("Pax credit refusal", () => {
  it("past the trial: names the price, the balance, and Add credits", () => {
    const res = mockRes();
    refusePaxCredits(res as never, {
      lane: "balance",
      requiredCents: 2,
      balanceCents: 0,
      subscriptionTier: "free",
      byokAvailable: false,
    });
    expect(res.statusCode).toBe(402);
    expect(res.body!.error).toBe(PAX_CREDITS_REQUIRED);
    expect(res.body!.message).toBe(
      "This message needs $0.02 of prepaid credit and this account has $0.00. Add credits to keep chatting.",
    );
    expect(res.body!.details.nextStep).toEqual({ label: "Add credits", href: "/settings#account" });
  });

  it("inside the trial, past its free allowance, it says credits help — the balance pays first in every lane", () => {
    // Rewritten on merge into the cost-efficiency stack: there, CreditService
    // pays from the org's OWN balance before the trial allowance
    // (evaluateCredits), so a trial org that adds credits IS unblocked, and
    // the old "never promise credits in the trial" rule would hide the remedy.
    for (const byokAvailable of [false, true]) {
      const res = mockRes();
      refusePaxCredits(res as never, {
        lane: "trial",
        requiredCents: 2,
        balanceCents: 1,
        subscriptionTier: byokAvailable ? "starter" : "free",
        byokAvailable,
      });
      expect(res.body!.message).toMatch(/included with your trial/);
      expect(res.body!.message).toMatch(/add credits/i);
      expect(res.body!.details.nextStep.href).toBe(byokAvailable ? "/settings/byok" : "/settings#account");
    }
  });

  it("the chat routes answer an unaffordable turn through it — not a bare 402", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-ai.ts"), "utf8"));
    const refusals = src.match(/\brefusePaxCredits\s*\(/g)?.length ?? 0;
    // /api/ai/chat and /api/ai/chat/stream.
    expect(refusals, "a chat route lost its credit refusal").toBeGreaterThanOrEqual(2);
    expect(src).not.toMatch(/error:\s*["']Insufficient credits["']/);
    // The reason comes from the turn's atomic reservation (paxTurnFunding.
    // reservePaxTurn, which reads the credit service's trial window), handed
    // back by startPaxTurn, which scheduled prompts use too (2027-01-01).
    expect(src.match(/\bstartPaxTurn\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(src.match(/\.\.\.start\.refusal/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    const start = stripComments(fs.readFileSync(path.join(ROOT, "server/services/paxTurnStart.ts"), "utf8"));
    expect(start).toMatch(/refusal: reservation\.refusal/);
    // An unset AI-turn gate (it fails open) is passed as unknown, never as "no".
    expect(src).not.toMatch(/aiTurnGate\?\.byokAvailable\s*===\s*true/);
  });

  it("when the AI-turn gate left no answer, BYOK availability comes from the tier table", () => {
    const paid = mockRes();
    refusePaxCredits(paid as never, { lane: "balance", requiredCents: 2, balanceCents: 0, subscriptionTier: "pro", byokAvailable: undefined });
    expect(paid.body!.details.byokAvailable).toBe(true);
    expect(paid.body!.message).toMatch(/or add your own AI provider key\.$/);
    const free = mockRes();
    refusePaxCredits(free as never, { lane: "balance", requiredCents: 2, balanceCents: 0, subscriptionTier: "free", byokAvailable: undefined });
    expect(free.body!.details.byokAvailable).toBe(false);
    expect(free.body!.message).not.toMatch(/AI provider key/);
  });

  it("deal AI chat answers an unaffordable turn through the same helper", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-deals.ts"), "utf8"));
    expect(src).toMatch(/\brefusePaxCredits\s*\(/);
    expect(src).not.toMatch(/error:\s*["']Insufficient credits["']/);
  });
});

describe("seat refusal ladder", () => {
  it("skips tiers that are not visible, like nextPaidTier", () => {
    // With today's tables Pro always admits a teammate before any hidden tier
    // is reached, so this is pinned on the loop itself.
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/utils/firstRunRefusals.ts"), "utf8"));
    const loop = src.slice(src.indexOf("export function refuseSeatInvite("));
    expect(loop).toMatch(/if \(!isTierVisible\(step\)\) continue;/);
  });
});

describe("campaign send credit shortage", () => {
  it("is a credit refusal with an Add credits step, not the rate-limit voice", () => {
    const res = mockRes();
    refuseCreditShortage(res as never, {
      status: 429,
      what: "This email send",
      requiredCents: 120,
      balanceCents: 45,
      details: { needed: 120, action: "email_send" },
    });
    expect(res.statusCode).toBe(429);
    expect(res.body!.error).toBe("CREDITS_REQUIRED");
    expect(res.body!.message).toBe(
      "This email send needs $1.20 of prepaid credit and this account has $0.45. Add credits, or send to fewer recipients.",
    );
    expect(res.body!.message).not.toMatch(/faster than|wait a few|slow down/i);
    expect(res.body!.details).toMatchObject({ needed: 120, action: "email_send", nextStep: { label: "Add credits", href: "/settings#account" } });
  });

  it("both campaign send paths use it — no credit shortage left on the rate-limit helper", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-campaigns.ts"), "utf8"));
    expect(src.match(/\brefuseCreditShortage\s*\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(src).not.toMatch(/limitExceeded\(\s*res,\s*\{\s*needed:/);
  });
});

describe("refusal hrefs are in-app paths only", () => {
  it.each(["javascript:alert(1)", "//evil.example/x", "https://evil.example", "/\\evil.example"])("%s falls back", (href) => {
    const viaStep = refusalFromBody({ error: "seat_purchase_required", message: "m", details: { nextStep: { label: "Go", href } } });
    expect(viaStep!.action.href).toBe("/settings#billing");
    const viaPlan = refusalFromBody({ error: "PLAN_LIMIT_REACHED", message: "m", details: { resourceType: "leads", currentTier: "free", nextTier: "starter", upgradeUrl: href } });
    expect(viaPlan!.action.href).toBe("/settings#billing");
  });
  it("an in-app path passes through", () => {
    expect(refusalFromBody({ error: "x", message: "m", details: { nextStep: { label: "Go", href: "/support" } } })!.action.href).toBe("/support");
  });
});

// ── The invite route, for real ─────────────────────────────────────────────

const h = vi.hoisted(() => ({
  org: { id: 7, subscriptionTier: "pro", seatCount: 1 } as Record<string, unknown>,
  counts: [1, 0] as number[],
  calls: 0,
  seatSyncs: [] as number[],
}));

vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: "user-1" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: unknown, next: () => void) => {
    req.organization = h.org;
    req.organizationId = h.org.id;
    next();
  },
}));
vi.mock("../../server/utils/permissions", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../../server/utils/permissions");
  const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();
  return { ...actual, requireAdminOrAbove: pass, requireOwner: pass, requirePermission: pass, attachPermissionContext: pass };
});
vi.mock("../../server/storage", () => {
  // active team members, then pending invitations — the two counts the
  // seat preflight reads, in that order.
  const select = () => {
    const q: Record<string, unknown> = {};
    q.from = () => q;
    q.where = () => Promise.resolve([{ count: h.counts[h.calls++ % 2] }]);
    return q;
  };
  // The seat-count route's write (its result is not read).
  const update = () => ({ set: () => ({ where: async () => undefined }) });
  return { storage: {}, db: { select, update } };
});
// The seat-count route hands the stored count to the Stripe add-on sync.
vi.mock("../../server/services/billing/seatBilling", () => ({
  syncSeatAddon: async (_org: number, seatCount: number) => {
    h.seatSyncs.push(seatCount);
    return { ok: true };
  },
}));

// Past the seat preflight, the invite rate limit refuses — a deterministic
// signal that the seat check let the invite through.
vi.mock("../../server/services/inviteRateLimit", () => ({
  checkInviteCreateLimit: async () => ({ allowed: false, limit: 100, retryAfterSeconds: 60 }),
  checkInviteAcceptLimit: async () => ({ allowed: true }),
}));
const stripeOpened = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => {
    stripeOpened.count++;
    throw new Error("Stripe must not be reached");
  },
}));

async function invite(org: Record<string, unknown>, active: number, pending: number) {
  h.org = org;
  h.counts = [active, pending];
  h.calls = 0;
  const { registerOrganizationRoutes } = await import("../../server/routes-organization");
  const app = express();
  app.use(express.json());
  registerOrganizationRoutes(app);
  return request(app).post("/api/organization/invitations").send({ email: "teammate@example.com", role: "member" });
}

describe("teammate invite refusal (through the real route)", () => {
  beforeEach(() => {
    h.calls = 0;
  });

  // Rewritten 2026-10-12 (seat allowance): the default seat_count of 1 no
  // longer caps an org below its plan's INCLUDED seats. These pinned the old
  // truth — "a Pro owner needs support for a first teammate" — and now pin the
  // new one, read from TIER_LIMITS rather than restated.

  it("a Pro org on the default seat count invites its first teammate — the seat check passes", async () => {
    const res = await invite({ id: 7, subscriptionTier: "pro", seatCount: 1 }, 1, 0);
    // The next gate (the invite rate limit, stubbed to refuse) answered: the
    // seat preflight let the invite through.
    expect(res.status).toBe(429);
    expect(res.body.error).not.toMatch(/upgrade_required|seat_purchase_required/);
  });

  it("past the included seats, a Pro org is told how many it has and that support adds more", async () => {
    const included = TIER_LIMITS.pro.includedSeats;
    const res = await invite({ id: 7, subscriptionTier: "pro", seatCount: 1 }, included, 0);
    expect(res.status).toBe(402);
    expect(res.body.error).toBe("seat_purchase_required");
    expect(res.body.message).toBe(
      `Inviting 1 teammate needs ${included + 1} seats and this organization has ${included} (Pro includes ${included}). ` +
        "Seats beyond those are added by support today — contact support to add a seat.",
    );
    expect(res.body.details).toMatchObject({ projected: included + 1, seatAllowance: included, additionalSeatsNeeded: 1 });
    expect(res.body.details.nextStep).toEqual({ label: "Contact support", href: "/support" });
  });

  it("a Free org learns which plan includes the seat, and that switching plans is enough", async () => {
    const res = await invite({ id: 7, subscriptionTier: "free", seatCount: 1 }, 1, 0);
    expect(res.status).toBe(402);
    expect(res.body.error).toBe("upgrade_required");
    expect(res.body.message).toBe(
      `Free includes 1 seat; this invite needs 2. Pro includes ${TIER_LIMITS.pro.includedSeats} seats, available as soon as you switch plans.`,
    );
    expect(res.body.details.seatsStartOn).toBe("pro");
    expect(res.body.details.nextStep).toEqual({ label: "See Pro", href: "/settings#billing?tier=pro" });
  });

  it("past a plan's ceiling, the refusal names the next plan and support for seats past its included ones", async () => {
    const max = TIER_LIMITS.pro.maxSeats!;
    // Scale includes 10, so up to 10 it is a plain upgrade; past that, support.
    const res = await invite({ id: 7, subscriptionTier: "pro", seatCount: max }, TIER_LIMITS.scale.includedSeats, 0);
    expect(res.status).toBe(402);
    expect(res.body.error).toBe("upgrade_required");
    expect(res.body.details.nextStep.href).toBe("/support");
    expect(res.body.message).toMatch(/Scale includes 10 seats; seats beyond those are added by support today/);
  });

  it("a refusal promises an upgrade only when that plan's INCLUDED seats cover the invite", async () => {
    // The semantic rule behind every plan link: upgrading must actually admit
    // the invite, or the owner goes round in a circle — upgrade, refused again.
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ id: 7, subscriptionTier: "free", seatCount: 1 }, 1],
      [{ id: 7, subscriptionTier: "free", seatCount: 1 }, 2],
      [{ id: 7, subscriptionTier: "starter", seatCount: 1 }, 1],
      [{ id: 7, subscriptionTier: "starter", seatCount: 1 }, 4],
      [{ id: 7, subscriptionTier: "pro", seatCount: 1 }, 2],
      [{ id: 7, subscriptionTier: "pro", seatCount: 5 }, 5],
      [{ id: 7, subscriptionTier: "pro", seatCount: 5 }, 12],
    ];
    let planLinks = 0;
    for (const [org, active] of cases) {
      const res = await invite(org, active, 0);
      expect(res.status, `${org.subscriptionTier}/${active}`).toBe(402);
      const m = /^\/settings#billing\?tier=(\w+)$/.exec(res.body.details.nextStep.href);
      if (m) {
        planLinks++;
        const plan = m[1] as keyof typeof TIER_LIMITS;
        expect(TIER_LIMITS[plan].includedSeats, `${org.subscriptionTier}/${active} → ${plan}`).toBeGreaterThanOrEqual(res.body.details.projected);
      } else {
        expect(res.body.details.nextStep.href).toBe("/support");
      }
    }
    expect(planLinks, "vacuity: no case produced a plan link").toBeGreaterThan(0);
  });

  it("every invite refusal carries a next step the client renders, to a real destination", async () => {
    for (const [org, active] of [
      [{ id: 7, subscriptionTier: "free", seatCount: 1 }, 1],
      [{ id: 7, subscriptionTier: "starter", seatCount: 1 }, 1],
      [{ id: 7, subscriptionTier: "pro", seatCount: 1 }, 2],
    ] as Array<[Record<string, unknown>, number]>) {
      const res = await invite(org, active, 0);
      expect(res.status, `${org.subscriptionTier}: expected a refusal`).toBe(402);
      const view = refusalFromBody(res.body);
      expect(view, `${org.subscriptionTier}: the client cannot render this refusal`).not.toBeNull();
      expect(view!.description).toBe(res.body.message);
      expect(view!.action.href).toMatch(KNOWN_DESTINATIONS);
    }
  });
});

describe("seat add-on purchase (not self-serve until it is fulfilled)", () => {
  async function app() {
    h.org = { id: 7, subscriptionTier: "pro", seatCount: 1 };
    const { registerOrganizationRoutes } = await import("../../server/routes-organization");
    const a = express();
    a.use(express.json());
    registerOrganizationRoutes(a);
    return a;
  }

  it("the purchase route refuses with a next step and never opens a Stripe checkout", async () => {
    stripeOpened.count = 0;
    const res = await request(await app()).post("/api/organization/seats/purchase").send({ quantity: 1, billingPeriod: "monthly" });
    expect(res.status).toBe(402);
    expect(res.body.error).toBe("seat_purchase_unavailable");
    expect(res.body.message).toBe(
      `Your plan includes ${TIER_LIMITS.pro.includedSeats} seats. Seats beyond those are added by support today — contact support to add teammates.`,
    );
    expect(res.body.details.nextStep.href).toBe("/support");
    expect(stripeOpened.count).toBe(0);
  });

  it("the pricing read says purchases are unavailable, so the settings card offers no Add seats button", async () => {
    stripeOpened.count = 0;
    const res = await request(await app()).get("/api/organization/seats/pricing");
    expect(res.status).toBe(200);
    expect(res.body.canPurchaseSeats).toBe(false);
    expect(stripeOpened.count).toBe(0);
  });
});

describe("the self-serve seat-count route never creates billable seats", () => {
  async function setSeats(org: Record<string, unknown>, seatCount: number) {
    h.org = org;
    const { registerTeamReadinessRoutes } = await import("../../server/routes-team-readiness");
    const app = express();
    app.use(express.json());
    registerTeamReadinessRoutes(app);
    return request(app).post("/api/team-readiness/seat-count").send({ seatCount });
  }

  it("raising past the included seats is refused with the support step, like the purchase route", async () => {
    h.seatSyncs = [];
    const res = await setSeats({ id: 7, subscriptionTier: "pro", seatCount: 1 }, TIER_LIMITS.pro.includedSeats + 1);
    expect(res.status).toBe(402);
    expect(res.body.error).toBe("seat_purchase_unavailable");
    expect(res.body.details.nextStep.href).toBe("/support");
    // Seats granted outside the stored seat count are not billable add-ons:
    // raising seat_count onto them would bill them, so it is refused too.
    const granted = await setSeats(
      { id: 7, subscriptionTier: "pro", seatCount: 1, additionalSeats: 3 },
      TIER_LIMITS.pro.includedSeats + 1,
    );
    expect(granted.status).toBe(402);
    expect(h.seatSyncs, "no billable seat reached the add-on sync").toEqual([]);
  });

  it("within what the org already has, the route is not a seat purchase", async () => {
    const res = await setSeats({ id: 7, subscriptionTier: "pro", seatCount: 1 }, TIER_LIMITS.pro.includedSeats);
    expect(res.body?.error).not.toBe("seat_purchase_unavailable");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // A support-set count can be kept or lowered.
    const kept = await setSeats({ id: 7, subscriptionTier: "pro", seatCount: 4 }, 4);
    expect(kept.body?.error).not.toBe("seat_purchase_unavailable");
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  });
});
