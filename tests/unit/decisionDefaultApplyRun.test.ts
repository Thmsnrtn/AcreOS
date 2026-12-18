/**
 * The decision_default_apply job body (runDecisionDefaultApply) end to end
 * over a mocked database, with the REAL hard-stop lanes:
 *   - a policy written straight into the settings registry (bypassing the
 *     Decisions-door refusal) for a hard-stop class is refused by the job
 *     itself (approve is never called);
 *   - an applied card records full provenance (applied by default after N
 *     days, which recommendation, what the executor reported) through the
 *     founder's own approve path, stamped with the default resolver;
 *   - a card whose execution did not run goes back to pending, marked, and is
 *     never retried;
 *   - while the founder is away a due card is HELD (stamped), not applied.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

/** The JSON patch a `coalesce(...) || jsonb_build_object(...)` update carries. */
const patchParams = (v: unknown) => JSON.stringify(new PgDialect().sqlToQuery(v as SQL).params);

const H = vi.hoisted(() => ({
  policies: [] as any[],
  cards: [] as any[],
  updates: [] as Array<{ table: string; set: any; where: any }>,
  approve: vi.fn(),
  away: { away: false, summary: "present" } as { away: boolean; summary: string },
  held: vi.fn(),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../server/db", () => {
  const nameOf = (t: any) => t?.[Symbol.for("drizzle:Name")] ?? "";
  const rowsFor = (_t: any) => H.cards;
  const chain = (rows: () => any[]): any => {
    const c: any = {
      where: () => c,
      orderBy: () => c,
      limit: () => c,
      then: (res: any, rej: any) => Promise.resolve(rows()).then(res, rej),
    };
    return c;
  };
  const db = {
    select: () => ({ from: (t: any) => chain(() => rowsFor(t)) }),
    selectDistinct: () => ({ from: (t: any) => chain(() => rowsFor(t)) }),
    update: (t: any) => ({
      set: (v: any) => ({
        where: async (w: any) => {
          H.updates.push({ table: nameOf(t), set: v, where: w });
        },
      }),
    }),
  };
  return { db, withTransaction: async () => undefined, dbReplica: null };
});

// The policy object as it sits in platform_settings — written raw here, as a
// direct edit of the settings row would, with no eligibility check on the way in.
vi.mock("../../server/services/settings", () => {
  const value = () =>
    Object.fromEntries(
      H.policies.map((p) => [p.itemType, { enabled: p.enabled, afterDays: p.afterDays, okWhileAway: p.okWhileAway }]),
    );
  return {
    getSetting: async () => value(),
    getSettingRow: async () => ({ value: value() }),
    setSetting: vi.fn(),
  };
});

vi.mock("../../server/services/founderAway", async () => {
  // The REAL org pin: the by-id writes below must carry it, so the test reads
  // the predicate the production helper builds, not a stand-in.
  const actual = await vi.importActual<typeof import("../../server/services/founderAway")>(
    "../../server/services/founderAway",
  );
  return {
    awayStatus: async () => H.away,
    markHeldForFounder: H.held,
    sameInboxCardOrganization: actual.sameInboxCardOrganization,
  };
});

/** A write's WHERE as SQL text + params, to read the predicates it carries. */
const whereOf = (w: unknown) => new PgDialect().sqlToQuery(w as SQL);

vi.mock("../../server/services/decisionsInbox", () => ({
  decisionsInboxService: { approve: H.approve },
}));

const DAY = 24 * 60 * 60 * 1000;
const old = () => new Date(Date.now() - 30 * DAY);

beforeEach(() => {
  H.policies = [];
  H.cards = [];
  H.updates = [];
  H.approve.mockReset();
  H.held.mockReset();
  H.held.mockResolvedValue(undefined);
  H.away = { away: false, summary: "present" };
});

async function run() {
  const { runDecisionDefaultApply } = await import("../../server/services/decisionDefaults");
  return runDecisionDefaultApply();
}

describe("runDecisionDefaultApply", () => {
  it("refuses an enabled row for a hard-stop class — approve is never reached", async () => {
    H.policies = [
      { itemType: "pricing_change", enabled: true, afterDays: 1, okWhileAway: true },
      { itemType: "sign_contract", enabled: true, afterDays: 1, okWhileAway: true },
      { itemType: "purge_customer_data", enabled: true, afterDays: 1, okWhileAway: true },
    ];
    H.cards = H.policies.map((p, i) => ({
      id: i + 1,
      itemType: p.itemType,
      actionPayload: { action: "acknowledge", alertId: 1 },
      createdAt: old(),
      estimatedImpactCents: null,
      recommendedActionLabel: "x",
      contextBundle: null,
    }));
    const r = await run();
    expect(r.considered).toBe(3);
    expect(r.skipped).toBe(3);
    expect(r.applied).toBe(0);
    expect(H.approve).not.toHaveBeenCalled();
    expect(H.updates).toHaveLength(0);
  });

  it("applies a due card of an enabled eligible class through approve and records provenance", async () => {
    H.policies = [{ itemType: "critical_alert", enabled: true, afterDays: 4, okWhileAway: false }];
    H.cards = [{
      id: 41,
      organizationId: 12,
      itemType: "critical_alert",
      actionPayload: { alertId: 9, action: "acknowledge" },
      createdAt: old(),
      estimatedImpactCents: null,
      recommendedActionLabel: "Acknowledge the alert",
      contextBundle: null,
    }];
    H.approve.mockResolvedValue({ executed: true, succeeded: true, detail: "Alert #9 acknowledged" });
    const r = await run();
    expect(r.applied).toBe(1);
    expect(H.approve).toHaveBeenCalledWith(41, undefined, { afterDays: 4 });
    expect(H.updates).toHaveLength(1);
    const patch = patchParams(H.updates[0].set.contextBundle).replace(/\\"/g, '"');
    expect(patch).toContain('"outcome":"applied"');
    expect(patch).toContain('"afterDays":4');
    expect(patch).toContain("Acknowledge the alert");
    expect(patch).toContain('"recommendedAction":"acknowledge"');
    expect(patch).toContain("Alert #9 acknowledged");
    expect(H.updates[0].set.status).toBeUndefined();
    // The stamp resolves the card by id AND the organization it was read with.
    const w = whereOf(H.updates[0].where);
    expect(w.sql).toMatch(/"decisions_inbox_items"\."id" = \$\d+/);
    expect(w.sql).toMatch(/"decisions_inbox_items"\."organization_id" = \$\d+/);
    expect(w.params).toEqual(expect.arrayContaining([41, 12]));
  });

  it("a card whose action did not run goes back to the founder, marked not_executed", async () => {
    H.policies = [{ itemType: "support_escalation", enabled: true, afterDays: 1, okWhileAway: false }];
    H.cards = [{
      id: 7,
      organizationId: null,
      itemType: "support_escalation",
      actionPayload: { ticketId: 3, action: "resolve" },
      createdAt: old(),
      estimatedImpactCents: null,
      recommendedActionLabel: "Resolve Ticket",
      contextBundle: null,
    }];
    H.approve.mockResolvedValue({ executed: true, succeeded: false, detail: "Refusing resolve_stale_ticket: no organization" });
    const r = await run();
    expect(r.notExecuted).toBe(1);
    expect(r.applied).toBe(0);
    const u = H.updates[0].set;
    expect(u.status).toBe("pending");
    expect(u.resolvedBy).toBeNull();
    expect(patchParams(u.contextBundle).replace(/\\"/g, '"')).toContain('"outcome":"not_executed"');
    // A platform card (no org) is pinned to "no org", never resolved by id alone.
    expect(whereOf(H.updates[0].where).sql).toMatch(/"decisions_inbox_items"\."organization_id" is null/);
  });

  it("while the founder is away a due card is held and stamped, never applied", async () => {
    H.away = { away: true, summary: "You've been away 5 days" };
    H.policies = [{ itemType: "critical_alert", enabled: true, afterDays: 1, okWhileAway: false }];
    H.cards = [{
      id: 5,
      organizationId: 3,
      itemType: "critical_alert",
      actionPayload: { alertId: 2, action: "acknowledge" },
      createdAt: old(),
      estimatedImpactCents: null,
      recommendedActionLabel: "Acknowledge",
      contextBundle: null,
    }];
    const r = await run();
    expect(r.held).toBe(1);
    expect(r.applied).toBe(0);
    expect(H.approve).not.toHaveBeenCalled();
    expect(H.held).toHaveBeenCalledWith(
      expect.objectContaining({ id: 5, organizationId: 3 }),
      "decision_default_apply",
      expect.stringContaining("founder away"),
    );
  });

  it("with every class off (the default) it reads nothing else and does nothing", async () => {
    H.policies = [];
    H.cards = [{ id: 1, itemType: "critical_alert", actionPayload: { action: "acknowledge" }, createdAt: old() }];
    const r = await run();
    expect(r.considered).toBe(0);
    expect(H.approve).not.toHaveBeenCalled();
  });
});

describe("the production lane composition (listDecisionDefaults / setDecisionDefault)", () => {
  // These read the lanes through decisionDefaults.ts's own composition, so a
  // lane dropped or stubbed there (e.g. hasExecutor → always true) goes red.
  it("a class whose recommendation has no registered executor is listed ineligible and OFF even with an enabled policy", async () => {
    H.policies = [{ itemType: "feature_request_flagged", enabled: true, afterDays: 2, okWhileAway: true }];
    const { listDecisionDefaults } = await import("../../server/services/decisionDefaults");
    const rows = await listDecisionDefaults();
    const fr = rows.find((r) => r.itemType === "feature_request_flagged");
    expect(fr, "feature_request_flagged listed").toBeTruthy();
    expect(fr!.eligible).toBe(false);
    expect(fr!.reason).toBe("no_executable_recommendation");
    expect(fr!.policy.enabled).toBe(false);
    expect(fr!.policy.okWhileAway).toBe(false);
    const ca = rows.find((r) => r.itemType === "critical_alert");
    expect(ca!.eligible).toBe(true);
  });

  it("switching ON a hard-stop or ineligible class is refused before anything is written", async () => {
    const settings = await import("../../server/services/settings");
    vi.mocked(settings.setSetting).mockClear();
    const { setDecisionDefault, DefaultApplyIneligibleError } = await import("../../server/services/decisionDefaults");
    for (const t of ["pricing_change", "sign_contract", "feature_request_flagged", "shadow_promotion_request"]) {
      await expect(setDecisionDefault(t, { enabled: true }, "founder-1")).rejects.toBeInstanceOf(DefaultApplyIneligibleError);
      await expect(setDecisionDefault(t, { okWhileAway: true }, "founder-1")).rejects.toBeInstanceOf(DefaultApplyIneligibleError);
    }
    expect(settings.setSetting).not.toHaveBeenCalled();
    await setDecisionDefault("critical_alert", { enabled: true, afterDays: 3 }, "founder-1");
    expect(settings.setSetting).toHaveBeenCalledWith(
      expect.objectContaining({
        founderId: "founder-1",
        value: expect.objectContaining({ critical_alert: { enabled: true, afterDays: 3, okWhileAway: false } }),
      }),
    );
  });
});

describe("both settings are seeded in the registry (setSetting refuses an unseeded key)", () => {
  it("the policy object is seeded OFF-for-everything and the away period with its bounds", async () => {
    const { SETTINGS_CATALOG } = await import("../../server/services/settingsSeeder");
    const { DECISION_DEFAULT_POLICIES_KEY } = await import("@shared/decisions/defaultApply");
    const { FOUNDER_AWAY_AFTER_DAYS_KEY, FOUNDER_AWAY_AFTER_DAYS_DEFAULT, FOUNDER_AWAY_AFTER_DAYS_MIN, FOUNDER_AWAY_AFTER_DAYS_MAX } =
      await import("@shared/decisions/awayPosture");
    expect(typeof DECISION_DEFAULT_POLICIES_KEY).toBe("string");
    expect(typeof FOUNDER_AWAY_AFTER_DAYS_KEY).toBe("string");
    const policies = SETTINGS_CATALOG.find((e) => e.key === DECISION_DEFAULT_POLICIES_KEY);
    expect(policies, "policy key seeded").toBeTruthy();
    expect(policies!.defaultValue).toEqual({});
    const away = SETTINGS_CATALOG.find((e) => e.key === FOUNDER_AWAY_AFTER_DAYS_KEY);
    expect(away, "away key seeded").toBeTruthy();
    expect(away!.defaultValue).toBe(FOUNDER_AWAY_AFTER_DAYS_DEFAULT);
    expect(away!.validRange).toMatchObject({ type: "number", min: FOUNDER_AWAY_AFTER_DAYS_MIN, max: FOUNDER_AWAY_AFTER_DAYS_MAX });
    expect(SETTINGS_CATALOG.every((e) => typeof e.key === "string" && e.key.length > 0)).toBe(true);
  });
});
