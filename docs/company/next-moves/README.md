# Next moves — one file per entry

The running hand-off between sessions. Each session or PR adds ONE new file
here, named `YYYY-MM-DD-<slug>.md`: what shipped, what it measured, and the top
next moves. Filenames sort by date, so the newest entries are the last ones
listed.

**Why one file each (founder ruling 2026-12-17).** Every PR used to add its
entry to the top of `docs/company/next-moves.md`. Two open PRs therefore always
conflicted, so each landing made every other open PR `dirty`. Each of those
then needed a merge of main, a full CI re-run and a by-hand composition proof,
even though its code had not changed. 25 of main's last 60 commits touched that
one file. A new file per entry cannot collide with anyone else's.

**Rules.**
- Add a new file; never edit another session's entry. If you are correcting
  one, write a new entry that says so.
- Name: `YYYY-MM-DD-<slug>.md`, with a lowercase slug of letters, digits and
  hyphens. Start the file with a heading, as entries always did:
  `## YYYY-MM-DD — <title> (<context>)`.
- `docs/company/next-moves.md` is the history up to 2026-12-18. Read it for
  background; never add to it. `tests/unit/nextMovesOneFilePerEntry.test.ts`
  enforces both rules.
