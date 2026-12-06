/**
 * monolithSplitPreservesPopulation.test.ts — a monolith split may MOVE code,
 * never drop it.
 *
 * `server/jobs/runScheduledJobs.ts` and `server/storage.ts` are being carved
 * into modules under server/jobs/ and server/storage/ (the two linecount
 * ratchets in scripts/ratchets/). The defect this repo keeps shipping on such
 * moves is "built but unwired": a job module whose start function nothing
 * calls, a repo method left out of the `Object.assign(DatabaseStorage.prototype,
 * …)` mix-in. Each compiles. Each passes every test that names the moved thing.
 *
 * So the two populations are DERIVED by parse (tests/helpers/monolithPopulation.ts)
 * and compared with the snapshot recorded BEFORE the first move:
 *
 *   - scheduler: every registration reachable from `runScheduledJobs()` —
 *     trackInterval intervals + their locks, scheduleSelfRescheduling
 *     name/interval/initial delay, withJobLock name/TTL, setTimeout delays,
 *     reached function names, and calls out to services. A start function in a
 *     module the scheduler never calls is not reached, so its jobs leave the
 *     population and this goes red.
 *   - storage: every method on the facade (class methods + every mixed-in repo
 *     object's members) and every member declared on IStorage — and the parsed
 *     facade is checked against the REAL runtime prototype, so the parse cannot
 *     drift from what callers actually get.
 *
 * Changing a job, a schedule or a storage method ON PURPOSE is not a move: say
 * so by regenerating the snapshot in the same commit, so the diff shows exactly
 * what changed:
 *   UPDATE_MONOLITH_SNAPSHOT=1 npx vitest run tests/unit/monolithSplitPreservesPopulation.test.ts
 * Never regenerate it to get a pure move green — a move that changes it is not pure.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { schedulerPopulation, storagePopulation } from "../helpers/monolithPopulation";

vi.mock("../../server/db", () => ({ db: {}, withTransaction: async () => undefined, dbReplica: null }));

const SNAPSHOT_PATH = resolve(__dirname, "monolithSplitPopulation.snapshot.json");
const sched = schedulerPopulation();
const store = storagePopulation();

if (process.env.UPDATE_MONOLITH_SNAPSHOT === "1") {
  writeFileSync(
    SNAPSHOT_PATH,
    JSON.stringify({
      scheduler: {
        entrySequence: sched.entrySequence,
        registrations: sched.registrations,
        functions: sched.functions,
        external: sched.external,
      },
      storage: { facade: store.facade, iStorage: store.iStorage, shadowed: store.shadowed },
    }, null, 2) + "\n",
  );
}

const SNAPSHOT = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as {
  scheduler: { entrySequence: string[]; registrations: string[]; functions: string[]; external: string[] };
  storage: { facade: string[]; iStorage: string[]; shadowed: string[] };
};

describe("runScheduledJobs — registration population survives every move", () => {
  it("reads a real population (vacuity floors, measured 2026-12-06: 628 entry calls, 396 records, 354 fns, 218 external)", () => {
    const count = (p: RegExp) => sched.registrations.filter((r) => p.test(r)).length;
    expect(count(/^trackInterval /), "trackInterval extractor matched nothing").toBeGreaterThanOrEqual(90);
    expect(count(/^selfRescheduling /), "scheduleSelfRescheduling extractor matched nothing").toBeGreaterThanOrEqual(40);
    expect(count(/^withJobLock /), "withJobLock extractor matched nothing").toBeGreaterThanOrEqual(150);
    expect(count(/^setTimeout /), "setTimeout extractor matched nothing").toBeGreaterThanOrEqual(20);
    expect(sched.entrySequence.length, "the entry function was not read").toBeGreaterThanOrEqual(500);
    expect(sched.functions.length).toBeGreaterThanOrEqual(300);
    expect(sched.files.length, "the walk stopped following imports").toBeGreaterThanOrEqual(45);
    expect(sched.external.length, "await-import / then-import bindings stopped resolving").toBeGreaterThanOrEqual(180);
  });

  it("no reference the walker could not resolve", () => {
    expect(sched.registrations.filter((r) => r.startsWith("UNRESOLVED"))).toEqual([]);
  });

  it("runScheduledJobs() makes the same calls, in the same ORDER, under the same guards", () => {
    // The sets below are sorted; this one is not. A start call moved behind
    // `if (false)`, reordered or duplicated changes only this.
    expect(sched.entrySequence).toEqual(SNAPSHOT.scheduler.entrySequence);
  });

  it("every registration, with its schedule, is still reached", () => {
    expect(sched.registrations).toEqual(SNAPSHOT.scheduler.registrations);
  });

  it("every job function is still reached from runScheduledJobs()", () => {
    expect(sched.functions).toEqual(SNAPSHOT.scheduler.functions);
  });

  it("every out-of-jobs starter is still called", () => {
    expect(sched.external).toEqual(SNAPSHOT.scheduler.external);
  });
});

describe("storage facade — public surface survives every move", () => {
  it("reads a real population (vacuity floors, measured 2026-12-06: 689 facade, 507 IStorage, 33 mixins before the split)", () => {
    expect(store.facade.length).toBeGreaterThanOrEqual(650);
    expect(store.iStorage.length).toBeGreaterThanOrEqual(480);
    expect(store.mixins.length).toBeGreaterThanOrEqual(33);
    expect([...store.facade, ...store.iStorage].filter((m) => /^UNRE/.test(m))).toEqual([]);
  });

  it("the facade's method set is unchanged", () => {
    expect(store.facade).toEqual(SNAPSHOT.storage.facade);
  });

  it("no facade method is defined twice (a later mixin would silently replace an earlier one)", () => {
    expect(store.shadowed).toEqual(SNAPSHOT.storage.shadowed);
  });

  it("IStorage's declared member set is unchanged", () => {
    expect(store.iStorage).toEqual(SNAPSHOT.storage.iStorage);
  });

  it("every IStorage member is a method the facade actually has", () => {
    const facade = new Set(store.facade);
    expect(store.iStorage.filter((m) => !facade.has(m))).toEqual([]);
  });

  it("the parsed facade IS the runtime prototype (the parse cannot drift from what callers get)", async () => {
    const mod = await import("../../server/storage");
    const proto = Object.getPrototypeOf(mod.storage);
    const runtime = Object.getOwnPropertyNames(proto)
      .filter((k) => k !== "constructor" && typeof proto[k] === "function")
      .sort();
    expect(runtime.length).toBeGreaterThanOrEqual(650);
    expect(runtime).toEqual(store.facade);
  }, 60_000);
});
