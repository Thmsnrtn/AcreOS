/**
 * Six sql.raw sites in server/jobs and server/ai became parameterized `sql`
 * templates (sql-raw ratchet 38 → 31). Each is pinned here the way it could
 * regress: a HOSTILE value goes in, and the statement Drizzle renders for
 * Postgres must carry it as a bound parameter (or a quoted identifier), never
 * as SQL text.
 *
 * Statements are rendered through Drizzle's own PgDialect, so the assertions
 * read the SQL that would reach the database — not the source that built it.
 *
 *   - archival: the archived row ids were joined into `IN (…)` as text, so an
 *     id that was not a number became SQL;
 *   - support agent `search`: the whitelisted column names were sql.raw;
 *   - data retention: the purge's table/column were sql.raw, and the audit
 *     report spliced a date into the statement as a quoted literal;
 *   - the audit report also read `result[0]` off node-postgres's `{ rows }`
 *     object through an `as unknown as Array` cast, so every field was 0/null.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const dialect = new PgDialect();
const h = vi.hoisted(() => ({
  executed: [] as Array<{ sql: string; params: unknown[] }>,
  poolRows: [] as Array<Record<string, unknown>>,
  respond: (_text: string): unknown => ({ rows: [], rowCount: 0 }),
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({
  db: {
    execute: async (q: SQL) => {
      const r = dialect.sqlToQuery(q);
      h.executed.push({ sql: r.sql, params: r.params });
      return h.respond(r.sql);
    },
  },
  pool: { query: async () => ({ rows: h.poolRows }) },
}));
vi.mock("../../server/services/cmo/storage", () => ({
  getStorage: () => ({ write: async (key: string) => `mem://${key}` }),
}));
vi.mock("../../server/services/settings", () => ({
  getStringSetting: async (_k: string, d: string) => d,
  getNumberSetting: async (_k: string, d: number) => d,
}));

const HOSTILE = `1); DROP TABLE leads; --`;

beforeEach(() => {
  h.executed = [];
  h.poolRows = [];
  h.respond = () => ({ rows: [], rowCount: 0 });
});

describe("archival: the archived ids are bound, the table is an identifier", () => {
  it("a hostile id reaches Postgres as a parameter, not as SQL", async () => {
    const { archiveTable } = await import("../../server/jobs/archival");
    h.poolRows = [{ id: "7" }, { id: HOSTILE }];
    await archiveTable(
      { table: "lead_activities", ageColumn: "created_at", schema: { id: { type: "UTF8" } } } as never,
      365,
    );
    const del = h.executed.find((e) => /^DELETE/.test(e.sql));
    expect(del, "no DELETE was issued").toBeTruthy();
    expect(del!.sql).toBe(`DELETE FROM "lead_activities" WHERE id IN ($1, $2)`);
    expect(del!.params).toEqual(["7", HOSTILE]);
    expect(del!.sql).not.toMatch(/DROP/);
  });
});

describe("support agent search: columns are identifiers, the term is bound", () => {
  it("a hostile column name is quoted whole and a hostile term is a parameter", async () => {
    const { recordSearchCondition } = await import("../../server/ai/recordSearchCondition");
    const q = dialect.sqlToQuery(recordSearchCondition(["first_name", `x") OR 1=1 --`], `'; ${HOSTILE}`));
    expect(q.sql).toBe(
      `(COALESCE("first_name"::text, '') ILIKE $1 or COALESCE("x"") OR 1=1 --"::text, '') ILIKE $2)`,
    );
    expect(q.params).toEqual([`%'; ${HOSTILE}%`, `%'; ${HOSTILE}%`]);
    expect(q.sql).not.toMatch(/DROP/);
  });
});

describe("data retention: nothing in the purge or the audit report is spliced in", () => {
  it("every purge DELETE quotes its table and column and binds the cutoff", async () => {
    const { runDataRetention, retentionRuleInventory } = await import("../../server/jobs/dataRetention");
    h.respond = (text) => (/legal_holds/.test(text) ? { rows: [] } : { rows: [], rowCount: 0 });
    await runDataRetention();
    const rules = retentionRuleInventory();
    expect(rules.length, "the rule list went blind").toBeGreaterThanOrEqual(8);
    for (const r of rules) {
      const del = h.executed.find((e) => e.sql.startsWith(`DELETE FROM "${r.table}" `));
      expect(del, `${r.table}: no DELETE`).toBeTruthy();
      expect(del!.sql).toMatch(new RegExp(`^DELETE FROM "${r.table}" WHERE "[a-z_]+" < \\$1\\b`));
      expect(del!.params[0]).toBeInstanceOf(Date);
      expect(del!.sql).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    }
  });

  it("the audit report binds its floor date and reads node-postgres's { rows } shape", async () => {
    const { reportAuditEventsRetention } = await import("../../server/jobs/dataRetention");
    h.respond = (text) => {
      if (/MIN\(created_at\)/.test(text)) return { rows: [{ oldest: "2024-01-02T00:00:00.000Z" }] };
      if (/WHERE created_at </.test(text)) return { rows: [{ n: 3 }] };
      if (/pg_total_relation_size/.test(text)) return { rows: [{ mb: 12 }] };
      return { rows: [{ n: 41 }] };
    };
    const report = await reportAuditEventsRetention();
    expect(report).toMatchObject({
      totalRows: 41,
      oldestEventAt: "2024-01-02T00:00:00.000Z",
      rowsOlderThanFloor: 3,
      archivalOverdue: true,
      approxSizeMb: 12,
    });
    const overdue = h.executed.find((e) => /WHERE created_at </.test(e.sql));
    expect(overdue!.sql).toBe(`SELECT count(*)::int AS n FROM audit_events WHERE created_at < $1`);
    expect(overdue!.params[0]).toBeInstanceOf(Date);
  });
});
