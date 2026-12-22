/**
 * A campaign engagement counter is either MEASURED (something in production
 * writes it) or ABSENT (nothing reads it as if it had been measured).
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * `campaigns` carries five `integer DEFAULT 0` counters: total_sent,
 * total_delivered, total_opened, total_clicked, total_responded. Measured
 * 2026-12-18: only two had a writer — the direct-mail send path adds to
 * totalSent (server/routes-campaigns.ts) and an attributed inbound response
 * adds to totalResponded (same file). Nothing wrote the other three: the SES
 * event route handles Bounce and Complaint only, there is no open pixel and no
 * click redirect. So every reader showed a 0 nobody measured — an "Opened"
 * tile, an "Open rate 0.0%" bar, a "Delivered 0" tile with a 0% delivery rate,
 * a funnel of Sent → Delivered 0 → Opened 0 → Clicked 0, the weekly digest's
 * "Open Rate 0.0%" and "your open rates are below average" tip, an optimizer
 * that docked 25 points and suggested subject-line fixes for every campaign,
 * Pax's "delivered: 0", and contentEvolution's invented 15% open / 3% click
 * defaults.
 *
 * ── WHAT THIS GATE PROVES ───────────────────────────────────────────────────
 * 1. The engagement columns are read from the `campaigns` pgTable itself
 *    (every `integer("total_…")` column), not from a list here.
 * 2. WRITERS are derived from the code: object-literal keys handed to
 *    `updateCampaign` / `createCampaign`, to `db.update(campaigns).set(…)`,
 *    `db.insert(campaigns).values(…)` / `.onConflictDoUpdate(…)`, and raw SQL
 *    that UPDATEs or INSERTs INTO campaigns naming the column. A column with
 *    no writer is UNMEASURED. Add a writer and the column leaves the
 *    population on its own — its readers become legal.
 * 3. No production file READS an unmeasured column in any shape: property
 *    access, element access, destructuring, an interface member, an
 *    object-literal key that re-emits it, or its snake_case name in a SQL
 *    string. (A null guard would not help: the column defaults to 0, so a
 *    guarded read still shows the 0. The honest state is "not read".)
 * 4. No campaign-row consumer gives a rate named for an unmeasured metric
 *    (openRate, clickRate, deliveryRate, averageOpenRate…) a numeric literal,
 *    directly or as a fallback (`: 15`, `|| 0`, `?? 3`).
 * 5. The copy list in shared/outreach/campaignEngagement.ts equals the derived
 *    unmeasured set, so a writer added later forces the "not tracked" copy to
 *    move with it.
 *
 * The population is every non-test .ts/.tsx file under server/, client/src/
 * and shared/, parsed with the TypeScript compiler — a parse never visits a
 * comment, so a comment that names `totalOpened` (this repo records every
 * removal in one) can never be mistaken for a read. Floors pin the number of
 * files read; canaries pin each extraction shape.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { schemaFileDeclaringConst } from "../helpers/schemaTableSource";
import { untrackedCampaignEngagementPhrase } from "../../shared/outreach/campaignEngagement";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const COPY_MODULE = "shared/outreach/campaignEngagement.ts";

const ROOT = path.resolve(__dirname, "../..");
const POPULATION_DIRS = ["server", "client/src", "shared"];
/** Measured 2026-12-18: 3,178 production files. A walker that stops descending reads like a clean tree. */
const POPULATION_FLOOR = 3000;
/** Measured 2026-12-18: 62 files consume campaign rows. */
const CONSUMER_FLOOR = 55;

// ── Population ──────────────────────────────────────────────────────────────

function listProductionSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "__tests__") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
    }
  };
  for (const d of POPULATION_DIRS) walk(path.join(ROOT, d));
  return out.sort();
}

const relOf = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
  return e;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function propName(name: ts.PropertyName | ts.BindingName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return null;
}

// ── 1. The engagement columns, from the pgTable ─────────────────────────────

interface Column { camel: string; snake: string }

function engagementColumns(): { file: string; columns: Column[] } {
  const { file, src } = schemaFileDeclaringConst("campaigns");
  const sf = parse(file, src);
  const columns: Column[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "campaigns" && node.initializer) {
      const call = unwrap(node.initializer);
      if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === "pgTable") {
        const shape = call.arguments[1] && unwrap(call.arguments[1]);
        if (shape && ts.isObjectLiteralExpression(shape)) {
          for (const p of shape.properties) {
            if (!ts.isPropertyAssignment(p)) continue;
            const camel = propName(p.name);
            // Walk the builder chain down to its root call: integer("total_x").default(0)
            let e: ts.Expression = p.initializer;
            while (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) e = e.expression.expression;
            if (camel && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "integer") {
              const a0 = e.arguments[0];
              if (a0 && ts.isStringLiteral(a0) && /^total_[a-z_]+$/.test(a0.text)) columns.push({ camel, snake: a0.text });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { file, columns };
}

// ── 2. Writers ──────────────────────────────────────────────────────────────

interface WriteScan {
  /** column camel name → "file:line" of each write. */
  writes: Map<string, string[]>;
  /** call sites that hand a non-literal (request body, template, relay) to a campaigns write. */
  opaque: string[];
}

const STORAGE_WRITERS: Record<string, number> = { updateCampaign: 1, createCampaign: 0 };
const CHAIN_WRITE_METHODS = new Set(["set", "values", "onConflictDoUpdate", "onConflictDoNothing"]);
const SQL_WRITE = /\b(?:update|insert\s+into)\s+(?:"?campaigns"?|\$\{\s*campaigns\s*\})(?![\w.])/i;

function scanWrites(rel: string, sf: ts.SourceFile, columns: Column[], into: WriteScan): void {
  const byCamel = new Map(columns.map((c) => [c.camel, c]));
  const record = (camel: string, at: ts.Node) => {
    if (!byCamel.has(camel)) return;
    const list = into.writes.get(camel) ?? [];
    list.push(`${rel}:${lineOf(sf, at)}`);
    into.writes.set(camel, list);
  };
  const keysOf = (arg: ts.Expression, site: string) => {
    const e = unwrap(arg);
    if (ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) {
        if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
          const k = propName(p.name);
          if (k) record(k, p);
          // onConflictDoUpdate({ target, set: { … } })
          if (ts.isPropertyAssignment(p)) {
            const inner = unwrap(p.initializer);
            if (ts.isObjectLiteralExpression(inner)) keysOf(inner, site);
          }
        } else if (ts.isSpreadAssignment(p)) {
          const inner = unwrap(p.expression);
          if (ts.isObjectLiteralExpression(inner)) keysOf(inner, site);
          else into.opaque.push(`${rel} :: ${site} :: ...${inner.getText(sf)}`);
        }
      }
    } else {
      into.opaque.push(`${rel} :: ${site} :: ${e.getText(sf)}`);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
      // storage.updateCampaign(id, {…}) / storage.createCampaign({…})
      if (name && name in STORAGE_WRITERS) {
        const arg = node.arguments[STORAGE_WRITERS[name]];
        if (arg) keysOf(arg, name);
      }
      // db.update(campaigns).set({…}) / db.insert(campaigns).values({…})
      if (name && (name === "update" || name === "insert") && ts.isPropertyAccessExpression(callee)) {
        const a0 = node.arguments[0] && unwrap(node.arguments[0]);
        if (a0 && ts.isIdentifier(a0) && a0.text === "campaigns") {
          let cur: ts.Node = node;
          while (ts.isPropertyAccessExpression(cur.parent) && ts.isCallExpression(cur.parent.parent) && cur.parent.parent.expression === cur.parent) {
            const method = cur.parent.name.text;
            const call = cur.parent.parent;
            if (CHAIN_WRITE_METHODS.has(method)) for (const a of call.arguments) keysOf(a, `${name}(campaigns).${method}`);
            cur = call;
          }
        }
      }
    }
    // Raw SQL: UPDATE campaigns … total_x / INSERT INTO campaigns … total_x
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf);
      if (SQL_WRITE.test(text)) {
        for (const c of columns) {
          if (new RegExp(`\\b${c.snake}\\b`).test(text) || text.includes(`campaigns.${c.camel}`)) record(c.camel, node);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// ── 3. Readers of an unmeasured column ──────────────────────────────────────

interface Read { at: string; shape: string; text: string }

function scanReads(rel: string, sf: ts.SourceFile, cols: Column[]): Map<string, Read[]> {
  const out = new Map<string, Read[]>();
  const camels = new Map(cols.map((c) => [c.camel, c]));
  const hit = (camel: string, node: ts.Node, shape: string) => {
    const list = out.get(camel) ?? [];
    list.push({ at: `${rel}:${lineOf(sf, node)}`, shape, text: node.getText(sf).replace(/\s+/g, " ").slice(0, 120) });
    out.set(camel, list);
  };
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && camels.has(node.name.text)) hit(node.name.text, node, "property access");
    else if (ts.isElementAccessExpression(node)) {
      const a = node.argumentExpression;
      if ((ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) && camels.has(a.text)) hit(a.text, node, "element access");
    } else if (ts.isBindingElement(node)) {
      const k = propName(node.propertyName ?? node.name);
      if (k && camels.has(k) && node.parent && ts.isObjectBindingPattern(node.parent)) hit(k, node, "destructuring");
    } else if (ts.isPropertySignature(node)) {
      const k = propName(node.name);
      if (k && camels.has(k)) hit(k, node, "type member");
    } else if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const k = propName(node.name);
      if (k && camels.has(k)) hit(k, node, "object key");
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const text = node.text;
      for (const c of cols) if (new RegExp(`\\b${c.snake}\\b`).test(text)) hit(c.camel, node, "sql string");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// ── 4. Rate defaults ────────────────────────────────────────────────────────

/** totalOpened → "open", totalClicked → "click", totalDelivered → "deliver". */
const stemOf = (camel: string) => camel.replace(/^total/, "").replace(/ed$/, "").toLowerCase();

function canBeNumericLiteral(e: ts.Expression): boolean {
  e = unwrap(e);
  if (ts.isNumericLiteral(e)) return true;
  if (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand)) return true;
  if (ts.isConditionalExpression(e)) return canBeNumericLiteral(e.whenTrue) || canBeNumericLiteral(e.whenFalse);
  if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
    return canBeNumericLiteral(e.left) || canBeNumericLiteral(e.right);
  }
  return false;
}

interface RateDefault { file: string; name: string; at: string; text: string }

function scanRateDefaults(rel: string, sf: ts.SourceFile, stems: string[]): RateDefault[] {
  const out: RateDefault[] = [];
  const isRateName = (n: string) => {
    const l = n.toLowerCase();
    return l.endsWith("rate") && stems.some((s) => l.includes(s));
  };
  const visit = (node: ts.Node) => {
    let name: string | null = null;
    let init: ts.Expression | undefined;
    if (ts.isPropertyAssignment(node)) { name = propName(node.name); init = node.initializer; }
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) { name = node.name.text; init = node.initializer; }
    else if (ts.isBindingElement(node)) { name = propName(node.name); init = node.initializer; }
    else if (ts.isParameter(node) && ts.isIdentifier(node.name)) { name = node.name.text; init = node.initializer; }
    else if (ts.isPropertyDeclaration(node)) { name = propName(node.name); init = node.initializer; }
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const l = node.left;
      name = ts.isIdentifier(l) ? l.text : ts.isPropertyAccessExpression(l) ? l.name.text : null;
      init = node.right;
    }
    if (name && init && isRateName(name) && canBeNumericLiteral(init)) {
      out.push({ file: rel, name, at: `${rel}:${lineOf(sf, node)}`, text: node.getText(sf).replace(/\s+/g, " ").slice(0, 120) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** A file consumes campaign rows if it names the table, its row type, a campaign getter or the campaigns API. */
const CONSUMER_IDENTIFIERS = new Set(["campaigns", "Campaign", "InsertCampaign", "getCampaign", "getCampaigns", "getCampaignByTrackingCode", "getCampaignsNeedingOptimization"]);
function consumesCampaignRows(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(node) && CONSUMER_IDENTIFIERS.has(node.text)) {
      // `campaigns` as an object key or a property of something else is not the table.
      const p = node.parent;
      const isKey = (ts.isPropertyAssignment(p) && p.name === node) || (ts.isPropertyAccessExpression(p) && p.name === node && node.text === "campaigns");
      if (!isKey) found = true;
    } else if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) && /^\/api\/campaigns\b/.test(node.text)) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// ── Registers (every entry must still match — a stale entry fails) ──────────

/**
 * Calls that hand a NON-literal object to a campaigns write. They are not
 * measurements of anything: the storage relays pass on what their callers give
 * them (and their callers are inspected), and the routes/templates pass a
 * request body or a template. A new opaque write must be read and added here
 * with its reason — otherwise it could be a writer this gate cannot see.
 */
const OPAQUE_WRITES: Record<string, string> = {
  "server/storage/campaignRepo.ts :: insert(campaigns).values :: campaign": "storage relay for createCampaign — its callers are inspected",
  "server/storage/campaignRepo.ts :: update(campaigns).set :: ...omitProtectedFields(updates)": "storage relay for updateCampaign — its callers are inspected",
  "server/routes-campaigns.ts :: createCampaign :: input": "POST /api/campaigns: the request body parsed by insertCampaignSchema — a customer's draft, not a measurement",
  "server/routes-campaigns.ts :: updateCampaign :: validated": "PUT /api/campaigns/:id: the request body parsed by updateCampaignSchema — not a measurement",
  "server/services/onboarding.ts :: createCampaign :: campaign": "onboarding template campaigns (name/type/copy only)",
  "server/routes-integrations.ts :: updateCampaign :: updates": "POST /api/ab-tests/:id/apply-winner: copies the winning variant's subject/content only",
};

/**
 * Files whose identifiers share a name with a campaigns column but belong to
 * another entity. Each is held to a SEMANTIC predicate, not a filename: the
 * file must not consume campaign rows at all (see consumesCampaignRows), so a
 * real `campaign.totalOpened` read added there still fails.
 */
const OTHER_ENTITY_FILES: Record<string, string> = {
  "server/services/sequenceOptimizer.ts": "sequence_performance rollups (its own delivered/opened/clicked columns) — never reads campaigns",
};

/** Files that DECLARE the columns. Each must still declare every unmeasured column. */
const DECLARATION_FILES = ["shared/forms/campaign.ts"]; // + the schema file found by schemaFileDeclaringConst

/**
 * Known rate defaults in campaign-row consumers that are OUTSIDE this slice.
 * Count per (file, name); it may only shrink. Each one is a live defect of the
 * same class on a sibling table, recorded so the gate sees it rather than
 * pretending the population ends at `campaigns`.
 *
 * The rate names are derived from the UNMEASURED campaigns columns, so if a
 * writer for campaigns opens/clicks is added later, the matching entry here
 * reads 0 and fails "dropped below its register count". Before lowering it,
 * check whether the campaign_variants defect it names was fixed too — the
 * entry exists to keep that defect visible, not because of campaigns.
 */
const KNOWN_RATE_DEFAULTS: Record<string, { count: number; reason: string }> = {
  "server/routes-campaigns.ts :: openRate": { count: 1, reason: "campaign_variants.openCount has no writer either (GET /api/campaigns/:id/variants) — follow-up slice" },
  "server/routes-campaigns.ts :: clickRate": { count: 1, reason: "campaign_variants.clickCount has no writer either — follow-up slice" },
  "server/services/campaignEnhancements.ts :: avgOpenRate": { count: 1, reason: "getCampaignBenchmarks(): an uncited 31% constant with zero production callers — follow-up to delete" },
};

// ── Run the scan once over the real tree ────────────────────────────────────

const schema = engagementColumns();
const files = listProductionSources();
const sources = files.map((f) => {
  const rel = relOf(f);
  const text = fs.readFileSync(f, "utf8");
  return { rel, sf: parse(rel, text) };
});
const writeScan: WriteScan = { writes: new Map(), opaque: [] };
for (const { rel, sf } of sources) scanWrites(rel, sf, schema.columns, writeScan);
const unmeasured = schema.columns.filter((c) => !writeScan.writes.has(c.camel));
const consumers = sources.filter(({ sf }) => consumesCampaignRows(sf));

describe("campaign engagement counters are measured or absent", () => {
  it("reads the whole production population (floor)", () => {
    expect(files.length).toBeGreaterThanOrEqual(POPULATION_FLOOR);
    expect(consumers.length).toBeGreaterThanOrEqual(CONSUMER_FLOOR);
  });

  it("finds every engagement column on the campaigns pgTable (per-member vacuity)", () => {
    const camels = schema.columns.map((c) => c.camel).sort();
    for (const known of ["totalClicked", "totalDelivered", "totalOpened", "totalResponded", "totalSent"]) {
      expect(camels, `column ${known} not found in ${schema.file}`).toContain(known);
    }
  });

  it("the writer scan still sees the writers that exist (per-member vacuity)", () => {
    // If the writer detector stopped matching, every column would read as
    // unmeasured and the reader rule would fire on real columns — loudly. This
    // pins the detector to the writers it must keep seeing.
    // 2026-12-21: every send channel (direct mail, email, SMS) now records
    // through one atomic add, `recordCampaignSends`, so the totalSent writer
    // lives in the campaign repo, not in the route file.
    expect(writeScan.writes.get("totalSent")?.some((w) => w.startsWith("server/storage/campaignRepo.ts:"))).toBe(true);
    expect(writeScan.writes.get("totalResponded")?.some((w) => w.startsWith("server/routes-campaigns.ts:"))).toBe(true);
  });

  it("every opaque campaigns write is registered with a reason, and every register entry is live", () => {
    const found = [...new Set(writeScan.opaque)].sort();
    expect(found, "an unregistered opaque write could be an invisible writer — read it, then register it").toEqual(Object.keys(OPAQUE_WRITES).sort());
  });

  it("the not-tracked copy list equals the derived unmeasured set", () => {
    // Adding a writer for a column moves it out of `unmeasured`; this then
    // fails until shared/outreach/campaignEngagement.ts (and the copy built
    // from it) stops saying it is not tracked. The list is module-internal,
    // so it is read from the module's syntax tree.
    const src = sources.find((s) => s.rel === COPY_MODULE);
    expect(src, `${COPY_MODULE} is not in the population`).toBeDefined();
    const listed: Array<{ column: string; label: string }> = [];
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "UNTRACKED_CAMPAIGN_ENGAGEMENT" && node.initializer) {
        const arr = unwrap(node.initializer);
        if (ts.isArrayLiteralExpression(arr)) {
          for (const el of arr.elements) {
            const o = unwrap(el as ts.Expression);
            if (!ts.isObjectLiteralExpression(o)) continue;
            const get = (k: string) => {
              const p = o.properties.find((q) => ts.isPropertyAssignment(q) && propName(q.name) === k) as ts.PropertyAssignment | undefined;
              return p && ts.isStringLiteral(p.initializer) ? p.initializer.text : "";
            };
            listed.push({ column: get("column"), label: get("label") });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(src!.sf);
    expect(listed.map((m) => m.column).sort()).toEqual(unmeasured.map((c) => c.camel).sort());
    // And the copy a customer reads is built from that list (adoption, not a parallel string).
    for (const m of listed) expect(untrackedCampaignEngagementPhrase()).toContain(m.label);
  });

  it("declaration files still declare every unmeasured column (the exemption is live)", () => {
    for (const rel of [schema.file, ...DECLARATION_FILES]) {
      const src = sources.find((s) => s.rel === rel);
      expect(src, `${rel} is not in the population`).toBeDefined();
      const reads = scanReads(rel, src!.sf, unmeasured);
      for (const c of unmeasured) expect(reads.get(c.camel)?.length ?? 0, `${rel} no longer declares ${c.camel}`).toBeGreaterThan(0);
    }
  });

  it("other-entity exemptions hold their predicate and still match", () => {
    for (const [rel, reason] of Object.entries(OTHER_ENTITY_FILES)) {
      const src = sources.find((s) => s.rel === rel);
      expect(src, `${rel} (${reason}) is not in the population`).toBeDefined();
      expect(consumesCampaignRows(src!.sf), `${rel} now consumes campaign rows — its exemption no longer holds`).toBe(false);
      const reads = scanReads(rel, src!.sf, unmeasured);
      const total = [...reads.values()].reduce((n, l) => n + l.length, 0);
      if (unmeasured.length > 0) expect(total, `${rel} no longer has same-named identifiers — drop its exemption`).toBeGreaterThan(0);
    }
  });

  it("no production file reads an unmeasured column", () => {
    const skip = new Set([schema.file, ...DECLARATION_FILES, ...Object.keys(OTHER_ENTITY_FILES)]);
    const offenders: string[] = [];
    for (const { rel, sf } of sources) {
      if (skip.has(rel)) continue;
      for (const [camel, reads] of scanReads(rel, sf, unmeasured)) {
        for (const r of reads) offenders.push(`${r.at}  [${camel}, ${r.shape}]  ${r.text}`);
      }
    }
    expect(offenders, "nothing writes these counters, so any read shows a 0 nobody measured").toEqual([]);
  });

  it("no campaign-row consumer gives an unmeasured rate a numeric default", () => {
    const stems = unmeasured.map((c) => stemOf(c.camel));
    const counts = new Map<string, RateDefault[]>();
    for (const { rel, sf } of consumers) {
      for (const d of scanRateDefaults(rel, sf, stems)) {
        const key = `${d.file} :: ${d.name}`;
        counts.set(key, [...(counts.get(key) ?? []), d]);
      }
    }
    const unexpected: string[] = [];
    for (const [key, list] of counts) {
      const known = KNOWN_RATE_DEFAULTS[key];
      if (!known || list.length > known.count) for (const d of list) unexpected.push(`${d.at}  ${d.text}`);
    }
    expect(unexpected, "a numeric literal standing in for an unmeasured rate is an invented number").toEqual([]);
    // The register may only shrink: a fixed entry must be lowered/removed.
    for (const [key, known] of Object.entries(KNOWN_RATE_DEFAULTS)) {
      expect(counts.get(key)?.length ?? 0, `${key} dropped below its register count — lower it (${known.reason})`).toBe(known.count);
    }
  });
});

// ── Canaries: each extraction shape, with the defect hidden inside ─────────

describe("canaries — every shape the gate relies on goes red", () => {
  const cols: Column[] = [
    { camel: "totalSent", snake: "total_sent" },
    { camel: "totalOpened", snake: "total_opened" },
  ];
  const writesOf = (src: string) => {
    const scan: WriteScan = { writes: new Map(), opaque: [] };
    scanWrites("fixture.ts", parse("fixture.ts", src), cols, scan);
    return scan;
  };
  const readsOf = (src: string, file = "fixture.ts") => {
    const m = scanReads(file, parse(file, src), [cols[1]]);
    return m.get("totalOpened") ?? [];
  };

  it.each([
    ["updateCampaign literal", `storage.updateCampaign(id, { totalOpened: n + 1 }, orgId);`],
    ["createCampaign literal", `storage.createCampaign({ name, totalOpened: 0 });`],
    ["drizzle update().set()", `await db.update(campaigns).set({ totalOpened: sql\`x\` }).where(w);`],
    ["drizzle tx.update().set() with as-cast", `await tx.update(campaigns).set({ totalOpened: 1 } as any).where(w);`],
    ["drizzle insert().values()", `await db.insert(campaigns).values({ organizationId: 1, totalOpened: 0 });`],
    ["drizzle onConflictDoUpdate({ set })", `await db.insert(campaigns).values(v).onConflictDoUpdate({ target: campaigns.id, set: { totalOpened: 2 } });`],
    ["raw SQL UPDATE", "await db.execute(sql`UPDATE campaigns SET total_opened = total_opened + 1 WHERE id = ${id}`);"],
    ["raw SQL UPDATE ${campaigns}", "await db.execute(sql`update ${campaigns} set ${campaigns.totalOpened} = 1`);"],
  ])("writer shape: %s", (_label, src) => {
    expect(writesOf(src).writes.has("totalOpened")).toBe(true);
  });

  it("a same-named key on another table is NOT a campaigns writer", () => {
    expect(writesOf(`await db.update(sequencePerformance).set({ totalOpened: 1 });`).writes.has("totalOpened")).toBe(false);
    expect(writesOf(`const stats = { totalOpened: 0 }; stats.totalOpened += 1;`).writes.has("totalOpened")).toBe(false);
    expect(writesOf("const q = `UPDATE sequence_performance SET total_opened = 1`;").writes.has("totalOpened")).toBe(false);
  });

  it("an opaque argument to a campaigns write is reported, never silently skipped", () => {
    expect(writesOf(`storage.updateCampaign(id, body, orgId);`).opaque).toEqual(["fixture.ts :: updateCampaign :: body"]);
  });

  it.each([
    ["property access", `const x = campaign.totalOpened || 0;`],
    ["table column", `db.select({ o: campaigns.totalOpened }).from(campaigns);`],
    ["element access", `const x = row["totalOpened"];`],
    ["destructuring", `const { totalOpened } = campaign;`],
    ["renamed destructuring", `const { totalOpened: o = 0 } = campaign;`],
    ["type member", `interface A { totalOpened: number }`],
    ["object key re-emitting it", `res.json({ totalOpened: 0 });`],
    ["raw SQL read", "await db.execute(sql`select sum(total_opened) from campaigns`);"],
    ["JSX tile", `const T = () => <p>{campaign.totalOpened || 0}</p>;`],
  ])("reader shape: %s", (_label, src) => {
    expect(readsOf(src, _label === "JSX tile" ? "fixture.tsx" : "fixture.ts").length).toBeGreaterThan(0);
  });

  it("a comment naming the column is not a read", () => {
    expect(readsOf(`// campaign.totalOpened used to be read here\n/* total_opened */\nconst x = 1;`)).toEqual([]);
  });

  it.each([
    ["ternary fallback", `const openRate = a && b ? a / b : 15;`],
    ["|| fallback", `const clickRate = computed || 3;`],
    ["?? fallback", `const r = { openRate: m ?? 0 };`],
    ["bare literal", `const v = { deliveryRate: 0 };`],
    ["averaged name", `let averageOpenRate = 0;`],
    ["binding default", `const { openRate = 15 } = x;`],
  ])("rate-default shape: %s", (_label, src) => {
    expect(scanRateDefaults("fixture.ts", parse("fixture.ts", src), ["open", "click", "deliver"]).length).toBeGreaterThan(0);
  });

  it("a measured rate and a null are not rate defaults", () => {
    expect(scanRateDefaults("fixture.ts", parse("fixture.ts", `const responseRate = s > 0 ? r / s : 0; const openRate = null; const clickRate: number | null = m;`), ["open", "click", "deliver"])).toEqual([]);
  });
});
