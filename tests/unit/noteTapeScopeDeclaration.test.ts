/**
 * NFSTMT-DEF-1 — the tape commit carries the operator's two Reg Z scope
 * declarations (consumer purpose / dwelling collateral), and those
 * declarations are what let a product-created note pass the periodic-
 * statement predicate's Gates 1–2.
 *
 * Before this cure the two columns had NO production writer: every note the
 * product created carried the schema defaults (false / false) and was
 * skipped as out of scope no matter what the operator declared — proven
 * live in seat 4's statement exercise (note-f-statement-exercise-2026-12.md,
 * Leg A). This file pins the NT-F2 discipline the cure applies:
 *   - the commit service refuses a missing / non-boolean declaration (no
 *     silent column default) and writes nothing;
 *   - a NEW note is inserted with the declared values, and two provenance
 *     rows record them as the operator's declarations, not the tape's;
 *   - a note the org already holds keeps its recorded scope — re-import
 *     never flips it — and the result REPORTS it was kept;
 *   - PARITY: the row built from the commit's ACTUAL insert values (the
 *     scope fields are no longer patched onto the fixture — they come from
 *     the commit itself), run through the real predicate, qualifies when
 *     self-serviced and both declarations are yes, and stops at Gate 1 /
 *     Gate 2 with the right citation when either is no.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName } from "drizzle-orm";

const h = vi.hoisted(() => ({
  existing: [] as Array<{ organizationId: number; noteNumber: string; id: string; servicingArrangement: string; isConsumerPurpose: boolean; collateralIsDwelling: boolean }>,
  ownership: [] as Array<{ id: string }>,
  inserts: [] as Array<{ table: string; values: any }>,
}));

vi.mock("../../server/services/landData/resolveOwnedParcelRef", () => ({ resolveOwnedParcelRef: async () => null }));
vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const dialect = new PgDialect();
  const tx = {
    select: () => ({
      from: (table: unknown) => {
        const name = getTableName(table as any);
        const rows = (w?: unknown) => {
          if (name === "acquired_notes") {
            const { params } = dialect.sqlToQuery(w as any);
            return h.existing.filter((e) => params.includes(e.noteNumber) && params.includes(e.organizationId)).map((e) => ({ id: e.id, servicingArrangement: e.servicingArrangement, isConsumerPurpose: e.isConsumerPurpose, collateralIsDwelling: e.collateralIsDwelling }));
          }
          return [];
        };
        let w: unknown;
        const chain: any = {
          where: (x: unknown) => { w = x; return chain; },
          orderBy: () => chain,
          limit: () => Promise.resolve(rows(w)),
          then: (f: any, r: any) => Promise.resolve(rows(w)).then(f, r),
        };
        return chain;
      },
    }),
    insert: (table: unknown) => ({
      values: (v: any) => {
        h.inserts.push({ table: getTableName(table as any), values: v });
        const p: any = Promise.resolve(undefined);
        p.returning = async () => [{ id: `note-${h.inserts.filter((i) => i.table === "acquired_notes").length}` }];
        return p;
      },
    }),
  };
  const fakeDb = {
    // The predicate's gate 4 reads the ownership-of-record table.
    select: () => ({ from: () => ({ where: () => ({ limit: async () => h.ownership }) }) }),
  };
  return { ...actual, db: fakeDb, withTransaction: async (fn: (t: unknown) => unknown) => fn(tx) };
});

import { commitNoteTape } from "../../server/services/notes/noteTapeCommit";
import { readNoteTape, suggestNoteTapeMapping, validateNoteTape } from "../../server/services/notes/noteTapeImport";
import { qualifiesForRegZStatement, qualifiesForRegZStatementSync } from "../../server/services/periodicStatements/predicate";
import type { AcquiredNote } from "@shared/schema/notes-vertical";

const csv = readFileSync(path.join(__dirname, "../../shared/notes/golden/note-tape-golden.csv"), "utf8");
const { sheet, sha256 } = readNoteTape(csv);
const validation = validateNoteTape({ sheet, mapping: suggestNoteTapeMapping(sheet.headers).mapping });
const base = { organizationId: 41, actorUserId: "u-41", fileName: "golden.csv", fileSha256: sha256, asOf: null, validation, excludeRows: [4, 5], servicingArrangement: "self_serviced" as const };
const noteInserts = () => h.inserts.filter((i) => i.table === "acquired_notes").map((i) => i.values);
const scopeLedger = () => h.inserts.filter((i) => i.table === "note_field_observations").flatMap((i) => i.values).filter((o: any) => o.field === "isConsumerPurpose" || o.field === "collateralIsDwelling");

beforeEach(() => {
  h.existing = [];
  h.ownership = [];
  h.inserts = [];
});

describe("commitNoteTape — Reg Z scope declarations", () => {
  it.each([undefined, null, "yes", 1])("refuses a non-boolean consumer-purpose declaration (%j) and writes nothing", async (bad) => {
    const r = await commitNoteTape({ ...base, scope: { isConsumerPurpose: bad as any, collateralIsDwelling: true } });
    expect(r.status).toBe("refused");
    expect((r as any).reason).toMatch(/consumer-purpose/i);
    expect(h.inserts).toHaveLength(0);
  });

  it.each([undefined, null, "no", 0])("refuses a non-boolean dwelling declaration (%j) and writes nothing", async (bad) => {
    const r = await commitNoteTape({ ...base, scope: { isConsumerPurpose: true, collateralIsDwelling: bad as any } });
    expect(r.status).toBe("refused");
    expect((r as any).reason).toMatch(/consumer-purpose/i);
    expect(h.inserts).toHaveLength(0);
  });

  it("refuses when the declaration is absent entirely", async () => {
    const r = await commitNoteTape({ ...base, scope: undefined as any });
    expect(r.status).toBe("refused");
    expect(h.inserts).toHaveLength(0);
  });

  it.each([
    { isConsumerPurpose: true, collateralIsDwelling: true },
    { isConsumerPurpose: true, collateralIsDwelling: false },
    { isConsumerPurpose: false, collateralIsDwelling: true },
    { isConsumerPurpose: false, collateralIsDwelling: false },
  ])("writes the declared scope %j on every new note, with both declarations on the ledger", async (scope) => {
    const r = await commitNoteTape({ ...base, scope });
    expect(r.status).toBe("committed");
    const inserted = noteInserts();
    expect(inserted).toHaveLength(3);
    for (const v of inserted) {
      expect(v.isConsumerPurpose).toBe(scope.isConsumerPurpose);
      expect(v.collateralIsDwelling).toBe(scope.collateralIsDwelling);
    }
    const ledger = scopeLedger();
    expect(ledger).toHaveLength(6);
    for (const o of ledger) {
      expect(o).toMatchObject({ kind: "value", source: "edit", recordedBy: "u-41", organizationId: 41 });
      expect(o.value).toBe(scope[o.field as keyof typeof scope]);
    }
    if (r.status === "committed") for (const n of r.notes) expect(n).toMatchObject({ created: true, isConsumerPurpose: scope.isConsumerPurpose, collateralIsDwelling: scope.collateralIsDwelling, scopeKept: false });
  });

  it("a note the org already holds keeps its recorded scope and the result says so", async () => {
    const heldNumber = validation.valid[0].noteNumber;
    h.existing = [{ organizationId: 41, noteNumber: heldNumber, id: "held-1", servicingArrangement: "self_serviced", isConsumerPurpose: true, collateralIsDwelling: true }];
    const r = await commitNoteTape({ ...base, scope: { isConsumerPurpose: false, collateralIsDwelling: false } });
    expect(r.status).toBe("committed");
    if (r.status !== "committed") return;
    const held = r.notes.find((n) => n.noteNumber === heldNumber)!;
    expect(held).toMatchObject({ created: false, noteId: "held-1", isConsumerPurpose: true, collateralIsDwelling: true, scopeKept: true });
    expect(noteInserts().map((v) => v.noteNumber)).not.toContain(heldNumber);
    expect(scopeLedger().map((o: any) => o.noteId)).not.toContain("held-1");
    // The other two were created with the declared (false / false) scope.
    expect(r.notes.filter((n) => n.created).map((n) => [n.isConsumerPurpose, n.collateralIsDwelling])).toEqual([[false, false], [false, false]]);
  });
});

describe("parity — the scope the commit writes is what the predicate reads (no fixture patching)", () => {
  const rowFromCommit = (written: Record<string, unknown>): AcquiredNote =>
    ({ id: "00000000-0000-0000-0000-0000000000aa", ...written }) as unknown as AcquiredNote;

  it("a note committed self-serviced with both declarations yes QUALIFIES (sync and DB-backed paths)", async () => {
    await commitNoteTape({ ...base, scope: { isConsumerPurpose: true, collateralIsDwelling: true } });
    const row = rowFromCommit(noteInserts()[0]);
    expect(row.isConsumerPurpose).toBe(true);
    expect(row.collateralIsDwelling).toBe(true);
    expect(qualifiesForRegZStatementSync({ kind: "acquired_note", row })).toMatchObject({ qualifies: true });
    h.ownership = [{ id: "own-1" }];
    expect(await qualifiesForRegZStatement({ kind: "acquired_note", row }, 41)).toMatchObject({ qualifies: true });
  });

  it("consumer-purpose NO stops at Gate 1 with the §1026.3(a) citation", async () => {
    await commitNoteTape({ ...base, scope: { isConsumerPurpose: false, collateralIsDwelling: true } });
    const r = qualifiesForRegZStatementSync({ kind: "acquired_note", row: rowFromCommit(noteInserts()[0]) });
    expect(r.qualifies).toBe(false);
    expect(r.skipReason).toMatch(/business-purpose/);
    expect(r.citation).toBe("12 C.F.R. §1026.3(a)");
  });

  it("dwelling NO stops at Gate 2 with the §1026.2(a)(19) citation", async () => {
    await commitNoteTape({ ...base, scope: { isConsumerPurpose: true, collateralIsDwelling: false } });
    const r = qualifiesForRegZStatementSync({ kind: "acquired_note", row: rowFromCommit(noteInserts()[0]) });
    expect(r.qualifies).toBe(false);
    expect(r.skipReason).toMatch(/not a dwelling/);
    expect(r.citation).toBe("12 C.F.R. §1026.2(a)(19), §1026.41(a)");
  });
});
