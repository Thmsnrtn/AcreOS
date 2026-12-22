/**
 * One rule for "is a Mapbox token configured" (server/utils/mapboxToken.ts).
 *
 * The defect this pins: five server readers each carried their own list of
 * accepted env names, and the lists disagreed. With only MAPBOX_PUBLIC_TOKEN
 * set, the setup wizard said "Mapbox token valid" while reverse geocoding
 * answered 503; with only MAPBOX_TOKEN set, geocoding worked while the launch
 * checklist and the wizard said "not configured".
 *
 * Three layers:
 *   1. the resolver's own semantics;
 *   2. behavioural equivalence: the importable readers give the same verdict
 *      as the resolver for every accepted name set alone, and for none;
 *   3. the population: no server file reads one of the names on its own.
 *      Every server .ts file is scanned (comments stripped). The only files
 *      allowed to NAME a token variable are listed below with an exact count,
 *      so a new read inside an exempt file fails too.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";
import { mapboxToken } from "../../server/utils/mapboxToken";
import { computeIntegrationReadiness } from "../../server/services/integrationReadiness";
import { VENDOR_CHECKS } from "../../server/services/audit/detectors/credentialLivenessDetector";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "../..");
const NAMES = ["VITE_MAPBOX_ACCESS_TOKEN", "VITE_MAPBOX_TOKEN", "MAPBOX_TOKEN", "MAPBOX_PUBLIC_TOKEN"] as const;

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  for (const n of NAMES) delete process.env[n];
});
afterEach(() => {
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
});

describe("the resolver", () => {
  it("accepts exactly the four names, canonical first", () => {
    expect([...mapboxToken.names]).toEqual([...NAMES]);
  });

  it("returns null when none is set, and ignores blank values", () => {
    expect(mapboxToken.resolve({})).toBeNull();
    expect(mapboxToken.resolve({ VITE_MAPBOX_ACCESS_TOKEN: "", MAPBOX_TOKEN: "   " })).toBeNull();
  });

  it("each name alone is enough, and names the variable that supplied it", () => {
    for (const n of NAMES) {
      expect(mapboxToken.resolve({ [n]: "pk.x" })).toEqual({ name: n, value: "pk.x" });
    }
  });

  it("precedence follows the list order", () => {
    expect(mapboxToken.resolve({ MAPBOX_PUBLIC_TOKEN: "d", MAPBOX_TOKEN: "c", VITE_MAPBOX_TOKEN: "b" })?.name).toBe(
      "VITE_MAPBOX_TOKEN",
    );
    expect(mapboxToken.resolve({ MAPBOX_PUBLIC_TOKEN: "d", VITE_MAPBOX_ACCESS_TOKEN: "a" })?.name).toBe(
      "VITE_MAPBOX_ACCESS_TOKEN",
    );
  });

  it("says what the token powers, and that the map needs none", () => {
    expect(mapboxToken.powers).toMatch(/reverse-geocoding/);
    expect(mapboxToken.powers).toMatch(/map itself needs no token/);
  });
});

describe("readers agree with the resolver (behavioural)", () => {
  const liveness = VENDOR_CHECKS.find((c) => c.key === "mapbox");

  it("the liveness probe has a Mapbox check (vacuity)", () => {
    expect(liveness).toBeDefined();
  });

  for (const n of NAMES) {
    it(`${n} alone: integration readiness and the liveness probe both see it`, () => {
      process.env[n] = "pk.test";
      const r = computeIntegrationReadiness().find((x) => x.key === "mapbox")!;
      expect(r.live).toBe(true);
      expect(r.satisfiedBy).toBe(n);
      expect(liveness!.envVar()).toBe(n);
    });
  }

  it("none set: both report it missing, listing every accepted name", () => {
    const r = computeIntegrationReadiness().find((x) => x.key === "mapbox")!;
    expect(r.live).toBe(false);
    expect(r.missingVars).toEqual([...NAMES]);
    expect(liveness!.envVar()).toBeUndefined();
  });

  it("no reader claims the map needs the token", () => {
    const r = computeIntegrationReadiness().find((x) => x.key === "mapbox")!;
    expect(r.whenDark).not.toMatch(/map unavailable/i);
    expect(liveness!.impact).not.toMatch(/map unavailable/i);
  });
});

// ── Population ────────────────────────────────────────────────────────────

function serverFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === "node_modules" || entry === "__tests__") continue;
      serverFiles(p, out);
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(p);
    }
  }
  return out;
}

const NAME_RE = new RegExp(`\\b(${NAMES.join("|")})\\b`, "g");

/**
 * Files allowed to NAME a token variable without reading it through the
 * resolver, with the exact count of mentions (comments stripped).
 */
const EXEMPT: Record<string, { count: number; reason: string }> = {
  "server/utils/mapboxToken.ts": { count: 4, reason: "the resolver itself" },
  "server/middleware/secretsValidation.ts": { count: 1, reason: "registry entry naming the canonical key" },
  "server/services/configManager.ts": { count: 1, reason: "registry entry naming the canonical key" },
  "server/routes-setup.ts": { count: 2, reason: "records the validation result under the canonical key" },
  "server/static.ts": {
    count: 6,
    reason:
      "forwards only the two public VITE_ names into the client runtime config; the server-only names must never reach the browser",
  },
};

/** Readers that must decide through the resolver. */
const ADOPTERS = [
  "server/routes-micro-features.ts",
  "server/services/integrationReadiness.ts",
  "server/services/audit/detectors/credentialLivenessDetector.ts",
  "server/services/propertyVisionReimaging.ts",
  "server/routes-setup.ts",
  "server/routes-founder-intelligence.ts",
  "server/routes-admin.ts",
];

describe("population: every server read goes through the resolver", () => {
  const files = serverFiles(join(ROOT, "server"));
  const mentions = new Map<string, number>();
  for (const f of files) {
    const n = (stripComments(readFileSync(f, "utf8")).match(NAME_RE) ?? []).length;
    if (n > 0) mentions.set(relative(ROOT, f), n);
  }

  it("scanned the whole server tree (floor)", () => {
    expect(files.length).toBeGreaterThan(800);
  });

  it("no file outside the exempt list names a token variable", () => {
    const offenders = [...mentions.keys()].filter((f) => !(f in EXEMPT));
    expect(offenders).toEqual([]);
  });

  for (const [file, { count }] of Object.entries(EXEMPT)) {
    it(`${file} names a token variable exactly ${count} time(s)`, () => {
      expect(mentions.get(file) ?? 0).toBe(count);
    });
  }

  it("server/static.ts forwards only public VITE_ names to the browser, never a server-only one", () => {
    const src = stripComments(readFileSync(join(ROOT, "server/static.ts"), "utf8"));
    const named = new Set(src.match(NAME_RE) ?? []);
    expect(named.size).toBeGreaterThan(0);
    for (const n of named) expect(n.startsWith("VITE_")).toBe(true);
  });

  for (const file of ADOPTERS) {
    it(`${file} decides through mapboxToken.resolve`, () => {
      const src = stripComments(readFileSync(join(ROOT, file), "utf8"));
      expect(src).toMatch(/\bmapboxToken\.resolve\(/);
    });
  }

  it("the launch checklist item reads the resolver, not one env name", () => {
    const src = stripComments(readFileSync(join(ROOT, "server/routes-admin.ts"), "utf8"));
    const at = src.indexOf('key: "mapbox_configured"');
    expect(at).toBeGreaterThan(-1);
    const item = src.slice(at, src.indexOf("}", at));
    expect(item).toMatch(/status:\s*mapboxToken\.resolve\(\)\s*\?/);
    expect(item).toMatch(/description:\s*mapboxToken\.powers/);
    expect(item).not.toMatch(/priority:\s*"(critical|core)"/);
  });

  it("the out-of-process vendor probe script lists the same names, in order", () => {
    const src = stripComments(readFileSync(join(ROOT, "scripts/vendor-health-probe.mjs"), "utf8"));
    const m = src.match(/vendor:\s*"Mapbox[^"]*",\s*env:\s*firstSet\(([^)]*)\)/);
    expect(m).not.toBeNull();
    const listed = [...m![1].matchAll(/"([A-Z_]+)"/g)].map((x) => x[1]);
    expect(listed).toEqual([...NAMES]);
  });
});
