/**
 * DEFECT-0202 — a GLOBAL parcel snapshot (organization_id NULL) is a copy every
 * org reads, so writing one IS redistribution. Each writer of such a row must
 * refuse a source whose licence does not allow it.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * `sharedSnapshotSources()` treated `county_gis` as one shareable licence. It
 * is a source FAMILY: every county publishes under its own terms, and each
 * `county_gis_endpoints` row records whether a human reviewed them
 * (`redistributable`, default `review-required`; the schema calls an
 * un-reviewed county live-passthrough only). So an un-reviewed county's
 * answer was cached for every org. Separately, the Regrid ETL and the
 * loveland (= Regrid) import wrote global rows with Regrid's licence at "no":
 * the reader hid them, the writer still stored them.
 *
 * ── WHAT THIS PINS ──────────────────────────────────────────────────────────
 *  1. One posture rule (`postureAllowsRedistribution`), adopted by every place
 *     that decided it inline.
 *  2. One shareability decision for a lookup result
 *     (`lookupResultMayBeShared`): a county result is shared only when it
 *     carries its endpoint's reviewed posture.
 *  3. The Regrid ETL pulls nothing and writes nothing while the licence says
 *     no — and starts again when it says yes, so the gate is not "always off".
 *  4. THE POPULATION: every writer of a parcel_snapshots row in server/ and
 *     scripts/ is listed with the refusal it relies on. A new writer is a
 *     failure here until someone states its licence rule.
 *
 * The county lookup itself (APN and statewide-point paths) is driven in
 * parcelLayering.test.ts and statewideLookupClearance.test.ts; the loveland
 * import is run as a process in lovelandImportRefuses.realdb.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/data-cache/observation-log", () => ({
  recordProviderParcelFacts: vi.fn(async () => undefined),
  coerceSaleDate: () => null,
}));

import {
  DATA_LICENSE_REGISTER,
  mayCacheAndRedistribute,
  postureAllowsRedistribution,
} from "../../server/services/providers/data-licenses";
import { lookupResultMayBeShared } from "../../server/storage/gisRepo";
import { regridEtlHandler } from "../../server/services/etlHandlers";
import { recordProviderParcelFacts } from "../../server/services/data-cache/observation-log";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

const regridPosture = DATA_LICENSE_REGISTER["Regrid"].redistributable;
afterEach(() => {
  DATA_LICENSE_REGISTER["Regrid"].redistributable = regridPosture;
});

describe("1. one posture rule", () => {
  it.each([
    ["yes", true],
    ["attribution", true],
    ["no", false],
    ["review-required", false],
    ["", false],
    ["YES", false],
    [null, false],
    [undefined, false],
  ] as const)("%s → %s", (posture, expected) => {
    expect(postureAllowsRedistribution(posture)).toBe(expected);
  });

  it("the register's own check delegates to it", () => {
    expect(DATA_LICENSE_REGISTER["Regrid"].redistributable).toBe("no");
    expect(mayCacheAndRedistribute("Regrid")).toBe(false);
    DATA_LICENSE_REGISTER["Regrid"].redistributable = "attribution";
    expect(mayCacheAndRedistribute("Regrid")).toBe(true);
  });

  // Every place that decided "yes or attribution" inline now asks the one rule.
  // A re-inlined copy (any spelling of the two literals compared to a posture)
  // is the drift this catches.
  // `x === "yes" || x === "attribution"` in either order, or an includes() over the pair.
  const INLINE_POSTURE =
    /===\s*["']yes["']\s*\|\|[^;\n]{0,80}===\s*["']attribution["']|===\s*["']attribution["']\s*\|\|[^;\n]{0,80}===\s*["']yes["']|\[\s*["']yes["']\s*,\s*["']attribution["']\s*\]/;

  it("the drift pattern matches the shapes it was written for", () => {
    expect(INLINE_POSTURE.test(`const a = ep.redistributable === "yes" || ep.redistributable === "attribution";`)).toBe(true);
    expect(INLINE_POSTURE.test(`p === 'attribution' || p === 'yes'`)).toBe(true);
    expect(INLINE_POSTURE.test(`["yes", "attribution"].includes(p)`)).toBe(true);
    expect(INLINE_POSTURE.test(`record.friction === "attribution" || /credit/.test(n)`)).toBe(false);
  });

  it("no server file re-implements it inline", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) {
          const code = stripComments(fs.readFileSync(p, "utf8"));
          if (INLINE_POSTURE.test(code) && path.relative(ROOT, p) !== "server/services/providers/data-licenses.ts") {
            offenders.push(path.relative(ROOT, p));
          }
        }
      }
    };
    walk(path.join(ROOT, "server"));
    expect(offenders).toEqual([]);
  });
});

describe("2. a lookup result is shared only under its own licence", () => {
  it("while Regrid is not redistributable, no Regrid or RapidAPI row is shared", () => {
    expect(lookupResultMayBeShared("regrid", undefined)).toBe(false);
    expect(lookupResultMayBeShared("rapidapi", undefined)).toBe(false);
  });

  it.each([
    ["county_gis", true, true],
    ["county_gis", false, false],
    ["county_gis", undefined, false],
    ["regrid", true, false],
    ["rapidapi", true, false],
    ["owned", true, false],
    ["cache", true, false],
    ["unknown", true, false],
  ] as const)("%s with countyRedistributable=%s → %s", (source, flag, expected) => {
    expect(lookupResultMayBeShared(source, flag)).toBe(expected);
  });

  it("the county flag does not widen a licensed source either way", () => {
    DATA_LICENSE_REGISTER["Regrid"].redistributable = "yes";
    expect(lookupResultMayBeShared("regrid", undefined)).toBe(true);
    expect(lookupResultMayBeShared("regrid", false)).toBe(true);
  });
});

describe("3. the Regrid ETL refuses while the licence says no", () => {
  const record = {
    externalId: "rg-0202",
    updatedAt: "2026-12-12T00:00:00Z",
    payload: { externalId: "rg-0202", apn: "1-2-3", state: "TX", county: "Travis", owner: "X" },
  };

  /** A tx that records whether anything touched it. */
  const watchedTx = () => {
    const touched: string[] = [];
    const tx = new Proxy({}, {
      get(_t, prop) {
        touched.push(String(prop));
        throw new Error("TX_REACHED");
      },
    });
    return { tx: tx as never, touched };
  };

  it("fetch() makes no request and yields nothing", async () => {
    const fetchPage = vi.fn(async () => ({ records: [], nextCursor: null }));
    const prev = { ...regridEtlHandler._runtime };
    regridEtlHandler._runtime.fetchPage = fetchPage;
    regridEtlHandler._runtime.getApiKey = () => "a-key";
    try {
      const out: unknown[] = [];
      for await (const r of regridEtlHandler.fetch({ since: null } as never)) out.push(r);
      expect(out).toEqual([]);
      expect(fetchPage).not.toHaveBeenCalled();
    } finally {
      Object.assign(regridEtlHandler._runtime, prev);
    }
  });

  it("upsert() (the dead-letter replay path) throws before touching the database or the fact log", async () => {
    const { tx, touched } = watchedTx();
    await expect(regridEtlHandler.upsert(record as never, tx)).rejects.toThrow(/licence/i);
    expect(touched).toEqual([]);
    expect(recordProviderParcelFacts).not.toHaveBeenCalled();
  });

  it("…and both run again once the licence allows it (the gate is a gate, not 'off')", async () => {
    DATA_LICENSE_REGISTER["Regrid"].redistributable = "attribution";
    const fetchPage = vi.fn(async () => ({ records: [], nextCursor: null }));
    const prev = { ...regridEtlHandler._runtime };
    regridEtlHandler._runtime.fetchPage = fetchPage;
    regridEtlHandler._runtime.getApiKey = () => "a-key";
    try {
      for await (const _ of regridEtlHandler.fetch({ since: null } as never)) void _;
      expect(fetchPage).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(regridEtlHandler._runtime, prev);
    }
    const { tx, touched } = watchedTx();
    await expect(regridEtlHandler.upsert(record as never, tx)).rejects.toThrow("TX_REACHED");
    expect(touched.length).toBeGreaterThan(0);
  });
});

/**
 * 4. Every writer of a parcel_snapshots row, and the refusal it relies on.
 * `guard` must appear in the file's code (comments stripped). A writer with no
 * entry fails; an entry whose writer is gone fails.
 */
const WRITERS: Record<string, { why: string; guard: RegExp }> = {
  "server/storage/gisRepo.ts": {
    why: "the canonical cache writer; its callers are pinned below, each behind lookupResultMayBeShared",
    guard: /async upsertParcelSnapshot\(/,
  },
  "server/services/etlHandlers.ts": {
    why: "the Regrid ETL: fetch and upsert refuse unless a Regrid row may be shared (the cache writer's own rule)",
    guard: /lookupResultMayBeShared\("regrid", undefined\)[\s\S]*if \(!regridRowsMayBeShared\(\)\)[\s\S]*if \(!regridRowsMayBeShared\(\)\)/,
  },
  "scripts/import-loveland-export.ts": {
    why: "the loveland (= Regrid) export import: refuses unless the Regrid licence allows a shared copy, and never overwrites a kept owned_pipeline parcel",
    guard: /if \(!mayCacheAndRedistribute\(LOVELAND_LICENCE_SOURCE\)\)[\s\S]*ne\(parcelSnapshots\.source, "owned_pipeline"\)[\s\S]*db\.insert\(parcelSnapshots\)/,
  },
  "server/services/landData/ownedParcelStore.ts": {
    why: "kept owned_pipeline parcels: written only by the callers pinned below, each of which stores a reviewed source",
    guard: /export async function saveOwnedParcels\(/,
  },
};

/** Who may call the two shared writer functions. */
const CALLERS: Record<string, { callers: string[]; guard: Record<string, RegExp> }> = {
  "upsertParcelSnapshot(": {
    callers: ["server/services/parcel.ts"],
    guard: { "server/services/parcel.ts": /const shareable = lookupResultMayBeShared\(snapshotSource, result\.countyRedistributable\);[\s\S]*if \(!shareable\) return;[\s\S]*storage\.upsertParcelSnapshot\(/ },
  },
  "saveOwnedParcels(": {
    callers: ["server/services/landData/countyPipeline.ts", "scripts/land-data/build-tn-showcase.ts"],
    guard: {
      // decideCountyProcessing refuses unless the endpoint row AND every licence it cites allow storing.
      "server/services/landData/countyPipeline.ts": /const rowAllows = postureAllowsRedistribution\(ep\.redistributable\);[\s\S]*if \(blocked \|\| !rowAllows \|\| licences\.some\(\(l\) => !mayCacheAndRedistribute\(l\)\)\)/,
      // Stores only the Comptroller download, whose register entry is checked below.
      "scripts/land-data/build-tn-showcase.ts": /sourceName: TN_COMPTROLLER_DOWNLOAD\.licenseSource/,
    },
  },
};

/**
 * The table's names in one file: `parcelSnapshots`, any `parcelSnapshots as X`
 * alias it imports, and namespace access (`schema.parcelSnapshots`). A census
 * keyed on the bare identifier read an aliased writer as clean.
 */
function tableNames(code: string): string[] {
  const names = new Set(["parcelSnapshots"]);
  for (const m of code.matchAll(/\bparcelSnapshots\s+as\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  return [...names];
}

function writesParcelSnapshots(code: string): boolean {
  if (/\binsert\s+into\s+"?parcel_snapshots"?/i.test(code)) return true;
  if (/\bupdate\s+"?parcel_snapshots"?\s+set\b/i.test(code)) return true;
  // Compare the call's argument as a TOKEN — no pattern is built from a name,
  // so nothing in a name needs escaping.
  const names = new Set(tableNames(code));
  for (const m of code.matchAll(/\.(?:insert|update)\(\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\)/g)) {
    const arg = m[1];
    const last = arg.includes(".") ? arg.slice(arg.lastIndexOf(".") + 1) : arg;
    if (names.has(arg) || names.has(last)) return true;
  }
  return false;
}

describe("the writer detector reads every spelling of a write", () => {
  it.each([
    ["db.insert(parcelSnapshots).values(v)", true],
    ["await tx.update( parcelSnapshots ).set(v)", true],
    ["import { parcelSnapshots as ps } from '@shared/schema'; db.insert(ps).values(v)", true],
    ["db.insert(schema.parcelSnapshots).values(v)", true],
    ["await db.execute(sql`INSERT INTO parcel_snapshots (apn) VALUES (1)`)", true],
    ["await db.execute(sql`update parcel_snapshots set owner = null`)", true],
    ["db.select().from(parcelSnapshots)", false],
    ["db.insert(parcelSnapshotsArchive).values(v)", false],
  ] as const)("%s → %s", (code, expected) => {
    expect(writesParcelSnapshots(code)).toBe(expected);
  });
});

function codeFiles(): Array<{ rel: string; code: string }> {
  const out: Array<{ rel: string; code: string }> = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mts|mjs|js)$/.test(e.name)) {
        out.push({ rel: path.relative(ROOT, p), code: stripComments(fs.readFileSync(p, "utf8")) });
      }
    }
  };
  walk(path.join(ROOT, "server"));
  walk(path.join(ROOT, "scripts"));
  return out;
}

describe("4. every parcel_snapshots writer is listed with its refusal", () => {
  const files = codeFiles();

  it("the walk read the population (floor)", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files.some((f) => f.rel === "scripts/import-loveland-export.ts")).toBe(true);
  });

  it("the writers found are exactly the listed writers", () => {
    const found = files.filter((f) => writesParcelSnapshots(f.code)).map((f) => f.rel).sort();
    expect(found).toEqual(Object.keys(WRITERS).sort());
  });

  it.each(Object.entries(WRITERS))("%s carries its refusal", (rel, w) => {
    const file = files.find((f) => f.rel === rel);
    expect(file, rel).toBeDefined();
    expect(file!.code, `${rel}: ${w.why}`).toMatch(w.guard);
  });

  it.each(Object.entries(CALLERS))("the callers of %s are exactly the listed ones, each behind its refusal", (call, c) => {
    const found = files
      .filter((f) => f.code.includes(call))
      .filter((f) => !Object.keys(WRITERS).includes(f.rel) && f.rel !== "server/storage.ts")
      .map((f) => f.rel)
      .sort();
    expect(found).toEqual([...c.callers].sort());
    for (const rel of c.callers) {
      expect(files.find((f) => f.rel === rel)!.code, rel).toMatch(c.guard[rel]);
    }
  });

  it("the TN Comptroller download the showcase stores is reviewed as storable", () => {
    expect(mayCacheAndRedistribute("TN Comptroller parcel download")).toBe(true);
  });
});
