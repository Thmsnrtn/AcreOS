## 2026-12-22 — Duet parked lane (fallback): the contractor 1099 reads get real row types; colon-any and as-any ratchets lowered

**Why this and not a bar item:** every remaining parked-vertical (c) item waits on a founder or product call (agent_investor CMA spends metered ATTOM credits; STR cleaning turnovers; mobile_home pad, split and billback). So the lane moved to the brief's fallback: ratchet reductions inside parked-vertical code with behaviour kept identical. This targets no ledger item and claims no status change.

**What changed (draft PR):** `server/routes-contractors.ts` (fix_and_flip FF-3, contractors and 1099-NEC). The two payment-total reads in `recomputeContractorTotals` and the two 1099-NEC batch queries now pass a row type to `db.execute<Row>()`, the repo's precedent (`server/routes-admin-audit.ts`, `server/websocket.ts`). The batch row's `address` takes the `contractors.address` column's own jsonb type, so it is not widened. Six `: any` and four `as any` go away.

**Ratchets, measured in the same commit by `node scripts/ratchet.mjs --measure`:** colon-any 1204 -> 1198, as-any 878 -> 874. No baseline raised.

**Proof the behaviour is identical:** `ts.transpileModule` of main's file and the branch's file emit byte-identical JavaScript. The three existing contractor and 1099-NEC test files pass (34/34). Putting back one `: any` or one `as any` fails the ratchet gate at the new baseline.

**One cast kept, on purpose:** the generate route hands `r.address` to the PDF as `Nec1099Address`. The jsonb's fields are all optional and eligibility checks `line1` only, so a narrower type would need a behaviour change. The cast says what was always passed; it is not `as any`.

**Finding for the founder (not changed here):** a contractor whose stored address has `line1` but no city, state or ZIP passes both the preview's "ready" check and the generate route's eligibility filter. `addAddressBlock` in `server/services/form1099NecPdf.ts` then prints the line `undefined, undefined undefined` on the recipient block of the 1099-NEC. The surface is withheld today behind `requireQualified1099Output("1099-NEC")`, so no form has gone out this way. The change I'd make, in a separate PR on your word: count a missing city, state or ZIP as "missing address" in the preview and leave that contractor out of generation, the same way a missing `line1` is treated now.

**Not in this PR:** `server/routes-bid-estimates.ts:377` keeps its `pdfParseMod: any`. Looking at it turned up a real fault, not a type question: the installed pdf-parse 2.4.5 has no default export and is not a function (`Object.keys(await import("pdf-parse"))` lists `PDFParse` and the exception classes only). So `pdfParseMod.default ?? pdfParseMod` is the module object, the call throws inside the parse's `try`, and every bid PDF upload is answered as an unreadable file. The unit test mocks pdf-parse with a default function, which hides it. The fix is a separate draft PR: read the text with `new PDFParse({ data }).getText()`, as `server/services/mail/mailLane.ts` and the signature tests already do.

**Next:** the bid PDF fix above, then a built-but-unwired hunt across the ten parked verticals, reported here and never deleting anything.
