/**
 * Pax — set_note_servicing_arrangement.
 *
 * Who services an acquired note is the operator's own declaration, and it
 * decides whether periodic statements are prepared for that note. Before this
 * tool the change existed only as PATCH /api/notes/acquired/:id/servicing-
 * arrangement; Pax had no governed way to make it.
 *
 * Proves:
 *   - the tool is registered in every place the pattern registers one, as an
 *     ask-before-at-every-stance tool with no support-switch variant;
 *   - an unapproved call parks an ask and writes NOTHING, at both offered
 *     stances, even with every record rail on act-and-report;
 *   - the approved replay changes the note and appends ONE provenance row in
 *     the approver's name, naming what it replaced and that it came through
 *     Pax — through the same writer the route uses;
 *   - the organization comes from the session and is in the WHERE of both the
 *     read and the update (the fake transaction decodes the REAL drizzle
 *     condition, so dropping the predicate from the writer turns this red);
 *   - a value outside the four, a malformed id, another account's note, an
 *     unchanged value and a replay with nobody to name all write nothing;
 *   - nothing here can reach a borrower (FD5).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { PgDialect } from "drizzle-orm/pg-core";
import { stripComments } from "../helpers/stripComments";

const H = vi.hoisted(() => ({
  notes: [] as Array<{ id: string; organizationId: number; servicingArrangement: string }>,
  updates: [] as Array<{ set: Record<string, unknown>; sql: string; params: unknown[] }>,
  observations: [] as Array<Record<string, any>>,
  proposals: [] as any[],
  effects: [] as any[],
  stance: "ask_before_sending" as "ask_before_sending" | "ask_before_everything",
  renderWhere: null as null | ((w: unknown) => { sql: string; params: unknown[] }),
}));

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const find = (w: unknown) => {
    const { sql, params } = H.renderWhere!(w);
    return {
      sql,
      params,
      hit: H.notes.find((n) => params.includes(n.id) && (!/organization_id/.test(sql) || params.includes(n.organizationId))),
    };
  };
  const tx = {
    select: () => ({
      from: () => ({
        where: (w: unknown) => ({
          limit: async () => {
            const f = find(w).hit;
            return f ? [{ id: f.id, servicingArrangement: f.servicingArrangement }] : [];
          },
        }),
      }),
    }),
    update: () => ({
      set: (set: Record<string, unknown>) => ({
        where: async (w: unknown) => {
          const f = find(w);
          H.updates.push({ set, sql: f.sql, params: f.params });
          if (f.hit) f.hit.servicingArrangement = set.servicingArrangement as string;
        },
      }),
    }),
    insert: () => ({ values: async (v: Record<string, unknown>) => { H.observations.push(v); } }),
  };
  return { ...actual, db: {}, withTransaction: async (fn: (t: unknown) => unknown) => fn(tx) };
});
vi.mock("../../server/services/paxReceipts", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  recordPaxEffect: vi.fn(async (e: any) => { H.effects.push(e); return { written: true }; }),
}));
vi.mock("../../server/services/approvalKernel", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  proposePendingAction: vi.fn(async (i: any) => {
    H.proposals.push(i);
    return { id: 1, contentHash: "h", expiresAt: new Date("2026-12-05T12:00:00Z"), ...i };
  }),
}));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-04T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});
vi.mock("../../server/services/paxControls", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getPaxControls: vi.fn(async () => ({
    stance: H.stance,
    leadScoring: true, borrowerReminders: true, inboxDrafts: true,
    rails: { records: { leads: "act_and_report", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" }, sends: "ask" },
    limits: { asksPerDay: null, creditSpendPerDay: null, browseCallsPerDay: null, batchRowsPerDay: null },
    members: {}, mySites: [], paused: false, pausedUntil: null, pausedBy: null, checkFailed: false, timezone: "America/Chicago",
  })),
}));
vi.mock("../../server/middleware/roleScope", () => ({ userHasScope: vi.fn(async () => true) }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { executeTool, toolDefinitions, PAUSE_SAFE_TOOLS } from "../../server/ai/tools";
import { PAX_TOOL_GROUPS, groupForTool } from "../../shared/pax-controls";
import { INTENT_META } from "../../server/services/appIntents/intentScopes";
import { APPROVAL_REQUIRED_TOOLS } from "../../server/services/approvalKernel";
import { CAPABILITY_ROWS } from "../../shared/pax-capabilities";
import { SERVICING_ARRANGEMENTS } from "../../shared/notes/servicingArrangement";

H.renderWhere = (w) => {
  const q = new PgDialect().sqlToQuery(w as any);
  return { sql: q.sql, params: q.params as unknown[] };
};

const TOOL = "set_note_servicing_arrangement" as const;
const MINE = "11111111-1111-4111-8111-111111111111";
const THEIRS = "22222222-2222-4222-8222-222222222222";
const org = { id: 7, name: "Org", ownerId: "u" } as any;
const src = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const replay = { userId: "approver-9", trustedApproval: true, origin: "approval_replay" } as const;

function nothingWritten() {
  expect(H.updates).toHaveLength(0);
  expect(H.observations).toHaveLength(0);
  expect(H.notes[0].servicingArrangement).toBe("passive_holder");
  expect(H.notes[1].servicingArrangement).toBe("passive_holder");
}

beforeEach(() => {
  H.notes = [
    { id: MINE, organizationId: 7, servicingArrangement: "passive_holder" },
    { id: THEIRS, organizationId: 8, servicingArrangement: "passive_holder" },
  ];
  H.updates = []; H.observations = []; H.proposals = []; H.effects = [];
  H.stance = "ask_before_sending";
});

describe("registration — every place the pattern registers a tool", () => {
  it("is defined, offers exactly the four arrangements, and is not pause-safe", () => {
    const def = toolDefinitions[TOOL];
    expect(def).toBeDefined();
    expect(def.parameters.required).toEqual(["note_id", "servicing_arrangement"]);
    expect((def.parameters.properties as any).servicing_arrangement.enum).toEqual([...SERVICING_ARRANGEMENTS]);
    expect(PAUSE_SAFE_TOOLS.has(TOOL)).toBe(false);
  });
  it("waits for a tap at every stance: in the kernel's set and in the waits-for-a-tap group", () => {
    expect(APPROVAL_REQUIRED_TOOLS.has(TOOL)).toBe(true);
    expect(groupForTool(TOOL)).toBe("sends");
    expect(PAX_TOOL_GROUPS[TOOL]).toBe("sends");
  });
  it("is scoped on the finance door as a financial write", () => {
    expect(INTENT_META[TOOL]).toEqual({ door: "finance", scope: "financial_write" });
  });
  it("is grouped in the underwriting and documents bundles — in BOTH registries", () => {
    for (const [label, text] of [["tools.ts", src("server/ai/tools.ts")], ["appIntents/index.ts", src("server/services/appIntents/index.ts")]] as const) {
      for (const bundle of ["underwriting", "documents"]) {
        const lines = text.split("\n");
        const start = lines.findIndex((l: string) => l.trimStart().startsWith(`${bundle}: [`));
        expect(start, `${label}: ${bundle} bundle`).toBeGreaterThan(-1);
        let end = start;
        while (!/\],?$/.test(lines[end].trimEnd())) end++;
        expect(lines.slice(start, end + 1).join("\n"), `${label}: ${bundle} lacks ${TOOL}`).toContain(`"${TOOL}"`);
      }
    }
  });
  it("carries a capability-inventory row: witnessed, approval-required, note family", () => {
    const row = CAPABILITY_ROWS[TOOL];
    expect(row).toBeDefined();
    expect(row).toMatchObject({ dispatch: "executeTool", group: "sends", scope: "financial_write", approvalRequired: true, pauseSafe: false, receipt: "witnessed", family: "note_investor" });
  });
  it("has no support-switch variant, and its resolver disposition says so", () => {
    expect(stripComments(src("server/ai/supportAgent.ts"))).not.toContain(TOOL);
    const register = JSON.parse(src("scripts/resolver-dispositions.json")) as { entries: Array<{ tool: string; disposition: string }> };
    expect(register.entries.filter((e) => e.tool === TOOL)).toEqual([{ tool: TOOL, disposition: "write-pinned-absent" }]);
  });
});

describe("an unapproved call parks an ask and writes nothing", () => {
  it.each(["ask_before_sending", "ask_before_everything"] as const)("at stance %s", async (stance) => {
    H.stance = stance;
    const r = await executeTool(TOOL, { note_id: MINE, servicing_arrangement: "self_serviced" }, org, { userId: "u-1", origin: "chat" });
    expect(r.success).toBe(true);
    expect((r.data as any)?.pendingApproval).toBe(true);
    expect((r.data as any)?.requiresApproval).toBe(true);
    expect(H.proposals).toHaveLength(1);
    expect(H.proposals[0]).toMatchObject({ organizationId: 7, toolName: TOOL, args: { note_id: MINE, servicing_arrangement: "self_serviced" } });
    nothingWritten();
    expect(H.effects).toHaveLength(0);
  });
});

describe("the approved replay records the declaration through the route's writer", () => {
  it("changes the note and appends one provenance row in the approver's name", async () => {
    const r = await executeTool(TOOL, { note_id: MINE, servicing_arrangement: "self_serviced" }, org, replay);
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ noteId: MINE, servicingArrangement: "self_serviced", previous: "passive_holder", changed: true });
    expect((r.data as any).message).toMatch(/as approved/);
    expect((r.data as any).message).toMatch(/periodic statements only for notes you mark as serviced by you/);
    expect((r.data as any).message).toMatch(/Nothing was sent to the borrower/);
    expect(H.proposals).toHaveLength(0);
    expect(H.notes[0].servicingArrangement).toBe("self_serviced");
    expect(H.notes[1].servicingArrangement).toBe("passive_holder");
    expect(H.updates).toHaveLength(1);
    expect(H.updates[0].set).toMatchObject({ servicingArrangement: "self_serviced" });
    expect(H.updates[0].sql).toMatch(/organization_id/);
    expect(H.updates[0].params).toContain(7);
    expect(H.updates[0].params).toContain(MINE);
    expect(H.observations).toHaveLength(1);
    expect(H.observations[0]).toMatchObject({
      organizationId: 7, noteId: MINE, field: "servicingArrangement", kind: "value", value: "self_serviced",
      source: "edit", recordedBy: "approver-9", asOf: "2026-12-04",
    });
    expect(H.observations[0].sourceRef).toMatchObject({ column: "servicingArrangement", previous: "passive_holder" });
    expect(H.observations[0].sourceRef.via).toMatch(/Pax set_note_servicing_arrangement/);
    expect(H.observations[0].confidenceBasis).toMatch(/approved/);
  });

  it("another account's note is not found — nothing is written and nothing about it is returned", async () => {
    const r = await executeTool(TOOL, { note_id: THEIRS, servicing_arrangement: "self_serviced" }, org, replay);
    expect(r.success).toBe(false);
    expect(r.refusal?.what).toMatch(/No acquired note with that identifier/);
    expect(JSON.stringify(r)).not.toContain("passive_holder");
    nothingWritten();
  });

  it("an unchanged value writes no row and says so", async () => {
    const r = await executeTool(TOOL, { note_id: MINE, servicing_arrangement: "passive_holder" }, org, replay);
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ changed: false, previous: "passive_holder" });
    expect((r.data as any).message).toMatch(/nothing changed/);
    nothingWritten();
  });

  it.each(["compliant", "", null, undefined, 3, "SELF_SERVICED"])("refuses an arrangement outside the four: %j", async (value) => {
    const r = await executeTool(TOOL, { note_id: MINE, servicing_arrangement: value }, org, replay);
    expect(r.success).toBe(false);
    expect(r.refusal?.why).toMatch(/self_serviced/);
    nothingWritten();
  });

  it.each(["42", "note ACQ-1001", "", null, `${MINE}' OR 1=1`])("refuses an identifier that is not an acquired note's: %j", async (id) => {
    const r = await executeTool(TOOL, { note_id: id, servicing_arrangement: "self_serviced" }, org, replay);
    expect(r.success).toBe(false);
    nothingWritten();
  });

  it("a replay with nobody to name records nothing — a declaration needs a declarer", async () => {
    const r = await executeTool(TOOL, { note_id: MINE, servicing_arrangement: "self_serviced" }, org, { trustedApproval: true, origin: "approval_replay" });
    expect(r.success).toBe(false);
    expect(r.refusal?.why).toMatch(/no signed-in person/);
    nothingWritten();
  });

  it("the organization is the session's: an org id smuggled in the arguments changes nothing", async () => {
    const r = await executeTool(TOOL, { note_id: THEIRS, servicing_arrangement: "self_serviced", organization_id: 8, organizationId: 8, orgId: 8 }, org, replay);
    expect(r.success).toBe(false);
    nothingWritten();
  });
});

describe("one writer, and no way to a borrower (FD5)", () => {
  const WRITER = "setAcquiredNoteServicingArrangement";
  it("the route and the tool both call the shared writer, and neither writes the column itself", () => {
    const route = stripComments(src("server/routes-notes.ts"));
    const tool = stripComments(src("server/ai/notesTools.ts"));
    expect(route).toContain(`${WRITER}(`);
    expect(tool).toContain(`${WRITER}(`);
    for (const [label, text] of [["routes-notes.ts", route], ["notesTools.ts", tool], ["tools.ts", stripComments(src("server/ai/tools.ts"))]] as const) {
      expect(/\.set\(\s*\{[^}]*servicingArrangement/.test(text), `${label} writes servicingArrangement directly`).toBe(false);
    }
  });
  it("the tool module and the writer import no send rail", () => {
    for (const rel of ["server/ai/notesTools.ts", "server/services/notes/servicingArrangement.ts"]) {
      const text = stripComments(src(rel));
      expect(text, rel).not.toMatch(/emailService|smsService|lobService|mailLane|sendBorrower|notificationService|twilio/i);
    }
  });
});
