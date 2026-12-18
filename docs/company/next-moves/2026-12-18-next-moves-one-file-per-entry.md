## 2026-12-18 — The hand-off is one file per entry; next-moves.md is history (founder ruling 2026-12-17, Proposal A; draft PR)

- **Why.** Every PR added its entry to the top of `docs/company/next-moves.md`, so each landing made every other open PR `dirty`. Measured: 25 of main's last 60 commits touch the file. On 2026-12-17, #1458 landing forced five re-composes, five full CI re-runs and a by-hand composition proof, with byte-identical code in all five. #1455 landing then forced six more.
- **Change.**
  - New entries go in `docs/company/next-moves/YYYY-MM-DD-<slug>.md`, one file each, with a README stating the rules. This entry is the first.
  - `next-moves.md` keeps its history and now says it is history.
  - The CLAUDE.md session-start line and the two `docs/agent-operating-guide.md` lines point at the folder.
- **Gate.** `tests/unit/nextMovesOneFilePerEntry.test.ts`:
  - `next-moves.md` takes no entry dated after 2026-12-18. The open PRs' 2026-12-17 entries can still land during the cutover.
  - Every folder file is named `YYYY-MM-DD-<slug>.md` and opens with a dated heading that matches its filename.
  - CLAUDE.md and the guide point at the folder and no longer tell anyone to update `next-moves.md`.
  - Floors: ≥ 200 dated history headings parsed, ≥ 1 folder entry.
- **Next.** Once the open queue drains, `next-moves.md` stops changing and the desk's docs-union authority is moot for it. `defect-registry.md` keeps its union treatment unless a matching proposal follows.
