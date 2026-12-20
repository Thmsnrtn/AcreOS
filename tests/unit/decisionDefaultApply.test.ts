/**
 * Decisions with defaults — "apply the recommendation automatically after N
 * days if I haven't acted" (self-operation, 2026-12-18).
 *
 * The property this file guards is the one that would be fatal if false:
 * A HARD-STOP CLASS CAN NEVER BE APPLIED BY DEFAULT — not by the eligibility
 * derivation, not by a hand-written `enabled = true` policy row, not by a
 * future edit that maps a hard-stop class to an executable action. Then the
 * timing (only after N days), the away hold (nothing applies while the founder
 * is away unless the class was explicitly marked OK while away) and the
 * card-level checks.
 *
 * POPULATION. The decision classes are DERIVED from the real source — every
 * `itemType: "<literal>"` in a non-test server file that writes or raises
 * decisions-inbox cards, plus the promotion constant and the per-class
 * sentence map — with a floor and a per-member verdict assertion, so a class
 * added tomorrow is judged here without anyone listing it.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";
import {
  CLASS_RECOMMENDED_ACTION,
  FOUNDER_TAP_ONLY_CLASSES,
  RECOMMENDATION_EXECUTORS,
  defaultApplyStateForCard,
  deriveDefaultApplyVerdict,
  planDefaultApply,
  structuralDefaultApplyVerdict,
  type DefaultApplyPolicy,
  type PendingCard,
  type ServerGates,
} from "@shared/decisions/defaultApply";
import {
  DO_NOTHING_CONTRACTS,
  HARD_STOP_DO_NOTHING,
  doNothingContract,
} from "@shared/decisions/doNothing";
import { HARD_STOPS, HARD_STOP_LANE_COVERAGE } from "../../server/services/autopilot/hardStops";
import { computeAwayStatus } from "@shared/decisions/awayPosture";

// This gate reads source across the repository, so it declares the sweep
// budget (repoSweepsDeclareTheirBudget.test.ts).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const DAY = 24 * 60 * 60 * 1000;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") out.push(...walk(full));
    } else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** Every decision class the server can raise, derived from source. */
function derivedDecisionClasses(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (t: string, where: string) => {
    if (!found.has(t)) found.set(t, []);
    found.get(t)!.push(where);
  };
  for (const abs of walk(path.join(ROOT, "server"))) {
    const src = stripComments(fs.readFileSync(abs, "utf8"));
    if (!/decisionsInboxItems|createDirectDecisionCard/.test(src)) continue;
    for (const m of src.matchAll(/itemType:\s*"([a-z0-9_]+)"/g)) add(m[1], path.relative(ROOT, abs));
  }
  const promo = /SHADOW_PROMOTION_ITEM_TYPE\s*=\s*"([a-z_]+)"/.exec(
    fs.readFileSync(path.join(ROOT, "server/services/autopilot/promotionRequest.ts"), "utf8"),
  );
  if (promo) add(promo[1], "server/services/autopilot/promotionRequest.ts");
  for (const k of Object.keys(DO_NOTHING_CONTRACTS)) {
    if (k !== "witnessed_send" && k !== "founder_ask") add(k, "shared/decisions/doNothing.ts");
  }
  return found;
}

/** Every string the hard-stop machinery names, across all three lanes. */
function hardStopProbes(): string[] {
  const exec = fs.readFileSync(path.join(ROOT, "server/services/autonomousDecisionExecutor.ts"), "utf8");
  const lists: string[] = [];
  for (const name of ["BILLING_SUBSCRIPTION_ACTIONS", "DATA_DELETION_ACTIONS", "LEGAL_SIGNING_ACTIONS"]) {
    const m = exec.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`));
    expect(m, `${name} literal found`).toBeTruthy();
    lists.push(...[...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  }
  const coverage = Object.values(HARD_STOP_LANE_COVERAGE).flatMap((c) => [
    ...(c.executorProbe.itemType ? [c.executorProbe.itemType] : []),
  ]);
  return [...new Set([...HARD_STOPS, ...lists, ...coverage, "pricing_change", "spend_over_500_usd"])];
}

/** Structural rules, then the real lanes — the composition decisionDefaults.ts runs. */
const verdict = (t: string) => deriveDefaultApplyVerdict(t, gates, structuralDefaultApplyVerdict(t));

// The REAL lanes, the same four functions decisionDefaults.ts composes in
// production (that composition is pinned end to end in
// decisionDefaultApplyRun.test.ts, which lists classes through it).
let gates: ServerGates;
beforeAll(async () => {
  const [{ checkHardGuardrails }, { isNeverPromote }, { matchHardStopHand }, { hasExecutor }] = await Promise.all([
    import("../../server/services/autonomousDecisionExecutor"),
    import("../../server/services/agentAuthorityGate"),
    import("../../server/services/autopilot/hardStops"),
    import("../../server/services/agentActionExecutors"),
  ]);
  gates = { checkHardGuardrails, isNeverPromote, matchHardStopHand, hasExecutor };
}, REPO_SWEEP_TIMEOUT_MS);

describe("the decision-class population is derived, floored, and every member judged", () => {
  const classes = derivedDecisionClasses();

  it("finds the classes the server actually raises (floor)", () => {
    // Measured 2026-12-18: 23 classes. Floor below that so ordinary deletion
    // does not trip it, but a scan that stops matching does.
    expect(classes.size).toBeGreaterThanOrEqual(20);
    for (const must of ["support_escalation", "critical_alert", "churn_risk_intervention", "shadow_promotion_request", "outcome_check_in"]) {
      expect(classes.has(must), `${must} in the derived population`).toBe(true);
    }
  });

  it("every member gets a definite verdict with a reason the founder can read", () => {
    for (const [t] of classes) {
      const v = verdict(t);
      expect(["eligible", "founder_tap_only", "hard_stop", "no_executable_recommendation"], t).toContain(v.reason);
      expect(v.explanation.length, `${t} explanation`).toBeGreaterThan(10);
      expect(v.eligible, `${t} eligible iff reason is eligible`).toBe(v.reason === "eligible");
      if (v.eligible) {
        expect(CLASS_RECOMMENDED_ACTION[t], `${t} eligible only with a recommendation`).toBeTruthy();
        expect(doNothingContract(t)).not.toBe(HARD_STOP_DO_NOTHING);
      }
    }
  });

  it("the eligible set is exactly what the live executor registry supports — new eligibility is a deliberate change", () => {
    const eligible = [...classes.keys()].filter((t) => verdict(t).eligible).sort();
    // feature_request_flagged is NOT here: its recommendation maps to
    // atlas_research:store_learning, which has no registered executor, so the
    // approve path runs nothing for it — defaulting it would "apply" nothing.
    expect(eligible).toEqual(["churn_risk_intervention", "critical_alert", "support_escalation"]);
  });

  it("founder-tap-only classes are never eligible", () => {
    for (const t of FOUNDER_TAP_ONLY_CLASSES) {
      expect(verdict(t).reason).toBe("founder_tap_only");
    }
  });
});

describe("a hard-stop class can never be made eligible", () => {
  const probes = hardStopProbes();

  it("reads a real probe population", () => {
    expect(probes.length).toBeGreaterThanOrEqual(20);
  });

  it("every hard-stop name is refused as a hard stop by the structural rule", () => {
    for (const p of probes) {
      const v = structuralDefaultApplyVerdict(p);
      expect(v.eligible, p).toBe(false);
      expect(v.reason, p).toBe("hard_stop");
    }
  });

  it("even if someone maps a hard-stop class to an executable action, the hard-stop rule — not the missing mapping — refuses it", () => {
    const hostile = {
      recommended: Object.fromEntries(probes.map((p) => [p, "acknowledge"])),
      executors: RECOMMENDATION_EXECUTORS,
      tapOnly: [],
    };
    for (const p of probes) {
      const v = structuralDefaultApplyVerdict(p, hostile);
      expect(v.eligible, p).toBe(false);
      expect(v.reason, p).toBe("hard_stop");
    }
  });

  it("a hard-stop RECOMMENDATION on a harmless-sounding class is refused", () => {
    const hostile = {
      recommended: { tidy_up: "pricing_change", note_card: "legal_signing" },
      executors: { pricing_change: { agent: "forge_revenue", action: "pricing_change" }, legal_signing: { agent: "shield_legal", action: "legal_signing" } },
      tapOnly: [],
    };
    expect(structuralDefaultApplyVerdict("tidy_up", hostile).reason).toBe("hard_stop");
    expect(structuralDefaultApplyVerdict("note_card", hostile).reason).toBe("hard_stop");
  });

  it("the server lanes refuse a class the structural rule would have passed", () => {
    // A structural verdict that (wrongly) calls these eligible: the executor's
    // intent classifier, never-promote and the hands lane must still refuse.
    const fakeEligible = (itemType: string, action: string) => ({
      itemType,
      eligible: true,
      reason: "eligible" as const,
      explanation: "test",
      recommendedAction: action,
      executor: { agent: "forge_revenue", action },
    });
    for (const [itemType, action] of [
      ["countersign_lease", "countersign"],
      ["gdpr_erasure", "erase_records"],
      ["promo_code_create", "apply_discount"],
      ["comp_account", "process_refund_over_500"],
    ] as const) {
      const v = deriveDefaultApplyVerdict(itemType, gates, fakeEligible(itemType, action));
      expect(v.eligible, itemType).toBe(false);
      expect(v.reason, itemType).toBe("hard_stop");
    }
  });

  it("a hard-stop card always says it waits forever, whatever default state is handed in", () => {
    for (const p of probes) {
      expect(doNothingContract(p, { afterDays: 1, okWhileAway: true })).toBe(HARD_STOP_DO_NOTHING);
    }
  });
});

// ── the job's plan ───────────────────────────────────────────────────────────

const NOW = Date.parse("2026-12-18T12:00:00Z");
function card(over: Partial<PendingCard> & { id: number; itemType: string }): PendingCard {
  return {
    actionPayload: { action: CLASS_RECOMMENDED_ACTION[over.itemType] ?? "acknowledge", alertId: 1 },
    createdAt: new Date(NOW - 10 * DAY),
    estimatedImpactCents: null,
    recommendedActionLabel: "Do the recommended thing",
    contextBundle: null,
    ...over,
  };
}
const on = (afterDays = 7, okWhileAway = false): DefaultApplyPolicy => ({ enabled: true, afterDays, okWhileAway });
function plan(cards: PendingCard[], policies: Record<string, DefaultApplyPolicy>, away = false) {
  return planDefaultApply({
    cards,
    policies: new Map(Object.entries(policies)),
    verdict,
    checkCard: (c) => gates.checkHardGuardrails({ itemType: c.itemType, actionPayload: c.actionPayload ?? undefined }),
    away: { away },
    nowMs: NOW,
  });
}

describe("the job refuses an enabled policy row for a hard-stop class", () => {
  it("rows written straight into the table for hard stops never produce an apply step", () => {
    const probes = hardStopProbes();
    const cards = probes.map((p, i) => card({ id: i + 1, itemType: p, actionPayload: { action: "acknowledge", alertId: 1 } }));
    const policies = Object.fromEntries(probes.map((p) => [p, on(1, true)]));
    const steps = plan(cards, policies);
    expect(steps).toHaveLength(probes.length);
    for (const s of steps) {
      expect(s.kind, JSON.stringify(s)).toBe("skip");
      expect((s as { reason: string }).reason).toMatch(/not eligible \((hard_stop|founder_tap_only)\)/);
    }
  });

  it("an enabled row for a founder-tap-only class (promotion) never applies", () => {
    const steps = plan([card({ id: 9, itemType: "shadow_promotion_request", actionPayload: { action: "acknowledge" } })], {
      shadow_promotion_request: on(1, true),
    });
    expect(steps[0].kind).toBe("skip");
  });
});

describe("only after N days", () => {
  it("a card inside its wait is not applied; past it, it is", () => {
    const steps = plan(
      [
        card({ id: 1, itemType: "critical_alert", createdAt: new Date(NOW - 7 * DAY + 60_000) }),
        card({ id: 2, itemType: "critical_alert", createdAt: new Date(NOW - 7 * DAY - 60_000) }),
      ],
      { critical_alert: on(7) },
    );
    expect(steps.map((s) => s.kind)).toEqual(["skip", "apply"]);
  });

  it("a founder deferral restarts the clock", () => {
    // 30 days old, but deferred 2 days ago: not due for another 5 days…
    const steps = plan(
      [card({ id: 1, itemType: "critical_alert", contextBundle: { founderDeferredAt: new Date(NOW - 2 * DAY).toISOString() } })],
      { critical_alert: on(7) },
    );
    expect(steps[0].kind).toBe("skip");
    // …and due once 7 days have passed since the deferral.
    const later = plan(
      [card({ id: 1, itemType: "critical_alert", contextBundle: { founderDeferredAt: new Date(NOW - 7 * DAY - 60_000).toISOString() } })],
      { critical_alert: on(7) },
    );
    expect(later[0].kind).toBe("apply");
  });

  it("a class with no row, or a row switched off, is never applied", () => {
    expect(plan([card({ id: 1, itemType: "critical_alert" })], {})[0].kind).toBe("skip");
    expect(plan([card({ id: 1, itemType: "critical_alert" })], { critical_alert: { enabled: false, afterDays: 1, okWhileAway: true } })[0].kind).toBe("skip");
  });
});

describe("nothing applies while the founder is away unless the class was explicitly allowed", () => {
  it("away + not allowed → held; away + allowed → applied (and marked so); present → applied", () => {
    const c = card({ id: 1, itemType: "critical_alert" });
    expect(plan([c], { critical_alert: on(7, false) }, true)[0].kind).toBe("hold_away");
    const allowed = plan([c], { critical_alert: on(7, true) }, true)[0];
    expect(allowed.kind).toBe("apply");
    expect((allowed as { whileAway: boolean }).whileAway).toBe(true);
    expect(plan([c], { critical_alert: on(7, false) }, false)[0].kind).toBe("apply");
  });

  it("no recorded founder activity, or none readable, IS away (fail closed)", () => {
    expect(computeAwayStatus({}, 3, NOW).away).toBe(true);
    expect(computeAwayStatus({}, 3, NOW, ["route", "sign_in", "decision", "audit"]).away).toBe(true);
  });

  it("away starts after the configured days and ends on the next activity", () => {
    expect(computeAwayStatus({ sign_in: new Date(NOW - 3 * DAY + 60_000) }, 3, NOW).away).toBe(false);
    const away = computeAwayStatus({ sign_in: new Date(NOW - 5 * DAY), decision: new Date(NOW - 4 * DAY) }, 3, NOW);
    expect(away.away).toBe(true);
    expect(away.daysAway).toBe(4);
    expect(away.lastActivitySource).toBe("decision");
    // The founder's next activity — any signal — ends it.
    expect(computeAwayStatus({ sign_in: new Date(NOW - 5 * DAY), route: new Date(NOW - 60_000) }, 3, NOW).away).toBe(false);
  });
});

describe("card-level checks", () => {
  it("a card without its class's recommendation is never applied", () => {
    const steps = plan(
      [
        card({ id: 1, itemType: "critical_alert", actionPayload: null }),
        card({ id: 2, itemType: "critical_alert", actionPayload: { action: "resolve" } }),
      ],
      { critical_alert: on(1) },
    );
    expect(steps.map((s) => s.kind)).toEqual(["skip", "skip"]);
    expect(plan([card({ id: 3, itemType: "critical_alert", actionPayload: { action: "acknowledge" } })], { critical_alert: on(1) })[0].kind).toBe("apply");
  });

  it("a card whose payload trips a hard guardrail (amount over $500) is never applied", () => {
    const steps = plan(
      [card({ id: 1, itemType: "churn_risk_intervention", actionPayload: { action: "send_retention_email", orgId: 1, amount: 50_001 } })],
      { churn_risk_intervention: on(1) },
    );
    expect(steps[0].kind).toBe("skip");
    expect((steps[0] as { reason: string }).reason).toMatch(/hard guardrail/);
  });

  it("a card carrying any financial impact is never applied — defaults never spend", () => {
    const steps = plan([card({ id: 1, itemType: "critical_alert", estimatedImpactCents: 100 })], { critical_alert: on(1) });
    expect(steps[0].kind).toBe("skip");
  });

  // Founder ruling 2026-12-19 (with the support auto-send confirmation):
  // billing, legal and account-standing support cards are never applied by
  // default. The creator marks the CARD; the planner honours the mark for any
  // class, so the founder's tap still runs it and only the default is withheld.
  it("a card its creator marked as kept for the founder is never applied, and says why", () => {
    const steps = plan(
      [
        card({ id: 1, itemType: "critical_alert", contextBundle: { defaultApplyExcluded: "a billing ticket" } }),
        card({ id: 2, itemType: "critical_alert", contextBundle: { defaultApplyExcluded: "   " } }),
      ],
      { critical_alert: on(1) },
    );
    expect(steps[0]).toMatchObject({ kind: "skip", reason: "kept for the founder: a billing ticket" });
    // A blank mark is no mark (positive control: the same card otherwise applies).
    expect(steps[1].kind).toBe("apply");
  });

  it("an earlier attempt that did not run is not retried by default", () => {
    const steps = plan(
      [card({ id: 1, itemType: "critical_alert", contextBundle: { defaultApply: { outcome: "not_executed" } } })],
      { critical_alert: on(1) },
    );
    expect(steps[0].kind).toBe("skip");
  });
});

describe("the 'If you do nothing' sentence states what will now happen", () => {
  it("an enabled class's card names the wait, the approve path, Auto-handled and the away behaviour", () => {
    const state = defaultApplyStateForCard("critical_alert", { action: "acknowledge" }, on(5, false));
    expect(state).toEqual({ afterDays: 5, okWhileAway: false });
    const s = doNothingContract("critical_alert", state);
    expect(s).toContain("5 days");
    expect(s).toContain("same path as your approve tap");
    expect(s).toContain("Auto-handled");
    expect(s).toContain("holds this for you");
    expect(doNothingContract("critical_alert", { afterDays: 1, okWhileAway: true })).toContain("while you're away");
  });

  it("a class that is off, or a card without the recommendation, keeps its original sentence", () => {
    expect(defaultApplyStateForCard("critical_alert", { action: "acknowledge" }, { enabled: false, afterDays: 3, okWhileAway: false })).toBeNull();
    expect(defaultApplyStateForCard("critical_alert", null, on(3))).toBeNull();
    expect(doNothingContract("critical_alert", null)).toBe(DO_NOTHING_CONTRACTS.critical_alert);
  });
});
