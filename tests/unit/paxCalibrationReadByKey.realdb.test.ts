/**
 * RW-P2 M-1: the lead-score calibration reaches Pax's prompt whatever else the
 * org's `agent_memory` holds. Proved on a REAL database.
 *
 * The chat used to read the org's newest three `agent_memory` rows and take the
 * first one typed `calibration`. The response-quality scorer writes a row after
 * most Pax answers, and `price_accuracy_by_county` is also typed `calibration`
 * with no buckets, so the real calibration was routinely out of the window or
 * shadowed (desk GO 7901123722 on plan 7900867665). It is now read by key.
 *
 * Each case seeds the crowding rows the old window lost it to, written AFTER
 * the calibration so they are newer, and checks the buckets come through.
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxCalibrationReadByKey");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tag = `pcal_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("Pax reads the lead-score calibration by its key (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let mod: typeof import("../../server/services/pax/calibrationContext");
  const orgIds: number[] = [];

  const newOrg = async (side: string) => {
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Cal ${side} ${tag}`, slug: `cal-${side}-${tag}`, ownerId: `cal-${side}-${tag}` })
      .returning();
    orgIds.push(org.id);
    return org.id as number;
  };

  // Rows are inserted with explicit, increasing createdAt so "newer" is not left to clock resolution.
  let tick = Date.now() - 3_600_000;
  const memory = async (organizationId: number, row: Record<string, unknown>) => {
    tick += 1000;
    await db.insert(schema.agentMemory).values({
      organizationId,
      agentType: "pax",
      memoryType: "fact",
      key: "x",
      value: {},
      createdAt: new Date(tick),
      ...row,
    });
  };

  const calibration = (organizationId: number, rate = 0.42) =>
    memory(organizationId, {
      memoryType: "calibration",
      key: "lead_score_calibration",
      value: {
        buckets: [
          { range: "80-100", expectedRate: 0.3, actualRate: rate, delta: rate - 0.3, sampleSize: 12 },
          { range: "0-20", expectedRate: 0.02, actualRate: 0.5, delta: 0.48, sampleSize: 2 },
        ],
      },
    });

  const crowd = async (organizationId: number) => {
    // What actually lands after the nightly run: quality patterns from Pax answers...
    for (let i = 0; i < 4; i++) {
      await memory(organizationId, {
        memoryType: i % 2 ? "failure_pattern" : "success_pattern",
        key: "response_quality_pattern",
        value: { score: i % 2 ? 4 : 9 },
      });
    }
    // ...and the price-accuracy snapshot, also typed calibration, with no buckets.
    await memory(organizationId, {
      memoryType: "calibration",
      key: "price_accuracy_by_county",
      value: { counties: [] },
    });
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    mod = await import("../../server/services/pax/calibrationContext");
  }, 60_000);

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    await db.delete(schema.agentMemory).where(inArray(schema.agentMemory.organizationId, orgIds)).catch(() => undefined);
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds)).catch(() => undefined);
  }, 60_000);

  it("control: with nothing newer, the calibration reaches the prompt", async () => {
    const org = await newOrg("control");
    await calibration(org);
    const ctx = await mod.loadLeadScoreCalibrationContext(org);
    expect(ctx).toContain("LEAD SCORE CALIBRATION");
    expect(ctx).toContain("Score 80-100: actual conversion rate 42.0% (expected 30.0%, n=12)");
  });

  it("newer quality patterns and the price-accuracy snapshot do not displace it", async () => {
    const org = await newOrg("crowded");
    await calibration(org);
    await crowd(org);
    const ctx = await mod.loadLeadScoreCalibrationContext(org);
    expect(ctx).toContain("Score 80-100: actual conversion rate 42.0% (expected 30.0%, n=12)");
  });

  it("a bucket with too few outcomes is left out", async () => {
    const org = await newOrg("thin");
    await calibration(org);
    const ctx = await mod.loadLeadScoreCalibrationContext(org);
    expect(ctx).not.toContain("Score 0-20");
  });

  it("another org's calibration never reaches this org's prompt", async () => {
    const mine = await newOrg("mine");
    const theirs = await newOrg("theirs");
    await calibration(theirs, 0.77);
    expect(await mod.loadLeadScoreCalibrationContext(mine)).toBe("");
    await calibration(mine, 0.42);
    const ctx = await mod.loadLeadScoreCalibrationContext(mine);
    expect(ctx).toContain("42.0%");
    expect(ctx).not.toContain("77.0%");
  });

  it("a calibration stored under another agent's name is not Pax's", async () => {
    const org = await newOrg("agent");
    await memory(org, {
      agentType: "research",
      memoryType: "calibration",
      key: "lead_score_calibration",
      value: { buckets: [{ range: "80-100", expectedRate: 0.3, actualRate: 0.9, sampleSize: 50 }] },
    });
    expect(await mod.loadLeadScoreCalibrationContext(org)).toBe("");
  });

  it("the writer stores the calibration under the key the reader reads", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(
      fs.readFileSync(path.resolve(__dirname, "../../server/services/outcomeAnalyzer.ts"), "utf8"),
    );
    expect(src).toMatch(/import\s*\{[^}]*LEAD_SCORE_CALIBRATION_KEY[^}]*\}\s*from\s*["']\.\/pax\/calibrationContext["']/);
    expect(src).toMatch(/"calibration",\s*LEAD_SCORE_CALIBRATION_KEY,/);
    expect(src).not.toContain('"lead_score_calibration"');
    const exec = stripComments(
      fs.readFileSync(path.resolve(__dirname, "../../server/ai/executive.ts"), "utf8"),
    );
    // Both prompt builders consume the canonical reader; the windowed reader is gone.
    expect(exec.match(/await loadLeadScoreCalibrationContext\(org\.id\)/g)?.length).toBe(2);
    expect(exec).not.toMatch(/function loadCalibrationContext/);
  });
});
