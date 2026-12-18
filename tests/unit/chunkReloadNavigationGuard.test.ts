/**
 * Item-18 cure (client/src/lib/chunkReload.ts): the chunk-failure self-heal
 * must never reload while a navigation is pending — the pre-commit window
 * pagehide/beforeunload cannot see (flake diagnosis §4.4 hole (i), §4.5
 * verdict: the heal's sessionStorage marker was present in 37/37
 * navigation interruptions and 0/43 clean runs). The heal therefore
 * defers and re-validates at fire time; these tests pin that behaviour
 * with injected clock/timers, plus the decision-level suppression.
 */
import { describe, expect, it } from "vitest";
import {
  ChunkFailureHeal,
  isChunkFailureMessage,
  shouldReloadForChunkFailure,
  type ChunkFailureHealDeps,
} from "../../client/src/lib/chunkReload";

const CHUNK_MSG = "TypeError: Importing a module script failed.";
/** Vite's preload-helper error for a lazy route's missing CSS asset — the
 * signature the classifier missed (desk diagnosis 2026-12-17, /today). */
const CSS_PRELOAD_MSG = "Error: Unable to preload CSS for /assets/today-B3x9kQ2a.css";
const DEFER_MS = 5_000;

interface Harness {
  heal: ChunkFailureHeal;
  advance: (ms: number) => void;
  reloads: number[];
  setHref: (href: string) => void;
  setLastReloadAt: (t: number) => void;
}

function makeHarness(): Harness {
  let now = 1_000_000;
  let href = "https://acreos.example/maps";
  let lastReloadAt = 0;
  const reloads: number[] = [];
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
      reloads.push(now);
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
    reloads,
    setHref: (h) => {
      href = h;
    },
    setLastReloadAt: (t) => {
      lastReloadAt = t;
    },
  };
}

describe("decision: navigation pending suppresses the heal", () => {
  it("never reloads while a navigation is pending, even on a settled-looking page", () => {
    expect(
      shouldReloadForChunkFailure({
        message: CHUNK_MSG,
        unloading: false,
        navigationPending: true,
        lastReloadAt: 0,
        now: 1_000_000,
      }),
    ).toBe(false);
  });

  it("still reloads on a settled page (no navigation pending)", () => {
    expect(
      shouldReloadForChunkFailure({
        message: CHUNK_MSG,
        unloading: false,
        navigationPending: false,
        lastReloadAt: 0,
        now: 1_000_000,
      }),
    ).toBe(true);
  });

  it("classifies chunk messages", () => {
    expect(isChunkFailureMessage(CHUNK_MSG)).toBe(true);
    expect(isChunkFailureMessage("TypeError: x is undefined")).toBe(false);
  });

  it("classifies Vite's CSS-preload failure as a chunk failure — and nothing merely mentioning CSS", () => {
    expect(isChunkFailureMessage(CSS_PRELOAD_MSG)).toBe(true);
    expect(isChunkFailureMessage("Unable to preload CSS for /assets/deals-9f2c1a7e.css")).toBe(true);
    expect(isChunkFailureMessage("TypeError: Cannot read properties of undefined (reading 'css')")).toBe(false);
    expect(isChunkFailureMessage("Unable to load preferences")).toBe(false);
  });
});

describe("controller: deferred, re-validated heal", () => {
  it("heals a genuine stale-chunk failure on a settled page — after the deferral, not on the failure instant", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG);
    expect(h.reloads).toEqual([]);
    h.advance(DEFER_MS - 1);
    expect(h.reloads).toEqual([]);
    h.advance(1);
    expect(h.reloads.length).toBe(1);
  });

  it("heals a CSS-preload failure the same way — deferred, then one reload (the /today trap)", () => {
    const h = makeHarness();
    h.heal.handleFailure(CSS_PRELOAD_MSG);
    expect(h.reloads).toEqual([]);
    h.advance(DEFER_MS);
    expect(h.reloads.length).toBe(1);
  });

  it("a CSS-preload failure during a pending navigation never reloads (same guards as the JS signature)", () => {
    const h = makeHarness();
    h.heal.noteNavigationInitiated();
    h.heal.handleFailure(CSS_PRELOAD_MSG);
    h.advance(DEFER_MS * 3);
    expect(h.reloads).toEqual([]);
  });

  it("never reloads when the page starts unloading during the deferral (the navigation committed)", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(500);
    h.heal.markUnloading();
    h.advance(DEFER_MS + 10_000);
    expect(h.reloads).toEqual([]);
  });

  it("never reloads when a navigation is initiated during the deferral", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(500);
    h.heal.noteNavigationInitiated();
    h.advance(DEFER_MS + 1);
    expect(h.reloads).toEqual([]);
  });

  it("schedules nothing when the failure itself arrives during a pending navigation (the Item-18 window)", () => {
    const h = makeHarness();
    h.heal.noteNavigationInitiated();
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(60_000);
    expect(h.reloads).toEqual([]);
  });

  it("schedules nothing while the page is unloading", () => {
    const h = makeHarness();
    h.heal.markUnloading();
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(60_000);
    expect(h.reloads).toEqual([]);
  });

  it("cancels the deferred heal when an SPA navigation moves the page meanwhile", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG);
    h.setHref("https://acreos.example/today");
    h.advance(DEFER_MS + 1);
    expect(h.reloads).toEqual([]);
  });

  it("a failure from the new route replaces the old route's pending incident and still heals", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(1_000);
    h.setHref("https://acreos.example/today");
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(DEFER_MS + 1);
    expect(h.reloads.length).toBe(1);
  });

  it("repeated failures in one incident share one deferred reload", () => {
    const h = makeHarness();
    h.heal.handleFailure(CHUNK_MSG);
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(DEFER_MS + 1);
    expect(h.reloads.length).toBe(1);
  });

  it("honours the 10s cooldown at fire time", () => {
    const h = makeHarness();
    // Healed 1s before this failure; at fire time (5s later) the last heal
    // is still only 6s old — inside the 10s cooldown, so no second reload.
    h.setLastReloadAt(1_000_000 - 1_000);
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(DEFER_MS + 1);
    expect(h.reloads).toEqual([]);
  });

  it("ignores non-chunk errors entirely", () => {
    const h = makeHarness();
    h.heal.handleFailure("TypeError: x is undefined");
    h.advance(60_000);
    expect(h.reloads).toEqual([]);
  });

  it("a settled page heals again after a cancelled navigation's marks expire", () => {
    const h = makeHarness();
    h.heal.markUnloading(); // expires after 5s (cancelled navigation)
    h.advance(5_001);
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(DEFER_MS + 1);
    expect(h.reloads.length).toBe(1);
  });

  it("pageshow (markSettled) clears a pending-navigation mark", () => {
    const h = makeHarness();
    h.heal.noteNavigationInitiated();
    h.heal.markSettled();
    h.heal.handleFailure(CHUNK_MSG);
    h.advance(DEFER_MS + 1);
    expect(h.reloads.length).toBe(1);
  });
});
