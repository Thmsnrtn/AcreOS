## 2026-12-18 — The Letter shows what was held for you (and the Decisions banner can render)

**What landed (branch `claude/letter-away-held-1797700000`, stacked on #1483):**

**Defect found.** `server/services/founderAway.ts` said "THE LETTER calls this" for `awayStatus()` and `heldForFounder()`. Nothing in the Letter called either: built but unwired.

The one reader, the Decisions door's banner, was gated on `data.away.away`, and that can never be true for a founder request. `requireClerkMFA` records an `mfa.pass` audit row for the founder before any `/api/founder/*` handler runs, and `awayStatus()` reads that row as the freshest activity. So any founder surface always receives `away: false`. Cards held while the founder was gone stayed invisible when they came back.

**Fix.**
- **One projection:** `heldForYouLines(away, held)` in `shared/decisions/awayPosture.ts`. It lists the held queue whenever it is non-empty. It adds the "you've been away N days" sentence only when the posture really is away, which only the briefing email can see. A failed held read (`null`) says "not measured", never "nothing held".
- **Types:** `HeldItem`, `HoldingSubsystem` and `HeldForFounder` moved into the shared module; `founderAway.ts` re-exports them.
- **Route:** `GET /api/founder/letter/held` (`isAuthenticated`, `requireFounder`) returns `{ away, held }`.
- **Letter:** `LetterHeldForYou` is mounted on the Letter after the self-test.
- **Decisions door:** the banner renders through the same function whenever something is held or the read failed.
- **7am briefing:** adds the same paragraph and feeds it to the narrative prompt.

**Proof.**
- `tests/unit/letterHeldForYou.test.ts` covers the projection, adoption, population and the email behaviour.
- `tests/unit/letterHeldForYouRender.test.tsx` mounts the real Letter section and the Decisions section with `away: false` plus held cards, and reads the DOM.
- Eight mutations, all red: banner re-gated on the posture, projection gated on away, null shown as nothing, the Letter stating its own count, the route not founder-gated, the Letter unmounted, the email dropping the line, the email reading since last activity while present.
- Neighbouring tests: 229/229.
- Founder bundle: 2308 KB of 2310 KB.

**Next:**
- The founder bundle has 2 KB of headroom. The next Letter section needs a cut first; don't raise the ceiling.
- Stacked on #1483, so retarget to main after #1483 lands; CI runs only then.
