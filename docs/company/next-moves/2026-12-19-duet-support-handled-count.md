## 2026-12-19 — The Letter counts support tickets handled without the founder, from real rows (duet lane, starter task B)

**What shipped (draft PR, duet lane):** `customerSupportAutoResolver.getResolutionStats` is gone. It had no production caller, counted messages by agent name, and returned `escalatedToFounder: 0` for every period. The count now lives in the Letter's existing "this week" report.
- `projectSupportHandled` (`shared/outcomes/founderWeek.ts`) is the one implementation. Its production caller is `computeFounderWeek` → `GET /api/founder/letter/week` (existing route, `requireFounder`) → `LetterFounderWeek` on `/founder`. No route was added; the founderFourDoors ratchet is unchanged.
- **Handled without the founder (per week):** tickets resolved in the week (status resolved or closed) that carry Pax's own settlement stamp (`resolvedBy "pax"`, written by `ticketResolutionSettlement.ts`), whose resolution type is not a human-queue one, and that have no escalation on record at any date.
- **Escalated to the founder (per week, distinct tickets):** human-queue tickets created in the week, `support_escalation` decision cards created in the week that reached the founder (not suppressed, not absorbed by the machine), and tickets the founder resolved in the week.
- Customer orgs only (`isFounder` false or null), like every other read in the report.
- A week with no tickets reads "no data yet", never 0%. A support read that fails reads "not measured", never zeros.
- The sentence is a separate `supportHandledLines()`, rendered on the Letter only. `founderWeekLines()` and the 7am briefing email are unchanged.

**Proof:**
- `tests/unit/supportHandledWithoutFounder.test.ts` (13 cases, the projection and its sentences). The Pax stamp in its fixtures is read from the settlement writer's source, so the fixtures cannot drift from production.
- `tests/unit/letterSupportHandledRender.test.tsx` (3 cases) mounts the real Letter component with the report as the route serializes it and reads the DOM: the counts sentence, "no data yet" with no percentage, and "not measured" with no number.
- `tests/unit/supportHandledCount.realdb.test.ts` (1 case) seeds ten tickets and four cards in a real Postgres built from this repo and calls the real `computeFounderWeek`: 3 handled, 3 escalated, 50%.
- All 17 fail on main.
- Mutations, each red: drop the any-date card exclusion; count suppressed cards; count absorbed cards; accept any resolver; accept human-queue resolution types; skip founder-resolved escalation; ignore human-queue escalations; the code's stamp drifts from the writer's; empty week as 0%; unreadable read as zeros; Letter drops the block (pure and render tests). Gather reads, against the real database: card read only in the window; resolved read includes the founder's org; card read takes every item type; resolved read ignores status.
- 72 neighbouring founder and support test files pass (823 tests).
- Founder bundle: the first push measured 2,365,489 bytes against the 2,310 KB ceiling (2,365,440 bytes), 49 bytes over, failing CI's Build job. The two lines now sit in the existing founder-load list instead of a new headed block. Measured in one session, same machine, founder build only: main 2,364,722 bytes; this branch 2,365,278 bytes (+556, 162 bytes under the ceiling). No ceiling moved.

**Left as found (carries):**
- Tickets closed by the witnessed-send hand (`solene-support`) or by the customer themselves land in neither bucket. Whether either counts as "handled without you" is a founder call.
- The briefing email does not carry the line. Adding it changes what the 7am email says, so it waits for the founder's word.
- The `support_cases` table (written through `server/storage/supportOpsRepo.ts`) is not read; this count covers `support_tickets` and their decision cards only.
