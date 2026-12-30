## 2026-12-28 — A CSV saved by Excel imports, and names keep their accents

**What was wrong.**

- Excel on Windows saves "CSV (Comma delimited)" in windows-1252. Every import assumed UTF-8. If an accented letter came in the first 512 bytes, the server refused the file: "Unable to determine file type". If it came later, "Peña" was stored with a broken character, and letters would have printed it.
- The lead sheet, the tax-list, certificate, auction, note-tape and booking imports read the file in the browser, so they garbled it wherever the letter was.
- The notes import preview cut a quoted name at its comma ("Smith, John"), so every later column in the preview showed the wrong value. The import itself was right.

**What changed.**

- `shared/csv/decodeCsvText.ts` is the one place a picked file becomes text. It reads UTF-8, windows-1252 and Excel's UTF-16 "Unicode Text". One damaged byte in a UTF-8 file costs that character only. All seven browser imports, the server's imports and the chat's attachments use it.
- The upload check accepts the same three as text. Binary content is still refused.
- The notes import preview uses the shared CSV reader.
- The tax-list and notes imports say so when a file can't be read. They did nothing.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

**Proof.** `tests/unit/csvKeepsAccents.test.ts` uploads a windows-1252 file through the seven import routes with the real upload check, and lists every place in the code that reads a picked file, so a new one that skips the rule fails. All 10 deliberate breaks were caught. The 145 test files that touch the changed code pass. One needed its stand-in file to have bytes, because the page no longer reads `text()`. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Names already stored with a broken character are not repaired; the original letter is lost.
- Excel's "Unicode Text" separates columns with tabs. The letters are right, but the imports split on commas, so it still has to be saved as CSV.
- Files from a Mac's older "CSV (Macintosh)" option use a fourth encoding and are read as windows-1252, so their accents come out as other letters.
