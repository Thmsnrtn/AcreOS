## 2026-12-21 — Nine places that said something the product did not know, or did nothing

## What was wrong

1. **Document analysis.** When the AI call failed, or nobody had read the document, the page said "No significant risks detected".
2. **Bid estimates.** Every uploaded PDF failed to read: the code called the PDF library the way its old version worked.
3. **Admin queue numbers.** "Recently failed" listed delayed jobs, and the real failures were dropped.
4. **Founder chat.** Stop, or closing the tab, was watched on the wrong side of the connection, so it did not reliably end the AI call.
5. **⌘K links.** "Close won" and "New task" opened a page and did nothing. Several others had the same fault.
6. **"Fee & escrow setup"** opened the tax settings, which hold neither.
7. **Due diligence.** A flood or wetlands check stayed "passed" after the property's coordinates changed.
8. **Property risk.** With every lookup failed, the risk score was still a green 0, "low".
9. **Search.** A parcel number typed as printed ("123-45-678") did not find the parcel.

## What changed

1. A failed analysis is an error with a retry. A document nobody has read says so, with a button to run the analysis. A quick-capture photo that could not be read says no lead was added.
2. Bid PDFs use the reader Pax attachments already use. A long PDF says only its first 30 pages were read.
3. Each list holds the jobs of its own state.
4. The answer's own connection is watched, and only an unfinished answer is cancelled.
5. "New" links open the create form, also when already on the page. On a phone, "New lead" (also linked from the setup checklist) opened the list and never the form; it opens now, and closing asks first whichever box was filled in, not only the first name. Links that need a chosen record (close won, close lost, qualify, archive, delete and seven more) are gone, because no page can do them without a record. The rest point at the page that does what they say.
6. Both links are now "Fees & escrow, by note" and open the notes list. Fees and escrow are held by each note; there is no workspace-wide setup.
7. Changed coordinates put flood, wetlands, soil and environmental lookups back to "needs a check", say why, and lower the checklist's percentage. A decision a person made stays; the old reading beside it is cleared. Tax checks are untouched.
8. No hazard reading, no risk, investment or overall score. With some readings, the score is shown with the names of those missing, and never as "low". Saved rows are judged by the same rule when shown.
9. Search compares letters and digits only (`looseApn` in `shared/parcel/`), for properties and leads, inside the workspace.

## Proof

- New tests: `documentAnalysisFailuresAreSaid`, `documentIntelligencePageSaysUnread`, `bidPdfIsRead`, `adminQueueStats`, `soleneChatStopAborts`, `paletteVerbsArrive`, `riskScoreNeedsReadings`, and on a real database `movedPropertyNeedsNewChecks.realdb`, `apnSearch.realdb`. The two link checks are in `mapNoteStripsRenderTheWholeBook` and `noteWidgetsRenderTheWholeBook`.
- 16 mutations, at least one per fix, each put the old behaviour back and turned its test red.
- 131 test files covering everything touched, with the real database: 2,339 passed, 0 failed.
- `bidExtractionAnswersByClass` faked the old PDF library, so it agreed with the defect. Its fake now has the installed version's shape. `propertyListPersona` gained a flood reading, since a score now needs one.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- Earthquake and wildfire always show as "not checked". The lookup answers in a shape the product does not read, and it reports a failed fetch as "low", so wiring it up needs that fixed first.
- Saved property data is reused for up to 30 days, so after a move the property page can still show the old point's flood zone. The checklist does not.
- There is no workspace-wide fee or escrow setup. A note's servicing fee can only be set by importing it.
- The document page's search list reads field names the server does not send, and opening the results runs three AI calls each time.
