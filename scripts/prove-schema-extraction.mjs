#!/usr/bin/env node
/**
 * DEFECT-0048 — proves a schema extraction moved text and changed nothing.
 *
 *   node scripts/prove-schema-extraction.mjs <base-ref> <module> [<module> …]
 *
 * It rebuilds the monolith as it was at <base-ref> from the CURRENT files and
 * requires a byte-identical result:
 *   - each pointer line `// <TITLE> → shared/schema/<module>.ts (DEFECT-0048)`
 *     naming one of <module>s is replaced by that module's section with the
 *     same title (a section runs from its 3-line `// ====` header to the next
 *     header or the end of the module);
 *   - the import block introduced for those modules, and their `export *`
 *     lines, are removed.
 * Every module section must be consumed exactly once, and no moved section may
 * carry an import or re-export (its relative specifier would change meaning
 * in the new file). So the extraction moved
 * whole sections verbatim and added nothing but pointers, imports and exports:
 * no table, column, index or insert schema changed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [base, ...mods] = process.argv.slice(2);
if (!base || mods.length === 0) { console.error("usage: prove-schema-extraction.mjs <base-ref> <module>…"); process.exit(2); }
const before = execFileSync("git", ["show", `${base}:shared/schema.ts`], { encoding: "utf8", maxBuffer: 1 << 26 });
const after = readFileSync("shared/schema.ts", "utf8").split("\n");
const isRule = (l) => /^\/\/ ={10,}\s*$/.test(l);

// Sections of each module, keyed by title.
const sections = new Map(); // title -> { mod, text, used }
for (const m of mods) {
  const t = readFileSync(`shared/schema/${m}.ts`, "utf8").split("\n");
  let i = 0;
  while (!t[i].startsWith(" */")) i++;
  i++;
  while (t[i].startsWith("import ")) i++;
  if (t[i] !== "") throw new Error(`${m}: expected one blank line after imports (line ${i + 1})`);
  i++;
  const body = t.slice(i);
  while (body.length && body[body.length - 1] === "") body.pop();
  // A moved section must carry no module specifier of its own. Relative
  // specifiers resolve against the file that holds them, so an `export *` or
  // `import` swept along with a section would point somewhere else once it
  // moves, even though the text is byte-identical. The byte-for-byte rebuild
  // below cannot see that, so it is refused here.
  body.forEach((l, k) => {
    if (/^\s*(?:import\b|export\s*(?:\*|\{[^}]*\})\s*from\b)/.test(l)) throw new Error(`${m}: module specifier inside a moved section (body line ${k + 1}): ${l.trim()}`);
  });
  const starts = [];
  for (let k = 0; k + 2 < body.length; k++) if (isRule(body[k]) && /^\/\/ \S/.test(body[k + 1]) && !isRule(body[k + 1]) && isRule(body[k + 2])) starts.push(k);
  if (starts[0] !== 0) throw new Error(`${m}: body does not start at a section header`);
  for (let s = 0; s < starts.length; s++) {
    let end = s + 1 < starts.length ? starts[s + 1] : body.length;
    // modules separate sections with exactly one blank line
    if (s + 1 < starts.length) { if (body[end - 1] !== "") throw new Error(`${m}: no separator before section ${s + 2}`); end--; }
    const title = body[starts[s] + 1].replace(/^\/\/ /, "").trim();
    if (sections.has(title)) throw new Error(`duplicate section title: ${title}`);
    sections.set(title, { mod: m, text: body.slice(starts[s], end).join("\n"), used: 0 });
  }
}

const modSet = new Set(mods);
const out = [];
let fail = 0;
for (let i = 0; i < after.length; i++) {
  const l = after[i];
  let m;
  if ((m = l.match(/^\/\/ (.*) → shared\/schema\/([\w-]+)\.ts \(DEFECT-0048\)$/)) && modSet.has(m[2])) {
    const s = sections.get(m[1]);
    if (!s || s.mod !== m[2]) { console.error(`no section "${m[1]}" in ${m[2]}`); fail++; continue; }
    s.used++;
    out.push(s.text);
    continue;
  }
  if ((m = l.match(/^export \* from "\.\/schema\/([\w-]+)";$/)) && modSet.has(m[1])) continue;
  if ((m = l.match(/^import \{ [\w, ]+ \} from "\.\/schema\/([\w-]+)";$/)) && modSet.has(m[1])) continue;
  // a tie-break re-export restores a name a moved declaration used to shadow;
  // prove-schema-exports.mjs proves it resolves exactly as before
  if ((m = l.match(/^export type \{ [\w, ]+ \} from "\.\/schema\/([\w-]+)";$/)) && modSet.has(m[1])) continue;
  if (/^\/\/ DEFECT-0048 tie-break: /.test(l)) { while (/^\/\/ /.test(after[i + 1] || "") && !/→ shared\/schema/.test(after[i + 1])) i++; continue; }
  if (/^\/\/ DEFECT-0048 batch \d+: tables moved to shared\/schema\/\*\.ts that the monolith$/.test(l) && /^\/\/ still names lazily/.test(after[i + 1] || "")) {
    // the introducing comment, its second line, and the blank line before it
    i++;
    if (out[out.length - 1] === "") out.pop();
    continue;
  }
  out.push(l);
}
for (const [title, s] of sections) if (s.used !== 1) { console.error(`section "${title}" (${s.mod}) used ${s.used} times`); fail++; }
const rebuilt = out.join("\n");
if (rebuilt !== before) {
  const a = rebuilt.split("\n"), b = before.split("\n");
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  console.error(`rebuilt monolith differs from ${base} at line ${k + 1}:\n  rebuilt: ${a[k]}\n  ${base}: ${b[k]}`);
  fail++;
}
const tables = (s) => (s.match(/\bpgTable\(/g) || []).length;
console.log(`${base}: ${before.split("\n").length} lines, ${tables(before)} tables → monolith now ${after.length} lines, ${tables(after.join("\n"))} tables; ${sections.size} sections moved into ${mods.length} module(s)`);
if (fail) { console.error(`FAILED (${fail})`); process.exit(1); }
console.log("PROVEN: rebuilding the monolith from the new files reproduces the base byte for byte.");
