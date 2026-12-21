/**
 * jobOutputsHaveReaders.test.ts — every scheduled job's output has a reader.
 *
 * THE DEFECT. On 2026-12-18 the nightly autonomous deal machine had, for
 * eleven days, recorded per-org tax-sale matches (`perOrgFeedstock` in its
 * `background_jobs.result`) that nothing read. Every gate was green: the job
 * ran, job health logged it, the deadman saw it, the roster parity test
 * matched it. Every one of them asks "did the job RUN?". None asks "did what
 * it produced reach anyone?". This one does.
 *
 * THE POPULATION is derived, never hand-listed:
 *   - jobs: JOB_ROSTER (server/jobs/jobRegistry.ts), whose parity with every
 *     `withJobLock` / `scheduleSelfRescheduling` registration in server/ is
 *     enforced by jobRosterCoverage.test.ts. This file re-derives the
 *     registration SITES itself (it needs them for reachability) and floors
 *     both counts;
 *   - run results: every `.update(backgroundJobs).set({ … result: … })` in
 *     server/, with the result object's keys parsed out of the source.
 *
 * THE PROPERTY is checked against code, not the register's say-so. For each
 * claimed reader:
 *   - the writer really writes the output (a write-shaped use of the table,
 *     directly or through a named accessor), and the reader really reads it
 *     (a read-shaped use, an accessor it calls, an import of the writer it
 *     uses, a rail the writer calls, or a file artifact it reads);
 *   - the reader is a production file other than the writer and is itself
 *     imported by production code (built-but-unwired readers fail);
 *   - the writer is ENTERED by this job: reachable from the modules the job's
 *     own registration span names — never merely from a registration file
 *     like runScheduledJobs.ts that imports nearly everything. Where such a
 *     multi-job file does the write inline, the write must sit in that job's
 *     span (or a local function it calls);
 *   - a SHARED SINK writer (alert spine, pager, dispatch queue …) proves
 *     nothing per job, so the entry must name the producer that calls it;
 *   - a table many files write needs a named column, unless the reader takes
 *     whole rows.
 * Debt entries are re-checked: one whose output has gained a live reader
 * FAILS — debt can only shrink, and the baseline must come down in the same
 * commit. No-output jobs must be destructive (delete / mutating API call)
 * and record nothing (no insert / update…set) in their unit.
 *
 * KNOWN LIMITS. Liveness stops at server imports: a reader that is an API
 * route counts even if no client page calls it (the founder alert list is
 * one — recorded in the register). A whole-row read delivers every column to
 * the reader's code, not necessarily to a screen. A rail entry proves the
 * job hands its output to the rail, not that a message was delivered.
 *
 * Comments are stripped (tests/helpers/stripComments.ts — a real parse)
 * before any predicate, because the record of a removed reader is exactly the
 * text a substring scan would mistake for a live one.
 */

import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import * as schema from "../../shared/schema";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";
import { JOB_ROSTER } from "../../server/jobs/jobRegistry";
import {
  JOB_OUTPUT_REGISTER,
  type JobNoOutput,
  type JobOutputReader,
} from "../../server/jobs/jobOutputReaders";

const {
  readers: JOB_OUTPUT_READERS,
  debt: JOB_OUTPUT_DEBT,
  debtBaseline: JOB_OUTPUT_DEBT_BASELINE,
  noOutput: JOB_NO_OUTPUT,
  runResultReaders: RUN_RESULT_READERS,
  runResultDebt: RUN_RESULT_DEBT,
  runResultDebtBaseline: RUN_RESULT_DEBT_BASELINE,
} = JOB_OUTPUT_REGISTER;

// Walks and parses server/, shared/, client/src and scripts/ — declared, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const rel = (abs: string) => relative(ROOT, abs).split("\\").join("/");

// ── Floors ──────────────────────────────────────────────────────────────────
// Measured 2026-12-18: 177 roster jobs, 177 with a registration site found,
// 4 background_jobs run-result writers. A floor catches the population
// silently emptying (an import path change, a renamed export).
const ROSTER_FLOOR = 170;
const RUN_RESULT_FILE_FLOOR = 4;

// Files whose `background_jobs` writes are the generic in-memory queue's
// persistence (type is the queued job's runtime type, not a scheduled job's
// run record). Excluded from the run-result population BY NAME, with the
// reason, so a new unresolvable writer is a failure rather than a skip.
const GENERIC_QUEUE_WRITERS: Record<string, string> = {
  "server/services/jobQueue.ts":
    "dual-write persistence for the in-memory JobQueueService: `type` is each queued job's runtime type (email, webhook, …); results are returned to the enqueuer by getJobStatus, not a scheduled job's run record",
};

// ── Source index ────────────────────────────────────────────────────────────
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

const isProductionFile = (r: string) =>
  !/(^|\/)(tests?|__tests__|__mocks__)\//.test(r) && !/\.(test|spec)\.tsx?$/.test(r);

const ALL_FILES = [
  ...walk(join(ROOT, "server")),
  ...walk(join(ROOT, "shared")),
  ...walk(join(ROOT, "client/src")),
  ...walk(join(ROOT, "scripts")),
]
  .map(rel)
  .filter(isProductionFile);

const srcCache = new Map<string, string>();
function src(r: string): string {
  let s = srcCache.get(r);
  if (s === undefined) {
    s = existsSync(join(ROOT, r)) ? stripComments(readFileSync(join(ROOT, r), "utf8")) : "";
    srcCache.set(r, s);
  }
  return s;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function resolveSpecifier(fromRel: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@shared/")) base = join(ROOT, "shared", spec.slice("@shared/".length));
  else if (spec.startsWith("@/")) base = join(ROOT, "client/src", spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(join(ROOT, dirname(fromRel)), spec);
  else return null;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(c) && statSync(c).isFile()) return rel(c);
  }
  return null;
}

const SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;
const importsCache = new Map<string, string[]>();
function importsOf(r: string): string[] {
  let out = importsCache.get(r);
  if (!out) {
    const set = new Set<string>();
    for (const m of src(r).matchAll(SPECIFIER_RE)) {
      const target = resolveSpecifier(r, m[1]);
      if (target) set.add(target);
    }
    out = [...set];
    importsCache.set(r, out);
  }
  return out;
}

let importersIndex: Map<string, Set<string>> | null = null;
function importersOf(r: string): Set<string> {
  if (!importersIndex) {
    importersIndex = new Map();
    for (const f of ALL_FILES) {
      for (const t of importsOf(f)) {
        if (!importersIndex.has(t)) importersIndex.set(t, new Set());
        importersIndex.get(t)!.add(f);
      }
    }
  }
  return importersIndex.get(r) ?? new Set();
}

/** BFS depth from `from` to `to` over static + dynamic imports, or -1. */
function importDepth(from: string, to: string, maxDepth: number): number {
  if (from === to) return 0;
  let frontier = [from];
  const seen = new Set(frontier);
  for (let d = 1; d <= maxDepth; d++) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const t of importsOf(f)) {
        if (t === to) return d;
        if (!seen.has(t)) {
          seen.add(t);
          next.push(t);
        }
      }
    }
    frontier = next;
  }
  return -1;
}

// ── Schema tables (runtime, not a regex over schema files) ────────────────
const TABLES = new Map<string, { sqlName: string; columns: Set<string>; sqlColumns: Map<string, string> }>();
for (const [exportName, value] of Object.entries(schema)) {
  if (is(value, PgTable)) {
    const cols = getTableColumns(value as PgTable);
    TABLES.set(exportName, {
      sqlName: getTableName(value as PgTable),
      columns: new Set(Object.keys(cols)),
      sqlColumns: new Map(Object.entries(cols).map(([k, c]) => [k, c.name])),
    });
  }
}

function writesTable(r: string, table: string): boolean {
  return writesTableText(src(r), table);
}

function writesTableText(s: string, table: string): boolean {
  const t = TABLES.get(table)!;
  return (
    new RegExp(`\\b(?:insert|update|delete)\\(\\s*${escapeRe(table)}\\b`).test(s) ||
    new RegExp(`\\b(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+"?${escapeRe(t.sqlName)}\\b`, "i").test(s)
  );
}

function readsTable(r: string, table: string): boolean {
  const s = src(r);
  const t = TABLES.get(table)!;
  const id = escapeRe(table);
  return (
    new RegExp(`\\.from\\(\\s*${id}\\b`).test(s) ||
    new RegExp(`\\bquery\\.${id}\\.`).test(s) ||
    new RegExp(`\\b(?:inner|left|right|full)?[jJ]oin\\(\\s*${id}\\b`).test(s) ||
    new RegExp(`\\b(?:FROM|JOIN)\\s+\\$\\{\\s*${id}\\s*\\}`).test(s) ||
    new RegExp(`\\b(?:FROM|JOIN)\\s+"?${escapeRe(t.sqlName)}\\b`).test(s)
  );
}

/**
 * Source with import BINDINGS removed — static declarations, `const { a } =
 * await import("…")` and `import("…").then(({ a }) =>` — so a symbol must be
 * USED, not merely imported. (Falsified 2026-12-18: with only static imports
 * stripped, a producer that destructured the sink and never called it read
 * as calling it.)
 */
function withoutStaticImports(s: string): string {
  return s
    .replace(/\bimport\s+(?:type\s+)?[\s\S]*?\bfrom\s*["'][^"']+["'];?/g, " ")
    .replace(/\b(?:const|let|var)\s*\{[^{}]*\}\s*=\s*await\s+import\(\s*["'][^"']+["']\s*\)/g, " ")
    .replace(/\bimport\(\s*["'][^"']+["']\s*\)\s*\.then\(\s*(?:async\s*)?\(\s*\{[^{}]*\}\s*\)/g, " import().then(() ");
}

function usesSymbol(r: string, symbol: string): boolean {
  return usesSymbolText(withoutStaticImports(src(r)), symbol);
}

/** Called (`f(`, `f.x`, `f<T>(`) or passed as an injected dependency (`{ f, … }`, `(…, f)`, `{ enqueue: f }`). */
function usesSymbolText(s: string, symbol: string): boolean {
  const id = escapeRe(symbol);
  return new RegExp(`\\b${id}\\s*(?:\\(|\\.|<)`).test(s) || new RegExp(`[,({:]\\s*${id}\\s*[,)}]`).test(s);
}

function exportsSymbol(r: string, symbol: string): boolean {
  const s = src(r);
  const id = escapeRe(symbol);
  return (
    new RegExp(`\\bexport\\s+(?:default\\s+)?(?:async\\s+)?(?:function\\*?|const|let|class)\\s+${id}\\b`).test(s) ||
    new RegExp(`\\bexport\\s*\\{[^}]*\\b${id}\\b[^}]*\\}`).test(s)
  );
}

function definesAccessor(r: string, symbol: string): boolean {
  const id = escapeRe(symbol);
  return (
    exportsSymbol(r, symbol) ||
    new RegExp(`(?:^|[\\s;{}])(?:async\\s+)?${id}\\s*\\(\\s*this\\b`).test(src(r)) ||
    new RegExp(`(?:^|[\\s;{}])(?:async\\s+)?${id}\\s*\\([^)]*\\)\\s*(?::[^{]+)?\\{`).test(src(r))
  );
}

// ── Registration sites (re-derived; parity is jobRosterCoverage's job) ────
// Each match keeps the SPAN of the registration call — the text the job's
// entry is read from — not just the file.
const REGISTRATION_SHAPES = [
  /withJobLock\(\s*(["'])([^"']+)\1/g,
  /scheduleSelfRescheduling\(\s*\{[\s\S]{0,200}?name:\s*(["'])([^"']+)\1/g,
];

/** Text of a balanced bracket group starting at `openIdx` (inclusive of nothing outside). */
function balancedSpan(s: string, openIdx: number): string {
  const open = s[openIdx];
  const close = open === "{" ? "}" : open === "(" ? ")" : "]";
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) {
        if (c !== close) return "";
        return s.slice(openIdx + 1, i);
      }
    }
  }
  return "";
}

const REGISTRATIONS = new Map<string, Array<{ site: string; span: string }>>();
for (const f of ALL_FILES.filter((f) => f.startsWith("server/"))) {
  const s = src(f);
  for (const shape of REGISTRATION_SHAPES) {
    for (const m of s.matchAll(new RegExp(shape.source, "g"))) {
      const open = s.indexOf("(", m.index!);
      if (!REGISTRATIONS.has(m[2])) REGISTRATIONS.set(m[2], []);
      REGISTRATIONS.get(m[2])!.push({ site: f, span: balancedSpan(s, open) });
    }
  }
}
const REGISTRATION_SITES = new Map([...REGISTRATIONS].map(([k, v]) => [k, new Set(v.map((r) => r.site))]));

/**
 * Body of the function whose parameter list opens at `parenIdx`: skips an
 * optional return type (tracking <…>, (…), […], {…} depth) to the `{` that
 * opens the body; for an expression-bodied arrow, the text to the `;`.
 */
function bodyAfterParams(s: string, parenIdx: number, requireBlock: boolean): string {
  let i = parenIdx + balancedSpan(s, parenIdx).length + 2;
  const after = s.slice(i).trimStart()[0];
  if (requireBlock && after !== "{" && after !== ":") return "";
  let depth = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === "=" && s[i + 1] === ">") {
      i++;
      continue;
    }
    if (c === "<" || c === "(" || c === "[") depth++;
    else if (c === ">" || c === ")" || c === "]") depth--;
    else if (c === "{") {
      const prev = s.slice(Math.max(0, i - 200), i).trimEnd().slice(-1);
      if (depth === 0 && /[\w$>\])}]/.test(prev)) return balancedSpan(s, i);
      depth++;
    } else if (c === "}") depth--;
    else if (c === ";" && depth === 0) return requireBlock ? "" : s.slice(parenIdx, i);
    if (depth < 0) return "";
  }
  return "";
}

/** Body text of a function/const/method named `name` defined in `r`, or "". */
function definitionBody(r: string, name: string): string {
  const s = src(r);
  const id = escapeRe(name);
  const fn = new RegExp(`\\bfunction\\*?\\s+${id}\\s*(?:<[^>]*>)?\\s*\\(`, "g");
  const arrow = new RegExp(`\\b(?:const|let)\\s+${id}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:function\\s*[\\w$]*\\s*)?(?:<[^>]*>)?\\(`, "g");
  const method = new RegExp(`(?:^|[\\s;{},])(?:async\\s+)?${id}\\s*\\(`, "gm");
  for (const [re, requireBlock] of [[fn, false], [arrow, false], [method, true]] as const) {
    for (const m of s.matchAll(re)) {
      const body = bodyAfterParams(s, m.index! + m[0].length - 1, requireBlock);
      if (body) return body;
    }
  }
  return "";
}

/** Map of identifier → module it is imported from, for static and destructured-dynamic imports in `r`. */
const importMapCache = new Map<string, Map<string, string>>();
function importMap(r: string): Map<string, string> {
  let out = importMapCache.get(r);
  if (out) return out;
  out = new Map();
  const s = src(r);
  const add = (names: string, spec: string) => {
    const target = resolveSpecifier(r, spec);
    if (!target) return;
    for (const raw of names.split(",")) {
      const local = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/).pop()!.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(local)) out!.set(local, target);
    }
  };
  for (const m of s.matchAll(/\bimport\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*["']([^"']+)["']/g)) add(m[1], m[2]);
  for (const m of s.matchAll(/\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{([^}]*)\})?\s*from\s*["']([^"']+)["']/g)) {
    add(m[1], m[3]);
    if (m[2]) add(m[2], m[3]);
  }
  for (const m of s.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g)) add(m[1], m[2]);
  for (const m of s.matchAll(/\{([^{}]*)\}\s*=\s*await\s+import\(\s*["']([^"']+)["']\s*\)/g)) add(m[1], m[2]);
  // import("x").then(({ a, b }) => …) — the registration often sits INSIDE the .then callback.
  for (const m of s.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)\s*\.then\(\s*(?:async\s*)?\(\s*\{([^{}]*)\}/g)) add(m[2], m[1]);
  importMapCache.set(r, out);
  return out;
}

/**
 * The modules a job's registration actually ENTERS: dynamic imports in the
 * registration span, modules its identifiers are imported from, and — for a
 * function defined locally in the registration file — the same, one level
 * into that function's body. This is what makes a claim job-specific: a
 * registration file like runScheduledJobs.ts imports nearly everything, so
 * "reachable from the registration FILE" would certify any writer at all.
 */
// Plumbing every job touches (locks, logging, the db handle, the schema). An
// entry through these would make any writer "reachable", so they never count.
const INFRA_MODULE = /^(?:shared\/|server\/utils\/|server\/db\.ts$|server\/vite\.ts$|server\/jobs\/scheduler\.ts$|server\/jobs\/jobRegistry\.ts$|server\/services\/jobSupervisor\.ts$|server\/jobs\/lifecycle\/)/;

interface JobEntry {
  /** Every module the entry reaches (dynamic imports, imported identifiers, two levels into local functions). */
  modules: Set<string>;
  /** Modules that define an identifier named directly in the registration span — the job's OWN module. */
  own: Set<string>;
  /** The registration spans plus the bodies of local functions they reach. */
  text: string;
}
const entryCache = new Map<string, JobEntry>();
function jobEntry(job: string): JobEntry {
  const cached = entryCache.get(job);
  if (cached) return cached;
  const modules = new Set<string>();
  const own = new Set<string>();
  const texts: string[] = [];
  const visit = (site: string, text: string, level: number, seen: Set<string>) => {
    texts.push(text);
    for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
      const t = resolveSpecifier(site, m[1]);
      if (t && !INFRA_MODULE.test(t)) modules.add(t);
    }
    const imports = importMap(site);
    for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);
      const mod = imports.get(id);
      if (mod) {
        if (!INFRA_MODULE.test(mod)) modules.add(mod);
        if (level === 0 && !INFRA_MODULE.test(mod)) own.add(mod);
      } else if (level < 2) {
        const body = definitionBody(site, id);
        if (body) visit(site, body, level + 1, seen);
      }
    }
  };
  for (const { site, span } of REGISTRATIONS.get(job) ?? []) visit(site, span, 0, new Set(["withJobLock", "scheduleSelfRescheduling"]));
  const out = { modules, own, text: texts.join("\n") };
  entryCache.set(job, out);
  return out;
}
const entryModules = (job: string) => jobEntry(job).modules;

const ROSTER_NAMES = JOB_ROSTER.map((e) => e.name);
const ROSTER = new Set(ROSTER_NAMES);

/**
 * Depth from the job's entry (≤ maxDepth hops), or -1. A registration FILE
 * is never an entry by itself (runScheduledJobs.ts imports nearly
 * everything) — when the origin IS the registration file, the caller must
 * prove the claim inside the job's own entry text instead (depth 0).
 */
function depthFromEntry(job: string, file: string, maxDepth = 3): number {
  if ((REGISTRATION_SITES.get(job) ?? new Set()).has(file)) return 0;
  const depths = [...entryModules(job)].map((m) => importDepth(m, file, maxDepth)).filter((d) => d >= 0);
  return depths.length ? Math.min(...depths) + 1 : -1;
}

// Writers named by three or more register entries are shared sinks (the
// alert spine, the pager, the dispatch queue …). A job "writing" to one is
// only proven by the module that CALLS the sink for that job — the producer.
const writerUse = new Map<string, number>();
for (const e of JOB_OUTPUT_READERS) writerUse.set(e.writer, (writerUse.get(e.writer) ?? 0) + 1);
const ALL_SITES = new Set([...REGISTRATION_SITES.values()].flatMap((v) => [...v]));
const SHARED_SINKS = new Set([...writerUse].filter(([w, n]) => n >= 3 && !ALL_SITES.has(w)).map(([w]) => w));
// Files that register three or more jobs (runScheduledJobs.ts, soleneJobs.ts …).
const jobsPerSite = new Map<string, number>();
for (const sites of REGISTRATION_SITES.values()) for (const f of sites) jobsPerSite.set(f, (jobsPerSite.get(f) ?? 0) + 1);
const MULTI_JOB_SITES = new Set([...jobsPerSite].filter(([, n]) => n >= 3).map(([f]) => f));

/** Files within two imports of the job's entry that import `sink` and call one of its exports — for the failure message. */
function producerCandidates(job: string, sink: string): string[] {
  const exported = [...src(sink).matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|const|class)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  const files = new Set<string>([...(REGISTRATION_SITES.get(job) ?? [])]);
  let frontier = [...entryModules(job)];
  for (let d = 0; d < 3 && frontier.length; d++) {
    const next: string[] = [];
    for (const f of frontier) {
      if (files.has(f)) continue;
      files.add(f);
      next.push(...importsOf(f));
    }
    frontier = next;
  }
  const out: string[] = [];
  for (const f of files) {
    if (f === sink || !importsOf(f).includes(sink)) continue;
    const used = exported.filter((x) => usesSymbol(f, x));
    if (used.length) out.push(`${f} → ${used.join(",")}`);
  }
  return out;
}

/** `db.select().from(T)`, `db.query.T.findMany/findFirst(` without a `columns:` projection, or `SELECT * FROM`. */
function readsWholeRows(r: string, table: string): boolean {
  const s = src(r);
  const id = escapeRe(table);
  const t = TABLES.get(table)!;
  if (new RegExp(`\\.select\\(\\s*\\)\\s*\\.from\\(\\s*${id}\\b`).test(s)) return true;
  if (new RegExp(`\\bSELECT\\s+\\*\\s+FROM\\s+(?:"?${escapeRe(t.sqlName)}\\b|\\$\\{\\s*${id}\\s*\\})`, "i").test(s)) return true;
  for (const m of s.matchAll(new RegExp(`\\bquery\\.${id}\\.find(?:Many|First)\\(`, "g"))) {
    const args = balancedSpan(s, m.index! + m[0].length - 1);
    if (!/\bcolumns\s*:/.test(args)) return true;
  }
  return false;
}

/** A table written by this many production files is "broad": a claim on it must name a column. */
const BROAD_TABLE_WRITERS = 6;
const writersCache = new Map<string, string[]>();
function writersOf(table: string): string[] {
  let w = writersCache.get(table);
  if (!w) {
    w = ALL_FILES.filter((f) => f.startsWith("server/") && writesTable(f, table));
    writersCache.set(table, w);
  }
  return w;
}

// ── Per-entry verification ─────────────────────────────────────────────────
type Verdict = { ok: true; shape: string; depth: number } | { ok: false; why: string };

function namesColumn(r: string, column: string): boolean {
  return new RegExp(`\\b${escapeRe(column)}\\b`).test(src(r));
}

function verifyReaderEntry(e: JobOutputReader): Verdict {
  if (!ROSTER.has(e.job)) return { ok: false, why: `stale: "${e.job}" is not in JOB_ROSTER` };
  for (const [label, f] of [["writer", e.writer], ["reader", e.reader], ["readVia", e.readVia?.file], ["writeVia", e.writeVia?.file], ["producer", e.producer?.file]] as const) {
    if (f === undefined) continue;
    if (!existsSync(join(ROOT, f))) return { ok: false, why: `${label} ${f} does not exist` };
    if (!isProductionFile(f)) return { ok: false, why: `${label} ${f} is not a production file` };
  }
  if (e.reader === e.writer) return { ok: false, why: `reader is the writer (${e.writer}) — a module reading its own output is not a reader` };
  if (!e.note || /PLACEHOLDER/.test(e.note) || /PLACEHOLDER/.test(e.output)) {
    return { ok: false, why: "placeholder entry" };
  }

  const [tablePart, column] = e.output.split(".");
  let shape: string;
  if (e.output.startsWith("file:")) {
    // A file artifact (a generated markdown report …): the writer names the
    // directory and writes files; the reader names it and reads files; the
    // job's own entry names the writer (spawned scripts are not imports).
    const dir = e.output.slice("file:".length);
    const lit = new RegExp(`["'\`]${escapeRe(dir)}["'\`/]`);
    if (!lit.test(src(e.writer)) || !/\bwriteFile(?:Sync)?\(/.test(src(e.writer))) return { ok: false, why: `writer ${e.writer} does not write files under ${dir}` };
    if (!lit.test(src(e.reader)) || !/\b(?:readFile|readdir)(?:Sync)?\(/.test(src(e.reader))) return { ok: false, why: `reader ${e.reader} does not read files under ${dir}` };
    if (!jobEntry(e.job).text.includes(e.writer)) return { ok: false, why: `${e.job}'s entry never names ${e.writer}` };
    const importers = [...importersOf(e.reader)].filter((f) => f !== e.reader);
    if (importers.length === 0) return { ok: false, why: `reader ${e.reader} is imported by no production file (built but unwired)` };
    return { ok: true, shape: "file", depth: 0 };
  } else if (TABLES.has(tablePart)) {
    if (column && !TABLES.get(tablePart)!.columns.has(column)) {
      return { ok: false, why: `${tablePart} has no column ${column}` };
    }
    // A table many modules write (organizations, properties, leads …) is not
    // evidence that THIS job's write is read: name the column it writes.
    // Unless the reader takes WHOLE rows (an inbox/feed read: every column
    // any writer sets reaches it).
    const rowReader = e.readVia?.file ?? e.reader;
    if (!column && writersOf(tablePart).length >= BROAD_TABLE_WRITERS && !readsWholeRows(rowReader, tablePart)) {
      return { ok: false, why: `${tablePart} is written by ${writersOf(tablePart).length} production files and ${rowReader} does not read whole rows — name the column this job writes (${tablePart}.<column>)` };
    }
    // WRITE side.
    if (e.writeVia) {
      if (!writesTable(e.writeVia.file, tablePart)) return { ok: false, why: `writeVia ${e.writeVia.file} does not write ${tablePart}` };
      if (!definesAccessor(e.writeVia.file, e.writeVia.symbol)) return { ok: false, why: `writeVia ${e.writeVia.file} does not define ${e.writeVia.symbol}` };
      if (!usesSymbol(e.writer, e.writeVia.symbol)) return { ok: false, why: `writer ${e.writer} never calls ${e.writeVia.symbol}` };
    } else if (!writesTable(e.writer, tablePart)) {
      return { ok: false, why: `writer ${e.writer} has no write of ${tablePart}` };
    }
    if (column && !namesColumn(e.writer, column)) return { ok: false, why: `writer ${e.writer} never names ${column}` };
    // READ side.
    if (e.readVia) {
      const accessorReads = readsTable(e.readVia.file, tablePart) || (column !== undefined && namesColumn(e.readVia.file, column));
      if (!accessorReads) return { ok: false, why: `readVia ${e.readVia.file} neither reads ${tablePart} nor names ${column}` };
      if (!definesAccessor(e.readVia.file, e.readVia.symbol)) return { ok: false, why: `readVia ${e.readVia.file} does not define ${e.readVia.symbol}` };
      if (!usesSymbol(e.reader, e.readVia.symbol)) return { ok: false, why: `reader ${e.reader} never calls ${e.readVia.symbol}` };
      if (column && !namesColumn(e.readVia.file, column) && !namesColumn(e.reader, column)) {
        return { ok: false, why: `neither ${e.reader} nor ${e.readVia.file} names ${column}` };
      }
      shape = "table-via-accessor";
    } else {
      if (!readsTable(e.reader, tablePart)) return { ok: false, why: `reader ${e.reader} has no read of ${tablePart}` };
      if (column && !namesColumn(e.reader, column)) return { ok: false, why: `reader ${e.reader} never names ${column}` };
      shape = column ? "table-column" : "table";
    }
  } else if (exportsSymbol(e.writer, e.output) && importsOf(e.reader).includes(e.writer)) {
    // The writer exposes the output; the reader imports the writer and uses it.
    if (!usesSymbol(e.reader, e.output)) return { ok: false, why: `reader ${e.reader} never uses ${e.output}` };
    shape = "symbol";
  } else if (exportsSymbol(e.reader, e.output)) {
    // A rail: the reader (an email/push/delivery rail) exports the symbol; the writer imports the rail and calls it.
    if (!importsOf(e.writer).includes(e.reader)) return { ok: false, why: `writer ${e.writer} does not import the rail ${e.reader}` };
    if (!usesSymbol(e.writer, e.output)) return { ok: false, why: `writer ${e.writer} never calls ${e.output}` };
    shape = "rail";
  } else {
    return { ok: false, why: `${e.output} is neither a schema table, an export of the writer the reader imports, nor an export of the reader (rail)` };
  }

  // The reader must itself be live: imported by some other production file.
  const importers = [...importersOf(e.reader)].filter((f) => f !== e.reader);
  if (importers.length === 0) return { ok: false, why: `reader ${e.reader} is imported by no production file (built but unwired)` };

  // A shared sink proves nothing about THIS job unless the job's own module calls it.
  let origin = e.writer;
  if (SHARED_SINKS.has(e.writer) && !jobEntry(e.job).own.has(e.writer)) {
    if (!e.producer) {
      return { ok: false, why: `writer ${e.writer} is a shared sink — name the job's producer { file, calls }. Candidates: ${producerCandidates(e.job, e.writer).join("; ") || "none"}` };
    }
    if (e.producer.file === e.writer) return { ok: false, why: `producer is the sink itself` };
    if (!definesAccessor(e.writer, e.producer.calls)) return { ok: false, why: `sink ${e.writer} does not define ${e.producer.calls}` };
    if (!usesSymbol(e.producer.file, e.producer.calls)) return { ok: false, why: `producer ${e.producer.file} never calls ${e.producer.calls}` };
    origin = e.producer.file;
  }

  // The writer (or producer) must be ENTERED by this job's registration.
  if (!REGISTRATION_SITES.get(e.job)?.size) return { ok: false, why: `no registration site found for ${e.job}` };
  if (MULTI_JOB_SITES.has(origin) && REGISTRATION_SITES.get(e.job)!.has(origin)) {
    // The registration file does the work inline: the claimed write must sit
    // in THIS job's registration span or a local function it calls — not
    // anywhere in a file that registers dozens of jobs.
    const text = jobEntry(e.job).text;
    const claim = e.producer
      ? usesSymbolText(text, e.producer.calls)
      : TABLES.has(tablePart)
        ? e.writeVia
          ? usesSymbolText(text, e.writeVia.symbol)
          : writesTableText(text, tablePart)
        : usesSymbolText(text, e.output);
    if (!claim) return { ok: false, why: `${origin} registers ${e.job} but its entry text never performs the claimed write of ${e.output}` };
  }
  const depth = depthFromEntry(e.job, origin);
  if (depth < 0) {
    return { ok: false, why: `${origin} is not reachable from ${e.job}'s entry modules [${[...entryModules(e.job)].join(", ")}] within 3 imports` };
  }
  return { ok: true, shape, depth };
}

// ── Jobs with no output by design ──────────────────────────────────────────
const DESTRUCTIVE_SHAPE = /\.delete\(|\bDELETE\s+FROM\b|\bmethod:\s*["'](?:POST|PUT|PATCH|DELETE)["']/;
const RECORDING_SHAPE = /\.insert\(|\bINSERT\s+INTO\b|\.update\(\s*[a-z]\w*\s*\)\s*\.set\(/;

function verifyNoOutput(n: JobNoOutput): string | null {
  if (!ROSTER.has(n.job)) return `stale: "${n.job}" is not in JOB_ROSTER`;
  if (!existsSync(join(ROOT, n.writer)) || !isProductionFile(n.writer)) return `writer ${n.writer} is not a production file`;
  if (!n.reason || n.reason.length < 20) return `needs a reason`;
  const own = definitionBody(n.writer, n.symbol);
  if (!own) return `${n.writer} does not define ${n.symbol}`;
  // The unit is the function plus the same-file functions it calls (one
  // level), so the register can name the job's public entry (runArchivalSweep)
  // rather than an internal helper.
  const helpers = [...new Set([...own.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]))]
    .filter((id) => id !== n.symbol)
    .map((id) => definitionBody(n.writer, id))
    .filter(Boolean);
  const body = [own, ...helpers].join("\n");
  // The claim "this job records nothing" is checked against the code: the
  // unit must destroy or reconfigure something, and must record nothing a
  // reader could miss. A job that starts inserting rows cannot hide here.
  if (!DESTRUCTIVE_SHAPE.test(body)) return `${n.symbol} has no delete / DELETE FROM / mutating API call — it is not a purge or infra job`;
  if (RECORDING_SHAPE.test(body)) return `${n.symbol} records data (insert / update…set) — its output needs a reader, not a no-output exemption`;
  if (!usesSymbol(n.writer, n.symbol) && ![...(REGISTRATION_SITES.get(n.job) ?? [])].some((s) => usesSymbol(s, n.symbol))) {
    const reach = depthFromEntry(n.job, n.writer);
    if (reach < 0) return `${n.writer} is not reachable from ${n.job}'s entry`;
  }
  return null;
}

// ── Run-result population (derived from source) ────────────────────────────
interface RunResultUnit { file: string; type: string; key: string }

function topLevelEntries(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const c of body) {
    if (c === "{" || c === "(" || c === "[") depth++;
    if (c === "}" || c === ")" || c === "]") depth--;
    if (c === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

function objectKeys(s: string, objectBody: string): string[] {
  const keys: string[] = [];
  for (const entry of topLevelEntries(objectBody)) {
    const spread = /^\.\.\.\s*([A-Za-z_$][\w$]*)$/.exec(entry);
    if (spread) {
      // Expand a spread of a local object literal into its keys; otherwise keep it opaque.
      const decl = new RegExp(`\\b(?:const|let)\\s+${escapeRe(spread[1])}\\s*(?::[^=]+)?=\\s*\\{`).exec(s);
      if (decl) {
        const open = decl.index + decl[0].length - 1;
        keys.push(...objectKeys(s, balancedSpan(s, open)));
      } else keys.push(`...${spread[1]}`);
      continue;
    }
    const kv = /^([A-Za-z_$][\w$]*|["'][^"']+["'])\s*:/.exec(entry);
    if (kv) keys.push(kv[1].replace(/["']/g, ""));
    else if (/^[A-Za-z_$][\w$]*$/.test(entry)) keys.push(entry);
    else keys.push("*");
  }
  return keys;
}

function runResultPopulation(): { units: RunResultUnit[]; files: string[]; unresolved: string[] } {
  const units: RunResultUnit[] = [];
  const files: string[] = [];
  const unresolved: string[] = [];
  for (const f of ALL_FILES.filter((x) => x.startsWith("server/"))) {
    const s = src(f);
    if (!/\.update\(\s*backgroundJobs\s*\)/.test(s)) continue;
    const sets: string[] = [];
    for (const m of s.matchAll(/\.update\(\s*backgroundJobs\s*\)\s*\.set\(\s*\{/g)) {
      const open = m.index! + m[0].length - 1;
      sets.push(balancedSpan(s, open));
    }
    const withResult = sets.filter((b) => topLevelEntries(b).some((e) => /^result\b/.test(e)));
    if (withResult.length === 0) continue;
    if (GENERIC_QUEUE_WRITERS[f]) continue;
    files.push(f);
    // The run type: the literal (or local constant) on this file's insert into backgroundJobs.
    const ins = /\.insert\(\s*backgroundJobs\s*\)\s*\.values\(\s*\{[\s\S]*?\btype:\s*(?:(["'])([^"']+)\1|([A-Za-z_$][\w$]*))/.exec(s);
    let type: string | null = ins?.[2] ?? null;
    if (!type && ins?.[3]) {
      const c = new RegExp(`\\bconst\\s+${escapeRe(ins[3])}\\s*(?::[^=]+)?=\\s*(["'])([^"']+)\\1`).exec(s);
      type = c?.[2] ?? null;
    }
    if (!type) {
      unresolved.push(f);
      continue;
    }
    for (const body of withResult) {
      const entry = topLevelEntries(body).find((e) => /^result\b/.test(e))!;
      const objOpen = /^result\s*:\s*\{/.exec(entry);
      if (objOpen) {
        const bodyStart = s.indexOf(entry) + objOpen[0].length - 1;
        for (const key of objectKeys(s, balancedSpan(s, bodyStart))) units.push({ file: f, type, key });
      } else {
        units.push({ file: f, type, key: "*" });
      }
    }
  }
  const dedup = new Map(units.map((u) => [`${u.type}::${u.key}`, u]));
  return { units: [...dedup.values()], files, unresolved };
}

/**
 * A run-result reader counts only when it is LIVE: imported by some other
 * production file — the same liveness the job-output gate demands of its
 * readers (desk audit N1 on #1474). Without it an orphan module could satisfy
 * a reader claim, or "cure" a debt entry it never reaches.
 */
function isLiveModule(r: string): boolean {
  return [...importersOf(r)].some((f) => f !== r);
}

/**
 * A read through a parser: the reader selects `background_jobs` rows of the
 * type and hands `result` to a function in a module it imports, and THAT
 * module reads the key. Falsified 2026-12-18: #1469 wired perOrgFeedstock
 * this way (the route reads the rows, `overnightMatchesForOrg` reads the key)
 * and the same-file predicate below saw neither half, so the debt entry it
 * cured stayed green as debt.
 */
function readsKeyProperty(file: string, key: string): boolean {
  const s = src(file);
  const k = escapeRe(key);
  return new RegExp(`\\.\\s*${k}\\b`).test(s) || new RegExp(`\\[\\s*["']${k}["']\\s*\\]`).test(s);
}

function readsRunRows(reader: string, type: string): boolean {
  const s = src(reader);
  if (!readsTable(reader, "backgroundJobs")) return false;
  return s.includes(`"${type}"`) || s.includes(`'${type}'`) || new RegExp(`=\\s*(["'])${escapeRe(type)}\\1`).test(s);
}

/**
 * The functions `reader` imports by name (static `import { a, b as c }` or
 * `const { a } = await import(…)`), as local name → { module, symbol }.
 */
function namedImportsOf(reader: string): { local: string; module: string; symbol: string }[] {
  const s = src(reader);
  const out: { local: string; module: string; symbol: string }[] = [];
  const shapes = [
    /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
    /\{([^}]*)\}\s*=\s*await\s+import\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of shapes) {
    for (const m of s.matchAll(re)) {
      const module = resolveSpecifier(reader, m[2]);
      if (!module) continue;
      for (const part of m[1].split(",")) {
        const t = part.trim().replace(/^type\s+/, "");
        if (!t) continue;
        const [symbol, local] = t.split(/\s+as\s+|\s*:\s*/).map((x) => x.trim());
        out.push({ local: local || symbol, module, symbol });
      }
    }
  }
  return out;
}

/**
 * The imported modules through which `reader` reads `key` off a run row it
 * selected (one hop). The hand-off must be visible: the reader calls a
 * function it imports with a `…result` argument, and that function's module
 * defines it and reads the key. Importing a module that merely MENTIONS the key
 * is not a read — falsified the same day: the scheduler (overnightJobs.ts)
 * reads run rows for its due-check and imports the deal machine, the job's own
 * WRITER, which names hotDealsFound et al. while building the result; the
 * one-hop predicate without the hand-off called that three cures.
 */
function runResultParsersOf(reader: string, type: string, key: string): string[] {
  if (!readsRunRows(reader, type)) return [];
  const s = withoutStaticImports(src(reader));
  const out = new Set<string>();
  for (const imp of namedImportsOf(reader)) {
    if (imp.module === reader) continue;
    const handsResult = new RegExp(`\\b${escapeRe(imp.local)}\\s*\\(\\s*[\\w$.?!]*\\bresult\\b`).test(s);
    if (handsResult && definesAccessor(imp.module, imp.symbol) && readsKeyProperty(imp.module, key)) out.add(imp.module);
  }
  return [...out];
}

function readsRunResultKey(reader: string, type: string, key: string): boolean {
  const s = src(reader);
  if (!readsTable(reader, "backgroundJobs")) return false;
  if (!s.includes(`"${type}"`) && !s.includes(`'${type}'`)) {
    // allow a local constant holding the type
    const c = new RegExp(`=\\s*(["'])${escapeRe(type)}\\1`).test(s);
    if (!c) return false;
  }
  if (key === "*" || key.startsWith("...")) return /\bresult\b/.test(s);
  const k = escapeRe(key);
  // The key must be read OFF a result: `result.k`, `(result as X).k`,
  // `result?.["k"]`, SQL `result->>'k'`, or destructured from a result.
  return (
    new RegExp(`\\bresult\\b[^;\\n]{0,48}?\\.\\s*${k}\\b`).test(s) ||
    new RegExp(`\\bresult\\b[^;\\n]{0,48}?\\[\\s*["']${k}["']\\s*\\]`).test(s) ||
    new RegExp(`\\bresult\\s*->>?\\s*'${k}'`).test(s) ||
    new RegExp(`\\{[^}]*\\b${k}\\b[^}]*\\}\\s*=\\s*[^;\\n]*\\bresult\\b`).test(s)
  );
}

// ── Tests ───────────────────────────────────────────────────────────────────
describe("every scheduled job's output has a reader", () => {
  const results = JOB_OUTPUT_READERS.map((e) => ({ e, v: verifyReaderEntry(e) }));

  it("the job population is derived from JOB_ROSTER and is not empty", () => {
    expect(ROSTER_NAMES.length).toBeGreaterThanOrEqual(ROSTER_FLOOR);
    const withSite = ROSTER_NAMES.filter((n) => (REGISTRATION_SITES.get(n)?.size ?? 0) > 0);
    // eslint-disable-next-line no-console
    console.info(`[job-output-readers] roster=${ROSTER_NAMES.length} withRegistrationSite=${withSite.length} files=${ALL_FILES.length} tables=${TABLES.size}`);
    expect(withSite.length).toBe(ROSTER_NAMES.length);
    expect(TABLES.size).toBeGreaterThan(300);
  });

  it("every roster job is in the register or the debt list", () => {
    const covered = new Set([
      ...JOB_OUTPUT_READERS.map((e) => e.job),
      ...JOB_OUTPUT_DEBT.map((d) => d.job),
      ...JOB_NO_OUTPUT.map((n) => n.job),
    ]);
    const missing = ROSTER_NAMES.filter((n) => !covered.has(n));
    expect(missing, `jobs with no output reader and no debt entry — add one to server/jobs/jobOutputReaders.ts:\n  ${missing.join("\n  ")}`).toEqual([]);
  });

  it("no stale entries — every register and debt entry names a live job", () => {
    const all = [...JOB_OUTPUT_READERS.map((e) => e.job), ...JOB_OUTPUT_DEBT.map((d) => d.job), ...JOB_NO_OUTPUT.map((n) => n.job)];
    const stale = all.filter((j) => !ROSTER.has(j));
    expect(stale, "entries naming jobs that are no longer in JOB_ROSTER — remove them").toEqual([]);
    // A job is either read, debt, or output-less — a no-output claim next to a reader claim is a contradiction.
    const noOut = new Set(JOB_NO_OUTPUT.map((n) => n.job));
    const both = [...JOB_OUTPUT_READERS, ...JOB_OUTPUT_DEBT].map((e) => e.job).filter((j) => noOut.has(j));
    expect(both).toEqual([]);
  });

  it("every no-output job is verified to destroy or reconfigure, and to record nothing", () => {
    const bad = JOB_NO_OUTPUT.map((n) => [n.job, verifyNoOutput(n)] as const).filter(([, why]) => why !== null);
    // eslint-disable-next-line no-console
    console.info(`[job-output-readers] noOutput=${JOB_NO_OUTPUT.length} verified=${JOB_NO_OUTPUT.length - bad.length}`);
    expect(bad.map(([j, why]) => `${j}: ${why}`), "no-output claims the code no longer supports").toEqual([]);
    expect(JOB_NO_OUTPUT.length).toBeGreaterThan(0);
  });

  it("every claimed reader is verified against the code", () => {
    const bad = results.filter((r) => !r.v.ok).map((r) => `${r.e.job}: ${(r.v as { why: string }).why}`);
    const shapes: Record<string, number> = {};
    const depthHist: Record<number, number> = {};
    for (const r of results) {
      if (!r.v.ok) continue;
      shapes[r.v.shape] = (shapes[r.v.shape] ?? 0) + 1;
      depthHist[r.v.depth] = (depthHist[r.v.depth] ?? 0) + 1;
    }
    // eslint-disable-next-line no-console
    console.info(`[job-output-readers] writerDepthFromRegistration=${JSON.stringify(depthHist)} deep=${results.filter((r) => r.v.ok && r.v.depth > 1).map((r) => `${r.e.job}@${(r.v as { depth: number }).depth}`).join(" ")}`);
    // eslint-disable-next-line no-console
    console.info(`[job-output-readers] entries=${results.length} verified=${results.length - bad.length} byShape=${JSON.stringify(shapes)}`);
    expect(bad, `unverified reader claims:\n  ${bad.join("\n  ")}`).toEqual([]);
    // Per-shape vacuity: a parser that silently stops matching one shape reads like that shape being unused.
    for (const shape of ["table", "symbol", "rail", "table-via-accessor", "table-column", "file"]) {
      expect(shapes[shape] ?? 0, `no entry verified through shape "${shape}" — has its predicate stopped matching?`).toBeGreaterThan(0);
    }
  });

  it("every debt entry is real debt (still unread) and the debt count only shrinks", () => {
    const problems: string[] = [];
    let ghosts = 0;
    for (const d of JOB_OUTPUT_DEBT) {
      if (!ROSTER.has(d.job)) problems.push(`${d.job}: not in roster`);
      if (!d.reason || d.reason.length < 20) problems.push(`${d.job}: debt needs a reason`);
      const [table, column] = d.output.split(".");
      if (!TABLES.has(table)) {
        problems.push(`${d.job}: debt output ${d.output} is not a schema table`);
        continue;
      }
      if (!writesTable(d.writer, table)) problems.push(`${d.job}: ${d.writer} does not write ${table}`);
      if (depthFromEntry(d.job, d.writer) < 0) {
        problems.push(`${d.job}: ${d.writer} is not reachable from the job's entry modules`);
      }
      if (column && !TABLES.get(table)!.columns.has(column)) {
        // A GHOST column: the writer sets a key the schema does not have
        // (hidden behind an untyped cast), so nothing can read it. Stays debt while
        // it stays a ghost; the writer must still name it.
        if (!namesColumn(d.writer, column)) problems.push(`${d.job}: ghost column ${column} is no longer named by ${d.writer} — remove or correct the entry`);
        ghosts++;
        continue;
      }
      // A reader of the debt: a LIVE production file (someone imports it)
      // that reads the table — and, for a column, reads the column (a
      // property access or its SQL name; an object key in .values/.set is a
      // write, not a read).
      const sqlCol = column ? TABLES.get(table)!.sqlColumns.get(column) : undefined;
      const readers = ALL_FILES.filter(
        (f) =>
          f !== d.writer &&
          readsTable(f, table) &&
          [...importersOf(f)].some((i) => i !== f) &&
          (!column ||
            new RegExp(`(?:^|[^.])\\.\\s*${escapeRe(column)}\\b`).test(src(f)) ||
            (sqlCol !== undefined && new RegExp(`\\b${escapeRe(sqlCol)}\\b`).test(src(f)))),
      );
      if (readers.length > 0) {
        problems.push(`${d.job}: ${d.output} is now read by ${readers.join(", ")} — move it to JOB_OUTPUT_READERS and lower JOB_OUTPUT_DEBT_BASELINE`);
      }
    }
    // eslint-disable-next-line no-console
    console.info(`[job-output-readers] debt=${JOB_OUTPUT_DEBT.length} baseline=${JOB_OUTPUT_DEBT_BASELINE} ghostColumns=${ghosts} jobsWithNoReaderAtAll=${
      new Set(JOB_OUTPUT_DEBT.map((d) => d.job).filter((j) => !JOB_OUTPUT_READERS.some((e) => e.job === j))).size
    }`);
    expect(problems, `debt entries that are no longer true:\n  ${problems.join("\n  ")}`).toEqual([]);
    expect(JOB_OUTPUT_DEBT.length, "debt grew — a job's output reaches nobody. Wire a reader; do NOT raise the baseline").toBeLessThanOrEqual(JOB_OUTPUT_DEBT_BASELINE);
    expect(JOB_OUTPUT_DEBT.length, "debt shrank — lower JOB_OUTPUT_DEBT_BASELINE to the new count in this commit").toBe(JOB_OUTPUT_DEBT_BASELINE);
  });

  it("every recorded run-result key has a reader or a debt entry", () => {
    const { units, files, unresolved } = runResultPopulation();
    // eslint-disable-next-line no-console
    console.info(`[job-output-readers] runResultFiles=${files.length} units=${units.length} :: ${units.map((u) => `${u.type}.${u.key}`).join(" ")}`);
    expect(unresolved, "background_jobs result writers whose run type could not be resolved statically").toEqual([]);
    expect(files.length).toBeGreaterThanOrEqual(RUN_RESULT_FILE_FLOOR);

    const problems: string[] = [];
    for (const u of units) {
      const readers = RUN_RESULT_READERS.filter((r) => r.type === u.type && r.key === u.key);
      const debts = RUN_RESULT_DEBT.filter((r) => r.type === u.type && r.key === u.key);
      if (readers.length === 0 && debts.length === 0) {
        problems.push(`${u.type}.${u.key} (written in ${u.file}) has no reader and no debt entry`);
      }
      for (const r of readers) {
        if (!isProductionFile(r.reader) || !existsSync(join(ROOT, r.reader))) problems.push(`${u.type}.${u.key}: reader ${r.reader} is not a production file`);
        else if (r.readVia) {
          if (!existsSync(join(ROOT, r.readVia.file)) || !isProductionFile(r.readVia.file)) problems.push(`${u.type}.${u.key}: readVia ${r.readVia.file} is not a production file`);
          else if (!runResultParsersOf(r.reader, u.type, u.key).includes(r.readVia.file)) problems.push(`${u.type}.${u.key}: ${r.reader} does not read background_jobs rows of type "${u.type}" and hand them to ${r.readVia.file}, which reads ${u.key}`);
          else if (!definesAccessor(r.readVia.file, r.readVia.symbol) || !usesSymbol(r.reader, r.readVia.symbol)) problems.push(`${u.type}.${u.key}: ${r.reader} never calls ${r.readVia.symbol} defined in ${r.readVia.file}`);
          else if (!isLiveModule(r.reader)) problems.push(`${u.type}.${u.key}: reader ${r.reader} is imported by no production file (built but unwired)`);
        }
        else if (!readsRunResultKey(r.reader, u.type, u.key)) problems.push(`${u.type}.${u.key}: ${r.reader} does not read background_jobs rows of type "${u.type}" and key ${u.key}`);
        else if (!isLiveModule(r.reader)) problems.push(`${u.type}.${u.key}: reader ${r.reader} is imported by no production file (built but unwired)`);
      }
      if (debts.length > 0) {
        const actual = ALL_FILES.filter((f) => isLiveModule(f) && (readsRunResultKey(f, u.type, u.key) || runResultParsersOf(f, u.type, u.key).length > 0));
        if (actual.length > 0) problems.push(`${u.type}.${u.key}: debt, but now read by ${actual.join(", ")} — move it to RUN_RESULT_READERS and lower RUN_RESULT_DEBT_BASELINE`);
      }
    }
    expect(RUN_RESULT_READERS.length, "run-result reader register is empty — the liveness check would be vacuous").toBeGreaterThan(0);
    const live = new Set(units.map((u) => `${u.type}::${u.key}`));
    for (const r of [...RUN_RESULT_READERS, ...RUN_RESULT_DEBT]) {
      if (!live.has(`${r.type}::${r.key}`)) problems.push(`stale run-result entry ${r.type}.${r.key} — no such key is written`);
    }
    expect(problems, problems.join("\n")).toEqual([]);
    expect(RUN_RESULT_DEBT.length, "run-result debt grew — do NOT raise the baseline").toBeLessThanOrEqual(RUN_RESULT_DEBT_BASELINE);
    expect(RUN_RESULT_DEBT.length, "run-result debt shrank — lower RUN_RESULT_DEBT_BASELINE").toBe(RUN_RESULT_DEBT_BASELINE);
  });
});
