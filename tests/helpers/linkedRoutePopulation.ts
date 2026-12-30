/**
 * The routes that read or write a row hanging off a lead, a deal, a property
 * or a note, and how the assigned-only rule reaches each.
 *
 * leadRoutePopulation.ts starts from the routes that read `leads`. A route can
 * hand out a person's name without reading that table: a task titled with it, a
 * reservation, a printed mail piece, an entry in the activity log. This starts
 * from the tables those live in. Shared by assignedOnlyLinkedRecords.test.ts
 * (every route is classified) and assignedOnlyLeadRoutes.realdb.test.ts (every
 * GET is called as a person limited to their assigned leads).
 *
 * A route reaches a table through its own text, a function in its file, a
 * function another route file exports, a `storage` method, or one function of a
 * service or storage file it imports. Deeper than one service function is not followed.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { parseLeadIdSegment } from "../../server/middleware/assignedLeadScopeGate";
import { ROUTE_MANIFEST } from "../../server/routeManifest";
import { NARROWED, OUTSIDER_FILES, ROLE } from "./leadRoutePopulation";
import { stripComments } from "./stripComments";

const ROOT = path.resolve(__dirname, "../..");

export const TABLES = [
  "tasks", "contractAssignments", "buyerReservations", "buyerPrequalifications", "mailShipmentPieces", "mailingOrderPieces",
  "offers", "offerLetters", "offerApprovals", "documentPackages", "inboxMessages", "leadEmails", "documentAnalysis",
  "generatedDocuments", "sellerCommunications", "conversations", "paymentReminders", "leads",
] as const;
/** Written by almost every action, so only a read counts. */
export const LOGS = ["activityEvents", "auditLog"] as const;

export interface LinkedRoute { key: string; file: string; verb: string; fullPath: string; tables: string[]; middleware: string; text: string }

// `.from(tasks)`, `tx.insert(tasks)`, `forOrg(org).findById(tasks, …)`, `db.query.tasks.…`; not `eq(tasks.id, …)` or `res.json(tasks)`.
const touches = (t: string) => new RegExp(String.raw`\.(?!json\()\w+\(\s*(?:schema\.)?${t}\b(?!\s*[.(])|\bquery\.${t}\.`);
const reads = (t: string) => new RegExp(String.raw`\.(?:from|(?:left|inner|right|full)Join)\(\s*(?:schema\.)?${t}\b|\bquery\.${t}\.`);
const PATTERNS: Array<[string, RegExp]> = [...TABLES.map((t): [string, RegExp] => [t, touches(t)]), ...LOGS.map((t): [string, RegExp] => [t, reads(t)])];
/** The tables a file can mean: those it imports by name, or all of them when it writes `schema.`. A local called `tasks` is not the table. */
const tablesKnown = (file: string) => {
  const imported = [...file.matchAll(/\bimport\s*\{([^}]*)\}/g), ...file.matchAll(/\bconst\s*\{([^}]*)\}\s*=\s*await import\(/g)].map((m) => m[1]).join(",");
  return PATTERNS.filter(([t]) => new RegExp(String.raw`\b${t}\b`).test(imported) || new RegExp(String.raw`\b(?:schema|query)\.${t}\b`).test(file));
};
const wordsOf = (text: string) => new Set(text.match(/\w+/g));

/** Names too common to follow from an import: `run(` in a handler says nothing about which `run`. */
const COMMON = new Set(["execute", "get", "create", "update", "delete", "list", "run", "send", "find", "handler", "values", "select", "insert", "set", "add", "process", "log", "record"]);
const VERBS = new Set(["get", "post", "put", "patch", "delete", "all"]);

interface Fn { name: string; text: string; at: [number, number] }
function functionsOf(sf: ts.SourceFile): Fn[] {
  const out: Fn[] = [];
  const visit = (n: ts.Node): void => {
    const named =
      (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.body ? n.name
      : (ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) && n.initializer
        && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) ? n.name
      : undefined;
    if (named) out.push({ name: named.getText(sf), text: n.getText(sf), at: [n.pos, n.end] });
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Every registered route in these sources (path → text) that reaches one of the tables. */
export function linkedRoutesIn(files: Map<string, string>): { scanned: number; routes: LinkedRoute[] } {
  const src = new Map([...files].map(([f, s]) => [f, stripComments(s)]));
  const trees = new Map([...src].map(([f, s]) => [f, ts.createSourceFile(f, s, ts.ScriptTarget.Latest, true)]));
  const fns = new Map([...trees].map(([f, sf]) => [f, functionsOf(sf)]));

  const known = new Map([...src].map(([f, s]) => [f, tablesKnown(s)]));
  const direct = (file: string, text: string) => known.get(file)!.filter(([, at]) => at.test(text)).map(([t]) => t);

  const viaStorage = new Map<string, string[]>();
  for (const [f, list] of fns) {
    if (!f.startsWith("server/storage")) continue;
    for (const { name, text } of list) {
      const t = direct(f, text);
      if (t.length) viaStorage.set(name, [...new Set([...(viaStorage.get(name) ?? []), ...t])]);
    }
  }
  const tablesOf = (file: string, text: string) => [...direct(file, text), ...[...text.matchAll(/\bstorage\.(\w+)\(/g)].flatMap((m) => viaStorage.get(m[1]) ?? [])];

  const viaService = new Map<string, Fn[]>();
  const isRoutes = (f: string) => /^server\/routes/.test(f);
  for (const [f, list] of fns) {
    // Updated 2026-12-28: files under server/storage export plain functions as well, and a route calls those by name.
    viaService.set(f, list.filter((fn) => !COMMON.has(fn.name) && (isRoutes(f) || tablesOf(f, fn.text).length > 0)));
  }
  const resolve = (from: string, spec: string): string | undefined => {
    if (!spec.startsWith(".")) return undefined;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec.replace(/\.(?:js|ts)$/, "")));
    return [`${base}.ts`, `${base}/index.ts`].find((c) => src.has(c));
  };

  let scanned = 0;
  const routes: LinkedRoute[] = [];
  for (const [file, sf] of trees) {
    const mount = ROUTE_MANIFEST.find((m) => `server/${m.file}` === file)?.mountPath ?? "";
    const imported = [...new Set([...src.get(file)!.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)["']([^"']+)["']/g)].map((m) => resolve(file, m[1])))].filter((f): f is string => !!f);
    const visit = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) && n.arguments.length >= 2 && ts.isPropertyAccessExpression(n.expression) &&
        VERBS.has(n.expression.name.text) && ts.isStringLiteralLike(n.arguments[0]) && n.arguments[0].text.startsWith("/")
      ) {
        scanned++;
        const args = n.arguments.slice(1).map((a) => a.getText(sf));
        let text = args.join("\n");
        // Same-file helpers, to three deep; not the function the route is registered in.
        const helpers = fns.get(file)!.filter((fn) => /^\w+$/.test(fn.name) && !(fn.at[0] <= n.pos && fn.at[1] >= n.end));
        const seen = new Set<Fn>();
        for (let hop = 0; hop < 3; hop++) {
          const named = wordsOf(text);
          for (const fn of helpers) if (!seen.has(fn) && named.has(fn.name)) { seen.add(fn); text += `\n${fn.text}`; }
        }
        const tables = new Set(tablesOf(file, text));
        const called = new Set([...text.matchAll(/(\w+)\(/g)].map((m) => m[1]));
        for (const from of imported) {
          for (const fn of viaService.get(from) ?? []) {
            if (!called.has(fn.name)) continue;
            // Another route file's helper is this route's text too: `taskFor` both reads the task and applies the rule.
            if (isRoutes(from) && !VERBS.has(fn.name) && fn.text.length < 5_000) text += `\n${fn.text}`;
            for (const t of tablesOf(from, fn.text)) tables.add(t);
          }
        }
        if (tables.size) {
          const verb = n.expression.name.text.toUpperCase();
          const p = n.arguments[0].text;
          routes.push({ key: `${file} ${verb} ${p}`, file, verb, fullPath: `${mount === "/" ? "" : mount}${p}`, tables: [...tables], middleware: args.slice(0, -1).join(" , "), text });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { scanned, routes };
}

export function serverSources(): Map<string, string> {
  const walk = (dir: string): string[] =>
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${dir}/${e.name}`) : /(?<!\.test)\.ts$/.test(e.name) ? [`${dir}/${e.name}`] : [],
    );
  return new Map(walk("server").map((f) => [f, fs.readFileSync(path.join(ROOT, f), "utf8")]));
}

/** Files whose every route is behind `guards = [isAuthenticated, getOrCreateOrg, requireFounder]`, declared in the function that registers them. */
const FOUNDER_GUARDS = /\bguards = \[[^\]]*\brequireFounder\b[^\]]*\]/;
// `/u/:token` is the unsubscribe link in an email: whoever got the email opens it, signed in or not,
// and it writes the stop on that address's leads without showing any of them.
const OUTSIDER_PATH = /^\/api\/(?:webhooks|public)\/|^\/r\/:code$|^\/u\/:token$/;

export function classOfLinked(r: LinkedRoute, fileText = ""): "path" | "narrowed" | "role" | "outsider" | null {
  if (/:/.test(r.fullPath) && parseLeadIdSegment(r.fullPath.replace(/:[A-Za-z]+/g, "7"))?.ids.includes(7)) return "path";
  if (NARROWED.test(r.text)) return "narrowed";
  if (ROLE.test(r.middleware) || /\brequireAdminOrAbove\(\)/.test(r.middleware) || (/\bguards\b/.test(r.middleware) && FOUNDER_GUARDS.test(fileText))) return "role";
  if (OUTSIDER_PATH.test(r.fullPath) || (OUTSIDER_FILES.has(r.file) && r.file !== "server/routes-inbound-email.ts")) return "outsider";
  return null;
}

const FIGURES = "figures over the organization; names no person and no record";
const BODY = "the leads come in the body, in a field assignedLeadScopeGate reads";
const COUNTS = "answers with how many it did; names no person and no record";

/** Read by a person. There is no kind for a known gap: fix the route instead. */
export const LINKED_REVIEWED: Record<string, { kind: "no_person" | "gate" | "own"; why: string }> = {
  "server/routes-analytics.ts GET /api/tasks/my": { kind: "own", why: "only the tasks given to the person asking" },
  "server/routes-campaigns.ts POST /api/campaigns/:id/pre-send-check": { kind: "gate", why: BODY },
  "server/routes-team-messaging.ts POST /api/offer-letters/batch": { kind: "gate", why: `${BODY}; the property is each lead's own` },
  "server/routes-va-engine.ts POST /api/seller-communications": { kind: "gate", why: BODY },
  "server/routes.ts POST /api/leads/merge": { kind: "gate", why: BODY },
  "server/routes-micro-features.ts POST /api/leads/quick-capture": { kind: "own", why: "reads the card or letter this request carries, stored by this request" },
  "server/routes-analytics.ts POST /api/offers/batch": { kind: "no_person", why: "prices properties the request names; stores ids and amounts" },
  "server/routes-analytics.ts GET /api/offers/batch/:id/status": { kind: "no_person", why: "a batch's state and counts" },
  "server/routes-enhancements.ts GET /api/enhancements/negotiation-analytics": { kind: "no_person", why: FIGURES },
  "server/routes-finance.ts GET /api/finance/portfolio-summary": { kind: "no_person", why: FIGURES },
  "server/routes-growth.ts GET /api/today/first-offer": { kind: "no_person", why: "whether the organization has made an offer yet" },
  "server/routes-organization.ts GET /api/team/performance": { kind: "no_person", why: "counts per team member; names no lead" },
  "server/routes-outreach-mail.ts GET /api/outreach/mail/shipments": { kind: "no_person", why: "each mailing's date, size, cost and delivery counts" },
  "server/routes-outreach-mail.ts GET /api/outreach/mail/results/funnel/:shipmentId": { kind: "no_person", why: FIGURES },
  "server/routes-outreach-mail.ts GET /api/outreach/mail/templates": { kind: "no_person", why: "the organization's own templates and how often each was used" },
  "server/routes-outreach-mail.ts GET /api/outreach/mail/results/compare-templates": { kind: "no_person", why: FIGURES },
  "server/routes-outreach-mail.ts GET /api/outreach/mail/results/cohort-by-month": { kind: "no_person", why: FIGURES },
  "server/routes-va-engine.ts POST /api/writing-styles/:id/import": { kind: "no_person", why: "answers with how many messages it learned from" },
  "server/routes-wholesale-disposition.ts POST /decisions/:decisionId/outcome": { kind: "no_person", why: "records a figure against a decision" },
  "server/routes-wholesaler-dashboard.ts GET /api/wholesaler/dashboard": { kind: "no_person", why: FIGURES },
  "server/routes.ts POST /api/deals/bulk-stage-undo": { kind: "no_person", why: "puts deals back a stage and answers with their ids; the log entry itself is not returned" },
  "server/routes-accounting.ts PUT /1098-batch/borrower-tax-id": { kind: "own", why: "owners and admins only (requireOrgOwnerOrAdmin, in the handler); returns the number just typed, masked" },
  "server/routes-admin.ts POST /api/seed-demo-data": { kind: "no_person", why: COUNTS },
  "server/routes-admin.ts POST /api/monitor/run": { kind: "no_person", why: "how much was logged and how many records have a gap; names no person" },
  "server/routes-ai-operations.ts POST /intent/predict": { kind: "gate", why: BODY },
  "server/routes-ai-operations.ts POST /buyer-matching/profile": { kind: "gate", why: BODY },
  "server/routes-analytics.ts GET /api/analytics/executive": { kind: "no_person", why: FIGURES },
  "server/routes-analytics.ts GET /api/analytics/leads": { kind: "no_person", why: FIGURES },
  "server/routes-analytics.ts GET /api/analytics/cohort-dashboard": { kind: "no_person", why: FIGURES },
  "server/routes-campaigns.ts POST /api/responses": { kind: "gate", why: BODY },
  "server/routes-campaigns.ts POST /api/direct-mail/bulk-verify-addresses": { kind: "gate", why: BODY },
  "server/routes-cohort-analysis.ts GET /": { kind: "no_person", why: FIGURES },
  "server/routes-core-ai.ts POST /api/communications/send": { kind: "gate", why: BODY },
  "server/routes-dashboard.ts GET /api/dashboard/today-priorities": { kind: "no_person", why: FIGURES },
  "server/routes-drive-mode.ts POST /api/field-scout/quick-add": { kind: "own", why: "returns the lead this request adds" },
  "server/routes-elite-features.ts POST /api/bookkeeping/quickbooks/sync": { kind: "no_person", why: COUNTS },
  "server/routes-enhancements.ts POST /api/enhancements/seed-sample-leads": { kind: "no_person", why: COUNTS },
  "server/routes-enhancements.ts GET /api/enhancements/lead-funnel": { kind: "no_person", why: FIGURES },
  "server/routes-epic-services.ts POST /seller-motivation/rescore-org": { kind: "no_person", why: "always answers that rescoring is not available" },
  "server/routes-finance.ts GET /api/finance/health": { kind: "no_person", why: FIGURES },
  "server/routes-finance.ts POST /api/finance/process": { kind: "no_person", why: COUNTS },
  "server/routes-founder-bridge.ts GET /": { kind: "no_person", why: "founder only (req.isFounder, in the handler); counts and sums" },
  "server/routes-leads.ts POST /api/leads": { kind: "own", why: "returns the lead this request adds" },
  "server/routes-onboarding.ts POST /complete": { kind: "no_person", why: "writes the organization's own settings; names no lead" },
  "server/routes-onboarding.ts GET /checklist-status": { kind: "no_person", why: "whether each setup step has been done" },
  "server/routes-organization.ts POST /api/organization/invitations/accept": { kind: "own", why: "the invitation whose token the request carries" },
  "server/routes-pax-insights.ts GET /greeting": { kind: "no_person", why: "names a state the organization works in; names no person" },
  "server/routes-platform-features.ts GET /api/pipeline/throughput": { kind: "no_person", why: FIGURES },
  "server/routes-tax-researcher.ts GET /county-summary": { kind: "no_person", why: FIGURES },
};
