## 2026-12-31 — The weekly email counts the week's own sends and replies

**What was wrong.**
- The weekly email's "Sent" and "Responded" added up everything every campaign had ever done, under a one-week heading. One mailing of 500 read as 500 sent in every email after it.
- In setup, deleting the last letter of the workspace name put the old name straight back, so it could only be typed over.
- When a long import stopped part-way, the message always said importing the same file again was safe. Only rows with an APN are recognised as already imported, so following it added the rest twice.

**What changed.**
- `campaignActivitySince` (`server/storage/campaignReplies.ts`) counts pieces and messages that went out in the period, and leads whose reply was logged in it. Both come from the dated records the reply figures already use.
- The digest no longer carries a response rate. Most replies in a week answer something sent before it, and nothing read the figure.
- The workspace name is filled in once.
- The import message says the same file is safe only when every imported row had an APN. Otherwise it says which rows to take out first and how many would double.

**Proof.** The weekly counts run against a real database, with a send and a reply on each side of the week. The other two are rendered and used in tests. Eight deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. The tests around it: 1534 passed. CI runs the rest.

**Left open.**
- An email or text whose delivery record could not be written (the send itself worked) is in the campaign's total but not in the week's count.
- A mail piece counts from when its record was made, which is the moment it was handed to the printer.
