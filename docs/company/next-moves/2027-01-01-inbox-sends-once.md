## 2027-01-01 — An Inbox reply with no answer is not sent twice

**What was wrong.** When the connection dropped, the server restarted or a send took more than 30 seconds, the Inbox said "Couldn't send reply" although the email may have gone out. Pressing Send again emailed the seller a second time, and if the cut came between sending and saving, the first reply never showed on the lead's thread. Texts from the Inbox had the same fault. Two smaller ones: Tax readiness told lenders to look under Finance for an annual interest report no menu leads to, and the file of ticked properties let a cell that starts like a formula run when it was opened in a spreadsheet.

**What changed.**
- An emailed reply and a text each carry one key for the words being sent, and keep it until the words change. Send pressed again after a lost answer finds the first try instead of sending a new one.
- With no answer, the page says "We didn't hear back. Your reply may have been sent" and keeps the words.
- When the server can't tell whether the first try went out, it does not send again. The page asks "Send it again?" and says the seller may get it twice; only a yes sends it.
- A reply found to have gone out already is put on the lead's thread if it was missing, and is written once in the account's history.
- A plain refusal still says why, and can be pressed again once that is fixed.
- Tax readiness links to the annual interest report and says it covers the notes you wrote, not the ones you bought.
- The ticked-properties file marks formula-like cells as text, as the leads and deals files already did.

**Proof.** The server half runs through the real route and a real database with only the hand-off to the mail company replaced; the page half runs the real Inbox over a stand-in server. 17 deliberate breaks were each caught by a test. The tests around it: 3476 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A text the phone company took but whose answer never reached the server is reported as not sent, and pressing Send again sends it again. Only the answer lost between the server and the page is covered.
- A text's key is remembered by the running server, so a restart between the two presses forgets it. An emailed reply's key is kept in the database.
- The annual interest report leaves out notes that were bought.
