## 2026-12-31 — The mail composer mails who and what the customer chose, and says when mail did not go

**What was wrong.** Editing the company or street of a verified return address left it "verified", and the browser could send that word itself. "States" matched where the owner lives, so an owner in another state was left out of a mailing about their land, and saved buyers were mailed. A mailing with no message could be queued and paid for, and picking a template did not change the message. "Mailed recently" read the last contact of any kind, and campaigns could not see what the composer had mailed. A mailing that failed disappeared from the In-flight list and nobody was told; one still on hold read "sent" and could only be cancelled from the page that made it.

**What changed.**
- A return address is verified only for the exact words that were checked. Changing the company or any address field makes it a draft again and clears what the check found; a nickname or the default tick does not. The status is never taken from the browser. If the address is edited while a check is running, the result is not stored.
- A mailing now remembers the return address it was queued under. If that address was changed and the new one is not verified when the hold ends, the mailing fails, nothing is printed, and its credits go back.
- "Land is in" reads the parcel with the shared rule in `shared/leads/parcelState.ts`. "Owner lives in" is its own filter. Buyers are left out unless ticked. The price, the preview and the mailing use one query.
- Send is off until there is a message, and the server refuses an empty one. Use puts the template's text in the message box. The Compare button and the promise to save a template are gone.
- "Mailed recently" is one rule, `leadsMailedSince` in `server/services/preMailDedupe.ts`. It reads both mail tables and serves the composer and campaigns. The customer can leave those people out.
- A failed mailing stays in In-flight with its reason. The reason is a sentence of ours; a provider's raw answer or an error of ours stays in the record and the log. It says the credits came back only when the ledger shows it. A held mailing says when it leaves and can be cancelled there. A cancel that loses the race with the send worker is refused and refunds nothing.
- The team is told, in the app and by email, when a mailing or part of one does not go out. The new switch is "A mailing didn't go out".

**Proof.** `tests/unit/mailComposer.realdb.test.ts` runs the real routes and send worker on a real database; `tests/unit/mailComposerScreens.test.tsx` renders the real screens. They hold 40 and 27 tests, and all pass. Twenty-four deliberate breaks were made one at a time, and a test caught each. The tests around it: 7177 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Land whose state we do not know is left out of a "land is in" mailing. The screen says so.
- A mailing still on hold counts as mailed recently.
- A mailing queued before this change has no return address recorded, so it is judged by the mail lane alone.
- "Draft for me" is still a stub, and there is still no place to save a template.
- The composer does not skip addresses the post office returned mail from. Campaigns do.
- A mailing where everyone opted out during the hold is marked cancelled, with no notice.
- Letters on RangeMeridian mail are charged as they print, so their card says nothing about credits.
