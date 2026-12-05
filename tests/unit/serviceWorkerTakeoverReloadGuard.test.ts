/**
 * Flake diagnosis §4.4 hole (iii), §4.5 cure: an updated service worker
 * taking control of the page reloads it — and a reload is a navigation to
 * the CURRENT url, so it must never fire over a navigation in flight. The
 * reload goes through the shared heal controller (client/src/lib/
 * chunkReload.ts), which defers it and waits out a pending or committing
 * navigation. These tests pin the behaviour with an injected clock, and pin
 * that main.tsx — the only controllerchange listener in the client — has no
 * direct reload of its own.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ChunkFailureHeal, createTakeoverReloadGate, type ChunkFailureHealDeps } from "../../client/src/lib/chunkReload";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The listener scan below reads every client source file; declare the shared
// sweep budget so a slow coverage run fails loudly, never silently short.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const DEFER_MS = 5_000;
const NAV_WINDOW_MS = 10_000;

function makeHarness() {
  let now = 1_000_000;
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
    getLastReloadAt: () => 0,
    setLastReloadAt: () => {},
    getHref: () => "https://acreos.example/maps",
  };
  const advance = (ms: number) => {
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
  };
  return { heal: new ChunkFailureHeal(deps), advance, reloads, start: now, pendingTimers: () => timers.size };
}

describe("service-worker takeover reload", () => {
  it("does not reload on the instant of the takeover; reloads once after the deferral", () => {
    const h = makeHarness();
    h.heal.handleControllerChange();
    expect(h.reloads).toEqual([]);
    h.advance(DEFER_MS - 1);
    expect(h.reloads).toEqual([]);
    h.advance(1);
    expect(h.reloads).toEqual([h.start + DEFER_MS]);
  });

  it("reloads at most once per document however many takeovers arrive", () => {
    const h = makeHarness();
    h.heal.handleControllerChange();
    h.heal.handleControllerChange();
    h.advance(DEFER_MS);
    h.heal.handleControllerChange();
    h.advance(60_000);
    expect(h.reloads).toHaveLength(1);
  });

  it("waits out a navigation the user started before the takeover", () => {
    const h = makeHarness();
    h.heal.noteNavigationInitiated();
    h.heal.handleControllerChange();
    h.advance(DEFER_MS);
    expect(h.reloads).toEqual([]);
    // The navigation never committed (this document is still alive): once
    // its window has passed the update still lands.
    h.advance(NAV_WINDOW_MS);
    expect(h.reloads).toHaveLength(1);
    expect(h.reloads[0]).toBeGreaterThanOrEqual(h.start + NAV_WINDOW_MS);
  });

  it("does not reload over a navigation started during the deferral", () => {
    const h = makeHarness();
    h.heal.handleControllerChange();
    h.advance(DEFER_MS - 100);
    h.heal.noteNavigationInitiated();
    h.advance(100);
    expect(h.reloads).toEqual([]);
  });

  it("does not reload while the page is unloading", () => {
    const h = makeHarness();
    h.heal.handleControllerChange();
    h.advance(DEFER_MS - 100);
    h.heal.markUnloading();
    h.advance(100);
    expect(h.reloads).toEqual([]);
  });

  it("gives up after a bounded number of deferrals instead of polling for the page's life", () => {
    const h = makeHarness();
    h.heal.handleControllerChange();
    for (let i = 0; i < 40; i++) {
      h.heal.noteNavigationInitiated();
      h.advance(DEFER_MS);
    }
    expect(h.reloads).toEqual([]);
    expect(h.pendingTimers()).toBe(0);
    h.advance(120_000);
    expect(h.reloads).toEqual([]);
  });
});

describe("the client's controllerchange listeners route through the guard", () => {
  const root = join(__dirname, "../../client/src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name)) files.push(p);
    }
  };
  walk(root);
  const listeners = files
    .map((f) => ({ f: f.slice(root.length + 1), src: stripComments(readFileSync(f, "utf8")) }))
    .filter(({ src }) => /['"`]controllerchange['"`]/.test(src));

  it("finds the listener population (vacuity)", () => {
    expect(listeners.map((l) => l.f)).toEqual(["main.tsx"]);
  });

  it("each listener hands the reload to the heal controller and has no reload of its own", () => {
    for (const { f, src } of listeners) {
      const at = src.search(/['"`]controllerchange['"`]/);
      const open = src.indexOf("{", at);
      let depth = 0;
      let end = open;
      for (let i = open; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}" && --depth === 0) {
          end = i;
          break;
        }
      }
      const body = src.slice(open, end + 1);
      expect(body, f).toMatch(/\.handleControllerChange\(\)/);
      expect(body, f).not.toMatch(/\breload\s*\(/);
      expect(body, f).not.toMatch(/location\s*\.\s*(href|assign|replace)/);
    }
  });
});

describe("first install does not reload (hadController false)", () => {
  it("the first takeover with no prior controller does not reload; a later real update does", () => {
    const shouldReload = createTakeoverReloadGate(false);
    expect(shouldReload()).toBe(false);
    expect(shouldReload()).toBe(true);
    expect(shouldReload()).toBe(true);
  });

  it("a page that already had a controller reloads on its first takeover", () => {
    expect(createTakeoverReloadGate(true)()).toBe(true);
  });

  it("main.tsx's controllerchange listener consumes the gate before handing off to the heal controller", () => {
    const src = stripComments(readFileSync(join(__dirname, "../../client/src/main.tsx"), "utf8"));
    const at = src.search(/['"`]controllerchange['"`]/);
    const open = src.indexOf("{", at);
    let depth = 0;
    let end = open;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    const body = src.slice(open, end + 1);
    expect(src).toMatch(/createTakeoverReloadGate\(\s*!!navigator\.serviceWorker\.controller\s*\)/);
    const gate = body.search(/shouldReloadOnTakeover\(\)/);
    const handoff = body.search(/\.handleControllerChange\(\)/);
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(handoff).toBeGreaterThan(gate);
    expect(body).toMatch(/if\s*\(\s*!shouldReloadOnTakeover\(\)\s*\)\s*return/);
  });
});
