/**
 * Healed-chunk trip discrimination (desk diagnosis 2026-12-18): /today's
 * error-boundary spike pages kept firing on chunk-load failures the
 * self-heal had already cured, because the trip was recorded before the
 * heal decided and its outcome was unobservable — a healed chunk failure
 * and a genuine render failure produced byte-identical ledger rows.
 *
 * The remedy, pinned here:
 *   1. ChunkFailureHeal.handleFailure's outcome callback resolves
 *      "healed" (inside fire(), before reload()) when the reload engages,
 *      and "unhealed" on schedule-refusal or fire-time suppression.
 *   2. The boundary defers a chunk failure's ledger POST until the outcome
 *      resolves and sends healOutcome; genuine errors post immediately
 *      with no marker. The route merges healOutcome into clientMeta.
 *   3. detectAndPageOnSpike excludes healOutcome="healed" rows from its
 *      page count — and ONLY there: getRecentTripCounts (ledger views +
 *      daily pulse) still counts every row.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChunkFailureHeal,
  type ChunkFailureHealDeps,
  type ChunkHealOutcome,
} from "../../client/src/lib/chunkReload";
import { stripComments } from "../helpers/stripComments";

const CHUNK_MSG = "TypeError: Importing a module script failed.";
const DEFER_MS = 5_000;

// ── heal harness (same injected clock/timers as the navigation-guard suite)
interface Harness {
  heal: ChunkFailureHeal;
  advance: (ms: number) => void;
  events: string[];
  setHref: (href: string) => void;
  setLastReloadAt: (t: number) => void;
}

function makeHarness(): Harness {
  let now = 1_000_000;
  let href = "https://acreos.example/today";
  let lastReloadAt = 0;
  const events: string[] = [];
  let nextId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const deps: ChunkFailureHealDeps = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fireAt: now + ms, fn });
      return id;
    },
    clearTimeout: (h) => {
      timers.delete(h as number);
    },
    reload: () => {
      events.push("reload");
    },
    getLastReloadAt: () => lastReloadAt,
    setLastReloadAt: (t) => {
      lastReloadAt = t;
    },
    getHref: () => href,
  };
  return {
    heal: new ChunkFailureHeal(deps),
    advance: (ms) => {
      const until = now + ms;
      for (;;) {
        let dueId: number | undefined;
        let dueAt = Infinity;
        for (const [id, t] of timers) {
          if (t.fireAt <= until && t.fireAt < dueAt) {
            dueAt = t.fireAt;
            dueId = id;
          }
        }
        if (dueId === undefined) break;
        const t = timers.get(dueId)!;
        timers.delete(dueId);
        now = t.fireAt;
        t.fn();
      }
      now = until;
    },
    events,
    setHref: (h) => {
      href = h;
    },
    setLastReloadAt: (t) => {
      lastReloadAt = t;
    },
  };
}

const record =
  (events: string[]) =>
  (outcome: ChunkHealOutcome): void => {
    events.push(`outcome:${outcome}`);
  };

describe("heal outcome callback", () => {
  it("(1) a recognized chunk failure whose heal engages resolves 'healed' — before the reload fires", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG, record(h.events));
    expect(h.events).toEqual([]);
    h.advance(DEFER_MS);
    expect(h.events).toEqual(["outcome:healed", "reload"]);
  });

  it("(3) a recognized chunk failure suppressed at fire time (cooldown / reload-loop guard) resolves 'unhealed' and never reloads", () => {
    const h = makeHarness();
    // Healed 1s before this failure; at fire time the last heal is 6s
    // old — inside the 10s cooldown, so fire() suppresses.
    h.setLastReloadAt(1_000_000 - 1_000);
    h.heal.handleFailure(CHUNK_MSG, record(h.events));
    h.advance(DEFER_MS + 1);
    expect(h.events).toEqual(["outcome:unhealed"]);
  });

  it("schedule-refusal (navigation pending) resolves 'unhealed' synchronously", () => {
    const h = makeHarness();
    h.heal.noteNavigationInitiated();
    h.heal.handleFailure(CHUNK_MSG, record(h.events));
    expect(h.events).toEqual(["outcome:unhealed"]);
    h.advance(60_000);
    expect(h.events).toEqual(["outcome:unhealed"]);
  });

  it("an SPA navigation during the deferral resolves 'unhealed' at fire time", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG, record(h.events));
    h.setHref("https://acreos.example/deals");
    h.advance(DEFER_MS + 1);
    expect(h.events).toEqual(["outcome:unhealed"]);
  });

  it("callers sharing one incident share its outcome — one reload, both resolve 'healed'", () => {
    const h = makeHarness();
    const second: string[] = [];
    h.heal.handleFailure(CHUNK_MSG, record(h.events));
    h.heal.handleFailure(CHUNK_MSG, record(second));
    h.advance(DEFER_MS + 1);
    expect(h.events).toEqual(["outcome:healed", "reload"]);
    expect(second).toEqual(["outcome:healed"]);
  });

  it("an incident replaced by a new-route failure flushes the old callbacks as 'unhealed'; the new incident still heals", () => {
    const h = makeHarness();
    const second: string[] = [];
    h.heal.handleFailure(CHUNK_MSG, record(h.events));
    h.advance(1_000);
    h.setHref("https://acreos.example/deals");
    h.heal.handleFailure(CHUNK_MSG, record(second));
    expect(h.events).toEqual(["outcome:unhealed"]);
    h.advance(DEFER_MS + 1);
    expect(second).toEqual(["outcome:healed"]);
    expect(h.events).toEqual(["outcome:unhealed", "reload"]);
  });

  it("a non-chunk message resolves 'unhealed' and schedules nothing", () => {
    const h = makeHarness();
    h.heal.handleFailure("TypeError: x is undefined", record(h.events));
    expect(h.events).toEqual(["outcome:unhealed"]);
    h.advance(60_000);
    expect(h.events).toEqual(["outcome:unhealed"]);
  });
});

describe("boundary wiring (source pins)", () => {
  const src = stripComments(
    readFileSync(
      path.join(__dirname, "../../client/src/components/error-boundary.tsx"),
      "utf8",
    ),
  );

  it("chunk failures route through the heal WITH the outcome callback", () => {
    expect(src).toMatch(/getChunkFailureHeal\(\)\.handleFailure\(msg, postTrip\)/);
    expect(src).toMatch(/postTripToLedger\(error, errorInfo, errorId, healOutcome\)/);
  });

  it("(2) genuine errors post to the ledger immediately, with no healOutcome", () => {
    expect(src).toMatch(/postTripToLedger\(error, errorInfo, errorId\)/);
  });

  it("the ledger POST stays keepalive (a 'healed' POST must survive its reload)", () => {
    expect(src).toMatch(/keepalive: true/);
  });
});

// ── server: route merge + spike-count exclusion ─────────────────────────────

const FIXED_NOW = 1_700_000_000_000;

function makeSelectChain(result: unknown, captured: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.where = (cond: unknown) => {
    captured.push(cond);
    return chain;
  };
  chain.groupBy = () => chain;
  chain.orderBy = () => chain;
  chain.limit = () => Promise.resolve(result);
  (chain as { then: unknown }).then = (
    res: (v: unknown) => void,
    rej: (e: unknown) => void,
  ) => Promise.resolve(result).then(res, rej);
  return chain;
}

describe("errorBoundaryAggregator spike counting", () => {
  let aggregator: typeof import("../../server/services/customer-surface/errorBoundaryAggregator");
  let sendSolenePageSpy: ReturnType<typeof vi.fn>;
  let selectQueue: unknown[][];
  let capturedWheres: unknown[];

  beforeEach(async () => {
    vi.resetModules();
    sendSolenePageSpy = vi.fn().mockResolvedValue({ eventId: 1 });
    selectQueue = [];
    capturedWheres = [];

    const dbMock = {
      select: () => makeSelectChain(selectQueue.shift() ?? [], capturedWheres),
    };
    vi.doMock("../../server/db", () => ({ db: dbMock }));
    vi.doMock("../../server/utils/logger", () => ({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }));
    vi.doMock("../../server/utils/clock", () => ({
      clock: { nowMs: () => FIXED_NOW },
    }));
    vi.doMock("../../server/services/solene/pagerService", () => ({
      sendSolenePage: sendSolenePageSpy,
    }));

    aggregator = await import(
      "../../server/services/customer-surface/errorBoundaryAggregator"
    );
  });

  afterEach(() => {
    vi.doUnmock("../../server/db");
    vi.doUnmock("../../server/utils/logger");
    vi.doUnmock("../../server/utils/clock");
    vi.doUnmock("../../server/services/solene/pagerService");
  });

  const dialect = new PgDialect();
  const whereSql = (cond: unknown): string =>
    dialect.sqlToQuery(cond as never).sql;

  it("(1)+(3) the spike query excludes healOutcome='healed' rows — and only healed ones", async () => {
    selectQueue.push([{ routePath: "/today", trips: 7 }]); // countable rows
    selectQueue.push([]); // dedupe lookup: no page yet this hour
    const result = await aggregator.detectAndPageOnSpike();

    expect(result.pagedCount).toBe(1);
    expect(sendSolenePageSpy).toHaveBeenCalledTimes(1);
    const spikeWhere = whereSql(capturedWheres[0]);
    expect(spikeWhere).toContain("client_meta");
    expect(spikeWhere).toContain("healOutcome");
    expect(spikeWhere).toContain("IS DISTINCT FROM 'healed'");
  });

  it("getRecentTripCounts (ledger views + daily pulse) applies NO healOutcome filter — healed rows stay visible", async () => {
    selectQueue.push([{ routePath: "/today", trips: 9 }]);
    selectQueue.push([{ errorName: "TypeError", trips: 9 }]);
    const counts = await aggregator.getRecentTripCounts(1);
    expect(counts.totalTrips).toBe(9);
    expect(capturedWheres.length).toBe(2);
    for (const cond of capturedWheres) {
      expect(whereSql(cond)).not.toContain("healOutcome");
    }
  });
});

describe("routes-error-boundary healOutcome merge", () => {
  let register: typeof import("../../server/routes-error-boundary").registerErrorBoundaryRoutes;
  let inserted: Record<string, unknown>[];
  let validationFailures: unknown[];
  let handlers: Map<string, (req: never, res: never) => Promise<unknown>>;

  beforeEach(async () => {
    vi.resetModules();
    inserted = [];
    validationFailures = [];
    handlers = new Map();

    const dbMock = {
      insert: () => ({
        values: (vals: Record<string, unknown>) => {
          inserted.push(vals);
          return {
            returning: () => Promise.resolve([{ id: inserted.length }]),
          };
        },
      }),
    };
    vi.doMock("../../server/db", () => ({ db: dbMock }));
    vi.doMock("../../server/auth", () => ({
      isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
      requireFounder: (_req: unknown, _res: unknown, next: () => void) => next(),
    }));
    vi.doMock("../../server/utils/errors", () => ({
      Errors: {
        validationFailed: (_res: unknown, issues: unknown) => {
          validationFailures.push(issues);
          return { status: 400 };
        },
        internal: () => ({ status: 500 }),
      },
    }));
    vi.doMock("../../server/utils/logger", () => ({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }));
    vi.doMock("../../server/middleware/rateLimit", () => ({
      createRateLimiter:
        () =>
        (_req: unknown, _res: unknown, next: () => void) =>
          next(),
    }));
    vi.doMock("../../server/utils/clientIp", () => ({
      getClientIp: () => "127.0.0.1",
    }));
    vi.doMock("../../server/utils/clock", () => ({
      clock: { nowMs: () => FIXED_NOW },
    }));

    register = (await import("../../server/routes-error-boundary"))
      .registerErrorBoundaryRoutes;
    const app = {
      post: (p: string, ...fns: unknown[]) => {
        handlers.set(`POST ${p}`, fns[fns.length - 1] as never);
      },
      get: (p: string, ...fns: unknown[]) => {
        handlers.set(`GET ${p}`, fns[fns.length - 1] as never);
      },
    };
    register(app as never);
  });

  afterEach(() => {
    for (const m of [
      "../../server/db",
      "../../server/auth",
      "../../server/utils/errors",
      "../../server/utils/logger",
      "../../server/middleware/rateLimit",
      "../../server/utils/clientIp",
      "../../server/utils/clock",
    ]) {
      vi.doUnmock(m);
    }
  });

  function makeRes() {
    const res: Record<string, unknown> = {};
    res.status = vi.fn(() => res);
    res.json = vi.fn(() => res);
    return res;
  }

  const baseBody = {
    errorId: "err_1_abc",
    errorName: "TypeError",
    errorMessageExcerpt: CHUNK_MSG,
    routePath: "/today",
  };

  it("(1) a healed chunk trip is recorded WITH healOutcome='healed' merged into clientMeta", async () => {
    const handler = handlers.get("POST /api/client/error-boundary-trip")!;
    await handler(
      { body: { ...baseBody, clientMeta: { userAgent: "ua" }, healOutcome: "healed" } } as never,
      makeRes() as never,
    );
    expect(inserted.length).toBe(1);
    expect(inserted[0].clientMeta).toEqual({
      userAgent: "ua",
      healOutcome: "healed",
    });
  });

  it("(3) an unhealed chunk trip is recorded with healOutcome='unhealed' (counted, not excluded)", async () => {
    const handler = handlers.get("POST /api/client/error-boundary-trip")!;
    await handler(
      { body: { ...baseBody, healOutcome: "unhealed" } } as never,
      makeRes() as never,
    );
    expect(inserted.length).toBe(1);
    expect(inserted[0].clientMeta).toEqual({ healOutcome: "unhealed" });
  });

  it("(2) a genuine error (no healOutcome) is recorded with clientMeta untouched", async () => {
    const handler = handlers.get("POST /api/client/error-boundary-trip")!;
    await handler(
      {
        body: {
          ...baseBody,
          errorMessageExcerpt: "TypeError: x is undefined",
          clientMeta: { userAgent: "ua" },
        },
      } as never,
      makeRes() as never,
    );
    expect(inserted.length).toBe(1);
    expect(inserted[0].clientMeta).toEqual({ userAgent: "ua" });
  });

  it("an out-of-vocabulary healOutcome is refused, not recorded", async () => {
    const handler = handlers.get("POST /api/client/error-boundary-trip")!;
    await handler(
      { body: { ...baseBody, healOutcome: "bogus" } } as never,
      makeRes() as never,
    );
    expect(inserted.length).toBe(0);
    expect(validationFailures.length).toBe(1);
  });
});
