/**
 * POST /api/multifamily/underwrite — the multifamily vertical's decision
 * route (Step 0 gap sheet multifamily.md, work items 2+3, bar (b)).
 * FALSIFYING: on pre-slice main the route module does not exist and the
 * kit refuses every multifamily decision.
 *
 * Proves:
 *   - the multifamily_noi scenario is written first, under the
 *     multifamily pack, and the decision cites it;
 *   - the measured op-ex inputs are DERIVED server-side from the org's
 *     property_expenses ledger (summarizeMeasuredOpEx) — caller-supplied
 *     measured values in the body are discarded, never frozen;
 *   - the decision carries the operator's review date (and "no set date"
 *     is an answer, while an unanswered or past date is refused);
 *   - the property lookup is org-scoped; another org's property writes
 *     nothing;
 *   - pack and engine are literals a body cannot steer;
 *   - the kit's ownership guard, unmodified, accepts multifamily_noi
 *     for multifamily and refuses every cross pairing (the mutation
 *     canary: citing a non-declaring engine is refused), writing nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL, type Table } from "drizzle-orm";

const ORG_ID = 42;
const USER_ID = "user_owner";

const h = vi.hoisted(() => ({
  propertyRows: [] as unknown[],
  expenseRows: [] as unknown[],
  selectCount: 0,
  wheres: [] as unknown[],
  calls: [] as string[],
  scenarioReq: null as Record<string, unknown> | null,
  decisionArgs: null as unknown[] | null,
}));

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: (table: Table) => ({
        where: (cond: unknown) => {
          // 2026-12-29: "twelve months ago" is counted in the organization's
          // own time zone, so its row is read too. It is answered by name and
          // left out of the two reads these tests are about.
          if (getTableName(table) === "organizations") return { limit: async () => [{ timezone: "UTC" }] };
          h.wheres.push(cond);
          h.selectCount += 1;
          // First select is the org-scoped property lookup; the second is
          // the property_expenses ledger read.
          return Promise.resolve(h.selectCount === 1 ? h.propertyRows : h.expenseRows);
        },
      }),
    }),
  },
}));
vi.mock("../../server/services/economics/scenarioStore", () => ({
  recordScenario: vi.fn(async (_org: number, req: Record<string, unknown>) => {
    h.calls.push("scenario");
    h.scenarioReq = req;
    return { id: 501, computedAt: new Date(0), body: { metrics: [], assumptions: [] } };
  }),
}));
vi.mock("../../server/services/decisions/decisionStore", () => ({
  recordDecision: vi.fn(async (...args: unknown[]) => {
    h.calls.push("decision");
    h.decisionArgs = args;
    return { id: 901, decidedAt: new Date(0), body: {} };
  }),
}));

const { default: router } = await import("../../server/routes-multifamily-underwriting");
const { recordUnderwrittenDecision } = await import("../../server/services/underwriting/verticalDecision");
const { ScenarioEngineError } = await import("../../shared/economics/scenario");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: ORG_ID };
    req.user = { id: USER_ID };
    next();
  });
  a.use("/api/multifamily", router);
  return a;
}

const inputs = {
  monthlyRentCollectedCents: 1_800_000,
  valuationCents: 90_000_000,
  valuationBasis: "market",
  structureClass: "residential",
  purchasePriceCents: 85_000_000,
  closingCostsCents: 1_000_000,
};
const body = {
  propertyId: 7,
  inputs,
  kind: "acquire",
  choice: "Acquire — NOI on measured expenses at the recorded valuation",
  rationale: "The T-12 is built from the building's own recorded expenses, not a ratio.",
  reviewDueAt: new Date(Date.now() + 45 * 86_400_000).toISOString(),
};
const post = (b: unknown) => request(app()).post("/api/multifamily/underwrite").send(b as object);

/** Three operating rows over two months, $3,600 total → $300/mo measured. */
const LEDGER = [
  { category: "insurance", amountCents: 120_000, isOperating: true, incurredOn: "2026-10-01" },
  { category: "repairs", amountCents: 120_000, isOperating: true, incurredOn: "2026-11-01" },
  { category: "utilities", amountCents: 120_000, isOperating: true, incurredOn: "2026-11-15" },
  // Non-operating rows never count toward measured op-ex.
  { category: "mortgage_interest", amountCents: 900_000, isOperating: false, incurredOn: "2026-11-01" },
];

beforeEach(() => {
  h.propertyRows = [{ id: 7, address: "9 Main St", county: "Harris", state: "TX", apn: "1" }];
  h.expenseRows = LEDGER;
  h.selectCount = 0;
  h.wheres = [];
  h.calls = [];
  h.scenarioReq = null;
  h.decisionArgs = null;
});

describe("POST /api/multifamily/underwrite", () => {
  it("records the multifamily_noi scenario, then a multifamily decision citing it", async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scenarioId: 501, decisionId: 901 });
    expect(h.calls).toEqual(["scenario", "decision"]);
    expect(h.scenarioReq).toMatchObject({ engineId: "multifamily_noi", strategyPackId: "multifamily", subjectId: 7 });

    const [org, decision, , scenarioIds] = h.decisionArgs as [number, Record<string, unknown>, Date, number[]];
    expect(org).toBe(ORG_ID);
    expect(decision).toMatchObject({ strategyPackId: "multifamily", kind: "acquire", actorRef: USER_ID, subjectId: 7, authority: "org_member:multifamily_underwrite" });
    expect(decision.reviewDueAt).toEqual(new Date(body.reviewDueAt));
    expect(scenarioIds).toEqual([501]);
  });

  it("derives the measured op-ex inputs from the ledger — the frozen scenario carries them", async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    const frozen = (h.scenarioReq as { inputs: Record<string, unknown> }).inputs;
    expect(frozen.measuredOpExRowCount).toBe(3);
    expect(frozen.measuredOpExMonthsCovered).toBe(2);
    expect(frozen.measuredOpExMonthlyCents).toBe(30_000);
  });

  it("a caller-supplied measured count is a claim and is discarded, never frozen", async () => {
    const res = await post({
      ...body,
      inputs: { ...inputs, measuredOpExRowCount: 999, measuredOpExMonthsCovered: 12, measuredOpExMonthlyCents: 1 },
    });
    expect(res.status).toBe(200);
    const frozen = (h.scenarioReq as { inputs: Record<string, unknown> }).inputs;
    expect(frozen.measuredOpExRowCount).toBe(3);
    expect(frozen.measuredOpExMonthsCovered).toBe(2);
    expect(frozen.measuredOpExMonthlyCents).toBe(30_000);
  });

  it("an empty ledger freezes a zero row count and NO monthly figure", async () => {
    h.expenseRows = [];
    const res = await post(body);
    expect(res.status).toBe(200);
    const frozen = (h.scenarioReq as { inputs: Record<string, unknown> }).inputs;
    expect(frozen.measuredOpExRowCount).toBe(0);
    expect(frozen.measuredOpExMonthsCovered).toBe(0);
    expect("measuredOpExMonthlyCents" in frozen).toBe(false);
  });

  it("an empty ledger discards even a caller-supplied monthly figure (the discard is load-bearing)", async () => {
    // The auditor's one unpinned combination (PR #944 audit §2d): with no
    // operating rows the derived monthly key is omitted, so without the
    // discard the caller's monthly would survive into the frozen inputs.
    h.expenseRows = [];
    const res = await post({
      ...body,
      inputs: { ...inputs, measuredOpExRowCount: 999, measuredOpExMonthsCovered: 12, measuredOpExMonthlyCents: 1 },
    });
    expect(res.status).toBe(200);
    const frozen = (h.scenarioReq as { inputs: Record<string, unknown> }).inputs;
    expect(frozen.measuredOpExRowCount).toBe(0);
    expect(frozen.measuredOpExMonthsCovered).toBe(0);
    expect("measuredOpExMonthlyCents" in frozen).toBe(false);
  });

  it("the expense read binds the caller's org and the property in the SQL itself", async () => {
    await post(body);
    expect(h.wheres).toHaveLength(2);
    const q = new PgDialect().sqlToQuery(h.wheres[1] as SQL);
    expect(q.sql).toMatch(/"organization_id" = \$\d/);
    expect(q.params).toEqual(expect.arrayContaining([ORG_ID, 7]));
  });

  it("offer, pass and hold are recordable calls too", async () => {
    for (const kind of ["offer", "pass", "hold"] as const) {
      const res = await post({ ...body, kind });
      expect(res.status).toBe(200);
      expect((h.decisionArgs as [number, Record<string, unknown>])[1].kind).toBe(kind);
    }
  });

  it("'no set date' (null) is an answer, recorded as null", async () => {
    const res = await post({ ...body, reviewDueAt: null });
    expect(res.status).toBe(200);
    expect((h.decisionArgs as [number, Record<string, unknown>])[1].reviewDueAt).toBeNull();
  });

  it("another org's property is not found, and nothing is written", async () => {
    h.propertyRows = [];
    const res = await post(body);
    expect(res.status).toBe(404);
    expect(h.calls).toEqual([]);
  });

  it.each([
    ["an unanswered review date", { reviewDueAt: undefined }],
    ["a past review date", { reviewDueAt: new Date(Date.now() - 86_400_000).toISOString() }],
    ["a foreign kind", { kind: "dispose" }],
    ["a rationale too short to grade later", { rationale: "cheap" }],
  ])("refuses %s before anything is written", async (_label, patch) => {
    const res = await post({ ...body, ...patch });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(h.calls).toEqual([]);
  });

  it("pack and engine are literals — a body cannot choose them", async () => {
    const res = await post({ ...body, engineId: "rental_acquisition", strategyPackId: "buy_and_hold" });
    expect(res.status).toBe(200);
    expect(h.scenarioReq).toMatchObject({ engineId: "multifamily_noi", strategyPackId: "multifamily" });
  });
});

describe("POST /api/multifamily/preview — the desk-scoped preview seam", () => {
  const preview = (b: unknown) => request(app()).post("/api/multifamily/preview").send(b as object);

  it("derives measured op-ex server-side and runs the same engine — caller copies discarded", async () => {
    const res = await preview({
      propertyId: 7,
      inputs: { ...inputs, measuredOpExRowCount: 999, measuredOpExMonthsCovered: 12, measuredOpExMonthlyCents: 1 },
    });
    expect(res.status).toBe(200);
    expect(res.body.engineId).toBe("multifamily_noi");
    // The ledger's 3 rows / $300 a month, not the caller's 999 / $0.01:
    // NOI = (18,000 − 300) × 12 = $212,400; with the caller's figures it
    // would be (18,000 − 0.01) × 12 ≈ $215,999.88.
    const noi = (res.body.metrics as Array<{ id: string; value: number | null }>).find((m) => m.id === "annual_noi");
    expect(noi?.value).toBe(21_240_000);
    expect(res.body.inputs.measuredOpExRowCount).toBe(3);
    expect(res.body.inputs.measuredOpExMonthlyCents).toBe(30_000);
    // A preview persists nothing and decides nothing.
    expect(h.calls).toEqual([]);
  });

  it("an empty ledger previews with a zero row count and no monthly figure", async () => {
    h.expenseRows = [];
    const res = await preview({ propertyId: 7, inputs });
    expect(res.status).toBe(200);
    expect(res.body.inputs.measuredOpExRowCount).toBe(0);
    expect("measuredOpExMonthlyCents" in res.body.inputs).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it("another org's property is not found, and nothing is written", async () => {
    h.propertyRows = [];
    const res = await preview({ propertyId: 7, inputs });
    expect(res.status).toBe(404);
    expect(h.calls).toEqual([]);
  });
});

describe("the kit's ownership guard — unmodified, both directions (mutation canary)", () => {
  const kitInput = {
    subjectType: "property" as const,
    subjectId: 7,
    inputs: { ...inputs, measuredOpExRowCount: 3, measuredOpExMonthsCovered: 2, measuredOpExMonthlyCents: 30_000 },
    scenarioLabel: "t",
    kind: "acquire" as const,
    choice: "c",
    rationale: "a rationale",
    actorRef: USER_ID,
    authority: "org_member:test",
    reviewDueAt: null,
  };

  it("accepts multifamily_noi under multifamily", async () => {
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId: "multifamily_noi", strategyPackId: "multifamily" })).resolves.toMatchObject({ decisionId: 901 });
  });

  it.each([
    ["rental_acquisition", "multifamily"],
    ["commercial_underwrite", "multifamily"],
    ["multifamily_noi", "buy_and_hold"],
    ["multifamily_noi", "commercial"],
  ] as const)("refuses %s under %s, writing nothing", async (engineId, strategyPackId) => {
    h.calls = [];
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId, strategyPackId })).rejects.toBeInstanceOf(ScenarioEngineError);
    expect(h.calls).toEqual([]);
  });
});
