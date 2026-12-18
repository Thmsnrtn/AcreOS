/**
 * F-D10 self-heal (client/src/lib/chunkReload.ts, wired in main.tsx): a lazy
 * chunk failure reloads the page — but never while the page is being left.
 * WebKit reports a navigation-aborted dynamic import as "Importing a module
 * script failed."; reloading then hijacked the user's navigation (mobile
 * Customer Surface Monitor, 2026-11-05: goto /deals "interrupted by another
 * navigation to /maps"). Also pins that main.tsx actually routes through the
 * decision and marks unload, so the rule cannot be bypassed inline.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shouldReloadForChunkFailure } from "../../client/src/lib/chunkReload";
import { stripComments } from "../helpers/stripComments";

const NOW = 1_000_000;
const MESSAGES = [
  "TypeError: Importing a module script failed.",
  "TypeError: Failed to fetch dynamically imported module: /assets/maps-abc.js",
  "Loading chunk 42 failed.",
  // Vite's preload helper, when a lazy route's CSS asset is gone after a
  // deploy (half of the /today boundary trips, desk diagnosis 2026-12-17).
  "Error: Unable to preload CSS for /assets/today-B3x9kQ2a.css",
  'Expected a JavaScript module script but the server responded with a MIME type of "text/html"',
];

describe("chunk-failure self-heal", () => {
  it.each(MESSAGES)("reloads on a chunk failure while the page is live: %s", (message) => {
    expect(shouldReloadForChunkFailure({ message, unloading: false, lastReloadAt: 0, now: NOW })).toBe(true);
  });

  it.each(MESSAGES)("never reloads while the page is being left: %s", (message) => {
    expect(shouldReloadForChunkFailure({ message, unloading: true, lastReloadAt: 0, now: NOW })).toBe(false);
  });

  it("does not reload on unrelated errors", () => {
    expect(shouldReloadForChunkFailure({ message: "TypeError: x is undefined", unloading: false, lastReloadAt: 0, now: NOW })).toBe(false);
  });

  it("reloads at most once per 10 seconds", () => {
    const m = MESSAGES[0];
    expect(shouldReloadForChunkFailure({ message: m, unloading: false, lastReloadAt: NOW - 9_999, now: NOW })).toBe(false);
    expect(shouldReloadForChunkFailure({ message: m, unloading: false, lastReloadAt: NOW - 10_000, now: NOW })).toBe(true);
  });

  it("both entries install the shared heal; the unload marking lives in the lib", () => {
    for (const entry of ["main.tsx", "founder-main.tsx"]) {
      const src = stripComments(readFileSync(path.join(__dirname, "../../client/src", entry), "utf8"));
      expect(src).toMatch(/installChunkFailureHeal\(window\)/);
      // Neither entry may keep an inline decision/reload beside the installer.
      expect(src).not.toMatch(/shouldReloadForChunkFailure/);
      expect(src).not.toMatch(/Importing a module script failed/);
    }
    const lib = stripComments(readFileSync(path.join(__dirname, "../../client/src/lib/chunkReload.ts"), "utf8"));
    expect(lib).toMatch(/addEventListener\("pagehide"/);
    expect(lib).toMatch(/addEventListener\("beforeunload"/);
    expect(lib).toMatch(/shouldReloadForChunkFailure\(\{/);
  });

  it("the error boundary routes chunk failures through the shared heal", () => {
    const src = stripComments(
      readFileSync(path.join(__dirname, "../../client/src/components/error-boundary.tsx"), "utf8"),
    );
    expect(src).toMatch(/getChunkFailureHeal\(\)\.handleFailure/);
    // The boundary no longer runs its own key/cooldown reload beside the heal.
    expect(src).not.toMatch(/acreos:chunk-reloaded-at/);
  });
});
