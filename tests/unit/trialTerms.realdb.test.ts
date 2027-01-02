/**
 * What a 14-day trial includes, and when a paid plan's included AI starts
 * (founder ruling 20, 2026-12-22), against a real database.
 *
 *   1. Pax runs on the model Pro gets, and on Free's again after the trial.
 *   2. $20 of AI for the whole trial, in real AI cost, every origin counted:
 *      allowed at 1999.99 cents, refused at exactly 2000. Credits the customer
 *      buys work after it; the $5 for other usage is separate and unchanged.
 *   3. Free's five-letter count does not apply in the trial, comes back after
 *      it, and the trial's letters do not use it up. Mail is still paid by the
 *      org's own account or purchased credits.
 *   4. A plan's included AI counts from the purchase. A change between paid
 *      plans does not restart it, and an org with no recorded purchase keeps
 *      the calendar month.
 *
 * No model is called and nothing is sent: the provider client is a stub, and a
 * queued letter waits out its hold.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response as ExpressResponse } from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("trialTerms.realdb.test.ts");
vi.setConfig({ testTimeout: 60_000 });

vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, res: ExpressResponse, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    Object.assign(req, { user: { id, email: `${id}@trial-terms.test` } });
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
// The provider's price list, not the network: which provider quotes is not
// what is under test. Everything after the quote is the real route.
vi.mock("../../server/services/mail/mailRouter", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    mailRouter: {
      quote: async (i: { pieces: unknown[] }) => [
        { provider: "lob", totalCents: 100 * i.pieces.length, perPieceCents: 100, deliveryDays: 5, supported: true },
      ],
    },
  };
});

const DAY = 24 * 60 * 60 * 1000;

describe.runIf(realDbAvailable)("trial terms (real DB)", () => {
  const tag = `tt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let usage: typeof import("../../server/services/usageLimits");
  let funding: typeof import("../../server/services/paxTurnFunding");
  let ceiling: typeof import("../../server/services/aiCostCeiling");
  let guard: typeof import("../../server/services/aiSpendGuard");
  let turnScope: typeof import("../../server/services/paxTurnContext");
  let credits: import("../../server/services/credits").CreditService;
  const ids: number[] = [];
  let n = 0;
  let modelCalls = 0;

  /** Exactly what getOrCreateOrg writes for a signup, `daysAgo` days ago. */
  const trialing = (daysAgo = 4) => ({
    subscriptionTier: "free", subscriptionStatus: "active", trialUsed: true,
    trialStartedAt: new Date(Date.now() - daysAgo * DAY), trialEndsAt: new Date(Date.now() + (14 - daysAgo) * DAY),
  });
  const makeOrg = async (values: Record<string, unknown>) => {
    const name = `${tag}-${++n}`;
    const [o] = await db.insert(schema.organizations).values({ name, slug: name, ownerId: name, ...values } as never).returning();
    ids.push(o.id);
    return o.id;
  };
  const setOrg = (id: number, values: Record<string, unknown>) =>
    db.update(schema.organizations).set(values as never).where(orm.eq(schema.organizations.id, id));
  const endTrial = (id: number) => setOrg(id, { trialEndsAt: new Date() });
  /** One recorded AI cost. */
  const spend = (id: number, cents: number, at = new Date(), origin: string | null = "customer") =>
    db.insert(schema.aiTelemetryEvents).values({
      organizationId: id, taskType: "pax_chat", provider: "t", model: "t", estimatedCostCents: String(cents), success: true, origin, createdAt: at,
    } as never);
  const clearSpend = (id: number) => db.delete(schema.aiTelemetryEvents).where(orm.eq(schema.aiTelemetryEvents.organizationId, id));
  /** What checkout.session.completed writes. */
  const purchase = async (id: number, tier: string, at: Date) => {
    await setOrg(id, { subscriptionTier: tier });
    await db.insert(schema.subscriptionHistory).values({ organizationId: id, eventType: "subscribed", tier, eventAt: at } as never);
  };
  const reserve = async (id: number) => funding.reservePaxTurn(id, await funding.paxTurnFunding(id), { description: "t", markTurn: true });
  /** One real metered call on a stub client: the gateway's allowance, ceiling and record, no network. */
  const callModel = (id: number, origin: "customer" | "background" = "customer") =>
    guard.meteredChatCompletion(
      { chat: { completions: { create: async () => (modelCalls++, { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) } } },
      { model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "hi" }] },
      { taskType: "pax_chat", orgId: id, origin },
    );
  const inTurn = <T,>(fn: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => turnScope.paxTurnScope()({}, {}, () => void fn().then(resolve, reject)));

  beforeAll(async () => {
    process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32);
    process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY = "sk-or-test"; // fetch is stubbed where a client is used
    process.env.AI_PLATFORM_DAILY_CEILING_CENTS = "100000000"; // the platform bucket is not under test
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    usage = await import("../../server/services/usageLimits");
    funding = await import("../../server/services/paxTurnFunding");
    ceiling = await import("../../server/services/aiCostCeiling");
    guard = await import("../../server/services/aiSpendGuard");
    turnScope = await import("../../server/services/paxTurnContext");
    credits = new (await import("../../server/services/credits")).CreditService();
  }, 180_000);

  beforeEach(() => {
    modelCalls = 0;
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (ids.length) {
      for (const t of [
        schema.aiTelemetryEvents, schema.aiCallLog, schema.aiConversations, schema.usageRecords, schema.usageEvents, schema.creditTransactions,
        schema.subscriptionHistory, schema.systemAlerts, schema.mailShipmentPieces, schema.mailShipments, schema.byokCredentials,
        schema.leads, schema.activityLog, schema.teamMembers, schema.financialLedger,
      ]) {
        await db.delete(t).where(orm.inArray(t.organizationId, ids)).catch(() => undefined);
      }
      for (const id of ids) await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, id)).catch(() => undefined);
    }
    await pool.end();
  });

  // ── 1. The model ─────────────────────────────────────────────────────────
  it("Pax uses the model Pro gets during the trial, and Free's after it", async () => {
    const { pickPaxModelForOrg } = await import("../../server/services/paxModelTier");
    const id = await makeOrg(trialing());
    const pro = await makeOrg({ subscriptionTier: "pro" });
    const free = await makeOrg({ subscriptionTier: "free" });
    const model = async (o: number) => (await pickPaxModelForOrg(o)).model;
    expect(await model(id)).toBe(await model(pro));
    expect(await model(id)).not.toBe(await model(free));
    await endTrial(id);
    expect(await model(id)).toBe(await model(free));
  });

  // ── 2. $20 of AI ─────────────────────────────────────────────────────────
  it("a trial turn is included and takes nothing up to 1999.99 cents, and is refused at exactly 2000", async () => {
    const id = await makeOrg(trialing(12));
    // Spread over earlier days: the $2 daily brake is a different rule. Every
    // origin counts, because AcreOS pays for all of it.
    await spend(id, 1900, new Date(Date.now() - 5 * DAY));
    await spend(id, 60, new Date(Date.now() - 4 * DAY), "background");
    await spend(id, 39.99, new Date(Date.now() - 3 * DAY), null);
    await spend(id, 5000, new Date(Date.now() - 13 * DAY)); // before the trial: not the trial's

    expect(await usage.checkAiTurnGate(id)).toMatchObject({ allowed: true, threshold: 2000, current: 1999.99, onTrial: true });
    const last = await reserve(id);
    expect(last).toMatchObject({ ok: true, charge: { lane: "included", fundedBy: null } });
    if (last.ok) await funding.settlePaxTurn(last.charge, { delivered: true });
    // The settled turn's hold ends just after its cost is recorded.
    await vi.waitFor(() => callModel(id), { timeout: 10_000, interval: 250 });
    expect(modelCalls).toBe(1);

    await vi.waitFor(async () => expect((await usage.checkAiTurnGate(id)).current).toBeGreaterThan(1999.99));
    await clearSpend(id);
    await spend(id, 2000, new Date(Date.now() - 5 * DAY));
    expect(await usage.checkAiTurnGate(id)).toMatchObject({ allowed: false, reason: "byok_required", current: 2000 });
    // Pax's own answer to "how much AI is left": the trial's share, not a month's.
    const { readPlanLimitsForPax } = await import("../../server/services/paxAccountReads");
    const told = await readPlanLimitsForPax(id);
    expect(told).toMatchObject({ includedAiInTrial: { percentUsed: 100, countedOver: "the whole trial" } });
    expect(told).not.toHaveProperty("aiTurnsThisMonth");
    expect(await reserve(id)).toMatchObject({ ok: false, refusal: { lane: "trial" } });
    // A feature's own call, and work nobody clicked, stop at the same number.
    await expect(callModel(id)).rejects.toThrow("You've used the AI included in your trial.");
    await expect(callModel(id, "background")).rejects.toMatchObject({ code: "AI_COST_CEILING_EXCEEDED", windowKey: "trial" });
    expect(modelCalls).toBe(1);
    // A founder raise of the org's runaway ceiling does not raise what a trial is given.
    await ceiling.setFounderOverride({ organizationId: id, dailyCeilingCents: 90_000, setBy: "t" });
    await expect(ceiling.assertWithinAiCostCeiling(id)).rejects.toMatchObject({ windowKey: "trial" });
    await db.delete(schema.aiCostCeilingOverrides).where(orm.eq(schema.aiCostCeilingOverrides.organizationId, id));
  });

  it("credits the customer bought are untouched until the $20 is spent, then pay, in the trial and on Free after it", async () => {
    const id = await makeOrg({ ...trialing(12), creditBalance: "10" });
    const turn = () => inTurn(async () => {
      const r = await reserve(id);
      await callModel(id);
      if (r.ok) await funding.settlePaxTurn(r.charge, { delivered: true });
      return r;
    });
    expect(await turn()).toMatchObject({ ok: true, charge: { lane: "included", fundedBy: null } });
    expect(await credits.getBalance(id)).toBe(10);

    await spend(id, 2000, new Date(Date.now() - 3 * DAY));
    expect(await turn()).toMatchObject({ ok: true, charge: { lane: "credits", fundedBy: "balance" } });
    expect(await credits.getBalance(id)).toBe(8);

    await endTrial(id);
    expect(await turn()).toMatchObject({ ok: true, charge: { fundedBy: "balance" } });
    expect(await credits.getBalance(id)).toBe(6);
    expect(modelCalls).toBe(3);
    // AI no credits pay for is still stopped: the trial's cost is inside the 30 days.
    await expect(callModel(id)).rejects.toMatchObject({ windowKey: "monthly" });
  });

  it("the $5 for everything that is not AI is separate: AI does not use it, and it is still $5", async () => {
    const id = await makeOrg(trialing());
    const r = await reserve(id);
    expect(r).toMatchObject({ ok: true, charge: { lane: "included" } });
    expect(await credits.trialAllowanceRemaining(id)).toBe(500);
    expect(await credits.deductOrFundFromTrial(id, 500, "pdf", { actionType: "pdf_generated" })).toBe("trial");
    expect(await credits.deductOrFundFromTrial(id, 1, "pdf", { actionType: "pdf_generated" })).toBeNull();
    expect((await usage.checkAiTurnGate(id)).current).toBe(0);
  });

  it("turns sent together near the end: one runs, the others wait, and they run once it is recorded", async () => {
    const id = await makeOrg(trialing(12));
    await spend(id, 1950, new Date(Date.now() - 3 * DAY));
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => reserve(id)));
    expect(all.filter((r) => r.ok)).toHaveLength(1);
    expect(all.filter((r) => !r.ok).map((r) => (r.ok ? null : r.refusal.lane))).toEqual(Array(4).fill("trial_busy"));
    // What that customer sees: wait a moment, nothing to buy.
    const { refusePaxCredits } = await import("../../server/utils/firstRunRefusals");
    const seen: { status?: number; body?: { message?: string } } = {};
    const res = { req: {}, headersSent: false, setHeader: () => res, status: (c: number) => ((seen.status = c), res), json: (b: never) => ((seen.body = b), res) };
    refusePaxCredits(res as never, { lane: "trial_busy", requiredCents: 0, balanceCents: 0, subscriptionTier: "free", byokAvailable: true });
    expect(seen).toMatchObject({ status: 429, body: { message: "Pax is still finishing your last message. Try again in a moment." } });
    // A feature's call from elsewhere waits too; the running turn's own calls do not.
    await expect(callModel(id)).rejects.toMatchObject({ code: "AI_CONCURRENCY_EXCEEDED" });
    await inTurn(async () => {
      turnScope.markPaxTurn(id, false);
      await callModel(id);
    });
    for (const r of all) if (r.ok) r.charge.releaseTrialHold?.();
    await vi.waitFor(async () => expect((await reserve(id)).ok).toBe(true), { timeout: 10_000, interval: 250 });
  });

  it("far from the end, turns run side by side; a paying org is never held", async () => {
    const id = await makeOrg(trialing());
    expect((await Promise.all([1, 2, 3, 4, 5].map(() => reserve(id)))).every((r) => r.ok)).toBe(true);
    const pro = await makeOrg({ subscriptionTier: "pro" });
    await spend(pro, 4990);
    expect((await Promise.all([1, 2, 3].map(() => reserve(pro)))).every((r) => r.ok)).toBe(true);
  });

  it("a Pax reply that is stopped, or breaks off, still counts what it cost", async () => {
    const { processChatStream } = await import("../../server/ai/executive");
    let end: "stop" | "break" = "stop";
    // The provider's wire, not its network: one piece of the reply, then nothing more.
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      // Anything that is not the reply itself (memory, a title) is refused.
      if (!String(init?.body ?? "").includes('"stream":true')) return new Response("{}", { status: 400 });
      let sent = false;
      const body = new ReadableStream({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Here is the first part" } }] })}\n\n`));
            return;
          }
          if (end === "break") return void c.error(new Error("connection lost"));
          return new Promise<void>((done) => {
            const abort = () => (c.error(new DOMException("aborted", "AbortError")), done());
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener("abort", abort, { once: true });
          });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const run = async (how: "stop" | "break") => {
      end = how;
      const id = await makeOrg(trialing());
      const [org] = await db.select().from(schema.organizations).where(orm.eq(schema.organizations.id, id));
      const stop = new AbortController();
      const seen: string[] = [];
      try {
        for await (const e of processChatStream("Hello", org, `${tag}-u`, { signal: stop.signal })) {
          if (e.type !== "content") continue;
          seen.push(e.content ?? "");
          if (end === "stop") stop.abort();
        }
      } catch {
        // a broken stream surfaces as an error to the route
      }
      expect(seen.join(""), end).toContain("Here is the first part");
      // The reply's own row, not the refused calls around it (success false).
      const reply = () =>
        db.select().from(schema.aiTelemetryEvents)
          .where(orm.and(orm.eq(schema.aiTelemetryEvents.organizationId, id), orm.eq(schema.aiTelemetryEvents.success, true)));
      await vi.waitFor(async () => expect((await reply()).length, how).toBeGreaterThan(0), { timeout: 5_000 });
      const rows = await reply();
      expect(rows, how).toHaveLength(1);
      expect(Number(rows[0].estimatedCostCents), how).toBeGreaterThan(0);
    };
    try {
      await run("stop");
      await run("break");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // ── 4. The purchase starts the count ─────────────────────────────────────
  /** The month as usageLimits counts it, and two moments inside it that hold on any day. */
  const monthStart = () => new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const between = (share: number) => new Date(monthStart().getTime() + (Date.now() - monthStart().getTime()) * share);

  it("buying inside the trial starts the plan's included AI at zero, at once", async () => {
    const { pickPaxModelForOrg } = await import("../../server/services/paxModelTier");
    const id = await makeOrg(trialing());
    await spend(id, 1500, between(0.4));
    await db.insert(schema.usageEvents).values({ organizationId: id, eventType: "ai_request", quantity: 90, createdAt: between(0.4) } as never);
    await db.insert(schema.aiCallLog).values({ organizationId: id, model: "t", complexityClass: "simple", feature: "pax_chat", createdAt: between(0.4) } as never);
    await purchase(id, "pro", between(0.6));

    expect(await usage.checkAiTurnGate(id)).toMatchObject({ current: 0, threshold: 5000 });
    expect((await usage.checkAiTurnGate(id)).onTrial).toBeUndefined();
    expect((await usage.checkUsageLimit(id, "ai_requests")).current).toBe(0);
    expect((await usage.getAllUsageLimits(id)).aiTurns).toMatchObject({ current: 0, threshold: 5000, trial: false });
    expect((await pickPaxModelForOrg(id)).msgCountThisMonth).toBe(0);
    // The trial window is still open; the plan's included AI is used anyway.
    expect(await funding.paxTurnFunding(id)).toBe("included");

    await spend(id, 700, between(0.8));
    expect((await usage.checkAiTurnGate(id)).current).toBe(700);
  });

  it("a change between paid plans does not restart the count", async () => {
    const id = await makeOrg({ subscriptionTier: "starter" });
    await purchase(id, "starter", between(0.2));
    await spend(id, 2400, between(0.4));
    // What customer.subscription.updated writes on an upgrade.
    await setOrg(id, { subscriptionTier: "pro" });
    await db.insert(schema.subscriptionHistory).values({ organizationId: id, eventType: "tier_changed", tier: "pro", eventAt: between(0.6) } as never);
    await db.insert(schema.subscriptionHistory).values({ organizationId: id, eventType: "reactivated", tier: "pro", eventAt: between(0.7) } as never);
    expect(await usage.checkAiTurnGate(id)).toMatchObject({ current: 2400, threshold: 5000 });
  });

  it("no recorded purchase, or one before this month, counts the calendar month", async () => {
    const never = await makeOrg({ subscriptionTier: "pro" });
    const older = await makeOrg({ subscriptionTier: "pro" });
    await purchase(older, "pro", new Date(monthStart().getTime() - 20 * DAY));
    for (const id of [never, older]) {
      await spend(id, 800, between(0.1));
      await spend(id, 9999, new Date(monthStart().getTime() - 2 * DAY));
      expect((await usage.checkAiTurnGate(id)).current).toBe(800);
    }
  });

  // ── 3. The five letters ──────────────────────────────────────────────────
  it("letters: no five-letter count in the trial; five again after it, none used up by the trial", async () => {
    const express = (await import("express")).default;
    const app = express();
    app.use(express.json());
    (await import("../../server/routes-outreach-mail")).registerOutreachMailRoutes(app);
    const id = await makeOrg(trialing());
    const owner = `${tag}-${n}`;
    const as = { "x-test-user": owner };
    await db.insert(schema.teamMembers).values({ organizationId: id, userId: owner, role: "owner", isActive: true } as never);
    // Its own Lob account pays, so no credits are involved. The row directly:
    // setByokCredential also writes an audit row, which cannot be cleaned up.
    const { encrypt } = await import("../../server/services/fieldEncryption");
    await db.insert(schema.byokCredentials).values({
      organizationId: id, channel: "lob", credentialKeyFingerprint: "_key",
      credentialKeyEncrypted: Buffer.from(encrypt("test_trial_terms_key"), "utf8"),
    });
    const seller = (state: string, i: number) => ({
      organizationId: id, firstName: "S", lastName: `${tag}${i}`, address: `${i} ${tag} Rd`, city: "Llano", state, zip: "78643",
    });
    await db.insert(schema.leads).values([1, 2, 3, 4, 5, 6, 7].map((i) => seller("TX", i)) as never);
    await db.insert(schema.leads).values([1, 2, 3, 4, 5].map((i) => seller("NM", 10 + i)) as never);

    const queue = async (state: string, key: string) => {
      // 2026-12-31: a mailing needs a message.
      const body = { audienceFilter: { states: [state] }, pieceType: "letter_10", speed: "standard", copy: "Hi {firstName}" };
      const q = await request(app).post("/api/outreach/mail/quote").set(as).send(body);
      return request(app).post("/api/outreach/mail/queue").set(as).set("Idempotency-Key", `${tag}-${key}`)
        .send({ ...body, expectedAudienceDigest: q.body.audienceDigest });
    };
    const seven = await queue("TX", "trial");
    expect(seven.status, JSON.stringify(seven.body)).toBe(201);

    await endTrial(id);
    const again = await queue("TX", "after-7");
    expect(again.status).toBe(429);
    expect(again.body.details).toMatchObject({ reason: "free_send_cap", remainingPieces: 5 });
    const five = await queue("NM", "after-5");
    expect(five.status, JSON.stringify(five.body)).toBe(201);
    const sixth = await queue("NM", "after-6");
    expect(sixth.status).toBe(429);
    expect(sixth.body.details.reason).toBe("free_send_spent");
  });
});
