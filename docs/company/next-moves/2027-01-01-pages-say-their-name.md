## 2027-01-01 — The top bar names the page, and phone buttons keep their words

**What was wrong.** Every customer page with a fixed address (194) was opened at iPhone size in a real browser.
- On 19 of them the browser tab showed the product's tagline instead of the page's name, and on a phone the top bar did too, or stayed blank. The shell read the title once, before the page had set it, so a fresh load showed the tagline and a move could show the page before. A page that only labelled its shell never named the tab. The phone version of Leads had no name at all, and neither did the public Land Credit Score page.
- A page that wrote the product's name into its own title had it twice in the tab.
- In a notice with an icon, the icon was drawn on top of the title. A shared style moves every child of a glass panel and won over the icon's own place.
- On a phone, the round "+" button covered the corner of "Accept" on the cookie notice.
- Six buttons were squeezed narrower than their own words: "Import CSV", "Discard", "Create Sequence", "New goal", "New rule" and "Resume onboarding".

**What changed.**
- One hook, `usePageName`, follows the page's title as it changes, and both the top bar and the page's main region read it. It never answers with the tagline.
- A page's label names the browser tab too. A title the page sets itself still wins, and a tab drawn inside another page leaves that page's name alone.
- The product's name is added to a title once.
- The notice's icon sits beside its words. The cookie notice leaves room for the round button. The six buttons no longer shrink.

**Proof.** New tests: `topBarNamesThePage`, `everyPageNamesItself` (parses every app shell in the client and fails on a page with no name) and `phoneLayoutFaults`. Opened again after the change, the 194 pages have no squeezed button and no misplaced icon, and "Accept" ends 9 pixels before the round button at 320, 375 and 390 wide. 12 deliberate breaks were each caught by a test. The tests around it: 2428 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

One repo-wide test, `financeLadderAsksThroughKernel.test.ts`, ran past its two-minute limit on the busy coverage run. It parsed every file to drop comments. It now parses only files that hold one of the names it looks for. A live name still fails it, and a name in a comment still doesn't. The tests around the audit's fixes: 979 passed.

**Left open.**
- The tests pin the styles that decide each size. They don't measure a layout, so a new squeezed button needs another look in a browser.
- Pages that need a record's number in their address were not part of this pass.
