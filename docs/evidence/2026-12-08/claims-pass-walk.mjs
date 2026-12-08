// Claims-pass population walker. Reads string literals (TS parser — comments are
// never visited), JSON string values, and HTML/MD text, from the outward-claim
// population, and buckets each string by the launch vertical(s) it mentions.
// Usage: node walk.mjs <repoRoot> <outDir>
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const root = path.resolve(process.argv[2] ?? ".");
const out = process.argv[3];
const require = createRequire(path.join(root, "package.json"));
const ts = require("typescript");

const POP = {
  "landing": ["client/src/pages/landing.tsx", "client/src/pages/landing/*.tsx", "client/src/pages/landing/copy.ts", "client/src/lib/landing-copy.ts"],
  "public-pages": [
    "client/src/pages/{pricing,why,founding-member,trust,security,transparency,status,changelog,glossary,public-county-guide,public-parcel-report,sub-processors,field-notes-archive,field-note-detail,terms,terms-history,privacy}.tsx",
    "client/src/pages/learn/*.ts", "client/src/pages/learn/*.tsx", "client/src/pages/compare/*.tsx", "client/src/pages/tools/*.tsx",
    "client/src/components/public-footer.tsx", "client/src/components/public-land/*.tsx",
  ],
  "signup-onboarding": ["client/src/pages/auth-page.tsx", "client/src/pages/onboarding-v2.tsx", "client/src/lib/personaVocabulary.ts", "client/src/lib/personaFit.ts", "shared/onboarding/*.ts", "shared/models/persona-mapping.ts"],
  "served-data": ["client/src/data/*.ts", "client/public/*.json", "client/public/sitemap.xml", "client/index.html"],
  "registry": ["shared/business-types.ts", "shared/business-types/*.ts", "shared/governance/evidenceLadder.ts"],
  "pax": ["server/services/pax/personaContext.ts", "server/ai/paxExecutivePrompt.ts", "server/ai/notesTools.ts", "server/ai/taxCertificateTools.ts", "server/ai/wholesaleTools.ts", "server/ai/buyHoldTools.ts", "server/ai/landTools.ts", "server/ai/tools.ts", "server/ai/supportAgent.ts"],
  "email-seo": ["server/routes-seo-head.ts", "server/services/lifecycleProgram.ts", "server/services/onboarding.ts", "server/services/onboardingEnhancements.ts"],
  "content": ["content/learn/land-flipping/*", "content/learn/note-investing/*", "content/learn/county/arizona/*", "content/learn/county/texas/*", "content/emails/*", "content/blog/*", "content/marketing/*", "content/outreach/*", "content/demo/*"],
  "marketing-docs": ["docs/marketing/*.md", "docs/marketing/blog/*.md", "docs/marketing/x-threads/*.md", "docs/marketing/outreach/*.md"],
  "public-docs": ["docs/legal/terms-of-service.md", "docs/legal/privacy-policy.md", "docs/legal/data-processing-agreement.md", "README.md"],
};

function expand(pat) {
  const brace = pat.match(/\{([^}]+)\}/);
  if (brace) return brace[1].split(",").flatMap((b) => expand(pat.replace(brace[0], b)));
  if (!pat.includes("*")) return fs.existsSync(path.join(root, pat)) ? [pat] : [];
  // Glob basename → regex: escape EVERY regex metacharacter (backslash included), then turn \* back into .*
  const esc = path.basename(pat).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*");
  const dir = path.dirname(pat), re = new RegExp("^" + esc + "$");
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs).filter((f) => re.test(f) && !/\.test\./.test(f)).map((f) => path.join(dir, f));
}

const V = {
  note_investor: /\bnotes?\b(?! *(tape|field))|borrower|seller[- ]financ|owner[- ]financ|amortiz|servic(e|ing) (a |the )?(loan|note)|payoff|dunning|\bdelinquen/i,
  tax_lien_deed: /tax[- ](lien|deed|sale|certificate|cert\b|delinquen)|redemption|auction|quiet[- ]title|\bliens?\b/i,
  residential_wholesaler: /wholesal|assignment|buyer[- ]?(list|blast)|cash buyers?|double[- ]clos|earnest money|\bEMD\b|dispositions?\b/i,
  buy_and_hold: /rental|landlord|tenant|\blease|rent[- ]?(roll|ledger|collect|charge|payment)|buy[- ]and[- ]hold|maintenance ticket|security deposit/i,
  land_flipper: /\bland\b|parcel|\bacre|blind offer|\bcomps?\b|land flip|vacant/i,
};

const rows = [];
const units = {};
function emit(cat, file, line, text) {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length < 12 || !/[a-z] [a-z]/i.test(t)) return; // skip ids/classes
  units[file] = (units[file] || 0) + 1;
  for (const [v, re] of Object.entries(V)) if (re.test(t)) rows.push({ v, cat, file, line, text: t });
}

function walkTs(file, cat) {
  const src = fs.readFileSync(path.join(root, file), "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  (function visit(n) {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) emit(cat, file, lineOf(n), n.text);
    else if (ts.isTemplateExpression(n)) emit(cat, file, lineOf(n), n.head.text + n.templateSpans.map((s) => "${…}" + s.literal.text).join(""));
    else if (ts.isJsxText(n)) emit(cat, file, lineOf(n), n.text);
    ts.forEachChild(n, visit);
  })(sf);
}
function walkJson(file, cat) {
  const src = fs.readFileSync(path.join(root, file), "utf8");
  const lines = src.split("\n");
  // line-accurate: each JSON string value on its own line in these pretty-printed assets
  lines.forEach((l, i) => { for (const m of l.matchAll(/"((?:[^"\\]|\\.)*)"/g)) emit(cat, file, i + 1, JSON.parse(`"${m[1]}"`)); });
}
function walkText(file, cat) {
  const src = fs.readFileSync(path.join(root, file), "utf8");
  // Not a sanitizer — text extraction for keyword bucketing. A character scan
  // (no regex) blanks HTML comments (multi-line included) and tags, keeping
  // newlines so line numbers stay exact.
  let out = "", i = 0;
  while (i < src.length) {
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      const stop = end === -1 ? src.length : end + 3;
      out += src.slice(i, stop).replace(/[^\n]/g, "");
      i = stop;
    } else if (src[i] === "<") {
      const end = src.indexOf(">", i + 1);
      const stop = end === -1 ? src.length : end + 1;
      out += " " + src.slice(i, stop).replace(/[^\n]/g, "");
      i = stop;
    } else out += src[i++];
  }
  out.split("\n").forEach((l, n) => emit(cat, file, n + 1, l));
}

const popList = [];
for (const [cat, pats] of Object.entries(POP)) {
  const files = [...new Set(pats.flatMap(expand))].sort();
  if (files.length === 0) throw new Error(`population member ${cat} matched no files — vacuous`);
  for (const f of files) {
    popList.push(`${cat}\t${f}`);
    if (/\.(tsx?|mts)$/.test(f)) walkTs(f, cat);
    else if (f.endsWith(".json")) walkJson(f, cat);
    else walkText(f, cat);
  }
}
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "population.tsv"), popList.map((p) => `${p}\t${units[p.split("\t")[1]] || 0}`).join("\n") + "\n");
for (const v of Object.keys(V)) {
  const r = rows.filter((x) => x.v === v);
  fs.writeFileSync(path.join(out, `hits-${v}.tsv`), r.map((x) => `${x.cat}\t${x.file}:${x.line}\t${x.text.slice(0, 400)}`).join("\n") + "\n");
  console.log(v, r.length);
}
console.log("files", popList.length);
