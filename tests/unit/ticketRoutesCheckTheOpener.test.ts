/**
 * Every route that takes a support ticket or Help case id asks whose it is.
 *
 * A ticket is private to the person who opened it (founder ruling 2026-12-22,
 * issue #1043). Nine customer routes checked the organization only, so any
 * teammate could read, answer, rate or close a colleague's ticket by number.
 *
 * The population is derived from every server file, parsed (a comment is never
 * read): a registration is in it when its path names a ticket, case or
 * escalation, or when its code touches the support tables or the services that
 * act on them AND an id reaches it, by path, query or body. So a tenth route in
 * a file nobody thought of is checked, and one this file cannot place is red.
 *
 * What a customer route must do is about the ID, not about a name being
 * present: the id from the request may go into `ticketForCaller` or
 * `caseForCaller` and nowhere else, before anything else touches support data,
 * and "not yours" must answer 404. What those two functions do with it is
 * proved on a real database in ticketsArePrivateToTheirOpener.realdb.test.ts.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const VERBS = new Set(["get", "post", "put", "patch", "delete", "all"]);
const GUARDS = new Set(["ticketForCaller", "caseForCaller"]);
const TICKET_PATH = /ticket|\bcases?\b|escalation/i;
/** The tables, and what acts on a ticket or case when handed its id. */
const SUPPORT_DATA =
  /^(?:supportTickets|supportTicketMessages|supportCases|supportMessages|supportActions|supportBrainService|getTicketMessages|processSupportChat|resolveTicketWithPax|postAgentSupportReply|emailSupportReplyToCustomer|(?:get|update|create)Support(?:Case|Ticket|Message|Action)s?(?:ForPlatformOps)?)$/;
const ID_NAME = /^(?:support_?)?(?:ticket|case)_?ids?$/i;

/** Founder tools: they work across every organization, so the founder's identity is the check. */
const FOUNDER_ROUTES = new Set([
  "server/routes-admin.ts POST /api/admin/support/cases/:id/respond",
  "server/routes-admin.ts POST /api/founder/support/:ticketId/ai-draft",
  "server/routes-admin.ts POST /api/founder/support/:ticketId/reply",
  "server/routes-support-tickets.ts POST /api/founder/escalations/:id/generate-prompt",
  "server/routes-support-tickets.ts POST /api/founder/escalations/:id/resolve",
  "server/routes-support-tickets.ts POST /api/founder/escalations/batch-prompt",
]);
/** A founder router: the gate is where it is mounted, in server/routes.ts. */
const FOUNDER_MOUNTS: Record<string, string> = {
  "server/routes-support-customer-context.ts GET /:organizationId": "/api/admin/support/customer-context",
};
/** Not a support ticket. Held to touching no support data at all. */
const OTHER_THINGS = new Set([
  "server/routes-maintenance-tickets.ts GET /api/maintenance-tickets/:id",
  "server/routes-maintenance-tickets.ts PATCH /api/maintenance-tickets/:id",
  "server/routes-maintenance-tickets.ts POST /api/maintenance-tickets/:id/dispatch",
  "server/routes-maintenance-tickets.ts POST /api/maintenance-tickets/:id/complete",
  "server/routes-notes.ts GET /api/notes/:id/loss-mit-case",
  "server/routes-notes.ts POST /api/notes/:id/loss-mit-case",
  "server/routes-notes.ts PATCH /api/loss-mit-cases/:id",
  "server/routes-notes.ts GET /api/loss-mit-cases/:id/actions",
  "server/routes-notes.ts POST /api/loss-mit-cases/:id/actions",
  "server/routes-quiet-title.ts GET /api/quiet-title/cases/:id",
  "server/routes-quiet-title.ts PATCH /api/quiet-title/cases/:id",
  "server/routes-quiet-title.ts POST /api/quiet-title/cases/:id/market-exception",
  "server/routes-va-engine.ts GET /api/delinquency-escalations/:id",
  "server/routes-va-engine.ts PATCH /api/delinquency-escalations/:id",
]);

interface Route {
  key: string;
  call: ts.CallExpression;
  sf: ts.SourceFile;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}
const collect = <T extends ts.Node>(root: ts.Node, is: (n: ts.Node) => n is T): T[] => {
  const out: T[] = [];
  walk(root, (n) => { if (is(n)) out.push(n); });
  return out;
};
const identifiers = (n: ts.Node) => collect(n, ts.isIdentifier);
const calleeName = (c: ts.CallExpression) =>
  ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : ts.isIdentifier(c.expression) ? c.expression.text : "";
const supportUse = (call: ts.Node) => identifiers(call).filter((i) => SUPPORT_DATA.test(i.text));

function routesIn(file: string, source: string): Route[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  return collect(sf, ts.isCallExpression).flatMap((call) => {
    if (!ts.isPropertyAccessExpression(call.expression) || !VERBS.has(call.expression.name.text) || call.arguments.length < 2) return [];
    const [first] = call.arguments;
    const literal = ts.isStringLiteralLike(first);
    const path = literal ? first.text : first.getText(sf);
    const handles = call.arguments.slice(1).some((a) => !ts.isStringLiteralLike(a));
    if (!handles || (literal && !path.startsWith("/"))) return [];
    const named = TICKET_PATH.test(path) && path.includes(":");
    const reached =
      supportUse(call).length > 0 &&
      identifiers(call).some((i) => i.text === "params" && ts.isPropertyAccessExpression(i.parent)) ||
      (supportUse(call).length > 0 && identifiers(call).some((i) => ID_NAME.test(i.text) && fromRequest(i, sf)));
    return named || reached ? [{ key: `${file} ${call.expression.name.text.toUpperCase()} ${path}`, call, sf }] : [];
  });
}

/** `req.body.ticketId`, or `const { ticketId } = req.body` (query and params alike). */
function fromRequest(id: ts.Identifier, sf: ts.SourceFile): boolean {
  if (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) return /\b(?:body|query|params)$/.test(id.parent.expression.getText(sf));
  if (!ts.isBindingElement(id.parent)) return false;
  const decl = id.parent.parent.parent;
  return ts.isVariableDeclaration(decl) && /\b(?:body|query|params)\b/.test(decl.initializer?.getText(sf) ?? "");
}

/** Why a customer route does not hold the rule; null when it does. */
function whyNotOpenerChecked({ call, sf }: Route): string | null {
  const guards = collect(call, ts.isCallExpression).filter((c) => GUARDS.has(calleeName(c)));
  if (guards.length !== 1) return `asks whose it is ${guards.length} times, not once`;
  const [guard] = guards;
  if (!ts.isAwaitExpression(guard.parent) || !ts.isVariableDeclaration(guard.parent.parent)) return "does not keep the answer";
  if (guard.arguments[0]?.getText(sf) !== "req") return "asks about someone other than the caller";
  const name = guard.parent.parent.name.getText(sf);

  const inGuard = (n: ts.Node) => n.pos >= guard.pos && n.end <= guard.end;
  const strayId = identifiers(call).find(
    (i) => !inGuard(i) && ((i.text === "params" && ts.isPropertyAccessExpression(i.parent)) || (ID_NAME.test(i.text) && fromRequest(i, sf))),
  );
  if (strayId) return "uses the id from the request without the check";
  const early = supportUse(call).find((i) => i.pos < guard.pos);
  if (early) return `touches ${early.text} before the check`;

  const statement = guard.parent.parent.parent.parent;
  const block = statement.parent;
  if (!ts.isBlock(block)) return "checks somewhere the answer cannot stop it";
  const next = block.statements[block.statements.indexOf(statement as ts.Statement) + 1];
  const refusal = next && ts.isIfStatement(next) && next.expression.getText(sf) === `!${name}` ? next.thenStatement.getText(sf) : "";
  if (!/^\{?\s*return Errors\.notFound\(res, "(?:Ticket|Case)"\);\s*\}?$/.test(refusal)) return "does not answer 404 straight away";
  if (/\bErrors\.forbidden\b/.test(call.getText(sf))) return "has a second answer that says the ticket exists";
  return null;
}

/** Founder identity proved by a middleware in the registration, or by the handler before it reads anything. */
function founderChecked({ call, sf }: Route): boolean {
  if (call.arguments.slice(1, -1).some((a) => /^(?:isFounderAdmin|requireFounder)$/.test(a.getText(sf)))) return true;
  const check = collect(call, ts.isIfStatement).find((s) =>
    /^req\.isFounder !== true$|^!isFounderIdentity\(/.test(s.expression.getText(sf)) && /\breturn Errors\.(?:forbidden|notFound)\(/.test(s.thenStatement.getText(sf)),
  );
  return !!check && !supportUse(call).some((i) => i.pos < check.pos);
}

function serverFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : serverFiles(p);
    return e.name.endsWith(".ts") && !/\.(?:test|spec|d)\.ts$/.test(e.name) ? [p] : [];
  });
}

const files = serverFiles(join(ROOT, "server"));
const population = files.flatMap((f) => {
  const source = readFileSync(f, "utf8");
  // Parsing costs; a file with none of these words can hold no member.
  return /ticket|\bcases?\b|escalation|support/i.test(source) ? routesIn(relative(ROOT, f), source) : [];
});
const customer = population.filter((r) => !FOUNDER_ROUTES.has(r.key) && !(r.key in FOUNDER_MOUNTS) && !OTHER_THINGS.has(r.key));

describe("every route that takes a ticket or case id checks who opened it", () => {
  it("the population is the whole server, and the nine known customer routes are in it", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(customer.map((r) => r.key).sort()).toEqual(
      expect.arrayContaining([
        "server/routes-admin.ts GET /api/support/cases/:id",
        "server/routes-admin.ts POST /api/support/cases/:id/messages",
        "server/routes-admin.ts POST /api/support/cases/:id/rate",
        "server/routes-admin.ts POST /api/support/cases/:id/resolve",
        "server/routes-support-tickets.ts GET /api/support/tickets/:id",
        "server/routes-support-tickets.ts POST /api/support/tickets/:id/close",
        "server/routes-support-tickets.ts POST /api/support/tickets/:id/messages",
        "server/routes-support-tickets.ts POST /api/support/tickets/:id/pax-resolve",
        "server/routes-support-tickets.ts POST /api/support/tickets/:id/resolve-human",
      ]),
    );
  });

  it("each customer route puts the id through the opener check and nothing else, and answers 404", () => {
    expect(customer.flatMap((r) => { const why = whyNotOpenerChecked(r); return why ? [`${r.key}: ${why}`] : []; })).toEqual([]);
  });

  it("each founder route proves the founder, and both registers hold only routes that exist", () => {
    const keys = new Set(population.map((r) => r.key));
    expect([...FOUNDER_ROUTES, ...Object.keys(FOUNDER_MOUNTS), ...OTHER_THINGS].filter((k) => !keys.has(k))).toEqual([]);
    expect(population.filter((r) => FOUNDER_ROUTES.has(r.key) && !founderChecked(r)).map((r) => r.key)).toEqual([]);
    const routes = ts.createSourceFile("routes.ts", readFileSync(join(ROOT, "server/routes.ts"), "utf8"), ts.ScriptTarget.Latest, true);
    const mounts = collect(routes, ts.isCallExpression).filter((c) => calleeName(c) === "use").map((c) => c.arguments.map((a) => (ts.isStringLiteralLike(a) ? a.text : a.getText(routes))));
    for (const [key, path] of Object.entries(FOUNDER_MOUNTS)) {
      const at = mounts.filter((m) => m[0] === path);
      expect(at.length, key).toBe(1);
      expect(at[0].slice(1, -1), key).toContain("requireFounder");
    }
    expect(population.filter((r) => OTHER_THINGS.has(r.key) && supportUse(r.call).length > 0).map((r) => r.key)).toEqual([]);
  });
});

describe("the check itself can fail", () => {
  const GOOD = `const ticket = await ticketForCaller(req, routeParam(req.params.id)); if (!ticket) { return Errors.notFound(res, "Ticket"); }`;
  const route = (body: string, path = '"/api/support/tickets/:id/x"') => `api.post(${path}, isAuthenticated, async (req, res) => { try { ${body} } catch (e) { Errors.internal(res, e); } });`;
  const verdicts = (src: string) => routesIn("server/fixture.ts", src).map(whyNotOpenerChecked);

  it("a checked route passes", () => expect(verdicts(route(`${GOOD} await db.update(supportTickets).set({}).where(eq(supportTickets.id, ticket.id));`))).toEqual([null]));

  it.each<[string, string]>([
    ["the organization check this replaced", route(`const [ticket] = await db.select().from(supportTickets).where(eq(supportTickets.id, Number(req.params.id))); if (!ticket) return Errors.notFound(res, "Ticket"); if (ticket.organizationId !== org.id) return Errors.forbidden(res);`)],
    ["the check only in a comment", route(`// ${GOOD}\n const t = await storage.getSupportCase(org.id, Number(req.params.id));`)],
    ["asked and then ignored", route(`${GOOD.replace("!ticket", "false")} res.json(ticket);`)],
    ["the raw id used after the check", route(`${GOOD} await db.delete(supportTickets).where(eq(supportTickets.id, Number(req.params.id)));`)],
    ["written before the check", route(`await db.insert(supportTicketMessages).values({}); ${GOOD}`)],
    ["403 for someone else's", route(`${GOOD.replace('Errors.notFound(res, "Ticket")', "Errors.forbidden(res)")}`)],
    ["a neutral path, the id in the body", route(`const { ticketId } = req.body; res.json(await getTicketMessages(ticketId));`, '"/api/help/thread"')],
    ["a neutral path, the id in the path", route(`res.json(await storage.getSupportCase(org.id, Number(req.params.id)));`, '"/api/help/:id"')],
    ["a handler defined elsewhere", `api.get("/api/support/tickets/:id/x", isAuthenticated, showTicket);`],
    ["a wrapped handler", `api.get("/api/support/tickets/:id/x", asyncHandler(async (req, res) => { res.json(await getTicketMessages(Number(req.params.id))); }),\n);`],
    ["a path built from a constant", "router.get(`${BASE}/:id`, async (req, res) => { res.json(await getTicketMessages(Number(req.params.id))); });"],
  ])("is red for %s", (_what, src) => {
    const got = verdicts(src);
    expect(got).toHaveLength(1);
    expect(got[0]).not.toBeNull();
  });

  it("a founder route that reads before it proves the founder is not founder-checked", () => {
    const [late] = routesIn("server/fixture.ts", route(`const t = await db.select().from(supportTickets).where(eq(supportTickets.id, Number(req.params.id))); if (req.isFounder !== true) { return Errors.forbidden(res); }`));
    const [flag] = routesIn("server/fixture.ts", route(`if (!org.isFounder) { return Errors.forbidden(res); } await getTicketMessages(Number(req.params.id));`));
    expect([founderChecked(late), founderChecked(flag)]).toEqual([false, false]);
  });
});
