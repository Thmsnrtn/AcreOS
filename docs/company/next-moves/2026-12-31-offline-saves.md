## 2026-12-31 — A text typed without signal no longer goes out by itself later, and the offline banner counts what is really waiting

**What was wrong.**

The service worker keeps saves made without a connection and sends them after
reconnecting. It chose them by the start of the address, so `/api/leads` also
caught everything under it. Without a connection, a text to a lead, a bulk
delete, a merge or a lead edit was answered "OK", shown as sent or saved, and
carried out later. A request whose connection dropped partway could run twice.
Checked in a real browser: the old worker sent the text and the bulk delete by
itself on reconnecting.

The offline banner counted a different queue that nothing writes to. It could
never say that changes were waiting or offer "Sync now", and it told people
that every change they made offline was kept.

**What changed.**

- The worker keeps four saves, each by its exact method and address: Drive
  Mode's lead, the courthouse bid result, the "you called or texted" record, and
  the phone inbox's "handled" swipe. Anything else fails and its screen says so.
- Texts and changes the old worker had already kept on a phone are dropped, not
  sent, and the app says how many and what to do. The app asks for waiting saves
  to be sent by a new name the old worker doesn't know, so the old worker can't
  send them either while the new one is still loading.
- The auction worksheet's own Bid, Won, Pass and Outbid buttons say a result was
  kept on the phone, not recorded yet. They said "logged" and "recorded", and a
  win went on to ask about a certificate that did not exist.
- A save made on a screen while the phone is offline is tried at once. It used
  to be held with a spinner and sent whenever the connection returned.
- The banner counts the worker's queue, updates as it changes, and "Sync now"
  asks the worker to send it. Offline, it names what is kept and says that other
  changes won't save.
- A kept save that is refused while the app is closed is reported the next time
  the app opens. It used to be dropped without a word.
- Drive Mode's save carries one key per tap, so a lost answer can't make two
  leads.
- Every open window downloaded 100 leads, properties and deals every five
  minutes into a cache nothing read. That is gone, the copies already stored on
  the device are cleared, and so is an unused second offline helper.

**Proof.**

Every lint and ratchet step of `npm run check` passes and the commit hook
type-checked it. CI runs the rest. New tests run the real worker file and the
real banner; a real browser run offline and back online shows the same result.
The phone-browser suite CI already runs for offline maps (`tests/e2e-offline`) now also
checks the saves: it passes on this worker and fails on the old one.
Eleven deliberate breaks of the last two fixes each fail a test.

**Left open.**

- Signing out clears the kept saves, so another person on the device can't see
  them. Nothing warns the person signing out that saves are still waiting.
- A call or text logged offline is dated when it is sent, not when it was made.
- A second copy of a logged call is possible if the server got it but the answer
  was lost.
- Not tried on a real phone.
