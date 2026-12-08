/**
 * The notes and tax desk legs — rehearsed on a real database through the
 * journey-proof harness.
 *
 * The notes and tax specs are staging specs (no realdb route set), so the
 * rest of their legs are walked on staging only. Their DESK legs are new
 * (bar (a) asked each walk to carry a desk step), and a new leg should not
 * reach staging as an unrun hypothesis: this test runs the exact step objects
 * the specs export — not copies — against the real underwriting and decisions
 * routes on a database built from this repository.
 *
 * Each rehearsal is a minimal walk: the desk leg, plus (for tax) one fixture
 * step that stands in for the earlier max-bid leg's stored figure, plus a Pax
 * leg declared blocked because Pax is not part of this rehearsal. The walk is
 * therefore PARTIAL by construction; what this test asserts is that the desk
 * leg PASSES and that nothing is sent.
 *
 * NO SEND: the email transport is a spy that must never be called.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { runWalk } from "./runner";
import { validateWalkSpec } from "./walk-spec";
import type { WalkSpec, WalkStep } from "./walk-spec";
import { RealDbDriver } from "./drivers/realdb";
import { notesWalk } from "./specs/notes";
import { taxWalk } from "./specs/tax";

useRealDb("deskSteps.harness.test.ts");

const sent = vi.hoisted(() => ({ emails: 0 }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({
  sendEmail: vi.fn(async () => {
    sent.emails += 1;
    return { success: true };
  }),
}));

function stepOf(spec: WalkSpec, id: string): WalkStep {
  const step = spec.steps.find((s) => s.id === id);
  if (!step) throw new Error(`${spec.id} has no step ${id}`);
  return step;
}

const paxNotRehearsed: WalkStep = {
  id: "pax-not-rehearsed",
  title: "Pax — not part of this rehearsal",
  kind: "pax",
  how: "Not run: this rehearsal covers the desk leg only.",
  mustObserve: "Nothing; the full walk exercises Pax on staging.",
  paxState: "blocked",
  paxBlockedReason: "This rehearsal covers the desk leg only; the full walk's Pax leg runs on staging.",
  async run() {
    return { observed: {} };
  },
};

function deskWalk(spec: WalkSpec, mount: { module: string; at: string }, steps: WalkStep[]): WalkSpec {
  return {
    ...spec,
    id: `${spec.id}-desk`,
    realdbRoutes: [
      { kind: "router", module: mount.module, mount: mount.at },
      { kind: "router", module: "../../../server/routes-decisions", mount: "/api/decisions" },
    ],
    cleanupTables: ["outcomes", "decision_snapshots", "scenarios", "properties"],
    steps: [...steps, paxNotRehearsed],
  };
}

describe.runIf(realDbAvailable)("the notes and tax desk legs — rehearsed on a real database", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("the notes desk leg prices the pipeline note and records a gradeable note_investor decision", async () => {
    const desk = stepOf(notesWalk, "desk-decision");
    const spec = deskWalk(notesWalk, { module: "../../../server/routes-note-underwriting", at: "/api/note-investor" }, [desk]);
    expect(validateWalkSpec(spec)).toEqual([]);

    const report = await runWalk(spec, new RealDbDriver({ sentCount: () => sent.emails }));
    const leg = report.steps.find((s) => s.id === "desk-decision");
    expect(leg?.status, JSON.stringify(leg)).toBe("pass");
    const observed = leg?.observed as Record<string, unknown>;
    expect(observed.strategyPackId).toBe("note_investor");
    expect(typeof observed.maxAllowableOfferCents).toBe("number");
    expect(observed.maxAllowableOfferCents as number).toBeLessThan(4_800_000);
    expect(observed.maxAllowableOfferCents as number).toBeGreaterThanOrEqual(3_500_000);
    expect(report.sentCount, "the desk leg sends nothing").toBe(0);
  });

  it("the tax desk leg answers the same max bid the screen recorded, as a gradeable tax_lien_deed decision", async () => {
    // Stands in for case-a-triage-maxbid, which pins this exact figure
    // ($63,550) against the same stated stack on staging.
    const recordedMaxBid: WalkStep = {
      id: "max-bid-recorded",
      title: "Fixture — the max bid the screen leg records",
      kind: "observe",
      how: "Stores the figure case-a-triage-maxbid pins (6,355,000 cents) for the desk leg to compare against.",
      mustObserve: "Nothing; fixture.",
      async run(ctx) {
        ctx.store("maxBidCents", 6_355_000);
        return { observed: { maxBidCents: 6_355_000 } };
      },
    };
    const desk = stepOf(taxWalk, "case-a-desk-decision");
    const spec = deskWalk(taxWalk, { module: "../../../server/routes-tax-underwriting", at: "/api/tax-lien" }, [recordedMaxBid, desk]);
    expect(validateWalkSpec(spec)).toEqual([]);

    const report = await runWalk(spec, new RealDbDriver({ sentCount: () => sent.emails }));
    const leg = report.steps.find((s) => s.id === "case-a-desk-decision");
    expect(leg?.status, JSON.stringify(leg)).toBe("pass");
    const observed = leg?.observed as Record<string, unknown>;
    expect(observed.strategyPackId).toBe("tax_lien_deed");
    expect(observed.maxAllowableOfferCents).toBe(6_355_000);
    expect(observed.matchesRecordedMaxBid).toBe(true);
    expect(report.sentCount, "the desk leg sends nothing").toBe(0);
  });
});
