/**
 * Agent-Investor — the support drill set for bar item (e), deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/agent-investor-support-drills.md. Every leg runs
 * the REAL code the product runs: the real deal routes (registerDealRoutes),
 * the real commission routes (registerOrganizationRoutes), the real
 * commission service with its sealed store, and the real support read. Only
 * the data source is mocked: `db` keeps the organization_integrations rows by
 * provider (so what the close seam writes is what the summary reads back),
 * the active team roster, and every write; `storage` holds one deal. The
 * clock is pinned to 2026-12-19.
 *
 *   Drill 1 (money moment): "My deal closed on the board and no commission
 *   shows." With the org's own rates and split saved through the real
 *   routes, closing the deal on the Kanban path (PATCH stage) and on the
 *   swipe path (advance-stage) each records the commission, and the summary
 *   reads back the walked figures to the cent: gross 960000¢ on a $320,000
 *   sale at 3%, franchise 57600¢, transaction fee 49500¢, agent net 582180¢.
 *   A rate or split outside its range is refused in words and nothing is
 *   saved.
 *
 *   Drill 2 (stuck moment): "I paid Avery, but it still says owed." A partial
 *   payment marks the record partial and lowers what is outstanding; the
 *   rest marks it paid; a zero, negative or fractional payment is refused
 *   naming paidCents and changes nothing. With no rates saved, the close
 *   still succeeds and nothing is recorded: no default rate, no tier.
 *
 *   Drill 3 ("Pax told me X"): "Pax said commissions aren't tracked" (the
 *   walk's AI-DEF-3). The support read get_commission_summary_view returns
 *   the recorded figures in exact dollars and cents, says a commission is a
 *   record and RangeMeridian moves no money, says so when no rates are saved or
 *   nothing is recorded, and refuses a year it cannot read.
 *
 *   Drill 4 (data-wrong): an own-book close records no commission; a book tag
 *   the close seam does not understand and an assignee who is not an active
 *   member of this account are refused in words, writing nothing; a deal
 *   closed twice across paths carries one record.
 *
 * Fixtures are synthetic (`AI-*` labels, org id 198 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = resolve(__dirname, "../..");

const H = vi.hoisted(() => {
  process.env.ENCRYPTION_KEY ||= "0".repeat(64);
  process.env.FIELD_ENCRYPTION_KEY ||= "0".repeat(64);
  return {
    integ: {} as Record<string, Record<string, unknown>>,
    lastProvider: null as string | null,
    nextId: 1,
    members: [] as Array<Record<string, unknown>>,
    writes: [] as string[],
    deal: undefined as Record<string, unknown> | undefined,
    dealUpdates: [] as Array<Record<string, unknown>>,
  };
});

const PROVIDERS = ["commission_config", "commission_records", "commission_split_config"];

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { getTableName } = await import("drizzle-orm");
  /** Walk a drizzle WHERE for a provider string and the bound parameter values. */
  const inspect = (where: unknown) => {
    let provider: string | null = null;
    const params: unknown[] = [];
    const seen = new Set<unknown>();
    const stack: unknown[] = [where];
    while (stack.length) {
      const v = stack.pop();
      if (typeof v === "string" && PROVIDERS.includes(v)) provider = v;
      if (!v || typeof v !== "object" || seen.has(v)) continue;
      seen.add(v);
      if ((v as any).constructor?.name === "Param") params.push((v as any).value);
      for (const child of Object.values(v as Record<string, unknown>)) stack.push(child);
    }
    return { provider, params };
  };
  const read = () => {
    let table = "";
    let where: unknown;
    const rows = () => {
      if (table === "organization_integrations") {
        const { provider } = inspect(where);
        H.lastProvider = provider;
        const row = provider ? H.integ[provider] : undefined;
        return row ? [row] : [];
      }
      if (table === "team_members") {
        const nums = inspect(where).params.filter((p) => typeof p === "number") as number[];
        return H.members.filter(
          (m) => m.isActive === true && nums.includes(m.organizationId as number) && (nums.length < 2 || nums.includes(m.id as number)),
        );
      }
      return [];
    };
    const chain: any = {
      from: (t: any) => { table = getTableName(t); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: (w: unknown) => { where = w; return chain; },
      orderBy: () => chain,
      limit: () => chain,
      then: (res: any, rej: any) => Promise.resolve(rows()).then(res, rej),
    };
    return chain;
  };
  const writer = {
    insert: (t: any) => {
      const table = getTableName(t);
      return {
        values: (v: any) => {
          H.writes.push(`insert:${table}${v?.provider ? `:${v.provider}` : ""}`);
          if (table === "organization_integrations" && v?.provider) {
            H.integ[v.provider] = { id: H.nextId++, ...v };
          }
          const p: any = Promise.resolve(undefined);
          p.returning = async () => [v];
          p.onConflictDoNothing = () => p;
          return p;
        },
      };
    },
    update: (t: any) => {
      const table = getTableName(t);
      return {
        set: (set: Record<string, unknown>) => ({
          where: () => {
            const provider = table === "organization_integrations" ? H.lastProvider : null;
            H.writes.push(`update:${table}${provider ? `:${provider}` : ""}`);
            if (provider && H.integ[provider]) H.integ[provider] = { ...H.integ[provider], ...set };
            const p: any = Promise.resolve(undefined);
            p.returning = async () => [];
            return p;
          },
        }),
      };
    },
    delete: (t: any) => {
      H.writes.push(`delete:${getTableName(t)}`);
      return { where: async () => undefined };
    },
  };
  const db = { select: () => read(), ...writer, transaction: async (fn: any) => fn({ select: () => read(), ...writer }) };
  return { ...actual, db, withTransaction: async (fn: any) => fn(db) };
});

vi.mock("../../server/storage", () => ({
  storage: {
    getDeal: async (orgId: number, dealId: number) =>
      H.deal && H.deal.id === dealId && H.deal.organizationId === orgId ? { ...H.deal } : undefined,
    updateDeal: async (dealId: number, updates: Record<string, unknown>) => {
      H.dealUpdates.push(updates);
      const before = H.deal as Record<string, unknown>;
      H.deal = { ...before, ...updates, id: dealId };
      // The real repository records the commission where the close is saved
      // (since 2026-12-28; the routes used to). dealStageCloseCommission.realdb
      // proves that half against a database; here the same real seam is called.
      const { recordCommissionOnClose } = await import("../../server/services/dealCloseCommission");
      if (before.status !== H.deal.status) await recordCommissionOnClose(ORG_ID, before.status as string, H.deal as never);
      return { ...H.deal };
    },
    createAuditLogEntry: async (entry: Record<string, unknown>) => ({ id: 1, ...entry }),
    getProperty: async () => null,
    checkStageGate: async () => ({ canAdvance: true, incompleteItems: [] }),
  },
}));
// The close tail's other fire-and-forget effects, not under drill.
vi.mock("../../server/services/teamWebhookDispatcher", () => ({ dispatchTeamEvent: async () => undefined }));
vi.mock("../../server/services/mlSnapshots", () => ({ recordSnapshotAsync: () => undefined, pairOutcomeAsync: () => undefined }));
vi.mock("../../server/services/outcomeCalibrationLoop", () => ({ onDealClosed: async () => undefined }));
vi.mock("../../server/services/referralReward", () => ({ recordReferralShareMoment: async () => undefined }));
vi.mock("../../server/services/leadScoring", () => ({ leadScoringService: { recordConversion: async () => undefined } }));
vi.mock("../../server/services/propertyEnrichment", () => ({ propertyEnrichmentService: {} }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: () => undefined }));
vi.mock("../../server/services/usury", () => ({ checkUsury: () => undefined }));
vi.mock("../../server/services/dealHandoffService", () => ({
  getAllHandoffs: () => undefined, getHandoffsForDeal: () => undefined, initiateHandoff: () => undefined,
  updateHandoffChecklist: () => undefined, completeHandoff: () => undefined,
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } }));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-19T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});

import { registerDealRoutes } from "../../server/routes-deals";
import { registerOrganizationRoutes } from "../../server/routes-organization";
import { executeSupportTool } from "../../server/ai/supportAgent";

type Handler = (req: any, res: any) => Promise<unknown>;
const ROUTES: Record<string, Handler> = {};
const capture = (method: string) => (path: string, ...handlers: unknown[]) => {
  ROUTES[`${method} ${path}`] = handlers[handlers.length - 1] as Handler;
};
const app = {
  get: capture("GET"), post: capture("POST"), put: capture("PUT"),
  patch: capture("PATCH"), delete: capture("DELETE"), use: () => undefined,
} as never;
registerDealRoutes(app);
registerOrganizationRoutes(app);

const ORG_ID = 198;
const OTHER_ORG = 199;
const MEMBER = { id: 1411, organizationId: ORG_ID, userId: "u-ai", displayName: "AI-Agent Avery", email: "avery@ai.example.test", isActive: true };
const OTHER_MEMBER = { id: 1412, organizationId: OTHER_ORG, userId: "u-other", displayName: "AI-Other", email: "other@ai.example.test", isActive: true };
const INACTIVE = { id: 1413, organizationId: ORG_ID, userId: "u-gone", displayName: "AI-Former", email: "former@ai.example.test", isActive: false };
const DEAL_ID = 1601;

async function call(key: string, params: Record<string, string>, body?: unknown, query: Record<string, string> = {}) {
  const out: { status: number; body: any; text?: string } = { status: 200, body: undefined };
  const res: any = {
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; return res; },
    send: (t: unknown) => { out.text = String(t); return res; },
    setHeader: () => res,
    getHeader: () => undefined,
    set: () => res,
    locals: {},
  };
  const handler = ROUTES[key];
  expect(handler, `route ${key} is not registered`).toBeTypeOf("function");
  await handler({
    params, body, query, headers: {}, ip: "127.0.0.1", socket: {},
    organization: { id: ORG_ID, name: "AI-Realty", onboardingData: { businessType: "agent_investor" } },
    organizationId: ORG_ID, user: { id: "u-ai", claims: { sub: "u-ai" } },
  }, res);
  return out;
}

const STAGE = "PATCH /api/deals/:id/stage";
const ADVANCE = "POST /api/deals/:id/advance-stage";
const PUT_DEAL = "PUT /api/deals/:id";
const ASSIGN = "PUT /api/deals/:id/assignment";
const RATES = "PUT /api/commissions/config";
const SPLIT = "PUT /api/commissions/split/config";
const SUMMARIES = "GET /api/commissions/summaries";
const PAY = "POST /api/commissions/:id/pay";
const STATEMENT = "GET /api/commissions/statement/:teamMemberId";

/** Fire-and-forget close seam: let its async body settle before asserting. */
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5)); };

const saveRates = async () => {
  const r = await call(RATES, {}, { tiers: [{ name: "AI-Base", minDealsClosed: 0, commissionRate: 3 }], trackingPeriod: "annual" });
  expect(r.status).toBe(200);
};
const saveSplit = async () => {
  const r = await call(SPLIT, {}, { agentSplitBps: 7000, transactionFeeCents: 49500, franchiseFeeBps: 600 });
  expect(r.status).toBe(200);
};
const summaries = async () => {
  const r = await call(SUMMARIES, {}, undefined, { year: "2026" });
  expect(r.status).toBe(200);
  return r.body as any[];
};
const recordWrites = () => H.writes.filter((w) => w.endsWith(":commission_records"));

beforeEach(() => {
  H.integ = {};
  H.lastProvider = null;
  H.nextId = 1;
  H.members = [MEMBER, OTHER_MEMBER, INACTIVE];
  H.writes = [];
  H.dealUpdates = [];
  H.deal = {
    id: DEAL_ID, organizationId: ORG_ID, status: "in_escrow", type: "acquisition", propertyId: null,
    assignedTo: MEMBER.id, dealBook: "client", acceptedAmount: "320000",
  };
});

// ── Drill 1 — Money moment ─────────────────────────────────────────────────
describe("AI drill 1 — money moment: a deal closed on the board records its commission to the cent", () => {
  it("closing on the Kanban path records the walked figures under the org's own rates and split", async () => {
    await saveRates();
    await saveSplit();
    const close = await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    expect(close.status).toBe(200);
    expect(close.body.status).toBe("closed");
    await settle();

    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    expect(avery.records).toHaveLength(1);
    const rec = avery.records[0];
    expect(rec).toMatchObject({
      dealId: DEAL_ID, teamMemberId: MEMBER.id, salePrice: 32_000_000, commissionRatePercent: 3,
      commissionAmountCents: 960_000, flatBonusCents: 0, totalOwedCents: 960_000, paidCents: 0, status: "owed",
      splitApplied: true, splitFranchiseFeeCents: 57_600, splitTransactionFeeCents: 49_500, splitAgentNetCents: 582_180,
    });
    expect(new Date(rec.dealClosedAt).toISOString()).toBe("2026-12-19T12:00:00.000Z");
    expect(avery).toMatchObject({ ytdDeals: 1, ytdOwedCents: 960_000, ytdPaidCents: 0, ytdOutstandingCents: 960_000, ytdAgentNetCents: 582_180, ytdSplitApplied: true });
  });

  it("closing on the swipe path (advance-stage from escrow) records the same commission", async () => {
    await saveRates();
    const adv = await call(ADVANCE, { id: String(DEAL_ID) });
    expect(adv.status).toBe(200);
    expect(H.deal?.status).toBe("closed");
    await settle();
    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    expect(avery.records).toHaveLength(1);
    expect(avery.records[0]).toMatchObject({ dealId: DEAL_ID, salePrice: 32_000_000, commissionAmountCents: 960_000, totalOwedCents: 960_000 });
    // No split saved: no net is invented.
    expect(avery.records[0].splitApplied).toBeUndefined();
    expect(avery.ytdSplitApplied).toBe(false);
  });

  it("a rate above 100% is refused naming commissionRate, and no rates are saved", async () => {
    const r = await call(RATES, {}, { tiers: [{ name: "AI-Bad", minDealsClosed: 0, commissionRate: 150 }] });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(r.body)).toContain("commissionRate");
    expect(H.writes).toEqual([]);
    expect(H.integ.commission_config).toBeUndefined();
  });

  it("an agent split above 100% is refused naming agentSplitBps, and no split is saved", async () => {
    const r = await call(SPLIT, {}, { agentSplitBps: 12000 });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("agentSplitBps");
    expect(H.writes).toEqual([]);
    expect(H.integ.commission_split_config).toBeUndefined();
  });
});

// ── Drill 2 — Stuck moment ─────────────────────────────────────────────────
describe("AI drill 2 — stuck moment: 'I paid Avery, but it still says owed'", () => {
  async function closedWithRecord() {
    await saveRates();
    await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    await settle();
    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    return avery.records[0].id as string;
  }

  it("a partial payment marks the record partial and lowers what is outstanding", async () => {
    const id = await closedWithRecord();
    const paid = await call(PAY, { id }, { paidCents: 300_000 });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ id, paidCents: 300_000, totalOwedCents: 960_000, status: "partial" });
    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    expect(avery).toMatchObject({ ytdPaidCents: 300_000, ytdOutstandingCents: 660_000 });
  });

  it("paying the rest marks it paid with nothing outstanding", async () => {
    const id = await closedWithRecord();
    await call(PAY, { id }, { paidCents: 300_000 });
    const rest = await call(PAY, { id }, { paidCents: 660_000 });
    expect(rest.body).toMatchObject({ paidCents: 960_000, status: "paid" });
    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    expect(avery.ytdOutstandingCents).toBe(0);
  });

  it("a zero, negative or fractional payment is refused naming paidCents and changes nothing", async () => {
    const id = await closedWithRecord();
    const before = JSON.stringify(H.integ.commission_records);
    H.writes = [];
    for (const paidCents of [0, -500, 12.5]) {
      const r = await call(PAY, { id }, { paidCents });
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).toContain("paidCents");
    }
    expect(H.writes).toEqual([]);
    expect(JSON.stringify(H.integ.commission_records)).toBe(before);
  });

  it("with no rates saved the close still succeeds and nothing is recorded: no default rate, no tier", async () => {
    const close = await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    expect(close.status).toBe(200);
    expect(close.body.status).toBe("closed");
    await settle();
    expect(recordWrites()).toEqual([]);
    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    expect(avery).toMatchObject({ ytdDeals: 0, ytdOwedCents: 0, currentTier: null });
    expect(avery.records).toEqual([]);
    const stmt = await call(STATEMENT, { teamMemberId: String(MEMBER.id) }, undefined, { year: "2026" });
    expect(stmt.text).toContain("not configured");
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("AI drill 3 — 'Pax told me X': the support read returns the recorded commission, never 'not tracked'", () => {
  const view = (args: Record<string, unknown> = {}) =>
    executeSupportTool("get_commission_summary_view", args, { id: ORG_ID } as never, undefined, { userId: "u-ai" }) as Promise<any>;

  it("reads the recorded commission in exact dollars and cents and says it is a record, not money moved", async () => {
    await saveRates();
    await saveSplit();
    await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    await settle();
    const out = await view();
    expect(out.success).toBe(true);
    const d = out.data;
    expect(d).toMatchObject({ year: 2026, ratesConfigured: true, splitConfigured: true });
    expect(d.statement).toBeUndefined();
    expect(d.agents).toEqual([
      expect.objectContaining({ teamMemberId: MEMBER.id, name: "AI-Agent Avery", dealsClosed: 1, saleVolume: "$320,000.00", owed: "$9,600.00", paid: "$0.00", outstanding: "$9,600.00", agentNetCents: 582_180, agentNet: "$5,821.80" }),
    ]);
    expect(d.records).toEqual([
      expect.objectContaining({ dealId: DEAL_ID, agent: "AI-Agent Avery", closedAt: "2026-12-19", salePrice: "$320,000.00", ratePercent: 3, totalOwed: "$9,600.00", status: "owed", agentNet: "$5,821.80" }),
    ]);
    expect(d.coverage).toContain("A commission is a RECORD of what is owed under the rates this account saved");
    expect(d.coverage).toContain("RangeMeridian holds and moves no money");
    expect(d.coverage).toContain("own-investment deals (which never earn a commission)");
  });

  it("with rates saved but no split, it reports no agent net rather than a guess", async () => {
    await saveRates();
    await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    await settle();
    const out = await view();
    expect(out.data.splitConfigured).toBe(false);
    expect(out.data.agents[0]).toMatchObject({ owed: "$9,600.00", agentNetCents: null, agentNet: null });
    expect(out.data.records[0].agentNet).toBeNull();
  });

  it("with no rates saved it says so and reports no figure", async () => {
    const out = await view();
    expect(out.success).toBe(true);
    expect(out.data.agents).toEqual([]);
    expect(out.data.ratesConfigured).toBe(false);
    // 2027-01-01: it sent the customer to "Finance → Commissions" to set rates; no such screen exists.
    expect(out.data.statement).toBe(
      "No commission rates are saved in this account and no commission is recorded, so there are no commission figures to report. RangeMeridian has no screen for setting commission rates yet.",
    );
  });

  it("with rates saved and nothing closed it says nothing is recorded for the year", async () => {
    await saveRates();
    const out = await view();
    expect(out.data.agents).toEqual([]);
    expect(out.data.statement).toBe("No commission is recorded for 2026. A commission is recorded when a client-book deal with an assigned agent closes.");
  });

  it("refuses a year it cannot read, in plain words", async () => {
    const out = await view({ year: "twenty" });
    expect(out.success).toBe(false);
    expect(JSON.stringify(out)).toContain("That year is not one I can read commissions for.");
  });

  it("the read is on the resolver subset", () => {
    const src = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(src);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    expect([...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1])).toContain("get_commission_summary_view");
  });
});

// ── Drill 4 — Data-wrong ───────────────────────────────────────────────────
describe("AI drill 4 — data-wrong: own-book, bad tags and foreign assignees never become a commission", () => {
  it("an own-book close records no commission", async () => {
    await saveRates();
    H.deal = { ...(H.deal as Record<string, unknown>), dealBook: "own_investment" };
    const close = await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    expect(close.status).toBe(200);
    await settle();
    expect(recordWrites()).toEqual([]);
    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    expect(avery.records).toEqual([]);
  });

  it("a book tag the close seam does not understand is refused, writing nothing", async () => {
    // The assignment route's schema refuses it by name before anything is read.
    const a = await call(ASSIGN, { id: String(DEAL_ID) }, { dealBook: "personal" });
    expect(a.status).toBe(422);
    expect(JSON.stringify(a.body)).toContain("dealBook");
    // The general deal edit refuses it in the close seam's own words.
    const r = await call(PUT_DEAL, { id: String(DEAL_ID) }, { dealBook: "personal" });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("dealBook must be 'client', 'own_investment', or null — it tags whether this is a client deal or your own-book deal");
    expect(H.dealUpdates).toEqual([]);
  });

  it("an assignee from another account, or one no longer active, is refused in words, writing nothing", async () => {
    for (const assignedTo of [OTHER_MEMBER.id, INACTIVE.id]) {
      const r = await call(ASSIGN, { id: String(DEAL_ID) }, { assignedTo });
      expect(r.status).toBe(400);
      expect(r.body.message).toBe("assignedTo must be the id of an active team member of this organization");
    }
    expect(H.dealUpdates).toEqual([]);
    // The control: an active member of this account is accepted.
    const ok = await call(ASSIGN, { id: String(DEAL_ID) }, { assignedTo: MEMBER.id });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ dealId: DEAL_ID, assignedTo: MEMBER.id, recordsOnly: true });
  });

  it("a deal closed twice across paths carries exactly one commission record", async () => {
    await saveRates();
    await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    await settle();
    // Dragged to Closed again on the board: the stage rule allows closed to
    // closed, so only the seam's own transition gate stops a second record.
    const drag = await call(STAGE, { id: String(DEAL_ID) }, { stage: "closed", force: true });
    expect(drag.status).toBe(200);
    await settle();
    // Re-saved as closed on the deal form.
    const again = await call(PUT_DEAL, { id: String(DEAL_ID) }, { status: "closed" });
    expect(again.status).toBe(200);
    await settle();
    expect(recordWrites()).toEqual(["insert:organization_integrations:commission_records"]);
    const [avery] = (await summaries()).filter((s) => s.teamMemberId === MEMBER.id);
    expect(avery.records).toHaveLength(1);
    expect(avery.ytdOwedCents).toBe(960_000);
  });
});
