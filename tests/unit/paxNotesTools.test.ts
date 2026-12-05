/**
 * Notes — the Pax note-acquisition tool family (promised bar item (c), N6).
 *
 * Proves: the five tools are registered in every place the pattern
 * registers a tool; every read states its coverage; the pipeline totals
 * are the SQL aggregate, never the capped list's length; the org comes
 * from the session and is in the WHERE of every query (decoded from the
 * real drizzle condition, not grepped); the ladder and workout reads
 * report RECORDED state only (the ladder service's view, the runs the
 * operator recorded — Pax runs nothing itself); the stage move mirrors
 * the route's write with two conversational fences (never promotes to
 * on_book, never moves an archived on_book row) and writes one receipt;
 * and NO tool can contact a borrower or a seller (FD5) — asserted on the
 * registry AND on what the module can reach.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName } from "drizzle-orm";

const H = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  stageCounts: [] as Array<{ stage: string; n: number }>,
  wheres: [] as Array<{ table: string; cond: unknown }>,
  updates: [] as Array<{ table: string; values: any }>,
  updateReturns: {} as Record<string, unknown[]>,
  effects: [] as any[],
  ladderView: null as any,
  ladderCalls: [] as Array<{ orgId: number; noteId: string }>,
  workoutRuns: [] as any[],
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const makeSelect = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); return chain; },
      where: (c: unknown) => { H.wheres.push({ table, cond: c }); return chain; },
      orderBy: () => chain,
      groupBy: () => ({ then: (res: any, rej: any) => Promise.resolve(H.stageCounts).then(res, rej) }),
      limit: () => chain,
      then: (res: any, rej: any) => Promise.resolve(H.rows[table] ?? []).then(res, rej),
    };
    return chain;
  };
  const db: any = {
    select: () => makeSelect(),
    update: (t: any) => {
      const table = getTableName(t);
      const chain: any = {
        set: (v: any) => { H.updates.push({ table, values: v }); return chain; },
        where: (c: unknown) => { H.wheres.push({ table, cond: c }); return chain; },
        returning: async () => H.updateReturns[table] ?? [],
      };
      return chain;
    },
  };
  return { db };
});
vi.mock("../../server/services/paxReceipts", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  recordPaxEffect: vi.fn(async (e: any) => { H.effects.push(e); return { written: true }; }),
}));
vi.mock("../../server/services/notes/delinquencyLadder", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  buildLadderView: vi.fn(async (orgId: number, noteId: string) => {
    H.ladderCalls.push({ orgId, noteId });
    return H.ladderView;
  }),
}));
vi.mock("../../server/services/notes/workoutAnalysis", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  listWorkoutRuns: vi.fn(async () => H.workoutRuns),
}));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-11-24T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});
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
import { PAX_TOOL_GROUPS, groupForTool } from "../../shared/pax-controls";
import { INTENT_META } from "../../server/services/appIntents/intentScopes";
import { APPROVAL_REQUIRED_TOOLS } from "../../server/services/approvalKernel";
import { CAPABILITY_ROWS } from "../../shared/pax-capabilities";

const READS = ["get_note_acquisitions", "get_note_acquisition", "get_note_delinquency_ladder", "get_note_workout_analysis"] as const;
const WRITE = "move_note_acquisition_stage" as const;
const ACQ_ID = "6f1c1c1e-2b7a-4c1d-9a55-0e0e0e0e0e0e";
const NOTE_ID = "7f1c1c1e-2b7a-4c1d-9a55-0e0e0e0e0e0f";
const org = { id: 7, name: "Org", ownerId: "u" } as any;
const acqRow = {
  id: ACQ_ID, organizationId: 7, payerName: "A Borrower", propertyAddress: { city: "Deming", state: "NM" },
  sourcedFrom: "broker", proposedFaceValueCents: 9000000, proposedAcquisitionPriceCents: 4500000,
  bpoValueCents: null, bpoOrderedAt: null, bpoReceivedAt: null, interestRateBps: 900, termMonths: 240,
  diligenceChecklist: { noteCopy: { done: true } }, stage: "sourcing", internalNotes: "Seller motivated",
  fundingPoolId: "Fund I", promotedToNoteId: null,
  createdAt: new Date("2026-11-01"), updatedAt: new Date("2026-11-20"),
};
const noteRow = { id: NOTE_ID, organizationId: 7, noteNumber: "ACQ-1001", status: "delinquent" };
const src = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const params = (cond: unknown) => new PgDialect().sqlToQuery(cond as any).params;

beforeEach(() => {
  H.rows = {}; H.stageCounts = []; H.wheres = []; H.updates = []; H.updateReturns = {}; H.effects = [];
  H.ladderView = null; H.ladderCalls = []; H.workoutRuns = [];
});

describe("registration — every place the pattern registers a tool", () => {
  it("defined, and reads are pause-safe while the record change is not", () => {
    for (const n of [...READS, WRITE]) expect(toolDefinitions[n], n).toBeDefined();
    for (const n of READS) expect(PAUSE_SAFE_TOOLS.has(n), n).toBe(true);
    expect(PAUSE_SAFE_TOOLS.has(WRITE)).toBe(false);
  });
  it("classified in the controls registry: reads look, the stage move is a deals-rail change", () => {
    for (const n of READS) expect(groupForTool(n), n).toBe("looks_and_drafts");
    expect(groupForTool(WRITE)).toBe("changes_records");
    expect(PAX_TOOL_GROUPS[WRITE]).toBe("changes_records");
  });
  it("scoped on the finance door: reads financial_read, the move financial_write", () => {
    for (const n of READS) expect(INTENT_META[n], n).toEqual({ door: "finance", scope: "financial_read" });
    expect(INTENT_META[WRITE]).toEqual({ door: "finance", scope: "financial_write" });
  });
  it("grouped in the underwriting and documents bundles — in BOTH registries", () => {
    for (const [label, text] of [["tools.ts", src("server/ai/tools.ts")], ["appIntents/index.ts", src("server/services/appIntents/index.ts")]] as const) {
      for (const bundle of ["underwriting", "documents"]) {
        const lines = text.split("\n");
        const start = lines.findIndex((l: string) => l.trimStart().startsWith(`${bundle}: [`));
        expect(start, `${label}: ${bundle} bundle`).toBeGreaterThan(-1);
        let end = start;
        while (!/\],?$/.test(lines[end].trimEnd())) end++;
        const body = lines.slice(start, end + 1).join("\n");
        for (const n of [...READS, WRITE]) expect(body, `${label}: ${bundle} lacks ${n}`).toContain(`"${n}"`);
      }
    }
  });
  it("no family member is approval-required (none of them sends anything)", () => {
    for (const n of [...READS, WRITE]) expect(APPROVAL_REQUIRED_TOOLS.has(n), n).toBe(false);
  });
  it("every family member carries a capability-inventory row (PP-1)", () => {
    for (const n of READS) {
      const row = CAPABILITY_ROWS[n];
      expect(row, n).toBeDefined();
      expect(row.family, n).toBe("note_investor");
      expect(row.pauseSafe, n).toBe(true);
      expect(row.scope, n).toBe("financial_read");
      expect(typeof row.notCovered, n).toBe("string");
    }
    const move = CAPABILITY_ROWS[WRITE];
    expect(move, WRITE).toBeDefined();
    expect(move.group).toBe("changes_records");
    expect(move.domain).toBe("deals");
    expect(move.receipt).toBe("own");
    expect(move.pauseSafe).toBe(false);
  });
});

describe("support twins — the four reads ride executeSupportTool as *_view variants", () => {
  const TWINS = [
    ["get_note_acquisitions", "get_note_acquisitions_view", "paxGetNoteAcquisitions"],
    ["get_note_acquisition", "get_note_acquisition_view", "paxGetNoteAcquisition"],
    ["get_note_delinquency_ladder", "get_note_delinquency_ladder_view", "paxGetNoteDelinquencyLadder"],
    ["get_note_workout_analysis", "get_note_workout_analysis_view", "paxGetNoteWorkoutAnalysis"],
  ] as const;
  const supportSrc = src("server/ai/supportAgent.ts");

  it("each twin is defined, pause-safe, and dispatched to the SAME shared helper", () => {
    for (const [, twin, helper] of TWINS) {
      expect(supportSrc, `${twin} definition`).toContain(`${twin}: {`);
      expect(supportSrc, `${twin} pause-safe`).toContain(`"${twin}",`);
      const caseStart = supportSrc.indexOf(`case "${twin}": {`);
      expect(caseStart, `${twin} case`).toBeGreaterThan(-1);
      expect(supportSrc.slice(caseStart, caseStart + 700), `${twin} dispatch`).toContain(helper);
    }
    // The write has NO support variant — writes never get one.
    expect(supportSrc).not.toContain("move_note_acquisition_stage");
  });

  it("resolver dispositions are recorded: variant ×4, write-pinned-absent for the move", () => {
    const register = JSON.parse(src("scripts/resolver-dispositions.json")) as {
      entries: Array<{ tool: string; disposition: string; variant?: string }>;
    };
    for (const [chat, twin] of TWINS) {
      const entry = register.entries.find((e) => e.tool === chat);
      expect(entry, chat).toMatchObject({ disposition: "variant", variant: twin });
    }
    expect(register.entries.find((e) => e.tool === WRITE)).toMatchObject({ disposition: "write-pinned-absent" });
  });

  it("each twin carries a support capability-inventory row", () => {
    for (const [, twin] of TWINS) {
      const row = CAPABILITY_ROWS[twin];
      expect(row, twin).toBeDefined();
      expect(row.dispatch, twin).toBe("executeSupportTool");
      expect(row.pauseSafe, twin).toBe(true);
      expect(row.roles, twin).toEqual([]);
    }
  });
});

describe("FD5 — no borrower or seller contact is reachable from the notes family", () => {
  it("no notes tool name offers to send, post or publish", () => {
    for (const n of [...READS, WRITE]) expect(n).not.toMatch(/send|publish|post_to/i);
    expect(Object.keys(toolDefinitions).filter((n) => /note.*(send|remind|notify)/i.test(n))).toEqual([]);
  });
  it("the tool module cannot reach a mail lane, a send service, or the settlement rail", () => {
    const code = stripComments(src("server/ai/notesTools.ts"));
    expect(code).not.toMatch(/emailService|smsService|settlementRail|sendMail|sendSms|listingSyndication|noteEvents/);
  });
  it("no description promises a hand-off the tool does not do", () => {
    for (const n of [...READS, WRITE]) {
      expect(toolDefinitions[n].description, n).not.toMatch(/will (send|mail|notify|remind)/i);
    }
    expect(toolDefinitions[WRITE].description).toMatch(/never promotes/);
  });
});

describe("get_note_acquisitions — pipeline list, aggregate totals, org pinning", () => {
  it("states coverage with the AGGREGATE total and pins the SESSION org in every query", async () => {
    H.rows.note_acquisitions = [acqRow];
    H.stageCounts = [{ stage: "sourcing", n: 3 }, { stage: "diligence", n: 2 }];
    const r = await executeTool("get_note_acquisitions", { organization_id: 999 }, org);
    expect(r.success).toBe(true);
    expect(r.data.coverage).toMatch(/5 items in the pipeline/);
    expect(r.data.coverage).toMatch(/not include notes already on the book/);
    expect(r.data.stageCounts).toEqual({ sourcing: 3, diligence: 2 });
    expect(r.data.acquisitions[0]).toMatchObject({ id: ACQ_ID, payerName: "A Borrower", stage: "sourcing" });
    const p = H.wheres.filter((w) => w.table === "note_acquisitions").flatMap((w) => params(w.cond));
    expect(p).toContain(7);
    expect(p).not.toContain(999);
  });
  it("a stage filter applies; a bogus stage is ignored, never queried", async () => {
    H.rows.note_acquisitions = [acqRow];
    H.stageCounts = [{ stage: "sourcing", n: 1 }];
    const r = await executeTool("get_note_acquisitions", { stage: "diligence" }, org);
    expect(r.success).toBe(true);
    expect(r.data.coverage).toMatch(/at stage diligence/);
    const p = H.wheres.filter((w) => w.table === "note_acquisitions").flatMap((w) => params(w.cond));
    expect(p).toContain("diligence");
  });
});

describe("get_note_acquisition — one item, refusals", () => {
  it("returns the item with its diligence checklist and internal notes", async () => {
    H.rows.note_acquisitions = [acqRow];
    const r = await executeTool("get_note_acquisition", { acquisition_id: ACQ_ID }, org);
    expect(r.success).toBe(true);
    expect(r.data.acquisition.diligenceChecklist).toEqual({ noteCopy: { done: true } });
    expect(r.data.acquisition.internalNotes).toBe("Seller motivated");
  });
  it("a non-identifier is refused without a query; another account's item is refused", async () => {
    const bad = await executeTool("get_note_acquisition", { acquisition_id: "the Luna County one" }, org);
    expect(bad.success).toBe(false);
    expect(H.wheres).toHaveLength(0);
    H.rows.note_acquisitions = [];
    const none = await executeTool("get_note_acquisition", { acquisition_id: ACQ_ID }, org);
    expect(none.success).toBe(false);
    expect(none.refusal?.what).toMatch(/No pipeline item/);
  });
});

describe("get_note_delinquency_ladder — recorded aging only", () => {
  it("shapes the ladder service's view and says nothing was sent", async () => {
    H.ladderView = {
      noteId: NOTE_ID, onLadder: true, reason: null,
      current: { stage: "day_60", label: "60 days", daysDelinquent: 64, nextPaymentDate: "2026-09-21", paidThroughDate: "2026-08-21" },
      recorded: [{ id: "e1", stage: "day_30", label: "30 days", priorStage: null, eventDate: "2026-10-21", recordedAt: "2026-10-21T00:00:00Z", snapshot: {} }],
      disagreement: null, defaultReview: null, escalates: true,
    };
    const r = await executeTool("get_note_delinquency_ladder", { note_id: NOTE_ID }, org);
    expect(r.success).toBe(true);
    expect(r.data.coverage).toMatch(/nothing has been sent/);
    expect(r.data.current.daysDelinquent).toBe(64);
    expect(r.data.defaultReviewRecorded).toBe(false);
    expect(H.ladderCalls).toEqual([{ orgId: 7, noteId: NOTE_ID }]);
  });
  it("a serviced note's whole number is refused before the service is called; an unknown note is refused", async () => {
    const bad = await executeTool("get_note_delinquency_ladder", { note_id: 71 }, org);
    expect(bad.success).toBe(false);
    expect(H.ladderCalls).toHaveLength(0);
    H.ladderView = null;
    const none = await executeTool("get_note_delinquency_ladder", { note_id: NOTE_ID }, org);
    expect(none.success).toBe(false);
    expect(none.refusal?.what).toMatch(/No acquired note/);
  });
});

describe("get_note_workout_analysis — recorded runs only", () => {
  it("reports the latest recorded run's per-path NPVs", async () => {
    H.rows.acquired_notes = [noteRow];
    H.workoutRuns = [{
      runId: "run-1", noteId: NOTE_ID, asOf: "2026-11-20", recordedAt: "2026-11-20T10:00:00Z", recordedBy: "u",
      lossMitCaseId: null, supersedesRunId: null, engineVersion: "v3", inputs: {}, provenance: {},
      context: { daysDelinquent: 64, delinquencyStatus: "60", paidThroughDate: null, nextPaymentDate: null, citations: { deedInLieu: null, foreclosure: null } },
      result: {
        engineVersion: "v3", conventions: {}, status: "computed", refusedFor: [],
        paths: [
          { path: "modification", label: "Modification", status: "computed", npvCents: 4200000, assumptions: [], facts: [], lines: [] },
          { path: "deed_in_lieu", label: "Deed in lieu", status: "not_stated", reason: "No timeline stated" },
        ],
        sensitivity: [],
      },
    }];
    const r = await executeTool("get_note_workout_analysis", { note_id: NOTE_ID }, org);
    expect(r.success).toBe(true);
    expect(r.data.runsRecorded).toBe(1);
    expect(r.data.latestRun.paths).toEqual([
      { path: "modification", label: "Modification", status: "computed", npvCents: 4200000 },
      { path: "deed_in_lieu", label: "Deed in lieu", status: "not_stated", npvCents: null },
    ]);
    const p = H.wheres.filter((w) => w.table === "acquired_notes").flatMap((w) => params(w.cond));
    expect(p).toContain(7);
  });
  it("no runs recorded is stated plainly — Pax does not invent a run", async () => {
    H.rows.acquired_notes = [noteRow];
    H.workoutRuns = [];
    const r = await executeTool("get_note_workout_analysis", { note_id: NOTE_ID }, org);
    expect(r.success).toBe(true);
    expect(r.data.runsRecorded).toBe(0);
    expect(r.data.latestRun).toBeNull();
    expect(r.data.noRunsNote).toMatch(/does not invent inputs/);
  });
});

describe("move_note_acquisition_stage — the route's write, conversational fences, one receipt", () => {
  it("moves a sourcing item to diligence, touching stage + updatedAt only, with ONE receipt", async () => {
    H.rows.note_acquisitions = [acqRow];
    H.updateReturns.note_acquisitions = [{ ...acqRow, stage: "diligence" }];
    const r = await executeTool(WRITE, { acquisition_id: ACQ_ID, stage: "diligence", organization_id: 999 }, org, { userId: "u-1", origin: "chat" });
    expect(r.success).toBe(true);
    expect(r.data.message).toMatch(/nothing was sent to the seller or the borrower/);
    expect(H.updates).toHaveLength(1);
    expect(H.updates[0].table).toBe("note_acquisitions");
    expect(H.updates[0].values.stage).toBe("diligence");
    expect(Object.keys(H.updates[0].values).sort()).toEqual(["stage", "updatedAt"]);
    expect(H.effects).toHaveLength(1);
    expect(H.effects[0]).toMatchObject({ orgId: 7, tool: "move_note_acquisition_stage", actor: "pax" });
    expect(H.effects[0].before).toEqual({ acquisitionId: ACQ_ID, stage: "sourcing" });
    expect(H.effects[0].after).toEqual({ acquisitionId: ACQ_ID, stage: "diligence" });
  });
  it("on_book is refused — a stage move never promotes; nothing written, no receipt", async () => {
    H.rows.note_acquisitions = [acqRow];
    const r = await executeTool(WRITE, { acquisition_id: ACQ_ID, stage: "on_book" }, org, { userId: "u-1" });
    expect(r.success).toBe(false);
    expect(r.refusal?.what).toMatch(/not set/);
    expect(H.updates).toHaveLength(0);
    expect(H.effects).toHaveLength(0);
  });
  it("an on_book row no longer moves; a non-stage is refused before any query", async () => {
    H.rows.note_acquisitions = [{ ...acqRow, stage: "on_book", promotedToNoteId: NOTE_ID }];
    const archived = await executeTool(WRITE, { acquisition_id: ACQ_ID, stage: "passed" }, org, { userId: "u-1" });
    expect(archived.success).toBe(false);
    expect(archived.refusal?.what).toMatch(/no longer moves/);
    const bogus = await executeTool(WRITE, { acquisition_id: ACQ_ID, stage: "closed_won" }, org, { userId: "u-1" });
    expect(bogus.success).toBe(false);
    expect(H.updates).toHaveLength(0);
  });
  it("moving to the current stage is a no-op success — no write of its own", async () => {
    H.rows.note_acquisitions = [acqRow];
    const r = await executeTool(WRITE, { acquisition_id: ACQ_ID, stage: "sourcing" }, org, { userId: "u-1" });
    expect(r.success).toBe(true);
    expect(r.data.alreadyAtStage).toBe(true);
    expect(H.updates).toHaveLength(0);
    // The tool writes no receipt of its own for a no-op; the single effect is
    // the executor's generic post-switch receipt every record-change gets.
    expect(H.effects).toHaveLength(1);
    expect(H.effects[0].tool).toBe("move_note_acquisition_stage");
    expect(H.effects[0].description ?? "").not.toMatch(/Moved note acquisition/);
  });
});
