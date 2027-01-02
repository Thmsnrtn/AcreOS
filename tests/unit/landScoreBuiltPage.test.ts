/**
 * The land score page as the build writes it for search engines and link
 * previews. It said "A+ through F" and "the same government and market data"
 * after the page itself had stopped saying so (audit of a83236d7f).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LAND_SCORE_SUMMARY } from "../../shared/land-score/parts";

const repo = path.resolve(__dirname, "../..");
const site = mkdtempSync(path.join(tmpdir(), "built-page-"));
afterAll(() => rmSync(site, { recursive: true, force: true }));

describe("the land score page in the built site", () => {
  it("describes the score the way the page does, everywhere it describes it", () => {
    mkdirSync(path.join(site, "dist/public"), { recursive: true });
    copyFileSync(path.join(repo, "client/index.html"), path.join(site, "dist/public/index.html"));
    execFileSync(path.join(repo, "node_modules/.bin/tsx"), [path.join(repo, "script/prerender.ts")], { cwd: site, stdio: "pipe" });

    const head = readFileSync(path.join(site, "dist/public/land-credit-score/index.html"), "utf8");
    // The description, its two preview copies, and two structured-data entries.
    expect(head.split(LAND_SCORE_SUMMARY).length - 1).toBeGreaterThanOrEqual(5);
    expect(head).not.toMatch(/A\+ through F|government and market data|graded/);
  }, 120_000);
});
