## 2026-12-21 — Email and text campaigns can be sent, and leads can be enrolled in a sequence

### What was wrong
- A customer could write an email or text campaign and press Activate, and nothing ever went out. Both send routes were complete and nothing on screen called them.
- A customer could build a drip sequence, but no lead could be put into it. The form offered "When new lead is created" and "When lead stage changes", and no code read either one. Every sequence stayed at "0 enrolled".
- Four faults were waiting behind that:
  - `{{propertyAddress}}` was filled with the owner's mailing address.
  - An "if responded" step could never send.
  - A crash part-way through a run could leave earlier enrollments stuck.
  - A refused send (for example, no email account connected) used up the step, so a sequence could reach "completed" having sent nothing.
- An enrollment that paused, including one paused because the owner replied, disappeared from the list and could not be resumed.

### What changed
- **Send email / Send texts** on the campaign: choose leads, confirm, see the result. The confirm step says it really sends and shows the message and the cost. The result shows how many were sent, what the server charged, who was skipped and why, and what failed, in the server's own sentences. No send rule changed: the campaign send handlers were not edited.
- The send goes out in short requests (10 emails or 5 texts), because one request is cut off at 30 seconds and texts go out one per second. A lost connection is reported as unknown. Trying again repeats the same request key, and the server skips leads it recorded as sent.
- Activating a campaign now says that nothing has been sent.
- **Enroll leads** on a sequence uses the same picker. The confirm step lists the steps that will go out. The route now also refuses a sequence that is off or has no steps, and a lead who is already in it but paused.
- The two unread triggers are no longer offered. Sequences saved with one show "(not automatic)". The fact Pax quotes and its test say the same.
- The four faults above are fixed. A step that cannot be filled or is refused pauses the enrollment with the reason. A daily email limit waits by itself.
- A reply still pauses a sequence, unless the next step that applies is "if responded". That step then sends, and the sequence pauses after it.
- One run now stops starting sends after 40 seconds. Its lock lasts 55, and a run that outlived it could have let a second machine send the same steps again.
- Paused enrollments stay in the Enrollments tab with the reason and a Resume button.

### Proof
- 38 new tests in four files: the real send dialog wired to the real send handlers (13), the real processor (12), the real sequences screen (8), and the enroll route on a real database (5). The email and text senders are stubs. Nothing was sent.
- 20 mutations, one per rule, each put the old behaviour back and turned a test red. All were restored.
- Neighbour tests for campaigns, sequences, Pax facts, consent, forms and lead lists pass.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
- **Founder:** should a new lead or a stage change enroll leads on its own, and should that include bulk imports? One 5,000-row import would start 5,000 drips. Not wired.
- A campaign's "Total sent" counts email and text sends through #1601, which is on main since this branch started.
- Saving an edited sequence deletes its steps and adds them again. An enrollment that comes due in that moment finds no step and is marked completed. This is older than this change and now matters more.
- Enrolling is one request per lead.
- "Select all" covers one page of 50 leads at a time.
