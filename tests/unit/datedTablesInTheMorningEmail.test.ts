/**
 * The founder's morning email names rates that are running out, and says
 * nothing when none are. A check that fails is "not measured", and the email
 * still goes out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sent: [] as Array<{ briefingParagraphs: string[] }>,
  rows: [] as Array<{ place: string; effectiveThrough: string; citation: string }>,
  fail: false,
}));

vi.mock("../../server/db", () => {
  const chain = () => {
    const p: Record<string, unknown> = {};
    for (const k of ["from", "where"]) p[k] = () => p;
    p.limit = async () => [];
    p.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej);
    return p;
  };
  return { db: { select: chain, insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }) } };
});
vi.mock("../../server/services/emailRegistry", () => ({
  sendRegisteredEmail: async (_key: string, data: { briefingParagraphs: string[] }) => { h.sent.push(data); },
}));
vi.mock("../../server/services/jobSupervisor", () => ({ jobSupervisor: { getSummary: () => ({ healthy: 1, degraded: 0, failed: 0, unknown: 0 }) } }));
vi.mock("../../server/services/systemActivityLogger", () => ({ logActivity: async () => undefined }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
vi.mock("../../server/services/aiSpendGuard", () => ({ meteredChatCompletion: async () => ({ choices: [] }) }));
vi.mock("../../server/services/vendorCredentialExpiry", () => ({ imminentCredentialExpiries: () => [], EXPIRY_PAGE_THRESHOLDS: [] }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/founder/founderWeek", () => ({ computeFounderWeek: async () => { throw new Error("not under test"); } }));
vi.mock("../../server/services/founder/nightlySelfTest", () => ({ readNightlySelfTest: async () => ({ status: "not_measured", reason: "not under test" }) }));
// Far-off years, so only the row each test names can be running out.
vi.mock("../../server/services/taxOptimizer", () => ({ TAX_TABLE_YEARS: [2098] }));
vi.mock("../../server/services/founder/taxRules", () => ({ SUPPORTED_TAX_YEARS: [2098] }));
vi.mock("../../shared/regulatory/transferTax", () => ({
  datedTransferTaxRules: () => {
    if (h.fail) throw new Error("boom");
    return h.rows;
  },
}));

const env = { one: process.env.FOUNDER_EMAIL, many: process.env.FOUNDER_EMAILS };
beforeEach(() => {
  process.env.FOUNDER_EMAIL = "founder@example.test";
  delete process.env.FOUNDER_EMAILS;
  Object.assign(h, { rows: [], fail: false });
  h.sent.length = 0;
  vi.resetModules();
});
afterEach(() => {
  if (env.one === undefined) delete process.env.FOUNDER_EMAIL;
  else process.env.FOUNDER_EMAIL = env.one;
  if (env.many !== undefined) process.env.FOUNDER_EMAILS = env.many;
});

async function rates(): Promise<string[]> {
  const { sendDailyBriefing } = await import("../../server/services/founderBriefing");
  await sendDailyBriefing();
  expect(h.sent).toHaveLength(1);
  return h.sent[0].briefingParagraphs.filter((p) => /rates/i.test(p));
}

describe("rates running out, in the morning email", () => {
  it("names each one and when it ends", async () => {
    h.rows = [{ place: "WA", effectiveThrough: "2026-12-31", citation: "RCW 82.45.060" }];
    expect(await rates()).toEqual([
      "Rates to renew: WA transfer-tax rates ran out on 2026-12-31. Until they are, the app gives no figure for those dates, or says which year's rules it used.",
    ]);
  });

  it("says nothing when none are", async () => {
    h.rows = [{ place: "VT", effectiveThrough: "2098-06-30", citation: "32 V.S.A. § 9602" }];
    expect(await rates()).toEqual([]);
  });

  it("a check that fails is not measured, and the email still goes", async () => {
    h.fail = true;
    expect(await rates()).toEqual(["Rates to renew: not measured — the check failed this morning."]);
  });
});
