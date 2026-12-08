/**
 * The walk and the SQL in orgErasureEdges.ts, on a small made-up schema.
 *
 * The real-database suite (orgErasureUnkeyedChildren.realdb.test.ts) proves
 * the register against this repository's schema. This file pins the rules the
 * walk itself must keep, which a real schema only exercises by accident:
 * an undecided key is listed and does not hide what hangs below it; rows that
 * are kept are not treated as deleted parents; a key naming ANOTHER
 * organization is in the population even on a tenant-keyed table; and the SQL
 * always carries the org's own predicate.
 */
import { describe, expect, it } from "vitest";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  blockingEdgePopulation,
  edgeCountQuery,
  edgeKey,
  edgeStatements,
  type EdgeDecision,
  type FkEdge,
} from "../../server/services/orgErasureEdges";

const edge = (child: string, childColumn: string, parent: string, parentColumn = "id"): FkEdge => ({ child, childColumn, parent, parentColumn });
const TENANT_KEYS = ["organization_id", "org_id"];

const EDGES: FkEdge[] = [
  edge("photos", "property_id", "properties"), // unkeyed child of a swept table
  edge("photo_tags", "photo_id", "photos"), // two levels down
  edge("deals", "property_id", "properties"), // swept child of a swept table: the sweep's own business
  edge("articles", "ticket_id", "tickets"), // platform record: detach
  edge("article_votes", "article_id", "articles"), // child of a table whose rows are KEPT
  edge("sales", "seller_org", "organizations"), // unkeyed, straight to the org
  edge("remittances", "owner_org", "organizations"), // swept table naming another org
  edge("remittances", "organization_id", "organizations"), // its own tenant key
  edge("mystery", "property_id", "properties"), // nobody decided this one
  edge("mystery_parts", "mystery_id", "mystery"), // …and something hangs below it
  edge("unrelated_child", "thing_id", "platform_things"), // nothing to do with any org
];
const SWEPT = new Set(["properties", "deals", "tickets", "remittances"]);
const DECISIONS: Record<string, EdgeDecision> = {
  "photos.property_id->properties": { steps: [{ do: "delete" }], why: "t" },
  "photo_tags.photo_id->photos": { steps: [{ do: "delete" }], why: "t" },
  "articles.ticket_id->tickets": { steps: [{ do: "delete", unlessTrue: "published" }, { do: "detach" }], why: "t" },
  "sales.seller_org->organizations": { steps: [{ do: "retain" }], why: "two parties" },
  "remittances.owner_org->organizations": { steps: [{ do: "retain" }], why: "another org's row" },
};

const population = blockingEdgePopulation({ edges: EDGES, sweptTables: SWEPT, tenantKeyColumns: TENANT_KEYS }, DECISIONS);
const keys = population.map(edgeKey);
const org7 = sql.raw(`"organization_id" = 7`);
const ctx = {
  orgId: 7,
  tenantPredicateByTable: new Map<string, SQL>([
    ["properties", org7],
    ["deals", org7],
    ["tickets", org7],
    ["remittances", org7],
  ]),
  population,
};
/** What Postgres receives: the text and the bound values. */
const render = (query: SQL | null | undefined) => {
  if (!query) return null;
  const { sql: text, params } = new PgDialect().sqlToQuery(query);
  return { sql: text, params };
};
const find = (key: string) => population.find((e) => edgeKey(e) === key)!;

describe("blockingEdgePopulation", () => {
  it("lists unkeyed children at every level, deepest first", () => {
    expect(keys).toContain("photos.property_id->properties");
    expect(keys).toContain("photo_tags.photo_id->photos");
    expect(keys.indexOf("photo_tags.photo_id->photos")).toBeLessThan(keys.indexOf("photos.property_id->properties"));
    expect(find("photo_tags.photo_id->photos").depth).toBe(2);
  });

  it("leaves a swept child of a swept parent to the sweep, and ignores tables no org reaches", () => {
    expect(keys).not.toContain("deals.property_id->properties");
    expect(keys).not.toContain("remittances.organization_id->organizations");
    expect(keys).not.toContain("unrelated_child.thing_id->platform_things");
  });

  it("includes a key that names another organization, even on a tenant-keyed table", () => {
    expect(keys).toContain("remittances.owner_org->organizations");
    expect(keys).toContain("sales.seller_org->organizations");
  });

  it("lists an undecided key with no decision, and still walks below it", () => {
    expect(find("mystery.property_id->properties").decision).toBeNull();
    expect(keys).toContain("mystery_parts.mystery_id->mystery");
  });

  it("includes the children of rows it deletes, even when only some of them are deleted", () => {
    // `articles` deletes its unpublished rows, so what hangs off an article can block.
    expect(keys).toContain("article_votes.article_id->articles");
  });

  it("does not walk below rows that are only kept or detached", () => {
    const onlyDetached = { ...DECISIONS, "articles.ticket_id->tickets": { steps: [{ do: "detach" as const }], why: "t" } };
    const p = blockingEdgePopulation({ edges: EDGES, sweptTables: SWEPT, tenantKeyColumns: TENANT_KEYS }, onlyDetached);
    expect(p.map(edgeKey)).not.toContain("article_votes.article_id->articles");
  });

  it("stops on a foreign-key cycle instead of looping", () => {
    const cyclic = [edge("a", "b_id", "b"), edge("b", "a_id", "a"), edge("a", "property_id", "properties")];
    expect(() => blockingEdgePopulation({ edges: cyclic, sweptTables: SWEPT, tenantKeyColumns: TENANT_KEYS }, {})).toThrow(/cycle/);
  });
});

describe("the SQL an edge produces", () => {
  it("always reaches the org through the parent's own tenant predicate", () => {
    const [st] = edgeStatements(find("photos.property_id->properties"), ctx);
    expect(st.kind).toBe("delete");
    expect(render(st.query)).toEqual({
      sql: `DELETE FROM "photos" WHERE "property_id" IN (SELECT "id" FROM "properties" WHERE "organization_id" = 7)`,
      params: [],
    });
  });

  it("reaches a second level through the first", () => {
    const [st] = edgeStatements(find("photo_tags.photo_id->photos"), ctx);
    expect(render(st.query)!.sql).toBe(
      `DELETE FROM "photo_tags" WHERE "photo_id" IN (SELECT "id" FROM "photos" WHERE ("property_id" IN (SELECT "id" FROM "properties" WHERE "organization_id" = 7)))`,
    );
  });

  it("runs a filtered delete before the detach, both scoped to the org", () => {
    const statements = edgeStatements(find("articles.ticket_id->tickets"), ctx);
    expect(statements.map((s) => s.kind)).toEqual(["delete", "detach"]);
    const scope = `"ticket_id" IN (SELECT "id" FROM "tickets" WHERE "organization_id" = 7)`;
    expect(render(statements[0].query)!.sql).toBe(`DELETE FROM "articles" WHERE ${scope} AND "published" IS NOT TRUE`);
    expect(render(statements[1].query)!.sql).toBe(`UPDATE "articles" SET "ticket_id" = NULL WHERE ${scope}`);
  });

  it("produces no statement for a kept or undecided edge, and a count for both — the org id bound, not inlined", () => {
    expect(edgeStatements(find("sales.seller_org->organizations"), ctx)).toEqual([]);
    expect(edgeStatements(find("mystery.property_id->properties"), ctx)).toEqual([]);
    expect(render(edgeCountQuery(find("sales.seller_org->organizations"), ctx))).toEqual({
      sql: `SELECT count(*)::int AS n FROM "sales" WHERE "seller_org" IN (SELECT "id" FROM "organizations" WHERE "id" = $1)`,
      params: [7],
    });
    expect(render(edgeCountQuery(find("mystery.property_id->properties"), ctx))!.sql).toContain(`"organization_id" = 7`);
  });

  it("has no predicate for a table nothing ties to the org — so no statement can run unscoped", () => {
    expect(edgeCountQuery(edge("unrelated_child", "thing_id", "platform_things"), ctx)).toBeNull();
    expect(edgeStatements({ ...edge("unrelated_child", "thing_id", "platform_things"), decision: { steps: [{ do: "delete" }], why: "t" }, depth: 1 }, ctx)).toEqual([]);
    // A child below an undecided table has no path either: nothing is guessed.
    expect(edgeCountQuery(find("mystery_parts.mystery_id->mystery"), ctx)).toBeNull();
  });

  it("refuses to build a DELETE for a tenant-keyed table reached through another organization's reference", () => {
    // `remittances` has its own tenant key; the row naming org 7 as owner
    // belongs to some OTHER org. Deciding `delete` for it must not work.
    const wrong = { ...find("remittances.owner_org->organizations"), decision: { steps: [{ do: "delete" as const }], why: "wrong" } };
    expect(() => edgeStatements(wrong, ctx)).toThrow(/tenant-keyed table/);
    // Retaining it (the written decision) produces no statement at all.
    expect(edgeStatements(find("remittances.owner_org->organizations"), ctx)).toEqual([]);
  });

  it("refuses a name that is not a plain identifier, and an org id that is not a positive integer", () => {
    // A key over two columns arrives from the catalogue as "a,b".
    expect(() => edgeCountQuery(edge("a,b", "x", "properties"), ctx)).toThrow(/refusing identifier/);
    expect(() => edgeCountQuery(edge("t", "a,b", "properties"), ctx)).toThrow(/refusing identifier/);
    expect(() => edgeCountQuery(edge("t", 'x" OR 1=1 --', "properties"), ctx)).toThrow(/refusing identifier/);
    expect(() => edgeCountQuery(edge("sales", "seller_org", "organizations"), { ...ctx, orgId: 0 })).toThrow(/invalid org id/);
  });
});
