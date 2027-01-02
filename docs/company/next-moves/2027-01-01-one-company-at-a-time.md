## 2027-01-01 — Live updates, phone alerts and saves follow the company on screen

**What was wrong.** Live updates never connected in the app: the page looked for the person and the company in the wrong place, and its test used the same wrong shape. Once connected, they would not have followed a switch to another company. Turning phone alerts on in a second company saved nothing, while Settings still said they were on. Saves did not always follow the company a page was showing. People who had been removed were still offered as the person for a lead or a task, and when the lead was refused the screen blamed the connection.

**What changed.**
- Live updates and phone alerts follow the person and the company on screen. Switching company opens a new connection and drops what the page held.
- A phone or browser is kept once per company, for the person who set it up last. Turning alerts off in one company leaves the others on, and Settings asks the server whether this device is on for this company. Migration 0341 replaces one rule on that table with a wider one and keeps every row.
- Signing out lets the device go, and waits at most two seconds for it.
- Live connections and devices follow the team list too, on every server.
- Each change a page sends names the company the page was loaded for. If another one is open now, nothing is saved and the page says "This page was showing another company", with a button to reload. This sits in one place on each side: the page's fetch wrapper and the server's company step. A request that names no company works as before. A page does not take its company from an answer the browser kept from earlier.
- A change saved without signal waits until its own company is open again.
- Leads and tasks are offered to current teammates only. Someone removed keeps their name on what they hold, marked "(removed)". The server refuses a task for someone not on the team, and the lead screen gives the server's reason.
- Before removing someone, the window says how many open leads and tasks they still hold. Nothing is moved for them.
- Each person's own alert choices are now read correctly when a company-wide phone alert goes out. The code looked for the person under a column name the database does not return.

**Proof.** Five new test files, 41 tests, and seven more in files that were already there: the server side runs on a real database, the page side on rendered screens. 2,387 tests in the 160 files that touch this code pass. 56 deliberate breaks were made and all were caught, one of them only after its test was tightened. The tests around it: 10982 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Tasks made by a workflow, and the next one in a repeating task, can still name someone who was removed.
- The deal screen and bulk lead changes still use the older words when a person is refused.
- The direct-message list still shows people who were removed.
- A team conversation or a Pax chat already open stays on screen after a switch until it is opened again.
- Every open page now really holds a live connection. That is new load on the server, and nobody has measured it there yet.
- While a release is rolling out, turning alerts on can fail on a server still running the old version. Trying again works once it is replaced.
