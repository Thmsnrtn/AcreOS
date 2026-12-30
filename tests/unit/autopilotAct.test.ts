import { describe, it, expect, vi } from "vitest";
import {
  planAndAct,
  moveToPolicyAction,
  bindingFor,
  dispatchPromptFor,
  applyAutonomyFeedback,
  isAutopilotDispatch,
  domainForDispatch,
  type ActDeps,
  type ActContext,
} from "../../server/services/autopilot/act";
import type { RankedMove } from "../../server/services/autopilot/decide";
import type { PolicyGateDecision } from "../../server/services/autopilot/policyGate";
import { classifyEscalation } from "../../server/services/autopilot/escalation";

const move = (over: Partial<RankedMove> = {}): RankedMove => ({
  priority: 4,
  domain: "growth",
  kind: "grow_owned_channels",
  rationale: "Stable + within budget — advance owned growth.",
  ...over,
});

const ctx: ActContext = { envelopeStatus: "green", maxCostUsd: 5 };

const gate = (d: PolicyGateDecision["decision"], decidedBy?: PolicyGateDecision["decidedBy"]): PolicyGateDecision => ({
  decision: d,
  results: [],
  decidedBy,
});

function deps(over: Partial<ActDeps> = {}): ActDeps {
  return {
    runGate: vi.fn(async () => gate("pass")),
    classify: classifyEscalation,
    enqueue: vi.fn(async () => 101),
    ask: vi.fn(async () => ({ askId: 202 })),
    ...over,
  };
}

describe("autopilot act() — judgment routed through governance", () => {
  it("maps each move to the right domain + customer-facing flag", () => {
    expect(moveToPolicyAction(move({ kind: "resolve_incident" })).domain).toBe("deploy");
    // Stage 2: clear_support_backlog runs the Support role worker, whose every
    // customer-facing effect is a frozen hand witnessed ONE BY ONE — so the
    // move layer no longer adds a second, blanket tap. The binding still says
    // truthfully that the move reaches customers; a net-new move is still
    // witnessed at the move layer.
    expect(bindingFor("clear_support_backlog").isCustomerFacing).toBe(true);
    expect(bindingFor("clear_support_backlog").effectsGatedPerAction).toBe(true);
    expect(moveToPolicyAction(move({ kind: "clear_support_backlog" })).isCustomerFacing).toBe(false);
    expect(moveToPolicyAction(move({ kind: "clear_support_backlog", isNetNew: true })).isCustomerFacing).toBe(true);
    expect(moveToPolicyAction(move({ kind: "grow_owned_channels" })).isCustomerFacing).toBe(false);
    // unknown move falls back to the MAXIMALLY-RISKY default (T0.2 fail-closed):
    // customer-facing (→ witnessed-send) + irreversible — never the cheap tier.
    expect(bindingFor("totally_unknown")).toMatchObject({
      domain: "ops",
      isCustomerFacing: true,
      reversible: false,
    });
  });

  it("scopes every autopilot action to the platform (RangeMeridian operating itself)", () => {
    // The autopilot acts at platform scope, explicitly — not an overloaded null.
    expect(moveToPolicyAction(move({ kind: "grow_owned_channels" })).scope).toEqual({ kind: "platform" });
  });

  it("S2e: binds the constitution gate at the move layer — toolCall is always populated", () => {
    // Without a toolCall payload the compliance gate records "skipped" for
    // every autopilot move. The move's intent (kind + rationale) is now
    // screened BEFORE a dispatch is enqueued.
    const a = moveToPolicyAction(move({ kind: "grow_owned_channels", rationale: "publish a guide" }));
    expect(a.toolCall).toBeDefined();
    expect(a.toolCall!.toolName).toBe("grow_owned_channels");
    expect(a.toolCall!.toolInput).toMatchObject({ rationale: "publish a guide", domain: "growth" });
    expect(a.toolCall!.agentRole).toBe("soren");
    expect(a.toolCall!.dispatchId).toBeNull();
  });

  it("every outward dispatch prompt carries the craft standard", () => {
    const p = dispatchPromptFor(move({ kind: "grow_owned_channels" }));
    expect(p).toMatch(/genuinely glad to have received it/i);
    expect(p).toMatch(/advance owned growth/);
  });

  // DEFECT-0112: `.catch(() => null)` made a failed risk read indistinguishable
  // from a low-risk one, and the action auto-ran.
  it("a risk read that FAILS escalates for sign-off — it does not auto-run", async () => {
    const d = deps({
      runGate: vi.fn(async () => gate("pass")),
      assessRisk: vi.fn(async () => {
        throw new Error("risk model unavailable");
      }),
    });
    const out = await planAndAct(move(), ctx, d);
    expect(out.status).toBe("escalated");
    expect(d.enqueue).not.toHaveBeenCalled();
    expect(d.ask).toHaveBeenCalledTimes(1);
    if (out.status === "escalated") expect(out.verdict.reason).toMatch(/risk check itself failed/);
  });

  it("a SUCCESSFUL low-risk read still auto-runs", async () => {
    const d = deps({
      runGate: vi.fn(async () => gate("pass")),
      assessRisk: vi.fn(async () => ({ tier: "low" as const, reasons: [] })),
    });
    const out = await planAndAct(move(), ctx, d);
    expect(out.status).toBe("acted");
  });

  it("the continuous loop starts calibration at UNPROVEN, not full confidence", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "../../server/services/solene/continuousLoop.ts"), "utf8");
    expect(src).not.toMatch(/let loopConfidence = 1;/);
    expect(src).toMatch(/let loopConfidence = 0\.4;/);
  });

  it("PASS → enqueues a governed dispatch via auto_dispatch", async () => {
    const d = deps({ runGate: vi.fn(async () => gate("pass")) });
    const out = await planAndAct(move(), ctx, d);
    expect(out.status).toBe("acted");
    expect(d.enqueue).toHaveBeenCalledTimes(1);
    const arg = (d.enqueue as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(arg.sourceType).toBe("auto_dispatch");
    expect(arg.agentRole).toBe("soren");
    expect(arg.maxCostUsd).toBe(5);
    expect(arg.sourceId).toBe("autopilot:grow_owned_channels");
  });

  it("SAFE BY CONSTRUCTION: an autonomy block (OBSERVE) is suppressed — no dispatch, no page", async () => {
    const d = deps({ runGate: vi.fn(async () => gate("block", "autonomy")) });
    const out = await planAndAct(move(), ctx, d);
    // autonomy block → draft-for-review escalation; but it must NOT enqueue work
    expect(d.enqueue).not.toHaveBeenCalled();
    expect(out.status).toBe("escalated");
    if (out.status === "escalated") {
      expect(out.verdict.action).toBe("founder_draft_review");
      expect(d.ask).toHaveBeenCalledTimes(1);
    }
  });

  it("a one-off compliance block is suppressed silently — founder is not asked", async () => {
    const d = deps({ runGate: vi.fn(async () => gate("block", "compliance")), recentBlockCount: vi.fn(async () => 1) });
    const out = await planAndAct(move(), ctx, d);
    expect(out.status).toBe("suppressed");
    expect(d.ask).not.toHaveBeenCalled();
    expect(d.enqueue).not.toHaveBeenCalled();
  });

  it("a structural compliance block (repeated) escalates urgently to the founder", async () => {
    const d = deps({ runGate: vi.fn(async () => gate("block", "compliance")), recentBlockCount: vi.fn(async () => 3) });
    const out = await planAndAct(move(), ctx, d);
    expect(out.status).toBe("escalated");
    if (out.status === "escalated") expect(out.verdict.urgency).toBe("urgent");
    expect(d.ask).toHaveBeenCalledTimes(1);
  });

  it("a customer-facing move forced to witnessed-send asks the founder, never auto-acts", async () => {
    const d = deps({ runGate: vi.fn(async () => gate("escalate", "witnessed_send")) });
    const out = await planAndAct(move({ kind: "clear_support_backlog", domain: "support" }), ctx, d);
    expect(out.status).toBe("escalated");
    expect(d.enqueue).not.toHaveBeenCalled();
    expect(d.ask).toHaveBeenCalledTimes(1);
  });

  it("never throws — a gate failure resolves to an error outcome so the loop survives", async () => {
    const d = deps({ runGate: vi.fn(async () => { throw new Error("db down"); }) });
    const out = await planAndAct(move(), ctx, d);
    expect(out.status).toBe("error");
    if (out.status === "error") expect(out.reason).toMatch(/db down/);
  });
});

describe("autopilot feedback edge — outcomes earn (or cost) autonomy", () => {
  it("a clean autopilot dispatch records a clean cycle for its domain", async () => {
    const recordCleanCycle = vi.fn(async () => "draft");
    const recordAnomaly = vi.fn(async () => "observe");
    const out = await applyAutonomyFeedback(
      { sourceType: "auto_dispatch", sourceId: "autopilot:grow_owned_channels", success: true },
      { recordCleanCycle, recordAnomaly },
    );
    expect(out).toMatchObject({ applied: true, domain: "growth", effect: "clean" });
    expect(recordCleanCycle).toHaveBeenCalledWith("growth");
    expect(recordAnomaly).not.toHaveBeenCalled();
  });

  it("a failed autopilot dispatch records an anomaly (demotion) for its domain", async () => {
    const recordCleanCycle = vi.fn(async () => "observe");
    const recordAnomaly = vi.fn(async () => "observe");
    const out = await applyAutonomyFeedback(
      { sourceType: "auto_dispatch", sourceId: "autopilot:resolve_incident", success: false, terminationReason: "timeout" },
      { recordCleanCycle, recordAnomaly },
    );
    expect(out).toMatchObject({ applied: true, domain: "deploy", effect: "anomaly" });
    expect(recordAnomaly).toHaveBeenCalledTimes(1);
    expect((recordAnomaly as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatch(/timeout/);
  });

  it("a non-autopilot dispatch is ignored — the Trust Ledger is untouched", async () => {
    const recordCleanCycle = vi.fn(async () => "observe");
    const recordAnomaly = vi.fn(async () => "observe");
    const out = await applyAutonomyFeedback(
      { sourceType: "founder_manual", sourceId: "founder:123", success: true },
      { recordCleanCycle, recordAnomaly },
    );
    expect(out.applied).toBe(false);
    expect(recordCleanCycle).not.toHaveBeenCalled();
    expect(recordAnomaly).not.toHaveBeenCalled();
  });

  it("a PENDING resolved vote banks NOTHING — autonomy is never earned unresolved (T1.2)", async () => {
    const recordCleanCycle = vi.fn(async () => "draft");
    const recordAnomaly = vi.fn(async () => "observe");
    const out = await applyAutonomyFeedback(
      { sourceType: "auto_dispatch", sourceId: "autopilot:grow_owned_channels", success: true, vote: "pending" },
      { recordCleanCycle, recordAnomaly },
    );
    expect(out.applied).toBe(false);
    expect(recordCleanCycle).not.toHaveBeenCalled();
    expect(recordAnomaly).not.toHaveBeenCalled();
  });

  it("the RESOLVED vote overrides the mechanical boolean — a 'success' dispatch that resolved to failure demotes (T1.2)", async () => {
    const recordCleanCycle = vi.fn(async () => "draft");
    const recordAnomaly = vi.fn(async () => "observe");
    const out = await applyAutonomyFeedback(
      // mechanically succeeded, but the resolved consequence (e.g. a bounce) was failure
      { sourceType: "auto_dispatch", sourceId: "autopilot:grow_owned_channels", success: true, vote: "failure" },
      { recordCleanCycle, recordAnomaly },
    );
    expect(out).toMatchObject({ applied: true, effect: "anomaly" });
    expect(recordCleanCycle).not.toHaveBeenCalled();
    expect(recordAnomaly).toHaveBeenCalledTimes(1);
  });

  it("isAutopilotDispatch only matches auto_dispatch with the autopilot: prefix", () => {
    expect(isAutopilotDispatch({ sourceType: "auto_dispatch", sourceId: "autopilot:optimize" })).toBe(true);
    expect(isAutopilotDispatch({ sourceType: "auto_dispatch", sourceId: "detector:42" })).toBe(false);
    expect(isAutopilotDispatch({ sourceType: "founder_manual", sourceId: "autopilot:optimize" })).toBe(false);
  });
});

describe("CP3 — domainForDispatch (honest dispatch→domain mapping for trust evidence)", () => {
  it("maps an autopilot dispatch with a KNOWN move to its bound domain", () => {
    expect(domainForDispatch({ sourceType: "auto_dispatch", sourceId: "autopilot:resolve_incident" })).toBe("deploy");
    expect(domainForDispatch({ sourceType: "auto_dispatch", sourceId: "autopilot:recover_payments" })).toBe("finance");
    expect(domainForDispatch({ sourceType: "auto_dispatch", sourceId: "autopilot:grow_owned_channels" })).toBe("growth");
  });

  it("returns null for non-autopilot dispatches — founder/manual/review work carries no domain", () => {
    expect(domainForDispatch({ sourceType: "founder_manual", sourceId: "autopilot:optimize" })).toBeNull();
    expect(domainForDispatch({ sourceType: "code_review", sourceId: "dispatch:7" })).toBeNull();
    expect(domainForDispatch({ sourceType: "auto_dispatch", sourceId: "detector:42" })).toBeNull();
    expect(domainForDispatch({ sourceType: "verify", sourceId: "verify:dispatch:7" })).toBeNull();
  });

  it("returns null for an UNKNOWN move kind — never guesses through the fail-closed default binding", () => {
    // bindingFor() maps unknown kinds to the fail-closed 'ops' default for
    // GATING purposes; domainForDispatch must NOT let that default earn or
    // cost 'ops' trust.
    expect(bindingFor("brand_new_unbound_move").domain).toBe("ops");
    expect(domainForDispatch({ sourceType: "auto_dispatch", sourceId: "autopilot:brand_new_unbound_move" })).toBeNull();
  });
});
