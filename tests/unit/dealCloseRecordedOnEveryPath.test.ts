/**
 * DEFECT-0244 — what a deal's close records (the outcome snapshot, the AVM
 * pairing, and the sale: valuation-training row plus market-network
 * contribution) ran in `PUT /api/deals/:id` only, so a close by advance-stage,
 * a bulk move, the undo, a workflow, Pax or title closing recorded nothing.
 *
 * It now has ONE producer, `server/services/dealCloseEvidence.ts`, called from
 * ONE place: the deal repository's transition hook,
 * `recordDealTransitionEvidence`, which dealTransitionEvidenceEverywhere.test.ts
 * pins on every writer of the deals table.
 *
 * The residue — calibration, the lead-scoring conversion, first_deal_closed,
 * the deal_won telemetry row, the pattern fingerprint and the referral share
 * moment — was still PUT-only after that, and moved into the same producer.
 * The team webhook (`deal_closed`) was the last PUT-only effect: it moved
 * into the producer on the founder's 2026-12-11 ruling — it fires on EVERY
 * close, bulk included.
 * Two of them also have a deliberate MANUAL entry point a user calls on one
 * deal (`POST /api/ml/record-outcome`, `POST /api/deal-patterns/extract/:id`);
 * those are named below, not wildcarded.
 *
 * The population is every TypeScript file under server/. A second producer of
 * any of these shapes, anywhere, is what fails, including one reintroduced
 * into a single route. The real-DB proof that the
 * bulk path and `updateDeal` now record is
 * dealCloseRecordedOnEveryPath.realdb.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const H = vi.hoisted(() => ({ calls: [] as Array<[number, number, string]>, retracted: [] as string[] }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/dealCloseEvidence", () => ({
  recordDealCloseEvidenceAsync: (o: number, d: number, outcome: string) => void H.calls.push([o, d, outcome]),
}));
vi.mock("../../server/services/activation", () => ({ recordActivationEventAsync: () => undefined }));
// Leaving closed retracts through THE joint retraction (training label AND
// market-network contribution, DEFECT-0235).
vi.mock("../../server/services/marketNetworkContributor", () => ({
  closedSaleDealKey: (o: number, d: number) => `key-${o}-${d}`,
  retractClosedSale: async (o: number, d: number) => void H.retracted.push(`${o}:${d}`),
}));

const SERVER = path.resolve(__dirname, "../../server");
const PRODUCER = "services/dealCloseEvidence.ts";

function serverFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) serverFiles(p, out);
    else if (/\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * The shapes a close's recording takes, and every file allowed to produce each.
 * Each is a CALL or a literal, never a declaration.
 */
const SHAPES: Array<[string, RegExp, string[]]> = [
  ["deal_outcome snapshot", /snapshotType:\s*["'`]deal_outcome["'`]/, [PRODUCER]],
  ["market-network contribution", /(?<!function\s)\bcontributeClosedDealToNetwork\s*\(/, [PRODUCER]],
  ["closed-sale training row", /dedupeKey:\s*`deal:\$\{/, [PRODUCER]],
  ["lead-scoring close conversion", /\brecordConversion\s*\([^;]*?["'`]deal_closed["'`]/, [PRODUCER]],
  ["first_deal_closed activation", /eventName:\s*["'`]first_deal_closed["'`]/, [PRODUCER]],
  ["deal_won telemetry row", /outcomeType:\s*["'`]deal_won["'`]/, [PRODUCER]],
  ["referral share moment", /(?<!function\s)\brecordReferralShareMoment\s*\(/, [PRODUCER]],
  // Manual: a user extracts one closed deal's pattern on request.
  ["pattern fingerprint", /(?<!async\s)\brecordPatternFromClosedDeal\s*\(/, [PRODUCER, "routes-deal-patterns.ts"]],
  // Manual: POST /api/ml/record-outcome. The calibration loop's onDealClosed,
  // not paxMemoryTriggers' unrelated function of the same name.
  ["calibration outcome", /outcomeCalibrationLoop[\s\S]*\bonDealClosed\s*\(/, [PRODUCER, "routes-platform-features.ts"]],
  // The team webhook: only the producer fires deal_closed. The dispatcher's
  // other events (big_lead_arrived, offer_pending_approval) keep their own
  // callers and are not this shape.
  ["team webhook deal_closed", /(?<!function\s)\bdispatchTeamEvent\s*\([^,]*,\s*["'`]deal_closed["'`]/, [PRODUCER]],
];

function producersOf(files: string[], re: RegExp): string[] {
  return files
    .filter((f) => re.test(stripComments(fs.readFileSync(f, "utf8"))))
    .map((f) => path.relative(SERVER, f).split(path.sep).join("/"))
    .sort();
}

describe("a deal close is recorded by one producer, reached from the repository", () => {
  const files = serverFiles(SERVER);

  it("reads a real population (vacuity floor)", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.some((f) => f.endsWith(path.join("server", "routes-deals.ts")))).toBe(true);
  });

  for (const [name, re, allowed] of SHAPES) {
    it(`a ${name} is produced only by ${allowed.join(" and ")}`, () => {
      // Exactly the allowed set: a missing member would mean the shape stopped matching it.
      expect(producersOf(files, re)).toEqual([...allowed].sort());
    });
  }

  it("the PUT route records none of it (the move is a move, not a copy)", () => {
    const route = stripComments(fs.readFileSync(path.join(SERVER, "routes-deals.ts"), "utf8"));
    for (const [, re] of SHAPES) expect(re.test(route)).toBe(false);
  });

  it("the producer is called only from the repository's transition hook", () => {
    expect(producersOf(files, /\brecordDealCloseEvidence(Async)?\s*\(/).filter((f) => f !== PRODUCER)).toEqual([
      "services/dealLifecycleEvents.ts",
    ]);
  });

  it("each shape catches a producer planted in a route (canary)", () => {
    // One per shape, in SHAPES order, in the form the route used to write it.
    const planted = [
      `recordSnapshotAsync({ snapshotType: "deal_outcome", subjectType: "deal" });`,
      `void contributeClosedDealToNetwork(deal.id, org.id);`,
      "await acreOSValuation.recordTransactionForTraining(o, t, \"medium\", { dedupeKey: `deal:${k}` });",
      `await leadScoringService.recordConversion(property.sellerId, org.id, "deal_closed", {\n  dealValue,\n});`,
      `recordActivationEventAsync({ orgId: org.id, userId, eventName: "first_deal_closed" });`,
      `db.insert(outcomeTelemetry).values({ organizationId: org.id, outcomeType: "deal_won" });`,
      `.then(({ recordReferralShareMoment }) => recordReferralShareMoment(org.id))`,
      `dealPatternCloningService.recordPatternFromClosedDeal(org.id, deal.id).catch(() => {});`,
      `import("./services/outcomeCalibrationLoop").then(({ onDealClosed }) => onDealClosed(org.id, dealId, "won"));`,
      `await dispatchTeamEvent(org.id, "deal_closed", { title: "Deal closed" });`,
    ];
    expect(planted).toHaveLength(SHAPES.length);
    SHAPES.forEach(([, re], i) => {
      expect(re.test(stripComments(planted[i]))).toBe(true);
      expect(re.test(stripComments(`// ${planted[i]}`))).toBe(false);
    });
    const byName = (n: string) => SHAPES.find(([name]) => name === n)![1];
    // Declarations are not producers.
    expect(byName("market-network contribution").test("export async function contributeClosedDealToNetwork(")).toBe(false);
    expect(byName("referral share moment").test("export async function recordReferralShareMoment(orgId: number)")).toBe(false);
    expect(byName("pattern fingerprint").test("  async recordPatternFromClosedDeal(\n    organizationId: number,")).toBe(false);
    // paxMemoryTriggers' own onDealClosed is not the calibration loop's.
    expect(byName("calibration outcome").test(`export async function onDealClosed(orgId: number) {}\nawait onDealClosed(1);`)).toBe(false);
    // A lead conversion of another kind is not a close's.
    expect(byName("lead-scoring close conversion").test(`recordConversion(lead.id, org.id, "responded");`)).toBe(false);
    // The dispatcher's own declaration is not a producer, and neither is a
    // dispatch of another event.
    expect(byName("team webhook deal_closed").test("export async function dispatchTeamEvent(")).toBe(false);
    expect(byName("team webhook deal_closed").test(`dispatchTeamEvent(org.id, "big_lead_arrived", {});`)).toBe(false);
  });
});

describe("the transition hook records a close or a cancel, once, on a real transition", () => {
  beforeEach(() => {
    H.calls.length = 0;
    H.retracted.length = 0;
  });
  // The hook imports its producer lazily; wait for the calls, never a fixed sleep.
  const settle = (n: number) => vi.waitFor(() => expect(H.calls.length).toBe(n), { timeout: 5000 });

  it("into closed is closed_won; into cancelled is closed_lost", async () => {
    const { recordDealTransitionEvidence } = await import("../../server/services/dealLifecycleEvents");
    // One at a time: concurrent lazy imports of a vi.mock'ed module can resolve
    // the later one to the real module (a test-harness artifact, not product).
    recordDealTransitionEvidence(5, { status: "in_escrow" }, { id: 9, status: "closed" });
    await settle(1);
    recordDealTransitionEvidence(5, { status: "accepted" }, { id: 10, status: "cancelled" });
    await settle(2);
    expect(H.calls).toEqual([
      [5, 9, "closed_won"],
      [5, 10, "closed_lost"],
    ]);
  });

  it("no transition, no pre-image, or a move elsewhere records nothing", async () => {
    const { recordDealTransitionEvidence } = await import("../../server/services/dealLifecycleEvents");
    recordDealTransitionEvidence(5, { status: "closed" }, { id: 9, status: "closed" });
    recordDealTransitionEvidence(5, null, { id: 9, status: "closed" });
    recordDealTransitionEvidence(5, { status: "accepted" }, { id: 9, status: "in_escrow" });
    // A positive control after them: once it lands, anything they queued has too.
    recordDealTransitionEvidence(5, { status: "in_escrow" }, { id: 77, status: "closed" });
    await settle(1);
    expect(H.calls).toEqual([[5, 77, "closed_won"]]);
  });

  it("leaving closed still retracts and records no new close", async () => {
    const { recordDealTransitionEvidence } = await import("../../server/services/dealLifecycleEvents");
    recordDealTransitionEvidence(5, { status: "closed" }, { id: 9, status: "deleted" });
    recordDealTransitionEvidence(5, { status: "in_escrow" }, { id: 78, status: "closed" });
    await settle(1);
    await vi.waitFor(() => expect(H.retracted).toEqual(["5:9"]), { timeout: 5000 });
    expect(H.calls).toEqual([[5, 78, "closed_won"]]);
    expect(H.retracted).toEqual(["5:9"]);
  });
});
