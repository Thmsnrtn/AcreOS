/**
 * Audit of 7cc7345 — every writer of a deal's status is held to the state
 * machine, and none can move a row out of its tenant.
 *
 *  - `/api/bulk/deals/update` set any string (DEFECT-0254) — now validated;
 *    and "legacy row, allow re-entry" admitted a soft-DELETED deal, so the
 *    bulk endpoint or the agent could close a deleted deal.
 *  - workflow `update_record` passed `config.updates` straight into the row:
 *    any status, and `organizationId` (a WHERE scoped to the OLD org moved
 *    the row into another tenant).
 *  - the undo took any client {id, previousStage}.
 */
import ts from "typescript";
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

// It reads every repository under server/storage.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const S = vi.hoisted(() => ({
  deals: new Map<number, { id: number; organizationId: number; status: string }>(),
  bulkWrites: [] as Array<{ ids: number[]; updates: Record<string, unknown> }>,
  sets: [] as Array<Record<string, unknown>>,
  lead: { id: 3, organizationId: 5, status: "new" } as { id: number; organizationId: number; status: string },
  leadUpdates: [] as Array<Record<string, unknown>>,
  dealUpdates: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getDealsByIds: async (orgId: number, ids: number[]) =>
      ids.map((id) => S.deals.get(id)).filter((d): d is NonNullable<typeof d> => !!d && d.organizationId === orgId),
    bulkUpdateDeals: async (_o: number, ids: number[], updates: Record<string, unknown>) => (S.bulkWrites.push({ ids, updates }), ids.length),
    getDeal: async (orgId: number, id: number) => {
      const d = S.deals.get(id);
      return d && d.organizationId === orgId ? d : undefined;
    },
    getLead: async (orgId: number, id: number) => (S.lead.organizationId === orgId && S.lead.id === id ? S.lead : undefined),
    updateDeal: async (_id: number, u: Record<string, unknown>) => (S.dealUpdates.push(u), {}),
    updateLead: async (_id: number, u: Record<string, unknown>) => (S.leadUpdates.push(u), {}),
    updateProperty: async () => ({}),
  },
  db: {},
}));
vi.mock("../../server/services/dealEvents", () => ({ emitDealStageChanged: vi.fn() }));

beforeEach(() => {
  S.deals = new Map([
    [1, { id: 1, organizationId: 5, status: "closed" }],
    [2, { id: 2, organizationId: 5, status: "deleted" }],
    [3, { id: 3, organizationId: 5, status: "negotiating" }],
  ]);
  S.bulkWrites = [];
  S.sets = [];
  S.leadUpdates = [];
  S.dealUpdates = [];
  S.lead = { id: 3, organizationId: 5, status: "new" };
});

async function bulkApp() {
  const { default: router } = await import("../../server/routes-bulk");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).organization = { id: 5 };
    (req as any).organizationId = 5;
    (req as any).user = { id: "u1" };
    next();
  });
  app.use("/api/bulk", router);
  return app;
}

describe("the state machine has no side door", () => {
  it("a deleted deal cannot change stage", async () => {
    const { validateDealTransition } = await import("@shared/lifecycle/pipeline-status");
    expect(validateDealTransition("deleted", "closed")).toMatch(/deleted deal cannot change stage/);
    expect(validateDealTransition("deleted", "negotiating")).toMatch(/deleted deal cannot change stage/);
    // A genuinely legacy value still re-enters, as documented.
    expect(validateDealTransition("closing", "closed")).toBeNull();
  });

  it("/api/bulk/deals/update refuses an unknown stage, an illegal move, and a deleted deal — and writes nothing", async () => {
    const app = await bulkApp();
    for (const [ids, status] of [[[3], "won"], [[1], "offer_sent"], [[2], "closed"]] as const) {
      const r = await request(app).post("/api/bulk/deals/update").send({ ids, updates: { status } });
      expect(r.status, `${JSON.stringify(ids)} → ${status}`).toBe(400);
    }
    expect(S.bulkWrites).toEqual([]);
  });

  it("/api/bulk/deals/update writes a legal move through the repository", async () => {
    const app = await bulkApp();
    const r = await request(app).post("/api/bulk/deals/update").send({ ids: [3], updates: { status: "offer_sent" } });
    expect(r.status).toBe(200);
    expect(S.bulkWrites).toEqual([{ ids: [3], updates: expect.objectContaining({ status: "offer_sent" }) }]);
  });
});

describe("a workflow update_record holds the state machine", () => {
  const run = async (entityType: "deal" | "lead", entityId: number, updates: Record<string, unknown>) => {
    const { workflowEngine } = await import("../../server/services/workflow-engine");
    const engine = workflowEngine as unknown as {
      executeUpdateRecord: (a: unknown, c: unknown) => Promise<unknown>;
      interpolateTemplate: (v: string) => string;
    };
    return engine.executeUpdateRecord(
      { id: "a1", type: "update_record", config: { entityType, updates } },
      { organizationId: 5, triggerData: { entityType, entityId }, variables: {} },
    );
  };

  it("refuses an illegal or unknown deal stage, and a deleted deal", async () => {
    await expect(run("deal", 1, { status: "offer_sent" })).rejects.toThrow(/update_record refused/);
    await expect(run("deal", 3, { status: "won" })).rejects.toThrow(/not a deal stage/);
    await expect(run("deal", 2, { status: "closed" })).rejects.toThrow(/deleted deal cannot change stage/);
    expect(S.dealUpdates).toEqual([]);
  });

  it("refuses an illegal lead status", async () => {
    await expect(run("lead", 3, { status: "closed" })).rejects.toThrow(/update_record refused/);
    expect(S.leadUpdates).toEqual([]);
  });

  it("refuses a type that differs from the trigger's entity (audit of 9ed61f4)", async () => {
    const { workflowEngine } = await import("../../server/services/workflow-engine");
    const engine = workflowEngine as unknown as { executeUpdateRecord: (a: unknown, c: unknown) => Promise<unknown> };
    await expect(
      engine.executeUpdateRecord(
        { id: "a1", type: "update_record", config: { entityType: "deal", updates: { status: "offer_sent" } } },
        { organizationId: 5, triggerData: { entityType: "lead", entityId: 3 }, variables: {} },
      ),
    ).rejects.toThrow(/triggered by a lead/);
    expect(S.dealUpdates).toEqual([]);
  });

  it("applies a legal move", async () => {
    await run("deal", 3, { status: "offer_sent" });
    expect(S.dealUpdates).toEqual([{ status: "offer_sent" }]);
  });
});

describe("no update moves a row out of its tenant", () => {
  it("assertWritablePatch returns the patch without identity, tenancy or audit columns", async () => {
    const { assertWritablePatch } = await import("../../server/utils/patch");
    expect(
      assertWritablePatch({ organizationId: 99, organization_id: 99, id: 7, createdAt: new Date(), createdBy: "x", status: "closed" }, "t"),
    ).toEqual({ status: "closed" });
    // A patch that was ONLY a tenant move is empty, and refused.
    expect(() => assertWritablePatch({ organizationId: 99 }, "t")).toThrow(/empty patch/);
  });

  /**
   * The population: every `.set(…)` in every repository under server/storage
   * (audit of 9ed61f4: the first version read three repos, and tasks and
   * due diligence carried the same shape a request body reached). A caller's
   * patch may reach the row only through omitProtectedFields — directly, or
   * via assertWritablePatch, which applies it. A spread of anything else, or a
   * bare method parameter passed to `.set`, is the thing that fails.
   *
   * DEFECT-0276 (3): a patch COPIED to a local first (`const data = { ...updates }`,
   * `const data = updates`, `const { id, ...rest } = updates`, Object.assign)
   * carries the caller's keys exactly as the parameter does, so the copy is
   * tainted too, transitively. Only a right-hand side that goes through
   * omitProtectedFields / assertWritablePatch is clean.
   */
  type SetScan = { sets: number; copies: number; methods: number; offenders: string[] };
  // A PARSE, not a scan (the fourth law): `'('` inside a SQL template, a regex
  // holding a bracket, or a nested template cannot move a unit boundary.
  const SAFE_CALLS = new Set(["omitProtectedFields", "assertWritablePatch"]);
  const unwrap = (e: ts.Expression): ts.Expression => {
    while (
      ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) ||
      ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)
    ) e = e.expression;
    return e;
  };
  const isSafeCall = (n: ts.Node) =>
    ts.isCallExpression(n) && ts.isIdentifier(n.expression) && SAFE_CALLS.has(n.expression.text);
  // Does this expression carry a tainted name's keys? A bare tainted name, a
  // spread of one anywhere inside an object literal, or an Object.assign of one
  // — never through omitProtectedFields / assertWritablePatch.
  const carries = (expr: ts.Expression, taint: Set<string>): boolean => {
    const e = unwrap(expr);
    if (ts.isIdentifier(e)) return taint.has(e.text);
    let hit = false;
    const visit = (n: ts.Node) => {
      if (hit || isSafeCall(n)) return;
      if ((ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) && ts.isIdentifier(unwrap(n.expression)) &&
        taint.has((unwrap(n.expression) as ts.Identifier).text)) { hit = true; return; }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "Object" &&
        n.expression.name.text === "assign" &&
        n.arguments.some((x) => ts.isIdentifier(unwrap(x)) && taint.has((unwrap(x) as ts.Identifier).text))) { hit = true; return; }
      ts.forEachChild(n, visit);
    };
    if (ts.isObjectLiteralExpression(e) || ts.isCallExpression(e) || ts.isConditionalExpression(e)) visit(e);
    return hit;
  };
  const scanRepository = (file: string, src: string, scan: SetScan) => {
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const repoMethodParams = (n: ts.Node): Set<string> | null => {
      if (!(ts.isMethodDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isFunctionDeclaration(n))) return null;
      const [first, ...rest] = n.parameters;
      if (!first || !ts.isIdentifier(first.name) || first.name.text !== "this") return null;
      if (!first.type || first.type.getText(sf) !== "DatabaseStorage") return null;
      return new Set(rest.flatMap((p) => (ts.isIdentifier(p.name) ? [p.name.text] : [])));
    };
    const walk = (node: ts.Node, taint: Set<string>) => {
      const params = repoMethodParams(node);
      if (params) {
        scan.methods++;
        // Grow the taint to a fixed point over the method's declarations and
        // assignments, then judge every .set in it.
        const t = new Set(params);
        const sources: Array<{ names: string[]; init: ts.Expression }> = [];
        const collect = (n: ts.Node) => {
          if (ts.isVariableDeclaration(n) && n.initializer) {
            const names = ts.isIdentifier(n.name)
              ? [n.name.text]
              : ts.isObjectBindingPattern(n.name)
                ? n.name.elements.filter((el) => el.dotDotDotToken && ts.isIdentifier(el.name)).map((el) => (el.name as ts.Identifier).text)
                : [];
            sources.push({ names, init: n.initializer });
          } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
            sources.push({ names: [n.left.text], init: n.right });
          }
          ts.forEachChild(n, collect);
        };
        ts.forEachChild(node, collect);
        for (let grew = true; grew; ) {
          grew = false;
          for (const src of sources) {
            if (!carries(src.init, t)) continue;
            for (const name of src.names) if (!t.has(name)) { t.add(name); scan.copies++; grew = true; }
          }
        }
        ts.forEachChild(node, (c) => walk(c, t));
        return;
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "set" && node.arguments.length === 1) {
        scan.sets++;
        if (carries(node.arguments[0], taint)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          scan.offenders.push(`${file}:${line + 1}: .set(${node.arguments[0].getText(sf).replace(/\s+/g, " ").slice(0, 60)})`);
        }
      }
      ts.forEachChild(node, (c) => walk(c, taint));
    };
    walk(sf, new Set());
  };
  const scanOne = (src: string): SetScan => {
    const scan: SetScan = { sets: 0, copies: 0, methods: 0, offenders: [] };
    scanRepository("fixture.ts", src, scan);
    return scan;
  };

  it("the scanner follows a caller's patch through a local copy (canaries, DEFECT-0276 (3))", () => {
    const method = (body: string) =>
      `export const repo = {\n  async updateThing(this: DatabaseStorage, id: number, updates: Partial<X>) {\n${body}\n  },\n};`;
    const red = {
      spreadParam: `await db.update(t).set({ ...updates, updatedAt: new Date() });`,
      bareParam: `await db.update(t).set(updates);`,
      spreadCopy: `const data: any = { ...updates };\n if (data.x) data.y = 1;\n await db.update(t).set(data);`,
      aliasCopy: `const data = updates;\n await db.update(t).set({ ...data, updatedAt: new Date() });`,
      restCopy: `const { id: _ignored, ...rest } = updates;\n await db.update(t).set(rest);`,
      assignCopy: `const data = Object.assign({}, updates);\n await db.update(t).set(data);`,
      chainedCopy: `const a = { ...updates };\n const b = { ...a, touched: true };\n await db.update(t).set(b);`,
      reassigned: `let data: any = {};\n data = { ...updates };\n await db.update(t).set(data);`,
      // A cast or parentheses around the spread: invisible to the earlier text
      // scan, whose `...\\s*(\\w+)` cannot cross a `(` (found 2026-12-14).
      castSpread: `await db.update(t).set({ ...(updates as any), updatedAt: new Date() });`,
      // String and regex contents cannot move a boundary (leadRepo's `'('`).
      bracketInLiteral: `const q = sql\`REPLACE(\${x}, '(', '')\`;\n const data = { ...updates };\n await db.update(t).set(data);`,
    };
    const green = {
      wrappedCopy: `const data = { ...updates };\n await db.update(t).set(assertWritablePatch(data, "t"));`,
      wrappedInline: `await db.update(t).set(assertWritablePatch({ ...updates, updatedAt: new Date() }, "t"));`,
      omittedCopy: `const data = omitProtectedFields(updates);\n await db.update(t).set(data);`,
      omittedSpread: `const data = { ...omitProtectedFields(updates), updatedAt: new Date() };\n await db.update(t).set(data);`,
      serverOnly: `const data = { status: "closed", updatedAt: new Date() };\n await db.update(t).set(data);`,
    };
    for (const [name, body] of Object.entries(red)) {
      const scan = scanOne(method(body));
      expect(scan.sets, name).toBe(1);
      expect(scan.offenders.length, `${name} must be caught`).toBe(1);
    }
    for (const [name, body] of Object.entries(green)) {
      const scan = scanOne(method(body));
      expect(scan.sets, name).toBe(1);
      expect(scan.offenders, `${name} is clean`).toEqual([]);
    }
  });

  it("every repository write passes a caller's patch through omitProtectedFields", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { resolve, join } = await import("node:path");
    const { stripComments } = await import("../helpers/stripComments");
    const dir = resolve(__dirname, "../../server/storage");
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !/\.test\./.test(f));
    expect(files.length).toBeGreaterThan(30); // vacuity: the repositories are here
    const scan: SetScan = { sets: 0, copies: 0, methods: 0, offenders: [] };
    let declared = 0;
    for (const f of files) {
      const src = stripComments(readFileSync(join(dir, f), "utf8"));
      declared += (src.match(/\bthis:\s*DatabaseStorage\b/g) ?? []).length;
      scanRepository(f, src, scan);
    }
    // Every repository method the source declares is a unit the parse read
    // (measured 667 = 667 on 2026-12-14). A method shape the parse stops
    // recognising shows up here as a shortfall, not as a clean method.
    expect(scan.methods).toBe(declared);
    expect(declared).toBeGreaterThan(600);
    // One-argument .set calls (measured 144 on 2026-12-14; the earlier text
    // scan counted 146 including Map.set pairs).
    expect(scan.sets).toBeGreaterThanOrEqual(140);
    // Local copies the taint reached (measured 7 on 2026-12-14: the
    // due-diligence and skip-trace update patches among them). A parse that
    // stops following declarations reads as zero copies, not as clean code.
    expect(scan.copies).toBeGreaterThanOrEqual(5);
    expect(scan.offenders, scan.offenders.join("\n")).toEqual([]);
  });
});

describe("the undo restores only what a recorded bulk move changed", () => {
  it("checks the server's own bulk_stage_update record and the deal's current stage", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync(resolve(__dirname, "../../server/routes.ts"), "utf8"));
    const start = src.indexOf('"/api/deals/bulk-stage-undo"');
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf("app.", start + 40));
    expect(body).toMatch(/getAuditLogs\(org\.id,\s*\{[^}]*action:\s*"bulk_stage_update"/);
    expect(body).toMatch(/move\.newStage !== deal\.status/);
    const guard = body.indexOf("move.newStage !== deal.status");
    expect(body.indexOf("storage.updateDeal(", guard)).toBeGreaterThan(guard);
  });
});
