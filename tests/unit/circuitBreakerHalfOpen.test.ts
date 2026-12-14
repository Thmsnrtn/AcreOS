/**
 * Provider circuit breaker — half-open probe state machine (Tier 1G).
 *
 * Pins the full transition contract of ProviderCircuitBreaker with an
 * injectable fake clock and a fake BreakerStore:
 *
 *   closed ──(3 failures in 5-min window)──▶ open
 *   open ──(cooloff elapsed, FIRST caller only)──▶ half_open (single probe)
 *   half_open ──probe success──▶ closed
 *   half_open ──probe failure──▶ open (cooloff restarts)
 *
 * Plus: rolling-window failure reset, transition-only persistence, and
 * hydration of a persisted open state from the store.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProviderCircuitBreaker,
  type BreakerSnapshot,
  type BreakerStore,
  type PersistedBreakerRow,
} from "../../server/services/providers/circuit-breaker";

const WINDOW_MS = 5 * 60 * 1000;
const COOLOFF_MS = 5 * 60 * 1000;
/** A probe grant — it carries the claim id its hand-back must name. */
const PROBE = { allowed: true, probe: true, claim: expect.any(Number) };

function makeFakeStore(rows: Record<string, PersistedBreakerRow> = {}) {
  const saves: Array<{ name: string; snapshot: BreakerSnapshot }> = [];
  const store: BreakerStore = {
    load: vi.fn(async (name: string) => rows[name] ?? null),
    save: vi.fn(async (name: string, snapshot: BreakerSnapshot) => {
      saves.push({ name, snapshot });
    }),
  };
  return { store, saves };
}

describe("ProviderCircuitBreaker — half-open probe state machine", () => {
  let t: number;
  const now = () => t;
  let breaker: ProviderCircuitBreaker;

  beforeEach(() => {
    t = 1_000_000;
    breaker = new ProviderCircuitBreaker({
      failureThreshold: 3,
      windowMs: WINDOW_MS,
      cooloffMs: COOLOFF_MS,
      now,
    });
  });

  it("stays closed (allowed) through 2 failures", async () => {
    breaker.recordFailure("regrid");
    breaker.recordFailure("regrid");
    expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: true, probe: false });
    expect(breaker.snapshot("regrid").state).toBe("closed");
  });

  it("opens on the 3rd failure within the window and denies requests", async () => {
    breaker.recordFailure("regrid");
    t += 60_000;
    breaker.recordFailure("regrid");
    t += 60_000;
    breaker.recordFailure("regrid");
    expect(breaker.snapshot("regrid").state).toBe("open");
    expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
  });

  it("denies until the cooloff elapses", async () => {
    for (let i = 0; i < 3; i++) breaker.recordFailure("regrid");
    t += COOLOFF_MS - 1;
    expect((await breaker.shouldAllow("regrid")).allowed).toBe(false);
  });

  it("a probe claimed but not used is handed back — the next caller can probe (audit of 0e54c75)", async () => {
    for (let i = 0; i < 3; i++) breaker.recordFailure("regrid");
    t += COOLOFF_MS;
    const gate = await breaker.shouldAllow("regrid");
    expect(gate.probe).toBe(true);
    // the claimant answered from cache / skipped for credit — no vendor call
    breaker.releaseProbe("regrid", gate.probe ? gate.claim : -1);
    expect(breaker.snapshot("regrid").state).toBe("open");
    expect(await breaker.shouldAllow("regrid")).toMatchObject(PROBE);
  });

  it("a probe that never resolves is presumed lost after a full cooloff — the breaker does not refuse forever (audit of 92bf405)", async () => {
    for (let i = 0; i < 3; i++) breaker.recordFailure("regrid");
    t += COOLOFF_MS;
    expect((await breaker.shouldAllow("regrid")).probe).toBe(true);
    // The claimant threw past every exit: no success, failure or release.
    t += COOLOFF_MS - 1;
    expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
    t += 1;
    expect(await breaker.shouldAllow("regrid")).toMatchObject(PROBE);
    // …and that new probe is itself exclusive.
    expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
  });

  it("releaseProbe is a no-op unless half_open", async () => {
    breaker.releaseProbe("regrid", 1);
    expect(breaker.snapshot("regrid").state).toBe("closed");
  });

  it("after cooloff, exactly one caller gets the probe; the next is denied", async () => {
    for (let i = 0; i < 3; i++) breaker.recordFailure("regrid");
    t += COOLOFF_MS;
    expect(await breaker.shouldAllow("regrid")).toMatchObject(PROBE);
    expect(breaker.snapshot("regrid").state).toBe("half_open");
    // Second caller while the probe is in flight: denied.
    expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
  });

  it("probe failure re-trips and restarts the cooloff clock", async () => {
    for (let i = 0; i < 3; i++) breaker.recordFailure("regrid");
    t += COOLOFF_MS;
    expect((await breaker.shouldAllow("regrid")).probe).toBe(true);

    breaker.recordFailure("regrid"); // probe failed
    expect(breaker.snapshot("regrid").state).toBe("open");
    expect(breaker.snapshot("regrid").openedAt).toBe(t); // clock restarted

    // Still denied just before the NEW cooloff expires…
    t += COOLOFF_MS - 1;
    expect((await breaker.shouldAllow("regrid")).allowed).toBe(false);
    // …and a fresh probe is granted after it.
    t += 1;
    expect(await breaker.shouldAllow("regrid")).toMatchObject(PROBE);
  });

  it("probe success closes the breaker and resets the failure count", async () => {
    for (let i = 0; i < 3; i++) breaker.recordFailure("regrid");
    t += COOLOFF_MS;
    expect((await breaker.shouldAllow("regrid")).probe).toBe(true);

    breaker.recordSuccess("regrid"); // probe succeeded
    const snap = breaker.snapshot("regrid");
    expect(snap.state).toBe("closed");
    expect(snap.failures).toBe(0);
    expect(snap.openedAt).toBeNull();
    expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: true, probe: false });
  });

  it("rolling window: failures spaced wider than windowMs never trip", async () => {
    breaker.recordFailure("regrid");
    t += WINDOW_MS + 1;
    breaker.recordFailure("regrid");
    t += WINDOW_MS + 1;
    breaker.recordFailure("regrid");
    expect(breaker.snapshot("regrid").state).toBe("closed");
    // The stale count was reset, so only the latest failure is on the books.
    expect(breaker.snapshot("regrid").failures).toBe(1);
    expect((await breaker.shouldAllow("regrid")).allowed).toBe(true);
  });

  it("breakers are independent per provider", async () => {
    for (let i = 0; i < 3; i++) breaker.recordFailure("regrid");
    expect((await breaker.shouldAllow("regrid")).allowed).toBe(false);
    expect((await breaker.shouldAllow("reportallusa")).allowed).toBe(true);
  });

  describe("persistence (transition-only writes + hydration)", () => {
    it("saves on open, half-open claim, and close — not on sub-threshold failures", async () => {
      const { store, saves } = makeFakeStore();
      const b = new ProviderCircuitBreaker({
        failureThreshold: 3,
        windowMs: WINDOW_MS,
        cooloffMs: COOLOFF_MS,
        now,
        store,
      });

      b.recordFailure("regrid");
      b.recordFailure("regrid");
      await vi.waitFor(() => expect(saves).toHaveLength(0)); // noise not persisted

      b.recordFailure("regrid"); // trips
      await vi.waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0].snapshot.state).toBe("open");

      t += COOLOFF_MS;
      await b.shouldAllow("regrid"); // claims probe
      await vi.waitFor(() => expect(saves).toHaveLength(2));
      expect(saves[1].snapshot.state).toBe("half_open");

      b.recordSuccess("regrid"); // probe wins
      await vi.waitFor(() => expect(saves).toHaveLength(3));
      expect(saves[2].snapshot.state).toBe("closed");
      expect(saves[2].snapshot.failures).toBe(0);
    });

    it("hydrates a persisted open state and keeps denying after a 'deploy'", async () => {
      const openedAt = new Date(t - 60_000); // tripped 1 min ago, cooloff is 5
      const { store } = makeFakeStore({
        regrid: { state: "open", failures: 3, openedAt, lastFailureAt: openedAt },
      });
      // Fresh breaker instance = fresh process after a deploy.
      const b = new ProviderCircuitBreaker({
        failureThreshold: 3,
        windowMs: WINDOW_MS,
        cooloffMs: COOLOFF_MS,
        now,
        store,
      });
      expect(await b.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
      expect(b.snapshot("regrid").state).toBe("open");

      // And the persisted trip still graduates to a probe once cooloff passes.
      t = openedAt.getTime() + COOLOFF_MS;
      expect(await b.shouldAllow("regrid")).toMatchObject(PROBE);
    });

    it("a persisted half_open is read as open — no process holds that probe after a deploy (audit of 92bf405)", async () => {
      const openedAt = new Date(t - 20 * 60_000);
      const { store } = makeFakeStore({
        regrid: { state: "half_open", failures: 3, openedAt, lastFailureAt: openedAt },
      });
      const b = new ProviderCircuitBreaker({
        failureThreshold: 3,
        windowMs: WINDOW_MS,
        cooloffMs: COOLOFF_MS,
        now,
        store,
      });
      // Loaded as half_open, every caller of every org was denied until the
      // lost probe reported — which it never would.
      expect(await b.shouldAllow("regrid")).toMatchObject(PROBE);
      expect(await b.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
    });

    it("a failed hydration degrades to closed (fail open)", async () => {
      const store: BreakerStore = {
        load: vi.fn(async () => {
          throw new Error("db down");
        }),
        save: vi.fn(async () => {}),
      };
      const b = new ProviderCircuitBreaker({ now, store });
      expect(await b.shouldAllow("regrid")).toEqual({ allowed: true, probe: false });
    });
  });

  describe("each probe claim is tagged — a late hand-back cannot open a third probe (DEFECT-0258 (5))", () => {
    async function claim(b: ProviderCircuitBreaker): Promise<number> {
      const g = await b.shouldAllow("regrid");
      if (!g.probe) throw new Error(`expected a probe grant, got ${JSON.stringify(g)}`);
      return g.claim;
    }
    function tripAndCool(b: ProviderCircuitBreaker) {
      for (let i = 0; i < 3; i++) b.recordFailure("regrid");
      t += COOLOFF_MS;
    }

    it("a presumed-lost probe that hands back late leaves the replacement exclusive", async () => {
      tripAndCool(breaker);
      const a = await claim(breaker);
      t += COOLOFF_MS; // A presumed lost
      const b = await claim(breaker);
      expect(b).not.toBe(a);

      breaker.releaseProbe("regrid", a); // A reports late: it made no vendor call
      expect(breaker.snapshot("regrid").state).toBe("half_open");
      // Honoured, A's hand-back reopened with the cooloff elapsed and this
      // caller became a third probe while B was still in flight.
      expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
    });

    it("the replacement's own hand-back is still honoured", async () => {
      tripAndCool(breaker);
      const a = await claim(breaker);
      t += COOLOFF_MS;
      const b = await claim(breaker);
      breaker.releaseProbe("regrid", a);
      breaker.releaseProbe("regrid", b);
      expect(breaker.snapshot("regrid").state).toBe("open");
      expect(await claim(breaker)).not.toBe(b);
    });

    it("a hand-back from a probe before a re-trip does not release the probe after it", async () => {
      tripAndCool(breaker);
      const a = await claim(breaker);
      breaker.recordFailure("regrid"); // A failed — re-trip
      t += COOLOFF_MS;
      const c = await claim(breaker);
      expect(c).not.toBe(a);
      breaker.releaseProbe("regrid", a);
      expect(breaker.snapshot("regrid").state).toBe("half_open");
      expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
    });

    it("a hand-back from before a close does not release a probe of a later trip", async () => {
      tripAndCool(breaker);
      const a = await claim(breaker);
      breaker.recordSuccess("regrid");
      tripAndCool(breaker);
      const d = await claim(breaker);
      expect(d).not.toBe(a);
      breaker.releaseProbe("regrid", a);
      expect(await breaker.shouldAllow("regrid")).toEqual({ allowed: false, probe: false });
    });

    it("claims are never reused across providers or cycles", async () => {
      const seen = new Set<number>();
      for (const name of ["regrid", "reportallusa"]) {
        for (let cycle = 0; cycle < 3; cycle++) {
          for (let i = 0; i < 3; i++) breaker.recordFailure(name);
          t += COOLOFF_MS;
          const g = await breaker.shouldAllow(name);
          if (!g.probe) throw new Error("expected a probe");
          expect(seen.has(g.claim)).toBe(false);
          seen.add(g.claim);
          breaker.releaseProbe(name, g.claim);
          breaker.recordSuccess(name);
        }
      }
      expect(seen.size).toBe(6);
    });
  });
});
