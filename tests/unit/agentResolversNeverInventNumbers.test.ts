/**
 * An agent-data resolver never turns a measurement it did not take into a
 * number.
 *
 * Each resolver in server/services/agentDataResolvers.ts runs its queries
 * under `Promise.allSettled` and then picks a value per field. The old shape
 * was `x.status === "fulfilled" ? Number(...) : 0`, so a query that could
 * not run reported ZERO: no critical alerts, no failed jobs, no churn risk,
 * no paying orgs. Rates did the same over an empty denominator: a day with no
 * job runs read "100% success", a week with no resolved tickets divided by a
 * fabricated `|| 1`, and zero paying orgs read "0.00% churn". Shield returned
 * "Compliance monitoring active. No regulatory changes detected" with a fresh
 * audit timestamp, though nothing was monitored at all. Every one of those
 * reaches an agent prompt, the morning briefing or the proactive engine as
 * fact.
 *
 * This gate is behavioural. It runs EVERY resolver (the population is parsed
 * from the registry assignments, with a floor) in two worlds:
 *
 *   UNREADABLE: every query rejects. Nothing was measured, so no field may
 *     be a number, a numeric string or a list. Null says "not measured".
 *   EMPTY: every query succeeds with no rows. Counts of zero are real, but
 *     a rate over a zero denominator is undefined, so every rate-shaped
 *     field (derived from the output keys, with a floor) must be null.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../helpers/stripComments";

type Mode = "unreadable" | "empty";
const world: { mode: Mode } = { mode: "unreadable" };

function chain(): any {
  return new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") {
        const p = world.mode === "unreadable" ? Promise.reject(new Error("db unreadable (test)")) : Promise.resolve([]);
        return p.then.bind(p);
      }
      return () => chain();
    },
    apply() {
      return chain();
    },
  });
}

vi.mock("../../server/db", () => ({
  db: new Proxy({}, { get: () => () => chain() }),
}));
vi.mock("../../server/services/finance/runwayModel", () => ({
  liveMrrDetail: () =>
    world.mode === "unreadable"
      ? Promise.reject(new Error("mrr unreadable (test)"))
      : Promise.resolve({ cents: 0, payingOrgs: 0 }),
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

const RESOLVER_FILE = join(__dirname, "../../server/services/agentDataResolvers.ts");
const CODENAMES = [
  ...stripComments(readFileSync(RESOLVER_FILE, "utf8")).matchAll(/^resolvers\.(\w+)\s*=/gm),
].map((m) => m[1]);
const RESOLVER_FLOOR = 10;

let resolveAgentData: (c: string) => Promise<Record<string, any>>;
beforeAll(async () => {
  ({ resolveAgentData } = await import("../../server/services/agentDataResolvers"));
});

async function runAll(mode: Mode) {
  world.mode = mode;
  const out: Record<string, Record<string, any>> = {};
  for (const c of CODENAMES) out[c] = await resolveAgentData(c);
  return out;
}

function invented(v: unknown): boolean {
  if (typeof v === "number") return true;
  if (typeof v === "string" && /^-?\d+(\.\d+)?%?$/.test(v.trim())) return true;
  if (Array.isArray(v)) return true;
  return false;
}

const RATE_KEY = /(Rate|Rate\d+d|PerOrg\w*|GrowthWoW)$/;
const RATE_FLOOR = 7;

describe("agent-data resolvers: the population", () => {
  it(`is parsed from the registry and holds at least ${RESOLVER_FLOOR} resolvers`, () => {
    expect(CODENAMES.length).toBeGreaterThanOrEqual(RESOLVER_FLOOR);
    expect(new Set(CODENAMES).size).toBe(CODENAMES.length);
  });
});

describe("UNREADABLE world: no query can run", () => {
  it("every resolver still answers with fields (not an accessor-level error)", async () => {
    const all = await runAll("unreadable");
    for (const c of CODENAMES) {
      const keys = Object.keys(all[c]).filter((k) => k !== "resolverError");
      expect(keys.length, `${c} returned no fields`).toBeGreaterThan(0);
    }
  });

  it("no resolver reports a number, numeric string or list it did not measure", async () => {
    const all = await runAll("unreadable");
    const offenders: string[] = [];
    for (const c of CODENAMES) {
      for (const [k, v] of Object.entries(all[c])) {
        if (invented(v)) offenders.push(`${c}.${k} = ${JSON.stringify(v)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("EMPTY world: every query succeeds with no rows", () => {
  it(`every rate over a zero denominator is null (population derived, floor ${RATE_FLOOR})`, async () => {
    const all = await runAll("empty");
    const rates: string[] = [];
    const offenders: string[] = [];
    for (const c of CODENAMES) {
      for (const [k, v] of Object.entries(all[c])) {
        if (!RATE_KEY.test(k)) continue;
        rates.push(`${c}.${k}`);
        if (v !== null) offenders.push(`${c}.${k} = ${JSON.stringify(v)}`);
      }
    }
    expect(rates.length, `rate fields found: ${rates.join(", ")}`).toBeGreaterThanOrEqual(RATE_FLOOR);
    expect(offenders).toEqual([]);
  });

  it("a denominator is never invented: resolved-ticket totals are the real count", async () => {
    const all = await runAll("empty");
    expect(all.sophie_csm.totalResolved7d).toBe(0);
  });
});

describe("shield_legal claims no monitoring it does not do", () => {
  it("reports compliance as not monitored, with no audit timestamp, in either world", async () => {
    for (const mode of ["unreadable", "empty"] as const) {
      const all = await runAll(mode);
      const s = all.shield_legal;
      expect(s.complianceStatus).not.toBe("active");
      expect(s.lastAuditCheck ?? null).toBeNull();
      expect(String(s.note ?? "")).not.toMatch(/no regulatory changes detected/i);
    }
  });
});
