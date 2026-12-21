## 2026-12-21 — recall_facts is off the external MCP surface (founder ruling 15), and the public tool list says what the endpoint serves

Cloud lane. Founder ruling 15 came via desk comment 7920873362 on #1043 ("14 and 15 address as recommended").

**The ruling.** Remove `recall_facts` from the MCP external allowlist. It stays fully available inside Pax, where a signed-in user exists, and its internal registration is untouched. Ruling 5 makes Pax recall user-scoped: a fact is recalled for the person it was remembered for. An API key is not a person, so an external agent has nobody to recall for.

## What changed

- **`server/mcp/safeIntents.ts`.**
  - `recall_facts` is removed from `EXTERNAL_ALLOW`, with a comment that cites the ruling.
  - It is also removed from `NULL_SCOPE_REQUIRES_ALL`. Unreachable from the allowlist, the entry would be dead and would read as if the tool were still gated rather than gone.
  - The doc comment now says three null-scope intents, not four.
  - This file is the one chokepoint: `server/mcp/streamableHttp.ts` builds `tools/list` from `listExternalSafeIntents()` and refuses `tools/call` through `isExternalSafeIntent()`. Nothing else decides what an API key reaches.
- **`client/public/.well-known/llms.txt`, regenerated with `scripts/generate-llms-txt.mjs`.**
  - This is the public discovery file that tells other AI agents which MCP tools exist. On main it was stale: it listed **34** tools, including `remember_fact`, `spawn_subagent`, `search_gmail`, `get_stripe_customer`, `propstream_*` and `run_comps*`. The endpoint has refused all of those since the positive-allowlist directive of 2026-09-29.
  - The generator derives the list from the live surface, but its `--check` mode runs in no workflow, so the file drifted unseen. Regenerated, it lists the **15** tools the endpoint actually serves.
  - `ai-plugin.json` was already up to date.
  - This removes false claims from a public file and adds none.
- **`tests/unit/mcpExternalAllowlist.test.ts`.** This test pinned `recall_facts` in the exact reviewed list. I rewrote that pin to the new truth rather than deleting it:
  - the exact list no longer has it;
  - the null-scope loop drops it;
  - a new case asserts it is in the catalog, not external, and not satisfiable by a key holding every read scope.

## Proof

**New `tests/unit/recallFactsIsNotExternal.test.ts` (11 tests).** It runs against the real registry and the real dispatcher, with no fixture intents. The population is every place an external agent learns or reaches the tool list:

- **`tools/list` at the endpoint**, given a key holding every public read scope, does not list it.
- **`tools/call` by name** answers method-not-found, exactly as for a tool that does not exist.
- **The external rule:** `isExternalSafeIntent` and `keyMaySatisfyIntent` both refuse the real intent.
- **Inside Pax:**
  - the intent is still registered with a handler and is still in `toolDefinitions`;
  - every role that has the memory tools still gets it from `getToolsForRoleFromRegistry` (executive, assistant, acquisitions, underwriting, marketing, research);
  - it is still in `PAUSE_SAFE_TOOLS`.
- **The public file:** the `llms.txt` tool section lists exactly `listExternalSafeIntents()`, no more and no fewer, and its heading count matches. A vacuity check refuses an empty or reworded section. This is the pin the generator's uncalled `--check` never provided.
- **The other two MCP servers** (`server/mcp/index.ts` stdio and the legacy `server/mcp-server.ts`) register fixed tool sets. The test checks, with comments stripped, that neither names a memory tool.

**Mutations: 5 of 5 red.** I restored each one; `git status` shows only the intended files.

| # | Mutation | Result |
|---|---|---|
| M1 | main's `safeIntents.ts` | 7 failed |
| M2 | name back on the allowlist only | 6 failed (the call is refused as forbidden, not unknown) |
| M3 | main's `llms.txt` | 1 failed |
| M4 | `recall_facts` dropped from the Pax memory roles | 1 failed |
| M5 | stdio server names it | 1 failed |

**Other runs.**
- Neighbours `mcpStreamableHttp` and `appIntentRegistry`: green, 44 of 44 together with the two files above.
- `npm run check`: rc 0 (all steps; test typecheck 148 = baseline 148).

## Not done / for the desk

- The generator's `--check` is still in no workflow. The new test replaces it for the tool list. The prose around the list still drifts only if someone edits the generator without running it, and that is the generator's own output.
- #1570 (ruling 5, user-scoped recall) touches `server/ai/tools.ts` and `memoryRecall.ts`, not the files here. The two compose without overlap.
