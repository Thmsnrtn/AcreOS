/**
 * The running-costs warning (founder decision 2026-12-28), over a real
 * database: what counts as a cost, when the founder is told, and how often.
 *
 * The totals are platform-wide and ledger rows can never be deleted, so every
 * case works around a far-off day no earlier run has posted near. The income side
 * is supplied: the real one reads every organization in the shared database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("runningCostsWarning.realdb.test.ts");

const DAY = 24 * 60 * 60 * 1000;
const clockAt = vi.hoisted(() => ({ ms: 0 }));
vi.mock("../../server/utils/clock", () => ({
  clock: { now: () => new Date(clockAt.ms), nowMs: () => clockAt.ms },
}));
const income = vi.hoisted(() => ({ cents: 0, payingOrgs: 0 }));
vi.mock("../../server/services/finance/runwayModel", () => ({ liveMrrDetail: async () => ({ ...income }) }));
const mail = vi.hoisted(() => ({ ok: true, sent: [] as Array<{ to: string; subject: string; text: string; html: string }> }));
vi.mock("../../server/services/emailService", () => ({
  emailService: {
    sendEmail: async (m: { to: string; subject: string; text: string; html: string }) => {
      if (!mail.ok) return { success: false, error: "the mail service refused" };
      mail.sent.push(m);
      return { success: true };
    },
  },
}));
vi.mock("../../server/services/founder", async (real) => ({
  ...(await real<typeof import("../../server/services/founder")>()),
  getFounderEmails: () => ["founder@example.test"],
}));

const TYPE = "running_costs_over_income";
/** Well past any date another test uses. */
const FAR_OFF = Date.UTC(2200, 0, 1, 15, 20);
let NOW = 0;

describe.runIf(realDbAvailable)("the running-costs warning", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let cap: typeof import("@shared/schema/solene-capital");
  let eq: typeof import("drizzle-orm").eq;
  let gte: typeof import("drizzle-orm").gte;
  let between: typeof import("drizzle-orm").between;
  let check: typeof import("../../server/services/finance/costWarning").checkRunningCosts;
  let costsBetween: typeof import("../../server/services/finance/platformCosts").platformCostsBetween;
  let orgId = 0;

  const wipe = async () => {
    await db.delete(s.systemAlerts).where(eq(s.systemAlerts.type, TYPE));
    await db.delete(s.domainAuditFindings).where(eq(s.domainAuditFindings.detector, TYPE));
    await db.delete(cap.soleneCapitalEvents).where(gte(cap.soleneCapitalEvents.occurredAt, new Date(FAR_OFF - 99 * DAY)));
    await db.delete(s.aiTelemetryEvents).where(gte(s.aiTelemetryEvents.createdAt, new Date(FAR_OFF - 99 * DAY)));
  };
  const ai = (cents: number, at = NOW - DAY, organizationId: number | null = null) =>
    db.insert(s.aiTelemetryEvents).values({
      organizationId, taskType: "pax_chat", provider: "openrouter", model: "m", estimatedCostCents: String(cents), createdAt: new Date(at),
    });
  let n = 0;
  const ledger = (category: string, cents: number, feature: string, postedBy = "system") =>
    db.insert(s.financialLedger).values({
      organizationId: orgId, bucket: "opex_available", category, amountCents: cents, feature,
      postedAt: new Date(NOW - DAY), postedBy, externalEventId: `costwarn:${orgId}:${n++}`,
    });
  /** A far-off day with no ledger rows from 60 days before it to 60 days after. */
  const quietDay = async () => {
    for (;;) {
      const day = FAR_OFF + Math.floor(Math.random() * 200_000) * DAY;
      const near = await db.select({ id: s.financialLedger.id }).from(s.financialLedger)
        .where(between(s.financialLedger.postedAt, new Date(day - 60 * DAY), new Date(day + 60 * DAY))).limit(1);
      if (near.length === 0) return day;
    }
  };
  const alerts = () => db.select().from(s.systemAlerts).where(eq(s.systemAlerts.type, TYPE));
  const findings = () => db.select().from(s.domainAuditFindings).where(eq(s.domainAuditFindings.detector, TYPE));
  /** The alert row is stamped by the database's own clock; put it on the test's. */
  const stampAlert = (at: number) => db.update(s.systemAlerts).set({ createdAt: new Date(at) }).where(eq(s.systemAlerts.type, TYPE));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    cap = await import("@shared/schema/solene-capital");
    ({ eq, gte, between } = await import("drizzle-orm"));
    ({ checkRunningCosts: check } = await import("../../server/services/finance/costWarning"));
    ({ platformCostsBetween: costsBetween } = await import("../../server/services/finance/platformCosts"));
    const tag = `cost-warning-${process.pid}-${Date.now()}`;
    [{ id: orgId }] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: tag }).returning({ id: s.organizations.id });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!orgId) return;
    await wipe();
    await deleteOrgRows(db, [orgId]);
    await db.delete(s.organizations).where(eq(s.organizations.id, orgId));
  });

  beforeEach(async () => {
    await wipe();
    NOW = await quietDay();
    const { __resetAlertSpineForTests } = await import("../../server/services/alertSpine");
    __resetAlertSpineForTests();
    await db.delete(s.operationalState).where(eq(s.operationalState.key, `alert_spine.system_alert.${TYPE}:platform`));
    clockAt.ms = NOW;
    mail.ok = true;
    mail.sent.length = 0;
    income.cents = 4900;
    income.payingOrgs = 1;
    vi.stubEnv("FLY_INFRA_MONTHLY_USD", "10");
    vi.stubEnv("OTHER_INFRA_MONTHLY_USD", "");
  });

  const month = () => costsBetween(new Date(NOW - 30 * DAY), new Date(NOW));

  it("counts every real cost once, and none a customer paid for", async () => {
    await ai(1000);
    await ai(500, NOW - DAY, orgId);
    await ai(9999, NOW - 31 * DAY); // before the window
    // Founder chat is already in the AI table; an agent run is only here.
    await db.insert(cap.soleneCapitalEvents).values([
      { eventType: "anthropic_api", costUsd: "7.0000", contextSummary: "chat", occurredAt: new Date(NOW - DAY) },
      { eventType: "agent_dispatch", costUsd: "2.0000", contextSummary: "run", occurredAt: new Date(NOW - DAY) },
    ]);
    await ledger("ai_tokens", -500, "pax_chat"); // the same AI bill, posted to the ledger too
    await ledger("opex_spent", -900, "ai_tokens", "system:credit-pool:ai_turn_avg"); // the plan's estimate of it
    await ledger("opex_spent", -300, "data_lookup", "system:credit-pool:comps_lookup");
    await ledger("opex_spent", 100, "refund", "system:credit-pool:refund");
    await ledger("opex_spent", -5000, "postcard", "system:house-mail:x:purchased-overflow");
    await ledger("voice", -150, "elevenlabs_tts");
    await ledger("stripe_fee", -172, "subscription");
    expect(await month()).toEqual({
      aiUsd: 17, vendorUsd: 3.5, cardFeesUsd: 1.72, fixedUsd: 10, fixedIsAssumed: false, totalUsd: 32.22,
    });
  });

  it("says when the hosting bill is assumed, and ignores an amount that is not one", async () => {
    vi.stubEnv("FLY_INFRA_MONTHLY_USD", "");
    expect(await month()).toMatchObject({ fixedUsd: 24, fixedIsAssumed: true });
    vi.stubEnv("FLY_INFRA_MONTHLY_USD", "-5");
    expect(await month()).toMatchObject({ fixedUsd: 24, fixedIsAssumed: true });
    vi.stubEnv("FLY_INFRA_MONTHLY_USD", "0");
    vi.stubEnv("OTHER_INFRA_MONTHLY_USD", "26");
    expect(await month()).toMatchObject({ fixedUsd: 26, fixedIsAssumed: false });
  });

  it("a shorter window is still a 30-day figure", async () => {
    await ai(700);
    expect((await costsBetween(new Date(NOW - 7 * DAY), new Date(NOW))).aiUsd).toBeCloseTo(30, 6);
  });

  it("says nothing while nobody pays, or while income covers the costs", async () => {
    await ai(50_000);
    income.cents = 0;
    income.payingOrgs = 0;
    expect(await check()).toBe("nobody_pays_yet");
    income.cents = 51_000; // exactly the $500 of AI and $10 of hosting
    income.payingOrgs = 9;
    expect(await check()).toBe("covered");
    expect(mail.sent).toEqual([]);
    expect(await alerts()).toEqual([]);
  });

  it("tells the founder once, with the figures, and again a month later if it is still true", async () => {
    await ai(6000);
    expect(await check()).toBe("told");
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe("founder@example.test");
    expect(mail.sent[0].subject).toContain("Running costs are ahead of subscription income: $70.00 against $49.00 a month");
    for (const part of ["AI: $60.00", "Hosting and other monthly bills: $10.00", "1 paying customer", "/founder/admin/costs"]) {
      expect(mail.sent[0].text).toContain(part);
      expect(mail.sent[0].html).toContain(part);
    }
    expect(mail.sent[0].text).not.toContain("assumption");
    const [row] = await alerts();
    expect(row).toMatchObject({ severity: "warning", organizationId: null, status: "new" });
    expect(row.metadata).toMatchObject({ incomeUsd: 49, payingOrgs: 1, costs: { totalUsd: 70 } });

    await stampAlert(NOW);
    clockAt.ms = NOW + 29 * DAY;
    await ai(6000, clockAt.ms - DAY);
    expect(await check()).toBe("already_told");
    clockAt.ms = NOW + 30 * DAY;
    expect(await check()).toBe("told");
    expect(mail.sent).toHaveLength(2);
    expect(await alerts()).toHaveLength(2);
  });

  it("names an assumed hosting bill as an assumption", async () => {
    vi.stubEnv("FLY_INFRA_MONTHLY_USD", "");
    await ai(6000);
    await check();
    expect(mail.sent[0].text).toContain("$24.00 (the hosting figure is an assumption");
  });

  it("closes the alert once income covers the costs again", async () => {
    await ai(6000);
    await check();
    income.cents = 9900;
    expect(await check()).toBe("covered");
    expect((await alerts()).map((a) => a.status)).toEqual(["resolved"]);
    expect((await findings()).map((f) => f.status)).toEqual(["resolved"]);
  });

  it("costs ahead again within the month: the same alert opens, with no second email", async () => {
    await ai(6000);
    await check();
    await stampAlert(NOW);
    income.cents = 9900;
    await check();
    income.cents = 4900;
    clockAt.ms = NOW + 5 * DAY;
    await ai(500, clockAt.ms - DAY);
    expect(await check()).toBe("already_told");
    expect(mail.sent).toHaveLength(1);
    expect((await alerts()).map((a) => a.status)).toEqual(["new"]);
    const [finding] = await findings();
    expect(finding).toMatchObject({ status: "open", resolvedAt: null, lastSeenAt: new Date(clockAt.ms) });
    expect(finding.title).toContain("$75.00 against $49.00 a month");
  });

  it("only this month's alert opens again, not one from months ago", async () => {
    await db.insert(s.systemAlerts).values({
      type: TYPE, alertType: TYPE, severity: "warning", title: "An earlier warning", message: "An earlier warning",
      status: "resolved", createdAt: new Date(NOW - 90 * DAY), metadata: { closedByIncome: true },
    });
    await ai(6000);
    expect(await check()).toBe("told");
    await db.update(s.systemAlerts).set({ createdAt: new Date(NOW) }).where(eq(s.systemAlerts.status, "new"));
    income.cents = 9900;
    await check();
    income.cents = 4900;
    expect(await check()).toBe("already_told");
    const rows = (await alerts()).sort((x, y) => Number(x.createdAt) - Number(y.createdAt));
    expect(rows.map((r) => r.status)).toEqual(["resolved", "new"]);
  });

  it("an alert the founder closed stays closed for the month", async () => {
    await ai(6000);
    await check();
    // Income catches up and falls behind first, so the row has been closed and opened by the check before.
    await stampAlert(NOW);
    income.cents = 9900;
    await check();
    income.cents = 4900;
    await check();
    await db.update(s.systemAlerts).set({ status: "resolved" }).where(eq(s.systemAlerts.type, TYPE));
    expect(await check()).toBe("already_told");
    expect((await alerts()).map((a) => a.status)).toEqual(["resolved"]);
  });

  it("an email that did not go out is an error, and the next run tries again", async () => {
    await ai(6000);
    mail.ok = false;
    await expect(check()).rejects.toThrow("could not be emailed");
    expect(await alerts()).toEqual([]);
    mail.ok = true;
    expect(await check()).toBe("told");
  });
});
