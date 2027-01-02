## 2027-01-01 — A signature in the app counts for the person signing it

**What was wrong.** A document signed in the app under a name that wasn't on its list of signers was saved, counted for nobody, and then stopped the same person from signing properly. Someone who had already signed by link could sign again in the app when the list held their name and no email.

**What changed.**
- The name has to be on the document's list. If it isn't, nothing is saved and the message says to sign with the name as it is listed.
- A signer listed by name alone can sign in the app only when that name is their own or their company's. Anyone else gets a signing link, as before.
- Having signed by link counts in the app too, so the second one is refused.

**Proof.** `documentsComeBackFromSigning.realdb.test.ts` runs both signing routes on a real database: own name, company name, filing name, another signer's name, a name that isn't listed, link first, and the same email in other letters. 9 deliberate breaks were each caught by a test. The tests around it: 1382 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A company listed under a name that is neither its account name nor its filing name has to sign by link.
- No page calls this route today; the documents page sends signing links.
