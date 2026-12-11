/**
 * Prints every client read whose failure path yields a literal (DEFECT-0281),
 * as JSON, from the same parser the gate uses (tests/helpers/emptyOnFailure.ts).
 *   npx tsx scripts/census-empty-on-failure.ts > census.json
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { scanEmptyOnFailure } from "../tests/helpers/emptyOnFailure";

const ROOT = path.resolve(process.cwd(), "client/src");
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}
const files = walk(ROOT).map((f) => path.relative(process.cwd(), f).split(path.sep).join("/"));
let reads = 0, queryFns = 0, writes = 0;
const sites = [];
for (const f of files) {
  const r = scanEmptyOnFailure(f, readFileSync(f, "utf8"));
  reads += r.reads; queryFns += r.queryFns; writes += r.writes;
  sites.push(...r.sites);
}
console.log(JSON.stringify({ files: files.length, reads, queryFns, writes, sites }, null, 1));
