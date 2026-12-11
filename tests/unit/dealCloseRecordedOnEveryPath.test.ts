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
 * The population is every TypeScript file under server/. A second producer of
 * a deal-outcome snapshot or a closed-deal sale, anywhere, is what fails,
 * including one reintroduced into a single route. The real-DB proof that the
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
vi.mock("../../server/services/marketNetworkContributor", () => ({ closedSaleDealKey: (o: number, d: number) => `key-${o}-${d}` }));
vi.mock("../../server/services/acreOSValuation", () => ({
  acreOSValuation: { retractTrainingTransaction: async (_o: number, k: string) => void H.retracted.push(k) },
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

/** The three shapes a close's recording takes. Each is a CALL or a literal, never a declaration. */
const SHAPES: Array<[string, RegExp]> = [
  ["deal_outcome snapshot", /snapshotType:\s*["'`]deal_outcome["'`]/],
  ["market-network contribution", /(?<!function\s)\bcontributeClosedDealToNetwork\s*\(/],
  ["closed-sale training row", /dedupeKey:\s*`deal:\$\{/],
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

  for (const [name, re] of SHAPES) {
    it(`only ${PRODUCER} produces a ${name}`, () => {
      // Exactly the producer: empty would mean the shape stopped matching it.
      expect(producersOf(files, re)).toEqual([PRODUCER]);
    });
  }

  it("the producer is called only from the repository's transition hook", () => {
    expect(producersOf(files, /\brecordDealCloseEvidence(Async)?\s*\(/).filter((f) => f !== PRODUCER)).toEqual([
      "services/dealLifecycleEvents.ts",
    ]);
  });

  it("each shape catches a producer planted in a route (canary)", () => {
    const planted = [
      `recordSnapshotAsync({ snapshotType: "deal_outcome", subjectType: "deal" });`,
      `void contributeClosedDealToNetwork(deal.id, org.id);`,
      "await acreOSValuation.recordTransactionForTraining(o, t, \"medium\", { dedupeKey: `deal:${k}` });",
    ];
    SHAPES.forEach(([, re], i) => {
      expect(re.test(stripComments(planted[i]))).toBe(true);
      expect(re.test(stripComments(`// ${planted[i]}`))).toBe(false);
    });
    expect(SHAPES[1][1].test("export async function contributeClosedDealToNetwork(")).toBe(false);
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
    await vi.waitFor(() => expect(H.retracted).toEqual(["deal:key-5-9"]), { timeout: 5000 });
    expect(H.calls).toEqual([[5, 78, "closed_won"]]);
    expect(H.retracted).toEqual(["deal:key-5-9"]);
  });
});
