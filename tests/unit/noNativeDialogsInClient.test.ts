/**
 * Ratchet: the client never calls the browser's native dialogs.
 *
 * `confirm()`, `alert()` and `prompt()` ignore the design system, cannot be
 * styled or described, block the page, and cannot be driven reliably from
 * tests. Customer and founder flows use `ConfirmDialog`
 * (`components/confirm-dialog.tsx`, shadcn AlertDialog) for confirmations and
 * `Dialog` for anything that needs input.
 *
 * Population: every .ts/.tsx/.js/.jsx file under client/src. Comments are
 * stripped with the repo's real scanner first, so prose that names a dialog
 * (or a comment recording its removal) is neither a hit nor a way to hide
 * one. The scan matches the call through every equivalent spelling:
 * bare, `window.`, `globalThis.`, `self.`, optional call, and bracket access.
 */
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "..", "..", "client", "src");
const SOURCE = /\.(tsx?|jsx?)$/;
const FILE_FLOOR = 400; // measured population is well above this; guards a silently empty walk

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (SOURCE.test(name)) out.push(p);
  }
  return out;
}

const NATIVE = "(?:confirm|alert|prompt)";
// A call that is NOT a member access on something else (`dialog.confirm(`,
// `modal.alert(` are not native), unless the receiver is the global object.
const BARE = new RegExp(`(?<![\\w$.])${NATIVE}\\s*\\??\\.?\\(`);
const GLOBAL = new RegExp(`\\b(?:window|globalThis|self)\\s*(?:\\??\\.\\s*${NATIVE}\\s*\\??\\.?\\(|\\[\\s*["'\`]${NATIVE}["'\`]\\s*\\]\\s*\\??\\.?\\()`);

export function nativeDialogHits(source: string): string[] {
  const code = stripComments(source);
  const hits: string[] = [];
  code.split("\n").forEach((line, i) => {
    if (BARE.test(line) || GLOBAL.test(line)) hits.push(`${i + 1}: ${line.trim()}`);
  });
  return hits;
}

describe("no native browser dialogs in client/src", () => {
  const files = walk(ROOT);

  it("reads a real population", () => {
    expect(files.length).toBeGreaterThanOrEqual(FILE_FLOOR);
    expect(files.some((f) => f.endsWith("confirm-dialog.tsx"))).toBe(true);
  });

  it("finds no confirm/alert/prompt calls", () => {
    const offenders: string[] = [];
    for (const f of files) {
      for (const h of nativeDialogHits(readFileSync(f, "utf8"))) {
        offenders.push(`${relative(ROOT, f)}:${h}`);
      }
    }
    expect(offenders, `Use ConfirmDialog / Dialog instead:\n${offenders.join("\n")}`).toEqual([]);
  });

  // Canaries: each spelling must be caught, and prose must not be.
  it.each([
    ["window.confirm", 'if (window.confirm("x")) go();'],
    ["bare confirm", 'if (confirm("x")) go();'],
    ["window.prompt", 'const v = window.prompt("x", "y");'],
    ["alert", 'alert("x");'],
    ["globalThis", 'globalThis.confirm("x");'],
    ["optional call", 'window.confirm?.("x");'],
    ["bracket access", 'window["confirm"]("x");'],
    ["spaced", 'const ok = confirm ("x");'],
  ])("canary: catches %s", (_n, src) => {
    expect(nativeDialogHits(src).length).toBe(1);
  });

  it.each([
    ["comment naming it", "// we replaced window.confirm( with a dialog\nconst a = 1;"],
    ["block comment", "/* confirm( */ const a = 1;"],
    ["member of another object", "modal.confirm('x'); dialog.alert('y');"],
    ["identifier suffix", "const onConfirm = () => reconfirm('x');"],
  ])("canary: ignores %s", (_n, src) => {
    expect(nativeDialogHits(src)).toEqual([]);
  });
});
