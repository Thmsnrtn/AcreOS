/**
 * DEFECT-0171 — five unreachable routes over the capped lists are deleted,
 * and stay deleted (founder rulings 7768525063, batch B option (a), and 7731676325).
 *
 * Each read the 5000-row capped property or deal list and computed from it,
 * and none had a client caller:
 *   - GET /api/properties/:id/neighbors could only answer an empty list (it
 *     called a `lookupNearbyParcels` that services/parcel never exported, so
 *     its capped fallback never ran) and its component was mounted nowhere;
 *   - GET /api/parcels/search and GET /api/counties searched and counted the
 *     newest 5000 properties only;
 *   - GET /api/due-diligence (the parent listing) reported itemCount: 0 for
 *     every property, whatever its real items were;
 *   - GET /api/personal-bests picked "the latest closed deal" from the capped
 *     deal list.
 *
 * The property this pins is "no server module registers these paths again",
 * not "this text is gone". So it reads every non-test .ts under server/ with
 * comments stripped, matches the registration call itself, and proves the
 * matcher still reads registrations by finding live neighbours in the same
 * files. A route reinstated with a client caller is a new decision, and this
 * test is the place it has to be made.
 */
import { describe, it, expect, vi } from "vitest";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const SERVER = join(ROOT, "server");

const DELETED = [
  "/api/properties/:id/neighbors",
  "/api/parcels/search",
  "/api/counties",
  "/api/due-diligence",
  "/api/personal-bests",
] as const;

/** Live registrations in the files the deleted routes lived in. */
const LIVE_NEIGHBOURS = [
  "/api/closing-costs/estimate",
  "/api/direct-mail/templates",
  "/api/integrations/google/connect",
] as const;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** `.get("/path"`, `.post('/path'`, `.all(\`/path\``, with any whitespace. */
const registration = (path: string) =>
  new RegExp(`\\.(?:get|post|put|patch|delete|all)\\(\\s*(["'\`])${escape(path)}\\1`);

const SOURCES = walk(SERVER).map((f) => ({
  rel: relative(ROOT, f).split("\\").join("/"),
  src: stripComments(readFileSync(f, "utf8")),
}));

function registeredIn(path: string): string[] {
  const re = registration(path);
  return SOURCES.filter((s) => re.test(s.src)).map((s) => s.rel);
}

describe("DEFECT-0171 — the unreachable capped routes stay deleted", () => {
  it("reads the whole server tree (population floor)", () => {
    expect(SOURCES.length).toBeGreaterThan(1500);
  });

  it.each(LIVE_NEIGHBOURS)("the matcher still finds a live registration: %s", (path) => {
    expect(registeredIn(path).length).toBe(1);
  });

  it.each(DELETED)("%s is registered by no server module", (path) => {
    expect(registeredIn(path)).toEqual([]);
  });

  it("the due-diligence router registers no root GET (it would be the deleted listing)", () => {
    const dd = SOURCES.find((s) => s.rel === "server/routes-due-diligence.ts");
    expect(dd, "routes-due-diligence.ts not read").toBeDefined();
    expect(registration("/").test(dd!.src)).toBe(false);
    // Vacuity: the same matcher does see the router's per-property routes.
    expect(/\.get\(\s*["'`]\/:propertyId[/"'`]/.test(dd!.src)).toBe(true);
  });

  it("the unmounted NeighborOutreach component and the personal-bests service are gone", () => {
    expect(existsSync(join(ROOT, "client/src/components/neighbor-outreach.tsx"))).toBe(false);
    // Its only importer was GET /api/personal-bests (founder ruling 7731676325:
    // "route + any now-dead handler code removed").
    expect(existsSync(join(ROOT, "server/services/personalBests.ts"))).toBe(false);
  });
});
