/**
 * The session hand-off is ONE FILE PER ENTRY under docs/company/next-moves/
 * (founder ruling 2026-12-17, Proposal A). docs/company/next-moves.md is the
 * history up to 2026-12-18 and takes no new entries.
 *
 * Why it matters: every PR used to prepend its entry to next-moves.md, so any
 * landing made every other open PR conflict, and each conflict cost a merge, a
 * full CI re-run and a by-hand composition proof on unchanged code. A new file
 * per entry cannot collide.
 *
 * Population: every `## YYYY-MM-DD` heading in next-moves.md (floor 200), and
 * every file in docs/company/next-moves/ except its README (floor 1).
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const HISTORY = join(ROOT, "docs/company/next-moves.md");
const DIR = join(ROOT, "docs/company/next-moves");
/** The last day an entry may still be added to next-moves.md. */
const HISTORY_CUTOVER = "2026-12-18";

const DATED_HEADING = /^## (\d{4}-\d{2}-\d{2})\b/;
const ENTRY_NAME = /^(\d{4}-\d{2}-\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

function historyDates(text: string): string[] {
  return text
    .split("\n")
    .map((l) => DATED_HEADING.exec(l)?.[1])
    .filter((d): d is string => Boolean(d));
}

describe("next-moves: one file per entry", () => {
  it("next-moves.md takes no entry dated after the cutover", () => {
    const dates = historyDates(readFileSync(HISTORY, "utf8"));
    expect(dates.length, "vacuity: the history's dated headings were not found").toBeGreaterThanOrEqual(200);
    const late = dates.filter((d) => d > HISTORY_CUTOVER);
    expect(late, "add a new file under docs/company/next-moves/ instead (see its README)").toEqual([]);
  });

  it("every entry file is YYYY-MM-DD-<slug>.md and opens with a heading dated the same day", () => {
    const files = readdirSync(DIR).filter((f) => f !== "README.md");
    expect(files.length, "vacuity: no entry files").toBeGreaterThanOrEqual(1);
    for (const f of files) {
      const m = ENTRY_NAME.exec(f);
      expect(m, `${f}: name must be YYYY-MM-DD-<lowercase-slug>.md`).not.toBeNull();
      const first = readFileSync(join(DIR, f), "utf8").split("\n").find((l) => l.trim() !== "") ?? "";
      expect(DATED_HEADING.exec(first)?.[1], `${f}: first line must be "## ${m![1]} — …"`).toBe(m![1]);
    }
  });

  it("CLAUDE.md and the operating guide send sessions to the folder, not the history file", () => {
    for (const doc of ["CLAUDE.md", "docs/agent-operating-guide.md"]) {
      const text = readFileSync(join(ROOT, doc), "utf8");
      expect(text, `${doc} must point at the folder`).toContain("docs/company/next-moves/YYYY-MM-DD-<slug>.md");
      expect(text, `${doc} must not tell anyone to update next-moves.md`).not.toMatch(
        /(?:Update|updating)\s+`(?:docs\/company\/)?next-moves\.md`/,
      );
    }
  });
});
