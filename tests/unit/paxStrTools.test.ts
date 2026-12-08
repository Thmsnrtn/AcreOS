/**
 * Pax short-term-rental read family (STR-DEF-3): get_str_stays,
 * get_str_performance, get_str_underwriting_decision and their three
 * support-path twins.
 *
 * Proves: every tool is registered in every place the pattern registers one;
 * each support case dispatches to the IDENTICAL shared helper as its chat
 * twin; the family is read-only (no writer, no send, no money lane, no guest
 * PII); the org always comes from the session and a property outside it is
 * refused in plain words; every figure is a STORED value or the shared
 * engine's output over stored values — null stays null (never 0), a missing
 * gross is disclosed, an empty book says so; the performance read and the
 * Bookings route share ONE implementation; and the decision read states only
 * what the engine actually produces (no profit figure — the engine has none).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";
import { PgDialect } from "drizzle-orm/pg-core";

const H = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  wheres: [] as Array<{ table: string; cond: unknown }>,
  effects: [] as unknown[],
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const make = () => {
    let table = "";
    const chain: any = {
      select: () => chain,
      from: (t: any) => { table = getTableName(t); return chain; },
      where: (c: unknown) => { H.wheres.push({ table, cond: c }); return chain; },
      orderBy: () => chain,
      limit: () => chain,
      insert: () => { throw new Error("the STR read family must not write"); },
      update: () => { throw new Error("the STR read family must not write"); },
      delete: () => { throw new Error("the STR read family must not write"); },
      then: (res: any, rej: any) => Promise.resolve(H.rows[table] ?? []).then(res, rej),
    };
    return chain;
  };
  return { db: make() };
});
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/services/paxReceipts", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  recordPaxEffect: vi.fn(async (e: unknown) => { H.effects.push(e); return { written: true }; }),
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
import { PAX_TOOL_GROUPS, groupForTool } from "../../shared/pax-controls";
import { CAPABILITY_ROWS } from "../../shared/pax-capabilities";
import { INTENT_META } from "../../server/services/appIntents/intentScopes";
import { strAcquisitionEngine } from "../../server/services/economics/engines/strAcquisition";

const READS = ["get_str_stays", "get_str_performance", "get_str_underwriting_decision"] as const;
const VIEWS = ["get_str_stays_view", "get_str_performance_view", "get_str_underwriting_decision_view"] as const;
const org = { id: 7, name: "Org", ownerId: "u" } as any;
const supportOrg = { id: 7, isFounder: false } as never;

const src = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const params = (cond: unknown) => new PgDialect().sqlToQuery(cond as any).params;

const stay = (over: Record<string, unknown> = {}) => ({
  id: "r1", unitId: "u1", channel: "airbnb", checkIn: "2026-11-02", checkOut: "2026-11-06", nights: 4,
  status: "checked_out", grossBookingCents: 100000, channelFeeCents: 3000, cleaningFeeCents: 10000,
  taxesCents: 5000, payoutCents: 97000, ...over,
});

beforeEach(() => { H.rows = {}; H.wheres = []; H.effects = []; });

describe("registration — every place the pattern registers a tool", () => {
  it("defined and pause-safe (they only read), on both dispatch paths", () => {
    for (const n of READS) {
      expect(toolDefinitions[n], n).toBeDefined();
      expect(PAUSE_SAFE_TOOLS.has(n), n).toBe(true);
    }
    for (const n of VIEWS) {
      expect(supportToolDefinitions[n], n).toBeDefined();
      expect(PAUSE_SAFE_SUPPORT_TOOLS.has(n), n).toBe(true);
    }
  });
  it("classified as looks (never a record change), scoped financial_read on the finance door", () => {
    for (const n of [...READS, ...VIEWS]) expect(groupForTool(n), n).toBe("looks_and_drafts");
    for (const n of READS) {
      expect(PAX_TOOL_GROUPS[n]).toBe("looks_and_drafts");
      expect(INTENT_META[n], n).toEqual({ door: "finance", scope: "financial_read" });
    }
  });
  it("grouped in the underwriting and documents bundles — in BOTH registries", () => {
    for (const [label, text] of [["tools.ts", src("server/ai/tools.ts")], ["appIntents/index.ts", src("server/services/appIntents/index.ts")]] as const) {
      for (const bundle of ["underwriting", "documents"]) {
        const lines = text.split("\n");
        const start = lines.findIndex((l) => l.trimStart().startsWith(`${bundle}: [`));
        expect(start, `${label}: ${bundle} bundle`).toBeGreaterThan(-1);
        let end = start;
        while (!/\],?$/.test(lines[end].trimEnd())) end++;
        const body = lines.slice(start, end + 1).join("\n");
        for (const n of READS) expect(body, `${label}: ${bundle} lacks ${n}`).toContain(`"${n}"`);
      }
    }
  });
  it("inventoried: chat rows and support rows carry the str family and the same not-covered sentence, which names the no-sync / no-market-rate fence", () => {
    for (const n of READS) {
      expect(CAPABILITY_ROWS[n], n).toMatchObject({ dispatch: "executeTool", group: "looks_and_drafts", family: "str", pauseSafe: true, scope: "financial_read", coverage: "single_slice", receipt: "none" });
      expect(CAPABILITY_ROWS[n].notCovered).toMatch(/no live channel sync and suggests no market rate/);
    }
    for (const n of VIEWS) {
      expect(CAPABILITY_ROWS[n], n).toMatchObject({ dispatch: "executeSupportTool", group: "looks_and_drafts", family: "str", pauseSafe: true });
      expect(CAPABILITY_ROWS[n].notCovered).toBe(CAPABILITY_ROWS[n.replace(/_view$/, "")].notCovered);
    }
  });
  it("each support case dispatches to the IDENTICAL shared helper as its chat twin", () => {
    const supportSrc = stripComments(src("server/ai/supportAgent.ts"));
    const chatSrc = stripComments(src("server/ai/tools.ts"));
    for (const [view, helper] of [
      ["get_str_stays_view", "paxGetStrStays"],
      ["get_str_performance_view", "paxGetStrPerformance"],
      ["get_str_underwriting_decision_view", "paxGetStrUnderwritingDecision"],
    ] as const) {
      expect(supportSrc, view).toContain(`case "${view}"`);
      expect(supportSrc, view).toContain(helper);
      expect(chatSrc, helper).toContain(helper);
    }
  });
});

describe("the family is read-only, sends nothing, moves no money, shapes no guest PII", () => {
  const code = () => stripComments(src("server/ai/strTools.ts")) + stripComments(src("server/services/rental/strMetricsRead.ts"));
  it("no writer, mail/SMS lane, charge or ledger-posting surface is reachable from the module", () => {
    expect(code()).not.toMatch(/\.insert\(|\.update\(|\.delete\(|emailService|smsService|mailLane|stripe\.|paymentIntents\.create|checkout\.sessions|rentCharges|recordPaxEffect/);
    for (const n of READS) expect(n).not.toMatch(/send|mail|notify|record_|set_|update_|delete_/i);
  });
  it("neither module reads a guest-identifying column", () => {
    expect(code()).not.toMatch(/guestName|\.notes\b|guest_name|firstName|lastName|\.email|\.phone/);
  });
  it("no market or suggested nightly rate: the tool surface offers none", () => {
    for (const n of [...READS, ...VIEWS]) {
      const def = (toolDefinitions as any)[n] ?? (supportToolDefinitions as any)[n];
      expect(def.description, n).not.toMatch(/market rate (is|of|for)|suggested (nightly )?(rate|price)|dynamic pric/i);
    }
  });
});

describe("get_str_stays — stored values, org-pinned, null is not zero", () => {
  it("lists the recorded stays with null amounts kept null, no guest name, org from the session", async () => {
    H.rows.properties = [{ id: 3 }];
    H.rows.reservations = [stay(), stay({ id: "r2", grossBookingCents: null, payoutCents: null, guestName: "Pat Guest", notes: "gate code 1234" })];
    const r = await executeTool("get_str_stays", { property_id: 3, organization_id: 999 }, org);
    expect(r.success).toBe(true);
    expect(r.data.coverage).toMatch(/entered or imported into THIS account/);
    expect(r.data.totalStays).toBe(2);
    expect(r.data.stays[1]).toMatchObject({ stayId: "r2", grossBookingCents: null, payoutCents: null });
    expect(JSON.stringify(r.data)).not.toMatch(/Pat Guest|gate code|guestName/);
    for (const w of H.wheres) expect(params(w.cond)).toContain(7);
    expect(H.wheres.flatMap((w) => params(w.cond))).not.toContain(999);
    // both the property check and the stays read were scoped.
    expect(H.wheres.map((w) => w.table).sort()).toEqual(["properties", "reservations"]);
  });
  it("an empty ledger is stated, and never answered with 'create a lease per booking'", async () => {
    H.rows.properties = [{ id: 3 }];
    const r = await executeTool("get_str_stays", { property_id: 3 }, org);
    expect(r.success).toBe(true);
    expect(r.data.totalStays).toBe(0);
    expect(r.data.statement).toMatch(/No stays are recorded/);
    expect(r.data.statement).toMatch(/Bookings tab/);
  });
  it("another account's property is refused in plain words, with no stays read", async () => {
    H.rows.properties = [];
    H.rows.reservations = [stay()];
    const r = await executeTool("get_str_stays", { property_id: 3 }, org);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/No property with that number is in this account/);
    expect(H.wheres.some((w) => w.table === "reservations")).toBe(false);
  });
  it("an address, a text id or an unknown status is refused, nothing queried", async () => {
    for (const bad of ["12 Elm St", 0, -4, 1.5, null]) {
      const r = await executeTool("get_str_stays", { property_id: bad }, org);
      expect(r.success, String(bad)).toBe(false);
    }
    const s = await executeTool("get_str_stays", { property_id: 3, status: "pending" }, org);
    expect(s.success).toBe(false);
    expect(JSON.stringify(s)).toMatch(/not a stay status/);
    expect(H.wheres).toEqual([]);
  });
  it("lists at most 100 and says it truncated", async () => {
    H.rows.properties = [{ id: 3 }];
    H.rows.reservations = Array.from({ length: 130 }, (_, i) => stay({ id: `r${i}` }));
    const r = await executeTool("get_str_stays", { property_id: 3 }, org);
    expect(r.data).toMatchObject({ totalStays: 130, returned: 100, truncated: true });
  });
});

describe("get_str_performance — the Bookings engine over stored values, with its refusals", () => {
  it("computes occupancy, ADR and RevPAR with the shared engine; cancelled excluded; org-pinned", async () => {
    H.rows.properties = [{ id: 3 }];
    H.rows.rental_units = [{ unitCount: 1 }];
    // Window Nov 1–Nov 11 (10 nights). A 4-night stay at $850 room revenue ($1000 gross − $100 cleaning − $50 tax).
    H.rows.reservations = [
      stay(),
      stay({ id: "r2", status: "cancelled", checkIn: "2026-11-07", checkOut: "2026-11-09" }),
    ];
    const r = await executeTool("get_str_performance", { property_id: 3, window_start: "2026-11-01", window_end: "2026-11-11" }, org);
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({
      bookedNights: 4,
      availableUnitNights: 10,
      occupancyBps: 4000,
      occupancyPercent: 40,
      roomRevenueCents: 85000,
      adrCents: 21250,
      revparCents: 8500,
      activeUnitCount: 1,
    });
    expect(r.data.caveats).toBeUndefined();
    for (const w of H.wheres) expect(params(w.cond)).toContain(7);
    expect(H.wheres.map((w) => w.table).sort()).toEqual(["properties", "rental_units", "reservations"]);
  });
  it("no rentable unit on record: occupancy and RevPAR are null (not zero) and the result says why", async () => {
    H.rows.properties = [{ id: 3 }];
    H.rows.rental_units = [{ unitCount: 0 }];
    H.rows.reservations = [stay()];
    const r = await executeTool("get_str_performance", { property_id: 3, window_start: "2026-11-01", window_end: "2026-11-11" }, org);
    expect(r.data.occupancyBps).toBeNull();
    expect(r.data.revparCents).toBeNull();
    expect(r.data.occupancyPercent).toBeNull();
    expect(r.data.adrCents).toBe(21250);
    expect(r.data.caveats.join(" ")).toMatch(/no rentable unit on record/);
  });
  it("a stay with no recorded gross is counted and disclosed: ADR reads low, never silently", async () => {
    H.rows.properties = [{ id: 3 }];
    H.rows.rental_units = [{ unitCount: 1 }];
    H.rows.reservations = [stay(), stay({ id: "r2", checkIn: "2026-11-07", checkOut: "2026-11-09", nights: 2, grossBookingCents: null, cleaningFeeCents: null, taxesCents: null })];
    const r = await executeTool("get_str_performance", { property_id: 3, window_start: "2026-11-01", window_end: "2026-11-11" }, org);
    expect(r.data.bookedNights).toBe(6);
    expect(r.data.stayCountInWindowWithoutGross).toBe(1);
    expect(r.data.caveats.join(" ")).toMatch(/1 stay\(s\) in this window have no gross amount recorded/);
  });
  it("an empty book says there is nothing to measure rather than reporting zeros as results", async () => {
    H.rows.properties = [{ id: 3 }];
    H.rows.rental_units = [{ unitCount: 1 }];
    const r = await executeTool("get_str_performance", { property_id: 3, window_start: "2026-11-01", window_end: "2026-11-11" }, org);
    expect(r.data.adrCents).toBeNull();
    expect(r.data.caveats.join(" ")).toMatch(/No stays are recorded on this property/);
  });
  it("refuses a window that is not real dates, or ends before it starts — nothing queried", async () => {
    for (const w of [
      { window_start: "2026-02-31", window_end: "2026-03-05" },
      { window_start: "last month", window_end: "2026-03-05" },
      { window_start: "2026-03-05", window_end: "2026-03-05" },
      { window_start: "2026-03-09", window_end: "2026-03-05" },
      { window_start: "2026-03-05" },
    ]) {
      const r = await executeTool("get_str_performance", { property_id: 3, ...w }, org);
      expect(r.success, JSON.stringify(w)).toBe(false);
    }
    expect(H.wheres).toEqual([]);
  });
  it("another account's property is refused before any metric is read", async () => {
    H.rows.properties = [];
    const r = await executeTool("get_str_performance", { property_id: 3, window_start: "2026-11-01", window_end: "2026-11-11" }, org);
    expect(r.success).toBe(false);
    expect(H.wheres.some((w) => w.table === "reservations" || w.table === "rental_units")).toBe(false);
  });
  it("ONE implementation: the Bookings route and the Pax tool both read through readStrMetrics, and the route no longer re-implements the engine call", () => {
    const route = stripComments(src("server/routes-rent-ledger.ts"));
    const tool = stripComments(src("server/ai/strTools.ts"));
    expect(route).toContain("readStrMetrics(");
    expect(tool).toContain("readStrMetrics(");
    expect(route).not.toContain("computeStrMetrics(");
    expect(stripComments(src("server/services/rental/strMetricsRead.ts"))).toContain("computeStrMetrics(");
  });
});

describe("get_str_underwriting_decision — the frozen decision, or an honest none", () => {
  const snap = {
    id: 41, organizationId: 7, subjectType: "property", subjectId: 3, strategyPackId: "short_term_rental",
    kind: "acquire", choice: "acquire", rationale: "Cash-on-cash clears my bar.", decidedAt: new Date("2026-11-20T00:00:00Z"),
    reviewDueAt: new Date("2027-05-20T00:00:00Z"),
    scenarios: [{ scenarioId: 9, label: "Short-term rental underwrite — 42 Lakefront", engineId: "str_acquisition", engineVersion: "1", predicted: [{ key: "total_cost", value: 31200000 }, { key: "annual_noi", value: 2100000 }] }],
  };
  it("returns the decision exactly as frozen, scoped to the session org and the STR pack", async () => {
    H.rows.decision_snapshots = [snap];
    const r = await executeTool("get_str_underwriting_decision", { property_id: 3 }, org);
    expect(r.success).toBe(true);
    expect(r.data.decision).toMatchObject({ id: 41, choice: "acquire", scenario: { engineId: "str_acquisition", predicted: snap.scenarios[0].predicted } });
    const p = H.wheres.flatMap((w) => params(w.cond));
    expect(p).toContain(7);
    expect(p).toContain("short_term_rental");
    expect(p).toContain("property");
  });
  it("no decision recorded: says so, reconstructs nothing", async () => {
    const r = await executeTool("get_str_underwriting_decision", { property_id: 3 }, org);
    expect(r.success).toBe(true);
    expect(r.data.decision).toBeNull();
    expect(r.data.statement).toMatch(/No short-term-rental underwriting decision is recorded/);
  });
  it("its 'no profit figure' statement is true of the engine: str_acquisition produces no profit metric", () => {
    expect(strAcquisitionEngine.produces).toContain("total_cost");
    expect(strAcquisitionEngine.produces.join(" ")).not.toMatch(/profit/i);
  });
  it("a non-property number is refused", async () => {
    const r = await executeTool("get_str_underwriting_decision", { property_id: "12 Elm St" }, org);
    expect(r.success).toBe(false);
  });
});

describe("the support switch runs the same reads (real executeSupportTool legs)", () => {
  it("stays, performance and decision come back through the support switch with their coverage statements", async () => {
    H.rows.properties = [{ id: 3 }];
    H.rows.rental_units = [{ unitCount: 1 }];
    H.rows.reservations = [stay()];
    H.rows.decision_snapshots = [];
    const a = await executeSupportTool("get_str_stays_view", { property_id: 3 }, supportOrg);
    expect(a.success).toBe(true);
    expect((a as any).data.totalStays).toBe(1);
    const b = await executeSupportTool("get_str_performance_view", { property_id: 3, window_start: "2026-11-01", window_end: "2026-11-11" }, supportOrg);
    expect((b as any).data.occupancyBps).toBe(4000);
    const c = await executeSupportTool("get_str_underwriting_decision_view", { property_id: 3 }, supportOrg);
    expect((c as any).data.decision).toBeNull();
    for (const w of H.wheres) expect(params(w.cond)).toContain(7);
  });
});
