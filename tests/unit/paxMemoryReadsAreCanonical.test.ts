/**
 * Every prompt-building read of Pax's memory tables goes through a registered
 * reader (RW-P2 M-2, desk GO 7901123722).
 *
 * Pax keeps three memory tables (`pax_memory`, `agent_memory`,
 * `pax_user_context`). Before M-1/M-2 each prompt path read a different one
 * with its own predicate, and two of those reads lost data that existed
 * (a recency window that dropped the calibration; a preference read that
 * never looked at the store preferences are written to). One reader per
 * concern is the fix; this gate keeps it that way.
 *
 * ── POPULATION ─────────────────────────────────────────────────────────────
 * Every `.ts` file under `server/ai/**` and `server/services/pax/**` (tests
 * excluded), with a file-count floor so the walk cannot silently empty.
 *
 * ── SHAPES (each has a canary below) ───────────────────────────────────────
 *   - a Drizzle read: `.from(<table>)`, including an aliased import;
 *   - the relational API: `db.query.<table>.`;
 *   - the storage facade's memory read: `getAgentMemories(`;
 *   - raw SQL naming the table after FROM or JOIN.
 * Writes (`insert`, `update`, `delete`) are not reads and are not counted.
 *
 * ── REGISTER ───────────────────────────────────────────────────────────────
 * A file outside the register that reads a memory table fails. Each registered
 * file must still read (per-member vacuity): a reader that stops matching
 * reads exactly like a clean codebase.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const POPULATION_DIRS = ["server/ai", "server/services/pax"];
/** Measured 2026-12-21. The walk may grow; it may not silently shrink below this. */
const POPULATION_FLOOR = 39;

const TABLES = [
  { symbol: "paxMemory", sql: "pax_memory" },
  { symbol: "agentMemory", sql: "agent_memory" },
  { symbol: "paxUserContext", sql: "pax_user_context" },
] as const;

/** The readers. Everything else in the population reads none of the tables. */
const REGISTER: Record<string, { why: string; exemption?: true }> = {
  "server/services/pax/memoryRecall.ts": { why: "canonical preference reader (M-2)" },
  "server/services/pax/calibrationContext.ts": { why: "canonical calibration reader (M-1)" },
  "server/services/pax/userContext.ts": { why: "canonical pax_user_context reader (S-11 appendix)" },
  "server/ai/tools.ts": {
    why: "recall_facts: the org's remembered facts (remember_fact writes them as userId \"pax\"), a fact read and not a preference read. Found only once the gate read destructured dynamic imports; left as-is in M-2, reported to the desk",
  },
  "server/ai/supportAgent.ts": {
    why: "REGISTERED EXEMPTION: Duet's released file; recall_user_memory reads pax_memory directly until Duet adopts memoryRecall (D3 is queued to Duet)",
    exemption: true,
  },
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Names a file may read each table through. The bare symbols always count,
 * however (or whether) they were imported: a destructured dynamic import
 * (`const { paxMemory } = await import("@shared/schema")`, a shape
 * executive.ts itself uses) binds the same name a static import does. Aliases
 * are added from both `{ paxMemory as pm }` and `{ paxMemory: pm }`.
 */
function localNames(src: string): string[] {
  const names = new Set<string>(TABLES.map((t) => t.symbol));
  for (const m of src.matchAll(/\{([^{}]*)\}\s*(?:from\s*["'][^"']+["']|=\s*await\s+import\s*\()/g)) {
    for (const part of m[1].split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+|\s*:\s*/);
      if (alias && TABLES.some((t) => t.symbol === orig?.trim())) names.add(alias.trim());
    }
  }
  return [...names];
}

/** The memory-table reads in one comment-stripped source. */
export function memoryReads(src: string): string[] {
  const hits: string[] = [];
  for (const name of localNames(src)) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // An optional namespace prefix: `.from(schema.paxMemory)`.
    if (new RegExp(`\\.from\\(\\s*(?:[\\w$]+\\s*\\.\\s*)?${esc}\\s*[,)]`).test(src)) hits.push(`from(${name})`);
  }
  for (const t of TABLES) {
    if (new RegExp(`\\.query\\.${t.symbol}\\.`).test(src)) hits.push(`query.${t.symbol}`);
    if (new RegExp(`\\b(?:FROM|JOIN)\\s+"?${t.sql}\\b`, "i").test(src)) hits.push(`sql ${t.sql}`);
  }
  if (/\bgetAgentMemories\s*\(/.test(src)) hits.push("getAgentMemories(");
  return hits;
}

const files = POPULATION_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");
const readsByFile = new Map(files.map((f) => [rel(f), memoryReads(stripComments(fs.readFileSync(f, "utf8")))]));

describe("Pax memory reads go through a registered reader", () => {
  it("the population is not empty", () => {
    expect(files.length).toBeGreaterThanOrEqual(POPULATION_FLOOR);
  });

  it("no file outside the register reads a memory table", () => {
    const offenders = [...readsByFile].filter(([f, hits]) => hits.length > 0 && !REGISTER[f]);
    expect(offenders).toEqual([]);
  });

  it.each(Object.keys(REGISTER))("registered reader %s still reads (vacuity)", (f) => {
    expect(readsByFile.has(f), `${f} is no longer in the population`).toBe(true);
    expect(readsByFile.get(f)!.length).toBeGreaterThan(0);
  });

  it("exactly one exemption is on the record", () => {
    expect(Object.entries(REGISTER).filter(([, v]) => v.exemption).map(([k]) => k)).toEqual([
      "server/ai/supportAgent.ts",
    ]);
  });

  it("both Pax prompt builders take preferences from the canonical reader", () => {
    const exec = stripComments(fs.readFileSync(path.join(ROOT, "server/ai/executive.ts"), "utf8"));
    expect(exec.match(/await buildPreferencePromptBlock\(\{\s*organizationId:\s*org\.id,\s*userId\s*\}\)/g)?.length).toBe(2);
    expect(exec).not.toMatch(/function loadUserPreferenceContext/);
  });
});

describe("canaries: each read shape is detected", () => {
  const cases: Array<[string, string]> = [
    ["drizzle", `import { paxMemory } from "@shared/schema";\nawait db.select().from(paxMemory).where(x);`],
    ["aliased", `import { agentMemory as am } from "@shared/schema";\nawait db.select().from(am);`],
    ["multiline", `import { paxUserContext } from "@shared/schema";\nawait db\n  .select()\n  .from(\n    paxUserContext,\n  );`],
    ["dynamic import", `const { paxMemory } = await import("@shared/schema");\nawait db.select().from(paxMemory);`],
    ["dynamic alias", `const { agentMemory: am } = await import("@shared/schema");\nawait db.select().from(am);`],
    ["namespace", `const schema = await import("@shared/schema");\nawait db.select().from(schema.paxMemory);`],
    ["relational", `await db.query.agentMemory.findMany({});`],
    ["facade", `await storage.getAgentMemories(orgId, undefined, 50);`],
    ["raw sql", 'await db.execute(sql`SELECT * FROM pax_memory WHERE x`);'],
    ["raw join", 'sql`select 1 from leads join "agent_memory" on true`'],
  ];
  it.each(cases)("%s", (_name, src) => {
    expect(memoryReads(src).length).toBeGreaterThan(0);
  });

  it("writes are not reads", () => {
    const src = `import { paxMemory } from "@shared/schema";\nawait db.insert(paxMemory).values(v);\nawait db.update(paxMemory).set(s);\nawait db.delete(paxMemory).where(w);`;
    expect(memoryReads(src)).toEqual([]);
  });
});
