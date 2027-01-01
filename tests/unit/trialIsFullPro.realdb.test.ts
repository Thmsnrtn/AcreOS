/**
 * The 14-day trial is full Pro (founder ruling 16, 2026-12-21), against a real
 * database and through the real routes.
 *
 * Before this, a new org was stored on Free with a trial window nothing read:
 * property 4, note 3, Pax message 6 and the first campaign were refused, the
 * trial banner never showed, and no trial notice was ever sent.
 *
 * Pinned here: Pro's limits and features while the window is open; Free's the
 * moment it closes, with every record still there; the credit pool, the AI cost
 * ceilings and revenue figures unmoved by the trial (its own AI terms, founder
 * ruling 20, are in trialTerms.realdb.test.ts); and a paying Stripe-trialing subscriber never reset.
 *
 * Nothing is sent: the mail transport is replaced, and what reaches it is read.
 */
import { TIER_LIMITS } from "../../shared/billing/tier-limits";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("trialIsFullPro.realdb.test.ts");

interface SentMail { to: string; subject: string; html: string; purpose?: string }
const h = vi.hoisted(() => ({ mails: [] as SentMail[], mailOk: true }));

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: `${id}@trial-pro.test` };
      next();
    },
  };
});
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/services/teamInviteEmail", () => ({
  sendTeamInviteEmails: async (req: { invites: Array<{ invitationId: number }> }) =>
    req.invites.map((i) => ({ invitationId: i.invitationId, status: "simulated" })),
}));
vi.mock("../../server/services/inviteRateLimit", () => ({
  checkInviteCreateLimit: async () => ({ allowed: true, limit: 100, retryAfterSeconds: 0 }),
  checkInviteAcceptLimit: async () => ({ allowed: true }),
}));
vi.mock("../../server/services/emailService", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/emailService")>();
  return {
    ...real,
    emailService: {
      sendEmail: async (o: SentMail) => {
        h.mails.push(o);
        return h.mailOk ? { success: true, messageId: "test" } : { success: false, error: "transport refused" };
      },
      sendTransactionalEmail: async () => ({ success: false, error: "not in this test" }),
    },
  };
});

const DAY = 24 * 60 * 60 * 1000;

describe.runIf(realDbAvailable)("a 14-day trial is full Pro (real DB)", () => {
  const tag = `tp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const owner = `${tag}-owner`;
  const as = { "x-test-user": owner };

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let usageLimits: typeof import("../../server/services/usageLimits");
  let trialService: typeof import("../../server/services/trialService");
  let orgId = 0;
  const extraOrgs: number[] = [];

  const setOrg = (id: number, values: Record<string, unknown>) =>
    db.update(schema.organizations).set(values as never).where(orm.eq(schema.organizations.id, id));
  const openWindow = () => setOrg(orgId, { subscriptionTier: "free", subscriptionStatus: "active", trialEndsAt: new Date(Date.now() + 9.5 * DAY) });
  const closeWindow = () => setOrg(orgId, { trialEndsAt: new Date(Date.now() - 60_000) });
  const makeOrg = async (name: string, values: Record<string, unknown>) => {
    const [o] = await db
      .insert(schema.organizations)
      .values({ name: `${tag}-${name}`, slug: `${tag}-${name}`, ownerId: `${tag}-${name}`, subscriptionTier: "free", subscriptionStatus: "active", ...values } as never)
      .returning();
    extraOrgs.push(o.id);
    return o.id;
  };
  const orgRow = async (id: number) => (await db.select().from(schema.organizations).where(orm.eq(schema.organizations.id, id)))[0];

  beforeAll(async () => {
    process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32); // a test key, for the own-key case
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    usageLimits = await import("../../server/services/usageLimits");
    trialService = await import("../../server/services/trialService");
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue({} as never);

    app = express();
    app.use(express.json());
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    (await import("../../server/routes-properties")).registerPropertyRoutes(app);
    (await import("../../server/routes-billing")).registerBillingRoutes(app);
    (await import("../../server/routes-team-messaging")).registerTeamMessagingRoutes(app);
    (await import("../../server/routes-team-readiness")).registerTeamReadinessRoutes(app);
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app.use("/api/byok", isAuthenticated, getOrCreateOrg, (await import("../../server/routes-byok")).default);

    const now = Date.now();
    const [org] = await db
      .insert(schema.organizations)
      .values({
        name: `${tag}-org`, slug: `${tag}-org`, ownerId: owner,
        // Exactly what getOrCreateOrg writes for a new signup.
        subscriptionTier: "free", subscriptionStatus: "active",
        trialStartedAt: new Date(now - 4 * DAY), trialEndsAt: new Date(now + 10 * DAY), trialUsed: true,
      } as never)
      .returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: owner, role: "owner", isActive: true } as never);
    await db.insert(schema.users).values({ id: owner, email: `${owner}@trial-pro.test`, firstName: "Dana" } as never);
    // Three properties: Free's whole allowance.
    await db.insert(schema.properties).values(
      [1, 2, 3].map((n) => ({ organizationId: orgId, county: "Mesa", state: "CO", apn: `${tag}-${n}`, sizeAcres: "5", status: "prospect" })) as never,
    );
  }, 180_000);

  beforeEach(async () => {
    h.mails.length = 0;
    h.mailOk = true;
    if (orgId) await openWindow();
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const ids = [orgId, ...extraOrgs].filter(Boolean);
    if (ids.length) {
      const own = async (table: any) => {
        if (table?.organizationId) await db.delete(table).where(orm.inArray(table.organizationId, ids)).catch(() => undefined);
      };
      for (const t of [
        schema.teamConversations, schema.byokCredentials, schema.organizationInvitations, schema.subscriptionHistory,
        schema.outboundEmailLog, schema.properties, schema.activityLog, schema.teamMembers,
      ]) await own(t);
      await db.delete(schema.users).where(orm.like(schema.users.id, `${tag}-%`)).catch(() => undefined);
      // One at a time: the main org has audit_log rows, which are append-only
      // and hold it in place; the others must still go.
      for (const id of ids) {
        await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, id)).catch(() => undefined);
      }
    }
    await pool.end();
  });

  it("record limits, seats and features are Pro's while the window is open", async () => {
    const { TIER_LIMITS } = usageLimits;
    for (const r of ["leads", "properties", "notes", "campaigns", "ai_requests"] as const) {
      const u = await usageLimits.checkUsageLimit(orgId, r);
      expect(u, r).toMatchObject({ allowed: true, limit: TIER_LIMITS.pro[r], tier: "pro", onTrial: true });
    }
    expect(await usageLimits.getSeatInfo(orgId)).toMatchObject({ includedSeats: TIER_LIMITS.pro.includedSeats, hasTeamMessaging: true });
    // The plan the org is on is still Free: nothing hides the upgrade.
    expect(await usageLimits.getAllUsageLimits(orgId)).toMatchObject({ tier: "pro", plan: "free", onTrial: true });
    const view = await request(app).get("/api/organization").set(as);
    expect(view.body).toMatchObject({ subscriptionTier: "free", effectiveTier: "pro" });
  });

  it("POST /api/properties takes the fourth property in the trial, and refuses the next one after it without removing any", async () => {
    const body = (n: number) => ({ county: "Mesa", state: "CO", apn: `${tag}-${n}`, sizeAcres: "5", status: "prospect" });
    const fourth = await request(app).post("/api/properties").set(as).send(body(4));
    expect(fourth.status, JSON.stringify(fourth.body)).toBeLessThan(300);

    await closeWindow();
    const fifth = await request(app).post("/api/properties").set(as).send(body(5));
    expect(fifth.status).toBe(429);
    expect(fifth.body.error).toBe("PLAN_LIMIT_REACHED");
    expect(fifth.body.message).toBe(
      "You have 4 properties and Free allows 3. They all stay; adding more needs a bigger plan. Starter allows 50 properties.",
    );
    const list = await request(app).get("/api/properties").set(as);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(`${tag}-4`);
  });

  // Rewritten 2026-12-22 (founder ruling 20): this also pinned Free's Pax model,
  // no AI allowance and the credit lane during a trial. Those are the ruling's
  // new terms now, proved in trialTerms.realdb.test.ts.
  it("the credit pool, the AI cost ceilings and revenue stay on the stored plan during the trial", async () => {
    const { poolSnapshot } = await import("../../server/services/creditPool");
    const { getEffectiveCeilings } = await import("../../server/services/aiCostCeiling");
    const { computeUnitEconomicsForOrg } = await import("../../server/services/unitEconomics");
    const { TIER_LIMITS } = usageLimits;

    const read = async () => ({
      pool: (await poolSnapshot(orgId)).poolMonthly,
      ceilings: await getEffectiveCeilings(orgId),
      mrr: (await computeUnitEconomicsForOrg(orgId))?.mrrUsd,
    });
    const during = await read();
    expect(during.pool).toBe(TIER_LIMITS.free.creditPool);
    expect(during.ceilings).toMatchObject({ dailyCents: 200, monthlyCents: 2000 });
    expect(during.mrr).toBe(0);
    // Its own AI key is a feature it may use: that spend is not RangeMeridian's.
    expect((await usageLimits.checkAiTurnGate(orgId)).byokAvailable).toBe(true);
    await closeWindow();
    expect(await read()).toEqual(during);
  });

  it("GET /api/trial/status shows the in-app trial and its real days; a paying org and an ended trial show none", async () => {
    const status = async () => (await request(app).get("/api/trial/status").set(as)).body;
    expect(await status()).toMatchObject({ isTrialing: true, daysRemaining: 10, eligible: false });
    await setOrg(orgId, { subscriptionTier: "starter" });
    expect(await status()).toMatchObject({ isTrialing: false, daysRemaining: 0 });
    await openWindow();
    await closeWindow();
    expect(await status()).toMatchObject({ isTrialing: false, daysRemaining: 0, eligible: false });
  });

  it("one teammate can be invited in the trial; after it the seat stays filled and the next invite is refused", async () => {
    const pre = await request(app).get("/api/team-readiness/invite-preflight").set(as);
    expect(pre.body).toMatchObject({ needsUpgrade: false, needsSeatPurchase: false, seatCount: 2 });
    const invite = await request(app).post("/api/organization/invitations").set(as).send({ email: `mate.${tag}@example.com`, role: "member" });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    await db.delete(schema.organizationInvitations).where(orm.eq(schema.organizationInvitations.organizationId, orgId));
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: `${tag}-mate`, role: "member", isActive: true } as never);

    await closeWindow();
    const next = await request(app).post("/api/organization/invitations").set(as).send({ email: `third.${tag}@example.com`, role: "member" });
    expect(next.status).toBe(402);
    expect(next.body.error).toBe("upgrade_required");
    const mates = await db.select().from(schema.teamMembers).where(orm.eq(schema.teamMembers.organizationId, orgId));
    expect(mates.filter((m) => m.isActive)).toHaveLength(2);
  });

  it("team conversations stay readable after the trial; writing is refused", async () => {
    const before = await request(app).get("/api/team-messaging/conversations").set(as);
    expect(before.status).toBe(200);
    await closeWindow();
    expect((await request(app).get("/api/team-messaging/conversations").set(as)).status).toBe(403); // none to read
    await db.insert(schema.teamConversations).values({ organizationId: orgId, name: "General", isDirect: false, participantIds: [owner], createdBy: owner } as never);
    const after = await request(app).get("/api/team-messaging/conversations").set(as);
    expect(after.status).toBe(200);
    expect(after.body).toHaveLength(1);
    const write = await request(app).post("/api/team-messaging/conversations").set(as).send({ participantIds: [`${tag}-mate`], isDirect: true });
    expect(write.status).toBe(403);
  });

  it("an own provider key can be connected in the trial, and still seen and removed after it", async () => {
    // Lob, not Mapbox (2026-12-28): the app reads no customer's Mapbox key, so
    // connecting one is refused in every plan (ownKeysReallyConnect).
    const connect = () => request(app).post("/api/byok").set(as).send({ channel: "lob", plaintext: "test_trial-key", requireValidation: false });
    const first = await connect();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await closeWindow();
    const list = await request(app).get("/api/byok").set(as);
    expect(list.status).toBe(200);
    expect(list.body.channels.find((c: { channel: string }) => c.channel === "lob").status).toBe("byok");
    expect((await connect()).status).toBe(403);
    expect((await request(app).delete("/api/byok/lob").set(as)).status).toBe(200);
  });

  it("startTrial opens the window and leaves the stored plan alone; a second trial is refused", async () => {
    const id = await makeOrg("old", { trialStartedAt: null, trialEndsAt: null, trialUsed: false });
    expect(await trialService.startTrial(id)).toMatchObject({ isTrialing: true, daysRemaining: 14 });
    expect(await orgRow(id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "active", trialUsed: true });
    expect((await usageLimits.checkUsageLimit(id, "leads")).tier).toBe("pro");
    await expect(trialService.startTrial(id)).rejects.toThrow();
  });

  it("expireTrials never resets a Stripe-trialing subscriber whose signup trial has passed", async () => {
    const past = new Date(Date.now() - DAY);
    const stripe = await makeOrg("stripe", { subscriptionTier: "pro", subscriptionStatus: "trialing", stripeSubscriptionId: `sub_${tag}`, trialEndsAt: past, trialUsed: true });
    const legacy = await makeOrg("legacy", { subscriptionTier: "starter", subscriptionStatus: "trialing", stripeSubscriptionId: null, trialEndsAt: past, trialUsed: true });
    await trialService.expireTrials();
    expect(await orgRow(stripe)).toMatchObject({ subscriptionTier: "pro", subscriptionStatus: "trialing" });
    expect(await orgRow(legacy)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "active" });
  });

  it("the trial notices go to the owner once, through the email registry; a subscriber gets none", async () => {
    const { runTrialExpiryCycle } = await import("../../server/services/trialEngine");
    const mk = async (name: string, values: Record<string, unknown>) => {
      const id = await makeOrg(name, { trialUsed: true, ...values });
      await db.insert(schema.users).values({ id: `${tag}-${name}`, email: `${name}.${tag}@trial-pro.test`, firstName: "Dana" } as never);
      return id;
    };
    await mk("ending", { trialEndsAt: new Date(Date.now() + 5 * 3600_000) });
    // Twenty hours ago: outside the old six-hour look-back of a daily job.
    const ended = await mk("ended", { trialEndsAt: new Date(Date.now() - 20 * 3600_000) });
    await mk("payer", { trialEndsAt: new Date(Date.now() - 2 * 3600_000), subscriptionTier: "pro", stripeSubscriptionId: `sub2_${tag}` });
    await mk("stripetrial", { trialEndsAt: new Date(Date.now() - 2 * 3600_000), subscriptionTier: "pro", subscriptionStatus: "trialing", stripeSubscriptionId: `sub3_${tag}` });

    await runTrialExpiryCycle();
    const mine = () => h.mails.filter((m) => String(m.to).includes(tag)).map((m) => [m.to, m.subject, m.purpose]);
    expect(mine().sort()).toEqual([
      [`ended.${tag}@trial-pro.test`, "Your RangeMeridian trial has ended", "system"],
      [`ending.${tag}@trial-pro.test`, "Your RangeMeridian trial ends within a day", "system"],
    ]);
    const endedMail = h.mails.find((m) => String(m.to).startsWith("ended."))!;
    expect(endedMail.html).toContain("Free allows 50 leads, 3 properties and 2 notes");
    expect(endedMail.html).toContain("Nothing was removed");
    for (const m of [endedMail, h.mails.find((x) => String(x.to).startsWith("ending."))!]) {
      expect(m.html, m.subject).toContain(`Pax answers ${TIER_LIMITS.free.ai_requests} messages a month on Free, and starting a new campaign needs a plan. Campaigns you already made stay.`);
    }

    await runTrialExpiryCycle();
    expect(mine()).toHaveLength(2);
    const touches = await db.select().from(schema.subscriptionHistory).where(orm.eq(schema.subscriptionHistory.organizationId, ended));
    expect(touches.map((t) => [t.eventType, (t.metadata as { sent: boolean }).sent])).toEqual([["trial_ended_followup_sent", true]]);
  });

  // 2027-01-01: this used to expect a `reminder_sent` row with `sent: false`.
  // That row also stopped the retry, so the notice was lost. Now nothing is
  // recorded until it has really gone.
  it("a notice the transport refuses is not recorded, and the next run sends it", async () => {
    const { runTrialExpiryCycle } = await import("../../server/services/trialEngine");
    const id = await makeOrg("refused", { trialUsed: true, trialEndsAt: new Date(Date.now() + 3 * 3600_000) });
    await db.insert(schema.users).values({ id: `${tag}-refused`, email: `refused.${tag}@trial-pro.test` } as never);
    h.mailOk = false;
    await runTrialExpiryCycle();
    const touches = () => db.select().from(schema.subscriptionHistory).where(orm.eq(schema.subscriptionHistory.organizationId, id));
    const mine = () => h.mails.filter((m) => m.to === `refused.${tag}@trial-pro.test`).length;
    expect(await touches()).toEqual([]);
    expect(mine()).toBe(1);

    // A row an older version left for a failed send does not stop the retry either.
    await db.insert(schema.subscriptionHistory).values({ organizationId: id, eventType: "trial_ending_reminder_sent", metadata: { sent: false } } as never);
    h.mailOk = true;
    await runTrialExpiryCycle();
    expect(mine()).toBe(2);
    await runTrialExpiryCycle();
    expect(mine()).toBe(2);
    expect((await touches()).map((t) => (t.metadata as { sent: boolean }).sent).sort()).toEqual([false, true]);
  });

  it("a follow-up that could not be sent the day the trial ended still goes two days later", async () => {
    const { runTrialExpiryCycle } = await import("../../server/services/trialEngine");
    h.mailOk = true;
    await makeOrg("late", { trialUsed: true, trialEndsAt: new Date(Date.now() - 2 * DAY) });
    await makeOrg("toolate", { trialUsed: true, trialEndsAt: new Date(Date.now() - 4 * DAY) });
    for (const n of ["late", "toolate"]) await db.insert(schema.users).values({ id: `${tag}-${n}`, email: `${n}.${tag}@trial-pro.test` } as never);
    await runTrialExpiryCycle();
    expect(h.mails.filter((m) => /^(late|toolate)\./.test(m.to) && m.to.includes(tag)).map((m) => [m.to, m.subject])).toEqual([
      [`late.${tag}@trial-pro.test`, "Your RangeMeridian trial has ended"],
    ]);
  });

  it("an owner who opted out is not tried again every hour, and is not recorded as told", async () => {
    const { runTrialExpiryCycle } = await import("../../server/services/trialEngine");
    h.mailOk = true;
    const id = await makeOrg("optout", { trialUsed: true, trialEndsAt: new Date(Date.now() + 3 * 3600_000) });
    const email = `optout.${tag}@trial-pro.test`;
    await db.insert(schema.users).values({ id: `${tag}-optout`, email } as never);
    await db.insert(schema.emailSuppressions).values({ email, reason: "owner opted out", source: "manual" } as never);
    await runTrialExpiryCycle();
    await runTrialExpiryCycle();
    expect(h.mails.filter((m) => m.to === email)).toEqual([]);
    const touches = await db.select().from(schema.subscriptionHistory).where(orm.eq(schema.subscriptionHistory.organizationId, id));
    expect(touches.map((t) => t.eventType)).toEqual(["trial_notice_opted_out"]);
    await db.delete(schema.emailSuppressions).where(orm.eq(schema.emailSuppressions.email, email));
  });
});
