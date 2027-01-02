## 2026-12-28 — Four rules for sharing work with a team

Four founder decisions from 2026-12-28.

**What was wrong.**

- Anyone on the team could rename or delete a view a teammate had shared.
- An @mention in a team chat notified people who were not in that chat (only teammates limited to their own leads were kept out), and mentions in chats and comments still notified people who had left the team.
- Two of the three skip-trace routes did not ask for the permission that covers personal details. Only the third did.
- A teammate limited to their own leads could see team inbox mail from an address that matches no lead.

**What changed.**

- A shared view is changed or deleted only by the person who made it. If they have left, an owner or admin can. The Delete button shows only to someone who may use it.
- A chat mention notifies people in that chat, and the author is told who was not reached. Mentions reach current team members only.
- All three skip-trace routes ask for `tenant_pii_write`.
- Mail that matches no lead is hidden from limited teammates, in the inbox and from Pax. Owners and admins still see it.

**Proof.** The rules are tested through the real routes, most of them against a real database. Thirteen deliberate breaks each fail a test; one of them, a view made by someone since switched off, needed a new case. All 58 neighbouring test files pass (904 tests). `npm run check`: rc 0.

**Left open.**

- A limited teammate who gets a reply from an unknown address won't know it arrived. An owner or admin has to link it to a lead.
