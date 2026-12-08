/**
 * Subdivision-family Pax reads (subdivider + developer): get_permit_gates,
 * get_subdivision_decision, get_lot_pricing, and their three support twins.
 *
 * Proves: all six are registered in every place the pattern registers a tool
 * (definitions, dispatch, pause-safe lists, scopes, controls, capability rows,
 * resolver subset and dispositions); every read is scoped by the SESSION's
 * organization and refuses a bad or foreign parcel in plain words; each
 * reports only stored values and says so when nothing is recorded; permit
 * contact details are never shaped; nothing here writes; and the desk read is
 * the SAME function the desk route serves.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { PgDialect } from "drizzle-orm/pg-core";
import { stripComments } from "../helpers/stripComments";

const H = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  wheres: [] as Array<{ table: string; cond: unknown }>,
  writes: [] as string[],
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const make = () => {
    let table = "";
    const chain: any = {
      select: () => chain,
      from: (t: any) => { table = getTableName(t); return chain; },
      innerJoin: () => chain,
      where: (c: unknown) => { H.wheres.push({ table, cond: c }); return chain; },
      orderBy: () => chain,
      limit: () => chain,
      insert: () => { H.writes.push("insert"); return chain; },
      update: () => { H.writes.push("update"); return chain; },
      delete: () => { H.writes.push("delete"); return chain; },
      transaction: async (fn: any) => fn(chain),
      then: (res: any, rej: any) => Promise.resolve(H.rows[table] ?? []).then(res, rej),
    };
    return chain;
  };
  return { db: make() };
});
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/services/paxReceipts", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  recordPaxEffect: vi.fn(async () => ({ written: true })),
}));
vi.mock("../../server/services/paxControls", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getPaxControls: vi.fn(async () => ({
    stance: "ask_before_sending",
    leadScoring: true, borrowerReminders: true, inboxDrafts: true,
    rails: { records: { leads: "act_and_report", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" }, sends: "ask" },
    limits: { asksPerDay: null, creditSpendPerDay: null, browseCallsPerDay: null, batchRowsPerDay: null },
    members: {}, mySites: [], paused: false, pausedUntil: null, pausedBy: null, checkFailed: false, timezone: "America/Chicago",
  })),
}));
vi.mock("../../server/middleware/roleScope", () => ({ userHasScope: vi.fn(async () => true) }));

import { executeTool, toolDefinitions, PAUSE_SAFE_TOOLS } from "../../server/ai/tools";
import { executeSupportTool, PAUSE_SAFE_SUPPORT_TOOLS, supportToolDefinitions } from "../../server/ai/supportAgent";
import { groupForTool } from "../../shared/pax-controls";
import { CAPABILITY_ROWS } from "../../shared/pax-capabilities";
import { INTENT_META } from "../../server/services/appIntents/intentScopes";

const READS = ["get_permit_gates", "get_subdivision_decision", "get_lot_pricing"] as const;
const VIEWS = ["get_permit_gates_view", "get_subdivision_decision_view", "get_lot_pricing_view"] as const;
const org = { id: 7, name: "Org", ownerId: "u" } as any;
const supportOrg = { id: 7, isFounder: false } as never;
const PARCEL = { id: 42, address: "CR 220 Parent Tract", county: "Burnet", state: "TX", apn: "SAMPLE-SD1-141" };

const src = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const params = (cond: unknown) => new PgDialect().sqlToQuery(cond as any).params;

const checklist = { id: "cl-1", organizationId: 7, parentParcelId: 42, countyState: "TX", countyName: "Burnet", templateKey: "generic_residential_subdivision_v1", title: "Entitlement", notes: null, completedAt: null, createdAt: new Date("2026-11-01T00:00:00Z") };
const gate = (over: Record<string, unknown>) => ({
  id: "g", organizationId: 7, checklistId: "cl-1", sequence: 1, gateKey: "pre_application_meeting", label: "Pre-application meeting",
  status: "approved", submittedAt: "2026-10-01", expectedReturnAt: null, completedAt: "2026-10-15", feeCents: 25000,
  contactName: "Dana County-Clerk", contactEmail: "dana@county.example", contactPhone: "(555) 010-0000", referenceNumber: "PA-1", notes: "n", ...over,
});

beforeEach(() => {
  H.rows = {}; H.wheres = []; H.writes = [];
});

describe("registration — every place the pattern registers a tool", () => {
  it("the three chat reads and three support views are defined, dispatched, pause-safe, scoped and inventoried", () => {
    for (const n of READS) {
      expect(toolDefinitions[n as keyof typeof toolDefinitions], `${n} not defined`).toBeTruthy();
      expect(PAUSE_SAFE_TOOLS.has(n), `${n} not pause-safe`).toBe(true);
      expect(INTENT_META[n], `${n} has no scope`).toBeTruthy();
      expect(groupForTool(n)).toBe("looks_and_drafts");
      expect(CAPABILITY_ROWS[n]?.dispatch).toBe("executeTool");
      expect(CAPABILITY_ROWS[n]?.family).toBe("subdivision");
    }
    for (const n of VIEWS) {
      expect(supportToolDefinitions[n as keyof typeof supportToolDefinitions], `${n} not defined`).toBeTruthy();
      expect(PAUSE_SAFE_SUPPORT_TOOLS.has(n), `${n} not pause-safe`).toBe(true);
      expect(CAPABILITY_ROWS[n]?.dispatch).toBe("executeSupportTool");
    }
  });

  it("the resolver subset carries exactly the three views, and each read has a variant disposition", () => {
    const text = src("server/ai/paxSupportResolver.ts");
    const list = text.slice(text.indexOf("const RESOLVER_TOOL_NAMES = ["), text.indexOf("] as const;", text.indexOf("const RESOLVER_TOOL_NAMES = [")));
    for (const v of VIEWS) expect(list).toContain(`"${v}"`);
    const disp = JSON.parse(src("scripts/resolver-dispositions.json")).entries as Array<{ tool: string; disposition: string; variant?: string }>;
    for (const [i, n] of READS.entries()) {
      expect(disp.find((e) => e.tool === n)).toMatchObject({ disposition: "variant", variant: VIEWS[i] });
    }
  });

  it("every read is a role-bundle member (underwriting + documents) in BOTH bundle maps", () => {
    for (const rel of ["server/ai/tools.ts", "server/services/appIntents/index.ts"]) {
      const code = stripComments(src(rel));
      for (const n of READS) expect((code.match(new RegExp(`"${n}"`, "g")) ?? []).length, `${rel}: ${n}`).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("reads — session org, plain refusals, stored values only", () => {
  it.each(READS)("%s: a non-id and a parcel not in this account are refused in plain words, without leaking", async (name) => {
    const bad = await executeTool(name, { parcel_id: "123 Main St" }, org);
    expect(bad.success).toBe(false);
    expect(H.wheres).toHaveLength(0);
    H.rows.properties = [];
    const none = await executeTool(name, { parcel_id: 42 }, org);
    expect(none.success).toBe(false);
    expect(JSON.stringify(none)).toMatch(/No parcel with that id is in this account/);
  });

  it.each(READS)("%s: the parcel lookup is scoped by the SESSION's organization id", async (name) => {
    H.rows.properties = [];
    await executeTool(name, { parcel_id: 42, organization_id: 999 }, org);
    const lookup = H.wheres.find((w) => w.table === "properties");
    expect(lookup, "no parcel lookup").toBeTruthy();
    const p = params(lookup!.cond);
    expect(p).toContain(7);
    expect(p).not.toContain(999);
  });

  it("every query a read runs, on every table, is scoped by the session's organization id", async () => {
    H.rows.properties = [PARCEL];
    H.rows.permit_checklists = [checklist];
    H.rows.permit_gates = [gate({})];
    H.rows.lot_pricing_rules = [{ id: "r1", organizationId: 7, parentParcelId: 42, name: "S", basePriceSource: "avm_per_acre", fixedPerAcreCents: null, rules: [], lockedGrid: null, lockedAt: null }];
    for (const n of READS) await executeTool(n, { parcel_id: 42, organization_id: 999 }, org);
    const tables = new Set(H.wheres.map((w) => w.table));
    for (const t of ["properties", "permit_checklists", "permit_gates", "lot_pricing_rules", "subdivision_screen_runs", "decision_snapshots"]) {
      expect(tables.has(t), `${t} was never queried — the scope check below would be vacuous for it`).toBe(true);
    }
    for (const w of H.wheres) {
      const p = params(w.cond);
      expect(p, `${w.table} query is not scoped to org 7`).toContain(7);
      expect(p, `${w.table} query used a model-supplied org`).not.toContain(999);
    }
  });

  it("get_permit_gates: reports the stored gates, never county contact details, and never writes", async () => {
    H.rows.properties = [PARCEL];
    H.rows.permit_checklists = [checklist];
    H.rows.permit_gates = [gate({}), gate({ id: "g2", sequence: 2, gateKey: "preliminary_plat_submitted", label: "Preliminary plat submitted", status: "in_review", submittedAt: "2026-11-10", expectedReturnAt: "2026-11-24", completedAt: null, feeCents: null, referenceNumber: null })];
    const r = await executeTool("get_permit_gates", { parcel_id: 42 }, org);
    expect(r.success).toBe(true);
    expect(r.data.checklistCount).toBe(1);
    expect(r.data.checklists[0].county).toBe("Burnet, TX");
    expect(r.data.checklists[0].gates.map((g: any) => g.status)).toEqual(["approved", "in_review"]);
    expect(r.data.checklists[0].gates[1]).toMatchObject({ expectedReturnAt: "2026-11-24", feeCents: null });
    expect(r.data.coverage).toMatch(/does not include anything filed with or held by the county/);
    const wire = JSON.stringify(r);
    expect(wire).not.toMatch(/dana@county|Dana County|555\) 010/);
    expect(H.writes).toEqual([]);
  });

  it("get_permit_gates: a parcel with no checklist says so instead of describing a status", async () => {
    H.rows.properties = [PARCEL];
    const r = await executeTool("get_permit_gates", { parcel_id: 42 }, org);
    expect(r.success).toBe(true);
    expect(r.data.checklistCount).toBe(0);
    expect(r.data.note).toMatch(/No permit checklist is recorded/);
  });

  it("get_lot_pricing: reports the stored ruleset and locked grid, computes nothing, says so when nothing is stored", async () => {
    H.rows.properties = [PARCEL];
    const none = await executeTool("get_lot_pricing", { parcel_id: 42 }, org);
    expect(none.data).toMatchObject({ rules: null, lockedGrid: null });
    expect(none.data.note).toMatch(/No lot-pricing ruleset is recorded/);

    H.rows.lot_pricing_rules = [{ id: "r1", organizationId: 7, parentParcelId: 42, name: "Standard rural", basePriceSource: "fixed_per_acre", fixedPerAcreCents: 2250000, rules: [{ attribute: "corner", operator: "==", threshold: true, premiumPct: 0.1 }], lockedGrid: [{ childParcelId: 1, basePriceCents: 4500000, premiumPct: 0.1, askingPriceCents: 4950000 }, { childParcelId: 2, basePriceCents: 4500000, premiumPct: 0, askingPriceCents: 4500000, override: true }], lockedAt: new Date("2026-11-20T00:00:00Z") }];
    const r = await executeTool("get_lot_pricing", { parcel_id: 42 }, org);
    expect(r.data.rules).toMatchObject({ name: "Standard rural", basePriceSource: "fixed_per_acre", fixedPerAcreCents: 2250000 });
    expect(r.data.lockedGrid).toMatchObject({ lotCount: 2, totalAskingCents: 9450000 });
    expect(r.data.lockedGrid.lots[1].override).toBe(true);
    expect(H.writes).toEqual([]);

    H.rows.lot_pricing_rules = [{ id: "r1", organizationId: 7, parentParcelId: 42, name: "Draft", basePriceSource: "avm_per_acre", fixedPerAcreCents: null, rules: [], lockedGrid: null, lockedAt: null }];
    const unlocked = await executeTool("get_lot_pricing", { parcel_id: 42 }, org);
    expect(unlocked.data.lockedGrid).toBeNull();
    expect(unlocked.data.note).toMatch(/no grid is locked/);
  });

  it("get_subdivision_decision: an empty desk says no decision is recorded; nothing is written", async () => {
    H.rows.properties = [PARCEL];
    const r = await executeTool("get_subdivision_decision", { parcel_id: 42 }, org);
    expect(r.success).toBe(true);
    expect(r.data.decisions).toEqual([]);
    expect(r.data.latestScreenRun).toBeNull();
    expect(r.data.note).toMatch(/No pursue \/ pass decision is recorded/);
    expect(r.data.property).toMatchObject({ id: 42, county: "Burnet" });
    expect(H.writes).toEqual([]);
  });

  it("the support views return the SAME result as their chat reads", async () => {
    H.rows.properties = [PARCEL];
    H.rows.permit_checklists = [checklist];
    H.rows.permit_gates = [gate({})];
    H.rows.lot_pricing_rules = [{ id: "r1", organizationId: 7, parentParcelId: 42, name: "S", basePriceSource: "avm_per_acre", fixedPerAcreCents: null, rules: [], lockedGrid: null, lockedAt: null }];
    for (const [i, n] of READS.entries()) {
      const chat = await executeTool(n, { parcel_id: 42 }, org);
      const view = await executeSupportTool(VIEWS[i], { parcel_id: 42 }, supportOrg);
      expect(view, VIEWS[i]).toEqual(chat);
    }
  });
});

describe("one desk read, two callers", () => {
  it("the desk route and the Pax read both go through readSubdivisionDesk, and the route no longer carries its own copy", () => {
    const route = stripComments(src("server/routes-subdivision-decision.ts"));
    const tool = stripComments(src("server/ai/subdivisionTools.ts"));
    expect(route).toContain("readSubdivisionDesk(organizationId, property)");
    expect(route).not.toContain("computeCriticalPath");
    expect(tool).toContain("readSubdivisionDesk(orgId, parcel)");
  });

  it("the read family performs no write and no outbound call", () => {
    const code = stripComments(src("server/ai/subdivisionTools.ts") + src("server/services/subdivision/deskRead.ts"));
    expect(code).not.toMatch(/\.(insert|update|delete)\(/);
    expect(code).not.toMatch(/fetch\(|sendEmail|sendSms|recordPaxEffect|recordDecision|recordScenario/);
  });
});
