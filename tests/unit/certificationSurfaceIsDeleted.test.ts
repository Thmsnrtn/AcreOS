/**
 * DEFECT-0127 — the Academy certification surface is DELETED, not gated.
 *
 * Founder ruling 2026-12-15 (desk relay 7754622081, item 1(b)): "execute the
 * KILL". The deletion ledger lists the Academy/certification residuals as
 * KILL: the module was retired 2026-06-08, and the constitution's
 * adjacency-risk trap says education revenue stays dead. What was left was a
 * stump that a flag kept from being reached.
 *
 * The caller check run before deleting found TWO surfaces on the one service,
 * not one:
 *   - `/api/certification/*` (routes-certification.ts), five routes, mounted
 *     behind `requireLadderFlag("feature_academy")`;
 *   - `/api/realtime/certifications/{stats,check,verify/:code}`, three routes
 *     in routes-realtime.ts that called the same service and were NOT behind
 *     the flag.
 * Neither had a client caller (the Academy page was removed 2026-06-08 and
 * `/academy` redirects to Today). Deleting the service removes both; a flag
 * on one door was never a kill.
 *
 * Out of scope here: the `courses` / `course_modules` / `course_enrollments`
 * tables. They were dropped later by their own founder ruling (2026-12-17,
 * migration 0328); courseTablesAreGone.test.ts pins that.
 *
 * What this pins, so the surface cannot come back by an equivalent route:
 *   1. neither source file exists;
 *   2. no server, client or shared module imports either one, by any relative
 *      spelling (the import specifier is parsed, not a fixed string);
 *   3. no live server source registers a path under `/api/certification` or a
 *      `/certifications/` path, read with comments stripped, so this file's
 *      own record of what was removed cannot satisfy or trip it;
 *   4. the route manifest names neither the file nor the mount.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { ROUTE_MANIFEST } from "../../server/routeManifest";

// Walks every source file under server/, client/src and shared/; its cost
// scales with the repo, so the sweep declares its budget.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const DELETED = ["server/routes-certification.ts", "server/services/certification.ts"];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const SOURCES = ["server", "client/src", "shared"].flatMap((d) => walk(path.join(ROOT, d)));
const PRODUCTION = SOURCES.filter((p) => !/\.test\.tsx?$/.test(p));

/** Every module specifier a file imports, re-exports or dynamically loads. */
function specifiers(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\b(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g)) out.push(m[1]);
  for (const m of src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]);
  for (const m of src.matchAll(/\bimport\s*["']([^"']+)["']/g)) out.push(m[1]);
  return out;
}

/** Resolves a relative specifier to a repo path without its extension. */
function target(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const abs = path.resolve(path.dirname(fromFile), spec);
  return path.relative(ROOT, abs).replace(/\\/g, "/").replace(/\.(ts|tsx|js)$/, "");
}

describe("DEFECT-0127 — the certification surface is deleted", () => {
  it("reads the population it claims to (vacuity floor)", () => {
    expect(PRODUCTION.length).toBeGreaterThan(1500);
    expect(PRODUCTION.some((p) => p.endsWith(path.join("server", "routes-realtime.ts")))).toBe(true);
    expect(PRODUCTION.some((p) => p.endsWith(path.join("server", "routes.ts")))).toBe(true);
  });

  it("neither source file exists", () => {
    for (const f of DELETED) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(false);
  });

  it("no module imports either deleted file, by any relative spelling", () => {
    const gone = new Set(DELETED.map((f) => f.replace(/\.ts$/, "")));
    const importers: string[] = [];
    for (const p of SOURCES) {
      for (const spec of specifiers(stripComments(fs.readFileSync(p, "utf8")))) {
        const t = target(p, spec);
        if (t && (gone.has(t) || gone.has(t.replace(/\/index$/, "")))) {
          importers.push(`${path.relative(ROOT, p)} -> ${spec}`);
        }
      }
    }
    expect(importers).toEqual([]);
  });

  it("no live server source registers a certification path", () => {
    const offenders: string[] = [];
    for (const p of PRODUCTION.filter((f) => f.startsWith(path.join(ROOT, "server")))) {
      const src = stripComments(fs.readFileSync(p, "utf8"));
      if (/["'`]\/api\/certification\b/.test(src) || /["'`]\/certifications\//.test(src)) {
        offenders.push(path.relative(ROOT, p));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the route manifest names neither the file nor the mount", () => {
    expect(ROUTE_MANIFEST.length).toBeGreaterThan(100);
    const hits = ROUTE_MANIFEST.filter(
      (e) => /certification/i.test(e.file) || /^\/api\/certification\b/.test(e.mountPath ?? ""),
    );
    expect(hits).toEqual([]);
  });
});
