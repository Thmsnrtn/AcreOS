/**
 * DEFECT-0184 — tenancy scope for WRITES has a gate, and the debt can only
 * shrink.
 *
 * `lint:org-fetch` rule 3 ("a scoped unit's query must name the org") slices
 * query chains from `.from(table)` — SELECT chains. `db.update(t)` and
 * `db.delete(t)` have no `.from(`, so every UPDATE and DELETE sat outside the
 * population it reads. DEFECT-0183 was exactly that: bulk delete HARD-deleted
 * another tenant's deals and listings with `db.delete(deals).where(inArray(
 * deals.propertyId, ids))` inside a unit holding `orgId`, and the gate stayed
 * green. Measured 2026-09-29: 603 UPDATE/DELETE statements on org-scoped
 * tables across server/, 390 of them with no organization token in the
 * statement.
 *
 * Many of those are safe — keyed on an id the same unit just read under an
 * org predicate — but none were CHECKED. This ratchet freezes the count per
 * file × kind × table (`orgScopedWrites.baseline.json`): a NEW unscoped write
 * fails; fixing one requires lowering its baseline in the same commit (a
 * stale-high entry fails too), so the number only goes down.
 *
 * Population: every non-test .ts under server/, with floors on files, tables
 * and statements; comments are stripped with the real scanner, so a comment
 * quoting an unscoped write does not count. Canaries pin each statement shape.
 *
 * A REAL PREDICATE, NOT AN ORG TOKEN (2026-12-08). The gate used to credit a
 * write whose statement merely CONTAINED an org token. An org inside
 * `.set({…})` passed, and so did ``sql`${org} = ${org}``` and
 * `eq(t.organizationId, t.organizationId)`: it guarded against a dropped
 * predicate but not against a fake one (next-moves.md, "Gate limit still
 * open"). It now credits only an org predicate on the WHERE side, with the
 * `.set(…)` arguments removed first: `eq`/`inArray(<x>.organizationId, <a
 * value that is not that same column>)` (an import alias such as `_eq` and a
 * cast such as `as any` included), `isNull(<x>.organizationId)` (a write
 * confined to platform rows), the raw-SQL form `organization_id = ${…}`, the
 * scoped-db helpers, or a same-file helper the WHERE calls whose own body holds
 * one of those (`this.ownedBy(id, org)`). Measured on main at f9c64d183: of
 * 573 writes, exactly two changed verdict, both genuine fake credits (an org
 * only in `.set`), and both are fixed in the same commit.
 */
import { describe, it, expect, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { stripComments } from "../helpers/stripComments";
import baseline from "./orgScopedWrites.baseline.json";
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ls = (spec: string) =>
  execSync(`git ls-files ${spec}`).toString().trim().split("\n").filter(Boolean);

/** Tables whose pgTable block declares an `organizationId` column. */
const ORG_TABLES = (() => {
  const out = new Set<string>();
  for (const f of ls("'shared/schema.ts' 'shared/schema/*.ts'")) {
    const s = readFileSync(f, "utf8");
    const re = /export const (\w+) = pgTable\(\s*"[^"]+",\s*\{([\s\S]*?)\n\}\s*[,)]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) if (/\borganizationId\s*:/.test(m[2])) out.add(m[1]);
  }
  // The tenant row itself: its key IS the org (`eq(organizations.id, org.id)`).
  out.delete("organizations");
  return out;
})();

const SERVER_FILES = ls("'server/*.ts' 'server/**/*.ts'").filter((f) => !/\.(test|spec)\.ts$/.test(f));


/**
 * The predicate a statement uses may live in a variable — the repo's most
 * common shape is `const conditions = [eq(t.organizationId, orgId)];` then
 * `.where(and(...conditions))`. Resolve exactly the two unambiguous shapes
 * `lint:org-fetch` resolves (a spread `...ident` and `.where(ident)`) by
 * reading that identifier's declaration and its `.push(` calls in the file.
 * (An OPTIONAL org — `if (organizationId) conditions.push(…)` — answers to
 * tenantKeyIsNeverOmitted.test.ts, not here.)
 */
function predicateText(statement: string, code: string): string {
  let text = statement;
  const idents = new Set([
    ...[...statement.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)].map((m) => m[1]),
    ...[...statement.matchAll(/\.\s*where\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)].map((m) => m[1]),
  ]);
  for (const id of idents) {
    for (const m of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${id}\\b[^;]*;`, "g"))) text += m[0];
    for (const m of code.matchAll(new RegExp(`\\b${id}\\s*\\.\\s*push\\s*\\([^;]*;`, "g"))) text += m[0];
  }
  return text;
}

/** The statement with every `.set(…)` argument list removed: a value written is not a predicate. */
function withoutSet(statement: string): string {
  let out = "";
  let i = 0;
  while (i < statement.length) {
    const hit = /^\.\s*set\s*\(/.exec(statement.slice(i));
    if (!hit) {
      out += statement[i++];
      continue;
    }
    let depth = 0;
    let j = i + hit[0].length - 1;
    for (; j < statement.length; j++) {
      if (statement[j] === "(") depth++;
      else if (statement[j] === ")" && --depth === 0) break;
    }
    i = j + 1;
  }
  return out;
}

const ORG_COLUMN = String.raw`[\w$.]+\.organizationId(?:\s+as\s+[\w<>[\]]+)?`;
/**
 * An org predicate: `eq`/`inArray(<x>.organizationId, value)` (group 1 is the
 * column, group 2 the value, so a column compared with itself is refused),
 * `isNull(<x>.organizationId)`, the raw-SQL forms, or the scoped-db helpers.
 */
const ORG_PREDICATE = new RegExp(
  String.raw`(?:\b|_)(?:eq|inArray)\(\s*(${ORG_COLUMN})\s*,\s*([^,()]+(?:\([^()]*\))?)` +
    String.raw`|(?:\b|_)isNull\(\s*${ORG_COLUMN}\s*\)` +
    String.raw`|organization_id\s*=\s*\$\{|\$\{\s*[\w$.]+\.organizationId\s*\}\s*=\s*\$\{` +
    String.raw`|\bforOrg\(|\bunscopedForPlatformOps\(`,
  "g",
);
const DRIZZLE_OPS = /^(?:and|or|not|eq|ne|inArray|notInArray|isNull|isNotNull|sql|lt|lte|gt|gte|like|ilike|between|exists)$/;

/** Bodies of same-file functions the WHERE side calls (`this.ownedBy(id, org)`), so a helper predicate is read. */
function calledHelperBodies(text: string, code: string): string {
  let out = "";
  for (const call of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = call[1];
    if (DRIZZLE_OPS.test(name.replace(/^_/, ""))) continue;
    const decl = new RegExp(
      String.raw`(?:function\s+|(?:private|public|protected|static|async)\s+)${reEscape(name)}\s*\([^)]*\)\s*(?::[^{=;]+)?\{`,
      "g",
    );
    for (const d of code.matchAll(decl)) {
      const start = d.index ?? 0;
      let depth = 0;
      let j = start + d[0].length - 1;
      for (; j < code.length; j++) {
        if (code[j] === "{") depth++;
        else if (code[j] === "}" && --depth === 0) break;
      }
      out += code.slice(start, j + 1);
    }
  }
  return out;
}

const bareColumn = (text: string) => text.trim().replace(/\s+as\s+[\w<>[\]]+$/, "");

function hasOrgPredicate(text: string, code: string): boolean {
  for (const m of (text + calledHelperBodies(text, code)).matchAll(ORG_PREDICATE)) {
    if (m[1] && m[2] && bareColumn(m[2]) === bareColumn(m[1])) continue; // eq(t.organizationId, t.organizationId)
    return true;
  }
  return false;
}

/**
 * SELF-SOURCED ORG (audit of #1162, 2026-12-06). A predicate
 * `eq(t.organizationId, v.organizationId)` is true by construction when `v` is
 * the row the same id already picked: `v` was read from the SAME table with no
 * organization predicate, so the write's org comes from the row being written
 * and cannot exclude anything. Such a predicate is not credited.
 *
 * `v` is resolved to its LAST declaration before the statement in the file:
 * `const v = …;`, `const [v] = …;`, or one level through `for (const v of xs)`
 * to `xs`'s declaration. It counts as self-sourced only if that declaration is
 * a read of the same table (`.from(t)` or `db.query.t.`) whose text, resolved
 * like any predicate, names no organization. A `v` that is a parameter, comes
 * from a helper call, or was read under an org predicate stays credited —
 * this is a check on the one shape the audit found, not a proof of provenance.
 * KNOWN LIMIT (second audit, 2026-12-07): provenance is not followed across a
 * call. A handler `f(journeyId, organizationId)` whose caller read the journey
 * by id alone and passed `journey.organizationId` is credited here; the
 * onboardingAutonomy handlers and campaignOptimizer were exactly that and were
 * reverted by hand. Following a parameter to its call sites needs a real call
 * graph, not this scan.
 * The write must also be keyed on the table's own `id`: only then can the
 * loaded row's org exclude nothing.
 */
/** Escape every RegExp metacharacter (identifiers here are `[\w$]+`, but escape fully). */
const reEscape = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

function declarationOf(name: string, before: string): string | null {
  const id = reEscape(name);
  const decls = [
    ...before.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(?:\\[\\s*${id}\\s*\\]|${id})\\s*=([^;]*);`, "g")),
  ];
  const loops = [...before.matchAll(new RegExp(`for\\s*\\(\\s*(?:const|let)\\s+${id}\\s+of\\s+([A-Za-z_$][\\w$]*)\\s*\\)`, "g"))];
  const lastDecl = decls.at(-1);
  const lastLoop = loops.at(-1);
  if (lastLoop && (!lastDecl || (lastLoop.index ?? 0) > (lastDecl.index ?? 0))) {
    return declarationOf(lastLoop[1], before.slice(0, lastLoop.index));
  }
  return lastDecl ? lastDecl[1] : null;
}

function isSelfSourced(rawTable: string, statement: string, code: string, at: number): boolean {
  const table = reEscape(rawTable);
  const orgEq = new RegExp(
    `eq\\(\\s*${table}\\.organizationId\\s*,\\s*([A-Za-z_$][\\w$]*)(?:\\[\\d+\\])?\\??\\.organizationId\\s*\\)`,
    "g",
  );
  const hits = [...statement.matchAll(orgEq)];
  if (hits.length === 0) return false;
  // The tautology needs the write to be keyed on the row's own primary key. A
  // write keyed on something else (achMandateSetup supersedes OTHER mandates on
  // the same note, `ne(id)`) is genuinely narrowed by the loaded row's org.
  if (!new RegExp(`\\beq\\(\\s*${table}\\.id\\s*,`).test(statement)) return false;
  // Any OTHER org token in the statement still scopes it.
  if (hasOrgPredicate(predicateText(withoutSet(statement.replace(orgEq, "")), code), code)) return false;
  const before = code.slice(0, at);
  return hits.every((h) => {
    const decl = declarationOf(h[1], before);
    if (!decl) return false;
    const readsSameTable = new RegExp(`\\.from\\(\\s*${table}\\s*\\)|\\bquery\\.${table}\\.`).test(decl);
    return readsSameTable && !hasOrgPredicate(predicateText(decl, code), code);
  });
}

/** Every UPDATE/DELETE statement on an org-scoped table, and whether it names the org. */
function writeStatements(src: string): Array<{ kind: string; table: string; scoped: boolean }> {
  const code = stripComments(src);
  const re = /\b(?:db|tx|trx|trans|client)\s*\.\s*(update|delete)\s*\(\s*(\w+)\s*\)([\s\S]*?);/g;
  const out: Array<{ kind: string; table: string; scoped: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    if (!ORG_TABLES.has(m[2])) continue;
    const named = hasOrgPredicate(predicateText(withoutSet(m[3]), code), code);
    out.push({ kind: m[1], table: m[2], scoped: named && !isSelfSourced(m[2], m[3], code, m.index) });
  }
  return out;
}

function unscopedByKey(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of SERVER_FILES) {
    for (const w of writeStatements(readFileSync(f, "utf8"))) {
      if (w.scoped) continue;
      const k = `${f}::${w.kind}::${w.table}`;
      counts[k] = (counts[k] ?? 0) + 1;
    }
  }
  return counts;
}

describe("the detector (canaries)", () => {
  const withTables = (s: string) => {
    // Canaries run against real table identifiers.
    expect(ORG_TABLES.has("deals")).toBe(true);
    return writeStatements(s);
  };
  it.each([
    ["an unscoped delete", "await db.delete(deals).where(inArray(deals.propertyId, ids));", false],
    ["an unscoped update", "await db.update(deals).set({ status: 'x' }).where(eq(deals.id, id));", false],
    ["a transaction update", "await tx.update(deals).set({ a: 1 }).where(eq(deals.id, id));", false],
    ["a multi-line scoped delete", "await db\n  .delete(deals)\n  .where(and(eq(deals.organizationId, orgId), eq(deals.id, id)));", true],
    ["a scoped update", "await db.update(deals).set({ a: 1 }).where(and(eq(deals.id, id), eq(deals.organizationId, org.id)));", true],
    [
      "a predicate list that names the org",
      "const conditions = [eq(deals.id, id)];\nconditions.push(eq(deals.organizationId, orgId));\nawait db.delete(deals).where(and(...conditions));",
      true,
    ],
    [
      "a predicate list that does NOT name the org",
      "const conds = [eq(deals.id, id)];\nawait db.delete(deals).where(and(...conds));",
      false,
    ],
    ["a whole clause in one variable", "const clause = eq(deals.propertyId, pid);\nawait db.update(deals).set({ a: 1 }).where(clause);", false],
    // Self-sourced org (audit of #1162): the org comes from the row the id picked.
    [
      "a self-sourced org (select by id, same table)",
      "const [deal] = await db.select().from(deals).where(eq(deals.id, id));\nawait db.update(deals).set({ a: 1 }).where(and(eq(deals.id, id), eq(deals.organizationId, deal.organizationId)));",
      false,
    ],
    [
      "a self-sourced org (query API findFirst by id)",
      "const deal = await db.query.deals.findFirst({ where: eq(deals.id, id) });\nawait db.update(deals).set({ a: 1 }).where(and(eq(deals.id, id), eq(deals.organizationId, deal.organizationId)));",
      false,
    ],
    [
      "a self-sourced org through a loop over an unscoped read",
      "const rows = await db.select().from(deals).where(eq(deals.status, 'x'));\nfor (const d of rows) {\n  await db.update(deals).set({ a: 1 }).where(and(eq(deals.id, d.id), eq(deals.organizationId, d.organizationId)));\n}",
      false,
    ],
    [
      "a row read UNDER an org predicate (credited)",
      "const [deal] = await db.select().from(deals).where(and(eq(deals.id, id), eq(deals.organizationId, orgId)));\nawait db.update(deals).set({ a: 1 }).where(and(eq(deals.id, id), eq(deals.organizationId, deal.organizationId)));",
      true,
    ],
    [
      "a sibling write keyed off the row, not by its id (credited)",
      "const [m] = await db.select().from(deals).where(eq(deals.id, id));\nawait db.update(deals).set({ a: 1 }).where(and(eq(deals.organizationId, m.organizationId), eq(deals.propertyId, m.propertyId), ne(deals.id, m.id)));",
      true,
    ],
    [
      "a row's org that is a parameter's (credited)",
      "async function f(campaign: Campaign) {\n  await db.update(deals).set({ a: 1 }).where(and(eq(deals.id, campaign.dealId), eq(deals.organizationId, campaign.organizationId)));\n}",
      true,
    ],
    [
      "a parent row read from ANOTHER table (credited: not self-sourced)",
      "const [lead] = await db.select().from(leads).where(eq(leads.id, leadId));\nawait db.update(deals).set({ a: 1 }).where(and(eq(deals.id, id), eq(deals.organizationId, lead.organizationId)));",
      true,
    ],
    // A fake predicate is not a predicate (2026-12-08).
    ["an org only in .set({…})", "await db.update(deals).set({ organizationId: orgId, a: 1 }).where(eq(deals.id, id));", false],
    ["an org only in a spread .set", "const row = { organizationId: orgId, a: 1 };\nawait db.update(deals).set({ ...row }).where(eq(deals.id, id));", false],
    ["a tautology in raw sql", "await db.delete(deals).where(and(eq(deals.id, id), sql`${orgId} = ${orgId}`));", false],
    ["the org column compared with itself", "await db.delete(deals).where(and(eq(deals.id, id), eq(deals.organizationId, deals.organizationId)));", false],
    ["an org token in an unrelated value", "await db.delete(deals).where(eq(deals.propertyId, orgIdLookup.propertyId));", false],
    ["a helper whose body names no org", "function byId(id: number) { return eq(deals.id, id); }\nawait db.delete(deals).where(byId(id));", false],
    ["an import alias and a cast", "await db.update(deals).set({ a: 1 }).where(_and(_eq(deals.id, id), _eq(deals.organizationId as any, orgId)));", true],
    ["a raw-sql org predicate", "await db.delete(deals).where(sql`${deals.organizationId} = ${orgId} AND ${deals.id} = ${id}`);", true],
    ["a write confined to platform rows", "await db.update(deals).set({ a: 1 }).where(and(eq(deals.id, id), isNull(deals.organizationId)));", true],
    [
      "a same-file helper whose body is a real predicate",
      "class S {\n  private ownedBy(id: number, organizationId: number) {\n    return and(eq(deals.id, id), eq(deals.organizationId, organizationId));\n  }\n  async f() { await db.update(deals).set({ a: 1 }).where(this.ownedBy(id, organizationId)); }\n}",
      true,
    ],
  ])("sees %s", (_l, src, scoped) => {
    const w = withTables(src as string);
    expect(w).toHaveLength(1);
    expect(w[0].scoped).toBe(scoped);
  });
  it("ignores a write quoted in a comment", () => {
    expect(withTables("// was: await db.delete(deals).where(inArray(deals.propertyId, ids));\nconst x = 1;")).toEqual([]);
  });
});

describe("the population", () => {
  it("is real (floors)", () => {
    expect(SERVER_FILES.length).toBeGreaterThan(1000);
    expect(ORG_TABLES.size).toBeGreaterThan(200);
    const all = SERVER_FILES.flatMap((f) => writeStatements(readFileSync(f, "utf8")));
    expect(all.length).toBeGreaterThan(500);
  });
});

describe("unscoped writes only shrink", () => {
  const current = unscopedByKey();
  const base = baseline as Record<string, number>;

  it("no NEW unscoped UPDATE/DELETE on an org-scoped table", () => {
    const grown = Object.entries(current)
      .filter(([k, n]) => n > (base[k] ?? 0))
      .map(([k, n]) => `${k}: ${n} (baseline ${base[k] ?? 0}) — name the organization in the statement`);
    expect(grown).toEqual([]);
  });

  it("a fixed write lowers its baseline in the same commit (no stale headroom)", () => {
    const stale = Object.entries(base)
      .filter(([k, n]) => (current[k] ?? 0) < n)
      .map(([k, n]) => `${k}: baseline ${n}, now ${current[k] ?? 0} — lower it in orgScopedWrites.baseline.json`);
    expect(stale).toEqual([]);
  });
});
