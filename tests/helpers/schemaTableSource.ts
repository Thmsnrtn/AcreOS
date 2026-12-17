/**
 * schemaTableSource.ts — where a table is declared, now that the schema is
 * split (DEFECT-0048).
 *
 * Tests that read a table's declaration as TEXT used to read shared/schema.ts,
 * because that is where every table lived. Each monolith-split batch moves
 * tables into shared/schema/*.ts, and a test pinned to the monolith's path then
 * fails to find its table — or, worse, a test that only asserts ABSENCE goes
 * green over a file the table has left. Batch 3 moved 292 tables at once.
 *
 * So a test asks for the table, not the file: `schemaFileDeclaring("offers")`
 * reads the whole schema population (the monolith plus every module), finds the
 * ONE file that declares `pgTable("offers"`, and returns its path and raw text.
 * Zero or two declaring files is a failure, not a guess. The search runs over
 * comment-stripped text, so a comment that names a moved table (every moved
 * section leaves a pointer) cannot be mistaken for its declaration.
 */
import fs from "fs";
import path from "path";
import { stripComments } from "./stripComments";

const ROOT = path.resolve(__dirname, "../..");

/** The schema population, repo-relative: the monolith and every module. */
export const SCHEMA_SOURCE_FILES: readonly string[] = [
  "shared/schema.ts",
  ...fs
    .readdirSync(path.join(ROOT, "shared/schema"))
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => `shared/schema/${f}`),
];

const cache = new Map<string, { raw: string; code: string }>();
function load(rel: string): { raw: string; code: string } {
  let hit = cache.get(rel);
  if (!hit) {
    const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
    hit = { raw, code: stripComments(raw) };
    cache.set(rel, hit);
  }
  return hit;
}

function theOneFileWith(needle: string, label: string): { file: string; src: string } {
  const hits = SCHEMA_SOURCE_FILES.filter((rel) => load(rel).code.includes(needle));
  if (hits.length !== 1) {
    throw new Error(
      `${label}: expected exactly one declaring file, found ${hits.length}` +
        (hits.length ? `: ${hits.join(", ")}` : ` among ${SCHEMA_SOURCE_FILES.length} schema files`),
    );
  }
  return { file: hits[0], src: load(hits[0]).raw };
}

/** The one schema file that declares `table` (its SQL name), and its raw text. */
export function schemaFileDeclaring(table: string): { file: string; src: string } {
  return theOneFileWith(`pgTable("${table}"`, `schemaFileDeclaring(${JSON.stringify(table)})`);
}

/** The one schema file that declares the table bound to `constName`, and its raw text. */
export function schemaFileDeclaringConst(constName: string): { file: string; src: string } {
  return theOneFileWith(`export const ${constName} = pgTable(`, `schemaFileDeclaringConst(${JSON.stringify(constName)})`);
}
