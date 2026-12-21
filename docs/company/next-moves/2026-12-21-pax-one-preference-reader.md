## 2026-12-21 — Pax reads user preferences through one reader (RW-P2 M-2)

**Lane:** cloud lane. **Draft PR**, never undrafted by me. Stacked on M-1 (calibration read by key). Desk GO 7901123722 on plan 7900867665.

**What was wrong.**
- **D2.** A preference a person tells Pax in support is written to `pax_memory` by `supportAgent.ts`. The chat prompt never read `pax_memory`: `loadUserPreferenceContext` in `executive.ts` read `agent_memory` only. So a preference stated in support never reached the chat answer.
- **D1, preference half.** That reader took the org's first 50 `agent_memory` rows of every type, then filtered them to `preference`. The quality scorer and the other agents write many more rows than preferences, so the org's preferences fell off that first page.
- Remembered text reached the system prompt raw, outside the untrusted envelope that knowledge files and tool results already use.

Proved red on main: main's reader logic fails 5 of the 8 tests below.

**What changed.**
- New `server/services/pax/memoryRecall.ts`:
  - `recallPreferences({ organizationId, userId })` reads the acting person's unexpired `pax_memory` preferences, by importance and then recency, and the org's `agent_memory` preferences, by use and then recency. Both reads are filtered by type in the query, at 25 rows each.
  - `buildPreferencePromptBlock` formats them inside `wrapUntrusted(…, "memory:preferences")`, under the same header Pax already knew. It never throws, and it logs a failed read.
- `executive.ts`: both prompt builders call `buildPreferencePromptBlock({ organizationId: org.id, userId })`, and `loadUserPreferenceContext` is deleted.
- No schema change, no migration, no data movement, no client surface.

**Proof.** `tests/unit/paxPreferencesOneReader.realdb.test.ts` (8 tests, on a real database):
- a preference told to Pax in support reaches the chat prompt (D2);
- org-level preferences still arrive, and 60 newer, higher-use rows of other types do not crowd them out;
- a colleague's personal preference is not this person's;
- another org's preferences never arrive;
- an expired preference is skipped and an unexpired one kept;
- issue history and tried fixes are not preferences;
- remembered text arrives inside the untrusted envelope;
- with no person, only org-level preferences are read.

**Mutations: 7 of 7 red** against the reader, plus 6 of 6 against the gate below.
- M0: main's reader logic (5 red).
- M1: drop the person predicate.
- M2: drop the org predicate on `pax_memory`.
- M3: drop the expiry predicate.
- M4: drop the type predicate on `pax_memory`.
- M5: drop the untrusted envelope.
- M6: drop the type predicate on `agent_memory`.

Each file was restored and confirmed with `cmp`.

**The population gate.** `tests/unit/paxMemoryReadsAreCanonical.test.ts` reads every non-test `.ts` file under `server/ai` and `server/services/pax`: 39 files, with a floor of 39. It finds any read of `pax_memory`, `agent_memory` or `pax_user_context` in these shapes:
- Drizzle `.from(…)`, under its own name, an alias, or a namespace prefix;
- the relational query API;
- raw SQL `FROM` or `JOIN`;
- the `getAgentMemories(` facade.

Only files on its register may read. Each registered reader has a vacuity check, there is a canary per shape, and a write is not a read. There is exactly one exemption: `supportAgent.ts`, which is Duet's file and still reads directly until D3. The gate also pins that both prompt builders call the canonical reader.

Gate mutations, all red:
- G1: a prompt builder stops calling the reader.
- G2: a second `getAgentMemories` read in `executive.ts`.
- G3: a raw `.from(agentMemory)` in `executive.ts`.
- G4: a destructured dynamic import.
- G5: a namespace read.
- G6: the registered `tools.ts` read renamed away (vacuity).

**What the gate found.** The first version resolved a table only through a static `import { … }`. G4 and G5 stayed green: a destructured `await import("@shared/schema")`, a shape `executive.ts` itself uses, was invisible to it. Widening the gate surfaced one read nobody had listed. `tools.ts` `recall_facts` reads `pax_memory` as `pm`. It is now on the register as a fact read, not a preference read, and left unchanged here. Two things about it go to the desk rather than into this slice:
- it orders by `updatedAt` ascending, so it returns the org's **oldest** ten facts;
- with no category it reads every person's `pax_memory` rows in the org, including other people's support history, into the asking person's answer.

**Not in this slice.** D3 (`recall_user_memory` keyed on `org.ownerId`) sits with Duet, which owns `supportAgent.ts`. M-3 (`paxMemoryTriggers`) is held with Tom.

## Gates
- **Stacked on M-1** (#1568, `e1e2571fc`); this branch is that commit plus M-2.
- Neighbours: 31 files / 465 tests green.
- Own tests: `paxPreferencesOneReader.realdb` 8/8 and `paxMemoryReadsAreCanonical` 20/20.
- The first `npm run check` passed every stage up to reachability, which flagged +3 internal-only exports in `memoryRecall.ts`:
  - `PREFERENCE_MEMORY_TYPE`, `PREFERENCE_RECALL_LIMIT` and `recallPreferences` are now module-private, as is the `RecalledPreference` type;
  - reachability is back to 1193;
  - every stage after it passed (`tail_rc=0`).
- The pre-commit hook ran on the commit.
