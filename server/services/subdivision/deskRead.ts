/**
 * The subdivision decision desk's READ — one function, two callers.
 *
 * `GET /api/subdivision/parcels/:id/desk` (routes-subdivision-decision.ts) and
 * Pax's read-only `get_subdivision_decision` both return exactly this payload,
 * so what Pax says about a parcel's desk is what the desk shows. Everything is
 * a STORED value: the latest buildability screen run, the pursue / pass
 * decisions recorded under the subdivider or developer pack, the pricing locks
 * and how each is graded, and the critical path computed from stored permit
 * gates. Nothing here writes, files with a county, or invents a figure;
 * every query is scoped by the caller's organization id.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import {
  lotPricingRules,
  outcomes,
  permitChecklists,
  permitGates,
  subdivisionScreenRuns,
} from "@shared/schema";
import { computeCriticalPath, type CriticalPathGate } from "@shared/subdivision/criticalPath";
import { clock } from "../../utils/clock";
import { decisionsForSubject } from "../decisions/decisionStore";
import { scenariosForSubject } from "../economics/scenarioStore";

/** The packs this desk records under: subdivider, and developer on the shared desk. */
const DESK_PACKS: ReadonlySet<string> = new Set(["subdivider", "developer"]);

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

/** The slice of an org-loaded property the desk read needs (what `loadOrgProperty` returns). */
export interface DeskProperty {
  id: number;
  address: string | null;
  county: string;
  state: string;
  apn: string;
}

export async function readSubdivisionDesk(organizationId: number, property: DeskProperty) {
  // ── latest screen run ─────────────────────────────────────────────
  const [run] = await db
    .select()
    .from(subdivisionScreenRuns)
    .where(
      and(
        eq(subdivisionScreenRuns.organizationId, organizationId),
        eq(subdivisionScreenRuns.parentParcelId, property.id),
      ),
    )
    .orderBy(desc(subdivisionScreenRuns.createdAt), desc(subdivisionScreenRuns.id))
    .limit(1);
  const latestScreenRun = run
    ? {
        id: run.id,
        createdAt: iso(run.createdAt),
        ruleVersion: run.ruleVersion,
        triggeredCount: run.triggeredCount,
        notDeterminableCount: run.notDeterminableCount,
        headline: (run.result as { headline?: string } | null)?.headline ?? null,
        yieldEstimate: run.yieldEstimate,
      }
    : null;

  // ── decisions (subdivider + developer pursue / pass), newest first ──
  const subjectDecisions = await decisionsForSubject(organizationId, "property", property.id);
  const recorded = subjectDecisions.filter(
    (d) =>
      typeof d.body.strategyPackId === "string" &&
      DESK_PACKS.has(d.body.strategyPackId) &&
      (d.body.kind === "pursue" || d.body.kind === "pass"),
  );
  const graded = new Set<number>();
  if (recorded.length > 0) {
    const rows = await db
      .select({ decisionSnapshotId: outcomes.decisionSnapshotId })
      .from(outcomes)
      .where(
        and(
          eq(outcomes.organizationId, organizationId),
          inArray(outcomes.decisionSnapshotId, recorded.map((d) => d.id)),
        ),
      );
    for (const r of rows) graded.add(r.decisionSnapshotId);
  }
  const decisions = recorded.map((d) => ({
    id: d.id,
    decidedAt: d.decidedAt.toISOString(),
    kind: d.body.kind,
    choice: d.body.choice,
    rationale: d.body.rationale,
    reviewDueAt: iso(d.body.reviewDueAt),
    scenarioIds: d.body.scenarios.map((s) => s.scenarioId),
    hasOutcome: graded.has(d.id),
  }));

  // ── pricing locks: shown as what they are, never regraded ─────────
  // Each lock's own snapshot decides its state. A snapshot that cites a
  // scenario is graded (on the parent position, coarsely); one that does
  // not — a pre-2026-11 lock, or a lock saved with no feasibility
  // scenario on file — stays an ungraded pricing act.
  const lockRows = await db
    .select()
    .from(lotPricingRules)
    .where(and(eq(lotPricingRules.organizationId, organizationId), eq(lotPricingRules.parentParcelId, property.id)))
    .orderBy(desc(lotPricingRules.lockedAt));
  const lockSnapshots = new Map(
    subjectDecisions
      .filter(
        (d) => d.body.kind === "price" && typeof d.body.strategyPackId === "string" && DESK_PACKS.has(d.body.strategyPackId),
      )
      .map((d) => [d.id, d] as const),
  );
  const lockSnapshotIds = [...lockSnapshots.keys()];
  const lockGraded = new Set<number>();
  if (lockSnapshotIds.length > 0) {
    const rows = await db
      .select({ decisionSnapshotId: outcomes.decisionSnapshotId })
      .from(outcomes)
      .where(and(eq(outcomes.organizationId, organizationId), inArray(outcomes.decisionSnapshotId, lockSnapshotIds)));
    for (const r of rows) lockGraded.add(r.decisionSnapshotId);
  }
  const pricingLocks = lockRows
    .filter((r) => r.lockedGrid !== null && r.lockedGrid !== undefined)
    .map((r) => {
      const grid = r.lockedGrid ?? [];
      const base = {
        id: r.id,
        lockedAt: iso(r.lockedAt),
        lotCount: grid.length,
        totalAskingCents: grid.reduce((s, l) => s + Number(l.askingPriceCents ?? 0), 0),
        decisionSnapshotId: r.lockedDecisionSnapshotId,
      };
      const snap = r.lockedDecisionSnapshotId !== null ? lockSnapshots.get(r.lockedDecisionSnapshotId) : undefined;
      if (snap && snap.body.scenarios.length > 0) {
        return {
          ...base,
          grading: "graded_on_parent_position" as const,
          gradingNote:
            "Graded on the parent position (sold / abandoned), not lot by lot: this lock's record cites the parcel's feasibility scenario; lot-level sell-through is not captured by the outcome vocabulary.",
          scenarioIds: snap.body.scenarios.map((x) => x.scenarioId),
          reviewDueAt: iso(snap.body.reviewDueAt),
          hasOutcome: lockGraded.has(snap.id),
        };
      }
      return {
        ...base,
        grading: "ungraded_pricing_act" as const,
        gradingNote:
          "A pricing act, not an outcome-graded decision: the lock's record cites no scenario and carries no review date, by design (package §6.2).",
      };
    });

  // ── critical path against the newest decision's stated timeline ───
  const newest = decisions[0] ?? null;
  let timelineP50Days: number | null = null;
  let timelineP90Days: number | null = null;
  if (newest && newest.scenarioIds.length > 0) {
    const stored = await scenariosForSubject(organizationId, "property", property.id);
    const cited = stored.find((s) => newest.scenarioIds.includes(s.id));
    const inputs = (cited?.body.inputs ?? {}) as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    timelineP50Days = num(inputs.timelineP50Days);
    timelineP90Days = num(inputs.timelineP90Days);
  }

  const gateRows = await db
    .select({
      gateKey: permitGates.gateKey,
      label: permitGates.label,
      sequence: permitGates.sequence,
      status: permitGates.status,
      expectedReturnAt: permitGates.expectedReturnAt,
    })
    .from(permitGates)
    .innerJoin(permitChecklists, eq(permitChecklists.id, permitGates.checklistId))
    .where(
      and(
        eq(permitGates.organizationId, organizationId),
        eq(permitChecklists.organizationId, organizationId),
        eq(permitChecklists.parentParcelId, property.id),
      ),
    )
    .orderBy(asc(permitGates.sequence));
  const gates: CriticalPathGate[] = gateRows.map((g) => ({
    gateKey: g.gateKey,
    label: g.label,
    sequence: g.sequence,
    status: g.status,
    expectedReturnAt: g.expectedReturnAt ? String(g.expectedReturnAt).slice(0, 10) : null,
  }));

  const criticalPath = computeCriticalPath({
    asOf: clock.now().toISOString(),
    decision: newest
      ? { recordedAt: newest.decidedAt, kind: newest.kind, timelineP50Days, timelineP90Days }
      : null,
    gates,
  });


  return {
    property: {
      id: property.id,
      address: property.address,
      county: property.county,
      state: property.state,
      apn: property.apn,
    },
    latestScreenRun,
    decisions,
    pricingLocks,
    criticalPath,
  };
}
