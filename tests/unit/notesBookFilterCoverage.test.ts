/**
 * N9-DEF-2 — a filtered notes answer says it is filtered.
 *
 * `get_notes` (chat) and `get_notes_book` (support) take an optional status.
 * Before this cure the rows returned were the filtered slice, but the
 * coverage statement beside them reported the WHOLE-book counts and never
 * mentioned the filter — so a slice read as the whole book. And because the
 * two books use different status words, a word only one book uses returned
 * nothing from the other book, which read as "no such notes" there.
 *
 * Proves, by driving BOTH dispatch switches with a real five-note fixture:
 *   - unfiltered: every note, and the unchanged whole-book statement;
 *   - filtered: the statement's "N of M" figures equal the rows actually
 *     returned (counted from the result, not restated), for every status
 *     word either book uses;
 *   - a word one book does not use lists none of that book AND says why;
 *   - a word neither book uses is refused, with both vocabularies named;
 *   - the two switches return the same coverage text and the same rows;
 *   - neither switch slices or words the answer itself (one function does).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";

const H = vi.hoisted(() => ({
  notes: [] as any[],
  acquired: [] as any[],
  leads: [] as any[],
}));

vi.mock("../../server/storage", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    storage: new Proxy(actual.storage ?? {}, {
      get: (t, k) =>
        k === "getNotes" ? async () => H.notes : k === "getLeads" ? async () => H.leads : (t as any)[k],
    }),
  };
});
// The notes book is read whole (DEFECT-0171) through paxNotesBook.
vi.mock("../../server/storage/paxNotesBook", () => ({
  servicedNotesForPax: async () => H.notes,
  borrowerLeadsById: async (_orgId: number, ids: Array<number | null | undefined>) =>
    new Map(H.leads.filter((l: { id: number }) => ids.includes(l.id)).map((l: { id: number }) => [l.id, l])),
}));
vi.mock("../../server/services/notes/acquiredBookRead", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  listAcquiredNotesForPax: vi.fn(async () => H.acquired),
}));
// The caller here sees every lead; the assigned-only rule has its own suite (paxAssignedOnlyLeads.realdb).
vi.mock("../../server/utils/assignedLeadScope", () => ({ assignedLeadScopeForUser: vi.fn(async () => undefined) }));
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
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { executeTool } from "../../server/ai/tools";
import { executeSupportTool } from "../../server/ai/supportAgent";
import { buildNotesCoverageStatement, sliceNotesBooks } from "../../server/services/notes/acquiredBookRead";

const org = { id: 7, name: "Org", ownerId: "u" } as any;
const SERVICED_WORDS = ["pending", "active", "paid_off", "defaulted", "foreclosed"];
// 2026-12-26: a bought note can end foreclosed or written off, so both words are the acquired book's too.
const ACQUIRED_WORDS = ["performing", "late", "default", "paid_off", "sold", "foreclosed", "charged_off"];
const ALL_WORDS = [...new Set([...SERVICED_WORDS, ...ACQUIRED_WORDS])];

const serviced = (id: number, status: string) => ({
  id, organizationId: 7, propertyId: null, borrowerId: null, status,
  originalPrincipal: "10000", currentBalance: "9000", interestRate: "9", monthlyPayment: "150", termMonths: 84,
  startDate: "2026-01-01", nextPaymentDate: "2026-12-15",
});
const acquired = (n: number, status: string) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`, noteNumber: `ACQ-${n}`, borrowerId: null, payerName: `Payer ${n}`, payerPhone: null,
  status, delinquencyStatus: status === "late" ? "30" : "current", daysDelinquent: status === "late" ? 32 : 0,
  originalPrincipalCents: 2_000_000, currentBalanceCents: 1_800_000, paymentAmountCents: 25_000, interestRateBps: 950,
  nextPaymentDate: "2026-12-10", acquisitionDate: "2026-06-01",
});

beforeEach(() => {
  // 2 serviced (1 active, 1 paid_off) + 3 acquired (1 performing, 1 late, 1 paid_off).
  H.notes = [serviced(1, "active"), serviced(2, "paid_off")];
  H.acquired = [acquired(1, "performing"), acquired(2, "late"), acquired(3, "paid_off")];
  H.leads = [];
});

type Answer = { success: boolean; data?: any; refusal?: any; error?: string };
const SWITCHES: Array<[string, (args: Record<string, unknown>) => Promise<Answer>]> = [
  ["get_notes (chat)", (args) => executeTool("get_notes", args, org, { userId: "u-1", origin: "chat" }) as Promise<Answer>],
  ["get_notes_book (support)", (args) => executeSupportTool("get_notes_book", args, org, undefined, { userId: "u-1" }) as Promise<Answer>],
];

describe.each(SWITCHES)("%s", (_label, call) => {
  it("unfiltered: every note in both books, and the whole-book statement unchanged", async () => {
    const r = await call({});
    expect(r.success).toBe(true);
    expect(r.data.serviced).toHaveLength(2);
    expect(r.data.acquired).toHaveLength(3);
    expect(r.data.coverage).toBe(buildNotesCoverageStatement(2, 3));
    expect(r.data.coverage).not.toMatch(/FILTERED/);
  });

  it.each(ALL_WORDS)("status %s: the statement's figures are the rows actually returned", async (status) => {
    const r = await call({ status });
    expect(r.success).toBe(true);
    const wantServiced = SERVICED_WORDS.includes(status) ? H.notes.filter((n) => n.status === status).length : 0;
    const wantAcquired = ACQUIRED_WORDS.includes(status) ? H.acquired.filter((n) => n.status === status).length : 0;
    expect(r.data.serviced).toHaveLength(wantServiced);
    expect(r.data.acquired).toHaveLength(wantAcquired);
    for (const n of [...r.data.serviced, ...r.data.acquired]) expect(n.status).toBe(status);
    const c: string = r.data.coverage;
    expect(c.startsWith(buildNotesCoverageStatement(2, 3))).toBe(true);
    expect(c).toContain(`FILTERED to status "${status}"`);
    expect(c).toMatch(/subset of the books counted above/);
    if (SERVICED_WORDS.includes(status)) expect(c).toContain(`${r.data.serviced.length} of the 2 serviced notes have that status and are listed`);
    else expect(c).toContain(`none of the 2 serviced notes are listed, because "${status}" is not a status the serviced book uses — this says nothing about those notes`);
    if (ACQUIRED_WORDS.includes(status)) expect(c).toContain(`${r.data.acquired.length} of the 3 acquired notes have that status and are listed`);
    else expect(c).toContain(`none of the 3 acquired notes are listed, because "${status}" is not a status the acquired book uses — this says nothing about those notes`);
  });

  it("the defect itself: a filtered answer no longer reads as the whole book", async () => {
    const r = await call({ status: "late" });
    expect(r.data.acquired).toHaveLength(1);
    expect(r.data.serviced).toHaveLength(0);
    // Before the cure this was exactly buildNotesCoverageStatement(2, 3): whole-book counts, no word about the filter.
    expect(r.data.coverage).not.toBe(buildNotesCoverageStatement(2, 3));
    expect(r.data.coverage).toContain("1 of the 3 acquired notes");
  });

  it.each(["delinquent", "LATE", " late", "closed", 3, true, ["late"], { status: "late" }])(
    "a status neither book uses is refused, naming both vocabularies: %j",
    async (status) => {
      const r = await call({ status });
      expect(r.success).toBe(false);
      const text = JSON.stringify(r);
      expect(text).toMatch(/not a note status/);
      for (const w of ALL_WORDS) expect(text, w).toContain(w);
      expect(r.data).toBeUndefined();
    },
  );

  it("an empty or absent status is no filter", async () => {
    for (const status of [undefined, null, ""]) {
      const r = await call({ status });
      expect(r.success, String(status)).toBe(true);
      expect(r.data.serviced.length + r.data.acquired.length).toBe(5);
      expect(r.data.coverage).not.toMatch(/FILTERED/);
    }
  });
});

describe("the two switches cannot drift", () => {
  it.each([undefined, ...ALL_WORDS])("same coverage and same rows for status %s", async (status) => {
    const [chat, support] = await Promise.all(SWITCHES.map(([, call]) => call(status === undefined ? {} : { status })));
    expect(support.data.coverage).toBe(chat.data.coverage);
    expect(support.data.serviced.map((n: any) => n.id)).toEqual(chat.data.serviced.map((n: any) => n.id));
    expect(support.data.acquired.map((n: any) => n.id)).toEqual(chat.data.acquired.map((n: any) => n.id));
  });

  it("neither switch filters by status or words the coverage itself — the shared slice does", () => {
    for (const [file, label] of [["server/ai/tools.ts", 'case "get_notes": {'], ["server/ai/supportAgent.ts", 'case "get_notes_book": {']] as const) {
      const code = stripComments(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"));
      const start = code.indexOf(label);
      expect(start, `${file}: ${label}`).toBeGreaterThan(-1);
      const body = code.slice(start, code.indexOf("case \"", start + label.length));
      expect(body.length, file).toBeGreaterThan(600);
      expect(body, file).toContain("sliceNotesBooks(notes, acquiredRows, args.status)");
      expect(body, file).toContain("coverage: slice.coverage");
      expect(body, file).not.toMatch(/\.filter\(/);
      expect(body, file).not.toContain("buildNotesCoverageStatement");
    }
  });
});

describe("sliceNotesBooks", () => {
  it("counts come from the arrays it returns", () => {
    const s = sliceNotesBooks(H.notes, H.acquired, "paid_off");
    expect(s).not.toBe("unknown_status");
    if (s === "unknown_status") return;
    expect(s.serviced.map((n: any) => n.id)).toEqual([2]);
    expect(s.acquired.map((n: any) => n.noteNumber)).toEqual(["ACQ-3"]);
    expect(s.coverage).toContain("1 of the 2 serviced notes");
    expect(s.coverage).toContain("1 of the 3 acquired notes");
  });
  it("empty books are stated, filtered or not", () => {
    const s = sliceNotesBooks([], [], "active");
    if (s === "unknown_status") throw new Error("active is a serviced status");
    expect(s.coverage).toContain("The serviced book is empty in this account.");
    expect(s.coverage).toContain("0 of the 0 serviced notes");
  });
});
