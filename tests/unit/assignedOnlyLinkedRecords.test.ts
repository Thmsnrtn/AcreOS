/**
 * Every route over a table that hangs off a lead, a deal, a property or a note
 * says how the assigned-only rule reaches it (2026-12-24).
 *
 * assignedOnlyLeadSurfaces.test.ts starts from the routes that read `leads`,
 * so a route that reaches a lead through another table was never asked.
 * This starts from those tables. How a route is found, and each class, is in
 * tests/helpers/linkedRoutePopulation.ts.
 *
 * What would leave this green with the defect present? A handler that calls the
 * shared rule on the record it opens and not on another its body names, or that
 * ignores the answer: assignedOnlyLeadRoutes.realdb.test.ts asks those of a
 * database. A table that is not in TABLES. A row reached through two services.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { LINKED_REVIEWED, LOGS, TABLES, classOfLinked, linkedRoutesIn, serverSources, type LinkedRoute } from "../helpers/linkedRoutePopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** Registered routes read, and of those the ones that reach a table. A walker that stops matching drops below. */
const SCAN_FLOOR = 2_700;
const LINKED_FLOOR = 150;

describe("records that hang off a lead", () => {
  let src: Map<string, string>;
  let scanned = 0;
  let routes: LinkedRoute[] = [];
  const classOf = (r: LinkedRoute) => classOfLinked(r, src.get(r.file));

  beforeAll(() => {
    src = serverSources();
    ({ scanned, routes } = linkedRoutesIn(src));
  }, REPO_SWEEP_TIMEOUT_MS);

  it("every route has a class or a written reason", () => {
    const unknown = routes.filter((r) => !classOf(r) && !LINKED_REVIEWED[r.key]).map((r) => `${r.key} (${r.tables.join(", ")})`);
    expect(
      unknown,
      "Narrow it with server/services/recordsForViewer.ts or server/storage/leadScope.ts, add it to assignedOnlyLeadRoutes.realdb.test.ts, or write its reason in LINKED_REVIEWED.",
    ).toEqual([]);
  });

  it("finds the population, and at least one route for every table", () => {
    expect(scanned).toBeGreaterThanOrEqual(SCAN_FLOOR);
    expect(routes.length).toBeGreaterThanOrEqual(LINKED_FLOOR);
    const reached = new Set(routes.flatMap((r) => r.tables));
    expect([...TABLES, ...LOGS].filter((t) => !reached.has(t))).toEqual([]);
    // And at least one that is narrowed.
    const narrowed = new Set(routes.filter((r) => classOf(r) === "narrowed").flatMap((r) => r.tables));
    expect([...TABLES, ...LOGS].filter((t) => !narrowed.has(t))).toEqual([]);
  });

  it("every written reason is still needed", () => {
    const keys = new Set(routes.filter((r) => !classOf(r)).map((r) => r.key));
    expect(Object.keys(LINKED_REVIEWED).filter((k) => !keys.has(k))).toEqual([]);
    for (const [key, { why }] of Object.entries(LINKED_REVIEWED)) expect(why.length, key).toBeGreaterThan(20);
  });

  it("canary: each way a route can reach a table is seen, and only a real rule clears it", () => {
    const table = 'import { tasks, auditLog } from "@shared/schema";\n';
    const at = (body: string, head = table) => new Map([
      ["server/routes-x.ts", `${head}export function register(app) { app.get("/api/x/:id", isAuthenticated, ${body}); }`],
      ["server/routes-y.ts", `${table}export async function rowFor(req, id) { return (await leadViewerForRequest(req)) && db.select().from(tasks); }`],
      ["server/storage/xRepo.ts", `${table}export const xRepo = { async rowsOf(org) { return db.select().from(tasks); } };`],
      ["server/storage/xReads.ts", `${table}export async function readRows(org) { return db.select().from(tasks); }`],
      ["server/services/x.ts", `${table}export class X { async listRows(org) { return db.query.tasks.findMany({}); } }`],
    ]);
    const only = (files: Map<string, string>) => linkedRoutesIn(files).routes.filter((r) => r.file === "server/routes-x.ts");
    const seen: Array<[string, Map<string, string>]> = [
      ["a select", at("async (req, res) => { res.json(await db.select().from(tasks)); }")],
      ["a join", at("async (req, res) => { res.json(await db.select().from(deals).leftJoin(tasks, on)); }")],
      ["a relational query", at("async (req, res) => { res.json(await db.query.tasks.findFirst({})); }")],
      ["a scoped helper", at("async (req, res) => { res.json(await forOrg(org).findById(tasks, id)); }")],
      ["a namespace", at("async (req, res) => { res.json(await db.select().from(schema.tasks)); }", 'import * as schema from "@shared/schema";\n')],
      ["a write in a transaction", at("async (req, res) => { await db.transaction(async (tx) => { await tx.insert(tasks).values(req.body); }); }")],
      ["a storage method", at("async (req, res) => { res.json(await storage.rowsOf(org)); }")],
      ["a function a storage file exports", at("async (req, res) => { res.json(await readRows(org)); }", 'import { readRows } from "./storage/xReads";\n')],
      ["a service", at("async (req, res) => { res.json(await x.listRows(org)); }", 'import { x } from "./services/x";\n')],
      ["a service imported in the handler", at('async (req, res) => { const { x } = await import("./services/x"); res.json(await x.listRows(org)); }', "")],
      ["a function in the file", at("handle", `${table}const handle = async (req, res) => { res.json(await rows()); };\nasync function rows() { return db.select().from(tasks); }\n`)],
      ["a wrapped handler", at("asyncHandler(async (req, res) => { res.json(await db.select().from(tasks)); },\n)")],
      ["a read of a log", at("async (req, res) => { res.json(await db.select().from(auditLog)); }")],
      ["the rule named in a comment", at("async (req, res) => { /* leadViewerForRequest(req) */ res.json(await db.select().from(tasks)); }")],
      ["the rule imported and not called", at("async (req, res) => { res.json(await db.select().from(tasks)); }", `${table}import { leadViewerForRequest } from "./utils/assignedLeadScope";\n`)],
    ];
    for (const [what, files] of seen) {
      const found = only(files);
      expect(found.map((r) => r.key), what).toEqual(["server/routes-x.ts GET /api/x/:id"]);
      expect(classOfLinked(found[0]), what).toBeNull();
    }
    // Not a use of the table.
    expect(only(at("async (req, res) => { const tasks = []; res.json(tasks); }"))).toEqual([]);
    expect(only(at("async (req, res) => { const tasks = req.body; res.json(digest.of(tasks)); }", ""))).toEqual([]);
    expect(only(at("async (req, res) => { await db.insert(auditLog).values({}); }"))).toEqual([]);
    // Narrowed: in the handler, before it, in a function of the file, in another route file's.
    const narrowed: Array<[string, Map<string, string>]> = [
      ["the handler", at("async (req, res) => { const v = await leadViewerForRequest(req); res.json(await db.select().from(tasks)); }")],
      ["a middleware", at("mine, async (req, res) => { res.json(await db.select().from(tasks)); }", `${table}async function mine(req, res, next) { await leadViewerForRequest(req); next(); }\n`)],
      ["another route file", at("async (req, res) => { res.json(await rowFor(req, 1)); }", 'import { rowFor } from "./routes-y";\n')],
    ];
    for (const [what, files] of narrowed) expect(only(files).map((r) => classOfLinked(r)), what).toEqual(["narrowed"]);
  });
});
