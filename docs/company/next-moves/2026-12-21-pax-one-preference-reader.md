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

## Founder ruling 5: fact recall is user-scoped

Desk comment 7912382250 (Tom directly, 2026-12-21) ruled the second `recall_facts` observation above: **Pax recall is user-scoped.** A recall with no category must not return another person's `pax_memory`, support history included. This branch now carries that ruling.

- **`server/services/pax/memoryRecall.ts`** gains `recallFacts({ organizationId, userId, category?, query?, limit? })`, the one fact reader.
  - It reads only the asking person's rows: org AND `user_id` AND unexpired, plus the optional category and key search.
  - With no person it returns nothing.
  - Newest first (`updatedAt`, then `id`), limit clamped to 1..50, default 10.
- **`server/ai/tools.ts`.**
  - `recall_facts` calls `recallFacts` with the signed-in person and no longer reads `pax_memory` itself. Its description now says it returns only this person's own memory. Its `paxMemoryReadsAreCanonical` register entry is gone, because `tools.ts` no longer reads the table.
  - `remember_fact` writes under the signed-in person. It used to write every fact under the literal `"pax"`, which no person-scoped read could ever return. With no person signed in it refuses ("Nothing was remembered … a memory belongs to the person who gave it") and writes nothing.
- **`tests/unit/paxRecallFactsNewestFirst.realdb.test.ts`** is rewritten to the new truth rather than deleted. Its rows now belong to one person, who is the one asking.

**Proof.**
- **New `tests/unit/paxRecallIsUserScoped.realdb.test.ts`** (5 tests, real database). Two people in one org, an expired row, legacy `"pax"` rows and another org's rows.
  - With no category, a person recalls only their own unexpired memory.
  - A category narrows within the person's own rows.
  - With no person asking, nothing comes back.
  - `remember_fact` writes under the person, and only they recall it.
  - With no person, `remember_fact` returns the plain refusal and writes nothing.
- **Red before the change:** 5 of 5, with the reader and the tool stashed.
- **Mutations: 7 of 7 red.** Each file was restored afterwards.
  - The reader dropping the person predicate, dropping the org predicate, or keeping expired rows.
  - `remember_fact` writing as `"pax"`.
  - `recall_facts` reading `pax_memory` itself again.
  - The no-person refusal removed. This went green at first: the insert then failed on its own, which also reads as `success: false`. The test now asserts the refusal text, and the mutation goes red.
  - With no person, the reader dropping its person predicate. Removing only the early `return []` stays green, and that mutation is equivalent: `user_id = NULL` matches no row, so the read still fails closed. The guard is kept as the explicit statement of the rule.

**For the desk.**
- Facts written before this change sit under `user_id = 'pax'` and are no longer recalled by anyone. That is the ruling's effect, not a loss of data: the rows stay in the table.
- **The callers that pass no person (surveyed after the first push).** Nobody is surprised except an MCP client:
  - Chat and sub-agents pass the person, or the acting person for a helper. Scheduled tasks pass the task's saved `userId`. Approval replays pass the approver.
  - The VA loop passes no `userId`, but no VA profile offers either memory tool.
  - MCP is the one caller that does reach these tools with no person. `server/mcp/streamableHttp.ts` invokes app intents with only the key's organization, and `recall_facts` is on the external allowlist (`server/mcp/safeIntents.ts`).
  - Until this follow-up, an MCP `recall_facts` answered `success: true` with an empty list, which tells the client "this org has no memories". Nobody checked that. It now refuses ("Nothing was recalled … a memory belongs to the person who gave it"), the same shape as `remember_fact`.
  - Whether `recall_facts` should stay on the external allowlist at all, now that it can only refuse there, is a desk or founder call. It is left on.
- **The follow-up's proof.**
  - Test 3 is rewritten to the new truth: with no person the recall refuses, and nobody's memory appears in the refusal.
  - A new test pins the reader itself failing closed with no person, for any caller that skips the tool.
  - Mutations, 3 of 3 red: the tool answering empty again, the refusal replaced by a success-shaped empty, and the reader dropping both its early return and its person predicate. The last one went green at first, because the predicate string also occurs in the preferences reader and the mutation hit that one. Re-targeted at `recallFacts`, it is red in 4 tests.
  - Neighbours: every test naming `recall_facts`, `safeIntents`, `appIntents`, `paxMemory` or `memoryRecall`, 35 files / 621 tests.

## Gates
- **Stacked on M-1** (#1568, `e1e2571fc`), which has since landed. For ruling 5, origin/main `45591f765` was merged into the branch before the ruling-5 commit.
- **After the ruling-5 change and the merge with main:** the Pax memory, recall and tool neighbours pass, 14 files / 171 tests. The ruling-5 commit's own `npm run check` is in the PR.
- Neighbours: 31 files / 465 tests green.
- Own tests: `paxPreferencesOneReader.realdb` 8/8 and `paxMemoryReadsAreCanonical` 20/20.
- The first `npm run check` passed every stage up to reachability, which flagged +3 internal-only exports in `memoryRecall.ts`:
  - `PREFERENCE_MEMORY_TYPE`, `PREFERENCE_RECALL_LIMIT` and `recallPreferences` are now module-private, as is the `RecalledPreference` type;
  - reachability is back to 1193;
  - every stage after it passed (`tail_rc=0`).
- The pre-commit hook ran on the commit.
- **Ruling-5 gate note:** `lint:ghost-fields`' vacuity floor `castsInScope` is lowered 460 → 450. Moving the fact read into the canonical reader took `recall_facts`' `(f.value as any)?.content` cast with it, so the measured in-scope population is 459, one below the old floor. The ratchet's note names the change, as its own rule requires.
- **The same move lowers two count ratchets in this commit:** `as-any` 886 → 885 and `colon-any` 1214 → 1213. The removed `conditions: any[]` went with the hand-built read. Both were measured by `node scripts/ratchet.mjs`. #1590 lowers `colon-any` too (1214 → 1210), so whichever lands second recounts.
