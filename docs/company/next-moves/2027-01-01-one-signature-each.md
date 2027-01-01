## 2027-01-01 — One person signs a document once

**What was wrong.** When you sign your own document in the app, a second signature from you was refused only if the signer list had your email. A list that names you with no email let you sign again.

**What changed.**
- The check reads the signatures already on the document, so the same account can't sign twice however it is listed.
- Once everyone listed has signed, the document takes no more signatures, and the day it was completed stays as it was.

**Proof.** Real routes and database. A test was also added for refusing to sign an archived document, which the audit of the signing change found untested. 3 deliberate breaks were each caught by a test. The tests around it: 1377 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A signer listed by name with no email is matched by that name alone.
