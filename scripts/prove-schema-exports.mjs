#!/usr/bin/env node
/**
 * DEFECT-0048 — proves a schema extraction left the barrel's EXPORT SURFACE
 * exactly as it was.
 *
 *   node scripts/prove-schema-exports.mjs <base-checkout-dir> [<new-checkout-dir>]
 *
 * prove-schema-extraction.mjs proves the text moved and nothing else changed.
 * That is not the same claim. A declaration that lived in the monolith
 * shadowed any same-named export reaching the barrel through `export *`; once
 * it moves into its own module, two `export *` lines name it: tsc reports the
 * ambiguity (TS2308) and the name no longer means what it meant. The text is
 * byte-identical and the barrel's meaning changed (batch 3 did exactly this to
 * SanctionsListEntry, which then resolved to hardening.ts's type of that name).
 *
 * So this resolves every export of shared/schema.ts with the type checker, in
 * both trees, follows each alias to its declaration, and requires:
 *   - the same set of export names, and
 *   - each name resolving to a declaration with the same source text
 *     (sections move verbatim, so the declaration text is the identity).
 */
import path from "node:path";
import ts from "typescript";

const [baseDir, newDir = process.cwd()] = process.argv.slice(2);
if (!baseDir) {
  console.error("usage: prove-schema-exports.mjs <base-checkout-dir> [<new-checkout-dir>]");
  process.exit(2);
}

function surface(dir) {
  const root = path.resolve(dir);
  const cfgPath = path.join(root, "tsconfig.json");
  const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
  const entry = path.join(root, "shared/schema.ts");
  const program = ts.createProgram([entry], { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(entry);
  if (!sf) throw new Error(`${entry}: not in program`);
  const mod = checker.getSymbolAtLocation(sf);
  if (!mod) throw new Error(`${entry}: no module symbol`);
  const out = new Map();
  let unresolved = 0;
  for (const sym of checker.getExportsOfModule(mod)) {
    let target = sym;
    if (target.flags & ts.SymbolFlags.Alias) target = checker.getAliasedSymbol(target);
    const decls = target.declarations ?? [];
    if (decls.length === 0) { unresolved++; out.set(sym.name, "<no declaration>"); continue; }
    // the enclosing top-level statement: identical text when a section moved verbatim
    const texts = decls.map((d) => {
      let n = d;
      while (n.parent && !ts.isSourceFile(n.parent)) n = n.parent;
      return n.getText();
    });
    out.set(sym.name, texts.sort().join("\n/*--*/\n"));
  }
  return { out, unresolved };
}

const a = surface(baseDir);
const b = surface(newDir);
let fail = 0;
for (const [name, text] of a.out) {
  if (!b.out.has(name)) { console.error(`LOST: ${name} is no longer exported by shared/schema.ts`); fail++; }
  else if (b.out.get(name) !== text) { console.error(`CHANGED: ${name} resolves to a different declaration`); fail++; }
}
for (const name of b.out.keys()) if (!a.out.has(name)) { console.error(`ADDED: ${name} is newly exported by shared/schema.ts`); fail++; }
console.log(`base ${a.out.size} exports (${a.unresolved} without declaration) → new ${b.out.size} exports (${b.unresolved} without declaration)`);
// vacuity floor: a barrel that resolved to nothing would compare equal to itself
if (a.out.size < 1000) { console.error(`FAILED: base surface has only ${a.out.size} exports — the resolver read nothing`); process.exit(1); }
if (fail) { console.error(`FAILED (${fail})`); process.exit(1); }
console.log("PROVEN: every export of shared/schema.ts resolves to the same declaration text as before.");
