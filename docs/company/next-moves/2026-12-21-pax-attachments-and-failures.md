## 2026-12-21 — Pax reads what you attach, and says why when it cannot answer

### What was wrong

- **Attached files did not arrive.** Files from the side rail were refused by the server for a missing field. Pictures from the Pax page were dropped. A PDF was passed to Pax, and saved in the knowledge base, as raw file bytes. Both composers offered 10 MB while the server refused anything over 1 MB.
- **A failed answer hid its reason.** The rail printed "How can I help?" over it, the Pax page showed nothing, and the typed question was gone. Someone told to wait until tomorrow never saw that.
- **The microphone could not work.** Voice input and call-recording transcription sent audio to the chat provider, which does not transcribe. A call recording was then saved as "[Transcription placeholder - no audio available]" at full confidence, or would have had its speakers guessed by turn.
- **Stripe payment links made by Pax were malformed.** The product name went out as a JSON string in a form field. Stripe expects a bracketed key there, as every other Stripe call in this repo sends. Stripe was not called to confirm the refusal.
- **An @-mention reached Pax without the record's id**, so it could open the wrong record or none.
- **"Enable image mode"** on the Pax page did nothing but change the placeholder.

### What changed

- One set of rules (`shared/pax/attachments.ts`) decides what may be attached, used by both composers, the knowledge base, projects and the server. Text, CSV, Word and PDF files are read as text; pictures go to the model as pictures. Anything else is refused by name with a way forward ("Save it as a CSV and attach that"). A scanned, damaged, empty or mislabelled file is refused in words before the turn is counted or charged.
- Up to 5 MB of files per message, 3.5 MB per picture. The three routes that carry files take 8 MB, which fits that once encoded. The rest of the app keeps its 1 MB limit.
- A file with no typed words is sent with "Please look at the attached file."
- File contents are marked as data for the model, and the reply checker now knows what the file said, so "your file lists 12 leads" is no longer withheld.
- Both composers show the server's reason, with its link when it has one, and put the question, files and mentions back. A stream that ends without finishing says so. The raw exception text no longer reaches the customer mid-answer.
- All transcription goes through `server/services/audioTranscription.ts`. Without `OPENAI_API_KEY` the route answers 503 in words and the rail does not offer the microphone. A call with no transcript is left as it was; speakers are "Unknown"; talk ratio stays unknown without speakers.
- The payment link sends `product_data[name]`.
- A mention carries its id after the server checks the record belongs to the organization. Any other mention is dropped.
- The image mode button is gone.

### Proof

- 63 new tests, all passing: attachment rules (16), what the model receives, against a real database (7), both composers rendered (26), transcription (11), payment link (1), failure answers (2).
- Mutations: the old behaviour was put back 32 ways, one at a time. Each turned its test red and was then restored.
- 142 existing and new test files that name the changed files: 2,274 tests passed.
- Ratchets lowered to the measured counts: as-any 878 to 876, colon-any 1,204 to 1,201, ghost-fields 31 to 29.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's
- No real key was used. No transcription, model or Stripe call was made; all were stubbed.

- 2026-12-22: the side rail's picture preview is drawn from the file itself (`client/src/components/attached-picture.tsx`) instead of through a temporary link remade on every keystroke, and a failed streamed turn now logs the step it stopped at. Both came from the code scan. 3 new tests; opening the picture again on every render turns them red.

### Left open

- **Founder decision: should a turn that never got an answer count against the monthly message limit?** It still does. Nothing here changed that.
- Voice input needs `OPENAI_API_KEY` in production. Whether it is set there was not checked.
- A picture over 3.5 MB is refused, not shrunk. Many phone photos are larger.
- The knowledge base still keeps only the first 6,000 characters of a file, a project the first 8,000, and Pax is shown the first 30 rows of a CSV. Each cut is marked as cut.
- Knowledge and project files saved from a PDF before this change still hold raw bytes. They need to be removed and added again.
- Reading a PDF bid (`server/routes-bid-estimates.ts`) calls the PDF library in a way its installed version does not support, so a real PDF appears to be answered as unreadable. Its tests replace the library, so they do not show it. Not changed here.
