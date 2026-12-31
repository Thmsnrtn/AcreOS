## 2026-12-31 — A reply stays with the person it was written for, and tasks can be edited, reopened and repeated

**What was wrong.**

- In the Inbox, one reply box served every message. A reply typed for one seller, or drafted by Pax, was still in the box when another message was opened, and Send mailed it to that other person. Text messages did the same, and so did the Mail tab.
- The same fault was on other screens: team chat, support cases, a payment on the rent ledger, a stay on Bookings, and pages for one record (`/leads/1` to `/leads/2` kept a half-typed note).
- A task with no due date could not be saved after an edit, and a due date could not be taken off. The edit form said it could change the status and had no status field.
- On "All channels", the Unread, Starred and Archived tabs listed every text conversation. Texts have none of those states. An open email's Star and Mark read buttons could say the wrong thing.
- A monthly task on the 31st moved to the 28th in February and stayed there. A repeating task with no due date counted from the day in UTC. Reopening a repeating task and completing it again made a second copy. Completing one through Pax made no next one.
- The task form was rebuilt when the page redrew, so a first click on one of its lists could do nothing.

**What changed.**

- Each conversation keeps its own unsent words in memory while the page is open (`client/src/hooks/use-drafts.ts`). A Pax draft that arrives late goes to the message it was asked for, and never replaces words typed meanwhile. A reply on its way can't be sent twice.
- Pages for one record start clean for the next record (`ProtectedRoute` in `App.tsx`). The rent ledger and the stay form do too.
- The open email is read on its own, so its buttons say what is true now. If that read fails, the page says so.
- Unread, Starred and Archived list email only, and an empty one says texts are under All. The SMS tab lists texts as before.
- An emptied due date is saved as no date. The edit form has a Status: Pending, In progress, Completed or Cancelled. The task edit route refuses any other.
- A repeating task is followed once, however often it is reopened and completed. The next one is made when it is completed on the Tasks page or by Pax.
- Monthly dates go 31 Jan, 28 Feb, 31 Mar. The day is remembered in the next date the task already stores, so there is no new column. "Today" is the organization's day.

**Proof.** The real Inbox, Tasks, Rent roll, Bookings, support and team chat screens are rendered over a stand-in server. The task and inbox routes and Pax's task tools run on a real database. New: `draftsStayWithTheirConversation.test.tsx`, `tasksEditReopenAndRepeat.realdb.test.ts`, `recordPagesStartClean.test.tsx`; six existing test files grew. 31 deliberate breaks, each caught; one was missed at first, and its test was made stricter. The tests around it: 11605 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Not looked at in a real browser.
- Unsent words are lost on leaving the Inbox, or on leaving its Team or Mail tab.
- A monthly task that already slid to the 28th stays there until someone sets its date again. A yearly task on 29 February moves to the 28th and stays.
- If the next copy of a repeating task was deleted, completing the old one again makes it again.
- An overdue repeating task's next date counts from its due date, not from today, so it can also be in the past.
- Two routes no screen calls complete a task without making the next one: `PUT /api/tasks/:id/complete` and `POST /api/bulk/tasks/complete`.
