## 2026-12-31 — A call or auction result saved without signal keeps its own time

**What was wrong.** A call or an auction result logged without signal is kept on the phone and sent later. The server dated it when it arrived. A call made on Friday and sent on Monday showed as Monday's, and a lot won at a sale without signal got a certificate dated the day the phone reconnected, which moves its redemption deadline. A save could also be recorded twice: if the server saved it but the answer was lost, the phone sent it again as if it were new. And when the server said "still working on this one", the phone read the wrong field and dropped the save as refused.

**What changed.**
- The phone sends how long a save waited, not a time of day, so a phone with a wrong clock still dates it right. The server believes at most 60 days.
- The call, any reply logged with it, and the lead's last contact are dated when the call was made. An older call never moves the last contact back.
- An auction result is dated when it was made, and a win's certificate starts on the day of the sale.
- A save carries one key from its first try. Logging a call and logging an auction result both use it, so a save sent again is recorded once.
- "Still working on this one" keeps the save for another try.

**Proof.** Nine tests on a real database, over HTTP, and three more on the phone's own worker. 13 deliberate breaks were made and each one failed a test. The tests around it: 6798 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The repeat guard remembers a save for 24 hours. A save recorded by the server whose answer was lost, then sent again more than a day later, would be recorded twice.
- Moving a conversation while offline is not dated: the last change to arrive wins.
- A win kept overnight is checked against the county's rules as they stand when it arrives.
- Not tried on a real phone.
