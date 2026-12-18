/**
 * The executor's rule-based triage runs nothing; it only writes a status. It
 * used to write "approved" for every class it auto-approves, and none of those
 * classes has an executor, so a card read "approved" while nothing ran:
 *
 *  - agent_recommendation is agentAuthorityGate's Level-2 question ("awaiting
 *    CEO approval", created low-risk), so triage's low-risk rule answered the
 *    founder's authority question itself;
 *  - agent_initiative exists only because the initiative engine declined to
 *    auto-execute (low trust or low confidence);
 *  - agent_event is an informational notification with a no-op action.
 *
 * Now: an informational class is closed as auto_resolved, saying nothing ran;
 * every other triage auto-approve is left pending for the founder, with no
 * write and no model call. No triage verdict ever writes "approved".
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";

const h = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  sets: [] as Array<Record<string, unknown>>,
  model: vi.fn(),
  forceApprove: false,
}));

vi.mock("../../server/db", () => ({
  db: {
    update: () => ({
      set: (v: Record<string, unknown>) => {
        h.sets.push(v);
        return { where: async () => undefined };
      },
    }),
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => h.items }) }) }),
    }),
  },
}));
vi.mock("../../server/services/aiRouter", () => ({ routeAITask: h.model, routeCriticalTask: h.model, TaskComplexity: {} }));
vi.mock("../../server/services/companyMind", () => ({ getCrossWingContext: vi.fn() }));
vi.mock("../../server/services/emailService", () => ({ emailService: {} }));
vi.mock("../../server/services/companyAgents", () => ({
  companyAgentService: { getOwnerForDecisionType: () => null, recordActivity: vi.fn() },
}));
vi.mock("../../server/services/founderAway", () => ({
  awayStatus: async () => ({ away: false, summary: "present" }),
  markHeldForFounder: vi.fn(),
}));
vi.mock("../../server/services/intelligence/triage", async () => {
  const real = await vi.importActual<typeof import("../../server/services/intelligence/triage")>(
    "../../server/services/intelligence/triage",
  );
  return {
    ...real,
    triageWithLog: (item: Parameters<typeof real.triage>[0]) =>
      h.forceApprove ? { kind: "auto-approve", reason: "forced by test", confidence: 99 } : real.triage(item),
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

function card(id: number, itemType: string, extra: Record<string, unknown> = {}) {
  return { id, itemType, organizationId: null, urgencyScore: 40, riskLevel: "low", estimatedImpactCents: 0, actionPayload: null, contextBundle: null, ...extra };
}

/** The pending-card statuses the executor's own deferred re-open writes, which are not card resolutions. */
const cardWrites = () => h.sets.filter((s) => "resolvedBy" in s || s.status === "approved" || s.status === "auto_resolved");

async function run() {
  vi.stubEnv("AUTONOMOUS_EXECUTOR_ENABLED", "true");
  vi.resetModules();
  const { runAutonomousDecisionExecutor } = await import("../../server/services/autonomousDecisionExecutor");
  const out = await runAutonomousDecisionExecutor();
  vi.unstubAllEnvs();
  return out;
}

beforeEach(() => {
  h.items = [];
  h.sets = [];
  h.model.mockReset();
  h.forceApprove = false;
});

describe("the real triage rules never record an approval nothing carried out", () => {
  it("leaves an authority question and an initiative pending for the founder, and closes an informational event as auto_resolved", async () => {
    h.items = [
      // agentAuthorityGate's Level-2 card: low risk, no impact — triage's low-risk rule fires.
      card(1, "agent_recommendation", { recommendedAction: "send_followup" }),
      // initiative engine card from a high-trust agent with low confidence — triage's trust rule fires.
      card(2, "agent_initiative", { riskLevel: "medium", estimatedImpactCents: 500, contextBundle: { trustScore: 95 }, actionPayload: { action: "send_followup", actionInput: {} } }),
      // rosyRiver.notifyFounder notification — triage's event rule fires.
      card(3, "agent_event", { actionPayload: { source: "budget_warning" } }),
    ];
    const out = await run();
    const by = new Map(out.results.map((r) => [r.itemId, r]));

    for (const id of [1, 2]) {
      const r = by.get(id)!;
      expect(r.executed).toBe(false);
      expect(r.decision.action).toBe("defer");
      expect(r.executedAction).toBe("left_for_founder: triage approval has no executor");
      expect(r.decision.reasoning).toMatch(/would record an action no one carried out/);
    }
    const ack = by.get(3)!;
    expect(ack.executed).toBe(false);
    expect(ack.executedAction).toMatch(/nothing to execute/);

    // Exactly one card write, the event's, and it is not an approval.
    const writes = cardWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].status).toBe("auto_resolved");
    expect(writes[0].resolvedBy).toBe("intelligence/triage");
    // The record says nothing ran, and is not dressed as a founder reversal
    // (founderNarrative counts founderOverrideAction as one).
    expect(writes[0].contextBundle).toMatchObject({ triage: { acknowledged: true, executed: false } });
    expect(writes[0]).not.toHaveProperty("founderOverrideAction");
    expect(h.sets.some((s) => s.status === "approved")).toBe(false);
    expect(out.itemsApproved).toBe(1); // the acknowledgement only
    expect(h.model).not.toHaveBeenCalled();
  });
});

describe("no class triage can approve is ever written as approved by triage", () => {
  // POPULATION: every class triage() has a rule for, parsed from its own
  // comment-stripped switch, plus one class the executor CAN execute and one
  // it has never heard of — with triage forced to auto-approve each. A new
  // triage rule is covered without editing this list.
  const src = stripComments(readFileSync("server/services/intelligence/triage.ts", "utf8"));
  const body = src.slice(src.indexOf("export function triage("), src.indexOf("function triageDlqPoisonJob"));
  const triageClasses = [...body.matchAll(/case\s+"([a-z_]+)"\s*:/g)].map((m) => m[1]);
  const population = [...new Set([...triageClasses, "support_escalation", "never_seen_class"])];

  it("parses the triage switch (vacuity floor)", () => {
    expect(triageClasses.length).toBeGreaterThanOrEqual(4);
    for (const t of ["agent_initiative", "agent_recommendation", "agent_event", "dlq_poison_job"]) {
      expect(triageClasses).toContain(t);
    }
  });

  it.each(population)("%s: a forced triage approval writes no approved status", async (itemType) => {
    h.forceApprove = true;
    h.items = [card(10, itemType)];
    const out = await run();
    expect(out.results).toHaveLength(1);
    expect(h.sets.some((s) => s.status === "approved")).toBe(false);
    expect(out.results[0].executed).toBe(false);
    expect(h.model).not.toHaveBeenCalled();
  });
});
