## 2026-12-30 — Buttons and columns a phone could not reach

**What was wrong.** Customer pages clip whatever is wider than the screen, on purpose, so a page never slides sideways. On a phone that also cut off things people need. "Import notes", "Add tenant", "New ticket", "New lease" and "Import certificates" sat past the right edge, and so did the last columns of the lease and tenant tables, with "Renew" and "End lease" in them. The inbox was wider than the screen, search box included, and a deal's stage strip hid the last three stages.

**What changed.**
- Twenty-one title rows wrap their buttons onto the next line when there is no room. From laptop width up they look as they did.
- Twenty-six tables that had no box of their own to scroll in now have one (`TableScroll`, beside the shared `Table`, which already did this).
- The inbox is as wide as the screen, and its tabs scroll.
- On a phone the deal strip shows all six dots and names the stage the deal is in.
- `phoneScreensReachEverything.test.ts` parses every customer component, so a new page with either shape fails it.

**Proof.** The app was walked at 390px with real records for all five verticals before and after, listing anything past the right edge that no box can scroll to. Thirty pages were walked again after the fix. One long email address in Settings still ran off the edge, and now it breaks onto a second line. Four deliberate breaks each fail the test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The test looks for these two shapes in the code. It does not measure a page, so a new way of being too wide would need another walk.
- Founder pages were not walked and are not read by the test.
- A table that scrolls sideways has no hint that there is more to the right.
