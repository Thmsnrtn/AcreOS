/**
 * Two `any`s removed from the storage repos, each of which hid a behaviour.
 *
 * 1. `(leads as any)[options.sortBy]` (also deals, properties). `sortBy` is any
 *    string from the list routes' query (`z.string()`), and it indexed the
 *    TABLE OBJECT, not its columns: `?sortBy=constructor` handed the PgTable
 *    class to desc(). `sortColumnOf` accepts only a real column and otherwise
 *    falls back to createdAt. Driven through the real getLeadsPaginated and
 *    rendered with Drizzle's PgDialect.
 *
 * 2. `catch (err: any)` + `err?.code ?? err?.cause?.code` for unique violations.
 *    `pgErrorCode(err: unknown)` reads the SQLSTATE from either place.
 */
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const dialect = new PgDialect();
const h = vi.hoisted(() => ({ orderBy: [] as unknown[] }));

vi.mock("../../server/db", () => {
  // A select chain that records what orderBy() was handed.
  const chain = (result: unknown): Record<string, unknown> => {
    const self: Record<string, unknown> = {};
    for (const m of ["from", "where", "limit", "offset"]) self[m] = () => self;
    self.orderBy = (...args: unknown[]) => {
      h.orderBy = args;
      return self;
    };
    self.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
    return self;
  };
  return {
    db: {
      select: (projection?: Record<string, unknown>) => chain(projection && "count" in projection ? [{ count: 0 }] : []),
    },
    withTransaction: async () => undefined,
  };
});

describe("sortColumnOf: only a real column sorts a list", () => {
  it("unit: a column name resolves to that column; any other key falls back", async () => {
    const { sortColumnOf } = await import("../../server/storage/sortColumn");
    const { leads } = await import("@shared/schema");
    expect(sortColumnOf(leads, "firstName", leads.createdAt)).toBe(leads.firstName);
    for (const hostile of ["constructor", "toString", "__proto__", "hasOwnProperty", "nope", ""]) {
      expect(sortColumnOf(leads, hostile, leads.createdAt), hostile).toBe(leads.createdAt);
    }
  });

  it("getLeadsPaginated with ?sortBy=constructor orders by created_at, not by a class", async () => {
    const { leadRepo } = await import("../../server/storage/leadRepo");
    for (const [sortBy, column] of [["constructor", "created_at"], ["lastName", "last_name"]] as const) {
      h.orderBy = [];
      await leadRepo.getLeadsPaginated.call(
        {} as never,
        1,
        { page: 1, pageSize: 10, sortBy, sortOrder: "desc" },
      );
      expect(h.orderBy.length, `${sortBy}: orderBy not reached`).toBe(1);
      const rendered = dialect.sqlToQuery(h.orderBy[0] as SQL).sql;
      expect(rendered, sortBy).toBe(`"leads"."${column}" desc`);
    }
  });
});

describe("pgErrorCode reads the SQLSTATE wherever the driver put it", () => {
  it("own code, wrapped cause, and non-errors", async () => {
    const { pgErrorCode } = await import("../../server/storage/pgErrorCode");
    expect(pgErrorCode(Object.assign(new Error("dup"), { code: "23505" }))).toBe("23505");
    expect(pgErrorCode(new Error("wrapped", { cause: { code: "23505" } }))).toBe("23505");
    expect(pgErrorCode({ code: 23505 })).toBeUndefined();
    expect(pgErrorCode("23505")).toBeUndefined();
    expect(pgErrorCode(null)).toBeUndefined();
    expect(pgErrorCode(new Error("plain"))).toBeUndefined();
  });
});
