/**
 * GET /api/night-cap/snapshot is retired (founder ruling, 2026-12-21).
 *
 * This file used to prove the snapshot invented no monthly expenses (#1582).
 * Its page (/night-cap, /evening-review) was removed earlier, and nothing in
 * the client read the endpoint, so the founder approved deleting it outright.
 * The invariant now is that it stays gone:
 *
 *   1. the route file is not on disk;
 *   2. the route manifest mounts nothing under /api/night-cap;
 *   3. no server source holds a STRING that names night-cap. The walk is a
 *      TypeScript parse of string and template literals, so a comment
 *      recording the retirement is never read as the endpoint;
 *   4. in the REAL route graph (registerRoutes), no GET handler matches the
 *      retired path beyond what matches a path never mounted, while the same
 *      walk does find a live endpoint. A path assembled at run time
 *      ('night' + '-cap', or a sub-router under a computed prefix) defeats
 *      the literal scan but not this. A status code could not do this job:
 *      every /api request is authenticated before routing, so a mounted and
 *      an unmounted path both answer 401 to an anonymous caller.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import express from "express";
import http from "node:http";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { ROUTE_MANIFEST } from "../../server/routeManifest";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const RETIRED = /night[-_]?cap/i;

/** Every string the file holds: plain, no-substitution template, and each template piece. */
function stringLiterals(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      out.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

describe("the night-cap snapshot endpoint is retired", () => {
  it("its route file is not on disk", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "server/routes-night-cap.ts"))).toBe(false);
  });

  it("the route manifest mounts nothing under /api/night-cap", () => {
    expect(ROUTE_MANIFEST.length).toBeGreaterThan(200);
    const hits = ROUTE_MANIFEST.filter((r) => RETIRED.test(r.file) || RETIRED.test(r.mountPath ?? ""));
    expect(hits).toEqual([]);
  });

  it("no server source holds a string naming night-cap", () => {
    const files = listServerSources();
    expect(files.length).toBeGreaterThan(1500);
    const offenders: string[] = [];
    let routesTsStrings: string[] = [];
    for (const f of files) {
      const strings = stringLiterals(parseSource(f, fs.readFileSync(f, "utf8")));
      if (rel(f) === "server/routes.ts") routesTsStrings = strings;
      for (const s of strings) if (RETIRED.test(s)) offenders.push(`${rel(f)}: ${JSON.stringify(s)}`);
    }
    // Vacuity: the walk really read the file where mounts live, strings and all.
    expect(routesTsStrings.length).toBeGreaterThan(500);
    expect(routesTsStrings).toContain("/api/deals/bulk-stage-update");
    expect(offenders).toEqual([]);
  });

  it("no GET handler in the real route graph answers it", async () => {
    // Every /api request is authenticated before routing reaches a handler, so
    // a status code cannot tell a mounted path from an unmounted one (both are
    // 401 to an anonymous caller). Walk the router the server actually builds
    // instead: count the GET route handlers whose path matches, descending into
    // every mounted sub-router with the prefix it consumed.
    const { registerRoutes } = await import("../../server/routes");
    const app = express();
    await registerRoutes(http.createServer(app), app);
    type Layer = {
      match(p: string): boolean;
      path?: string;
      route?: { methods: Record<string, boolean> };
      handle: { stack?: Layer[] };
    };
    const getHandlers = (stack: Layer[], path: string): number => {
      let n = 0;
      for (const layer of stack) {
        if (!layer.match(path)) continue;
        if (layer.route) {
          if (layer.route.methods.get || layer.route.methods._all) n++;
        } else if (Array.isArray(layer.handle?.stack)) {
          const rest = path.slice((layer.path ?? "").length) || "/";
          n += getHandlers(layer.handle.stack, rest.startsWith("/") ? rest : `/${rest}`);
        }
      }
      return n;
    };
    const root = (app as unknown as { router: { stack: Layer[] } }).router.stack;
    // Population floor: the graph really was built and walked.
    expect(root.length).toBeGreaterThan(200);
    const never = getHandlers(root, "/api/zz-never-mounted-route/snapshot");
    // Vacuity: a live GET endpoint must be found by the same walk.
    expect(getHandlers(root, "/api/deals")).toBeGreaterThan(never);
    expect(getHandlers(root, "/api/night-cap/snapshot")).toBe(never);
  }, 180_000);
});
