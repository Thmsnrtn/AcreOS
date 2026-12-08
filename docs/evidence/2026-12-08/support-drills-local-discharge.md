# Support drills (bar item (e)), launch five: the local legs executed, and a mutation that showed the resolver legs proved nothing

**Run:** 2026-12-08, cloud lane, local execution only. No staging and no production. No message was sent, and no org was created anywhere except the synthetic fixtures the real-database test creates and removes in a local Postgres.
**Tree:** main `e1d44a841` (train dec07i). The fix below is on branch `claude/resolver-runs-only-its-scope-1796760000`.
**Database:** a local Postgres reached through `ACREOS_REAL_DATABASE_URL` (779 public tables), the same one this lane's earlier real-database runs used.
**Scope:** this is a re-execution, not a re-score. The bar's live half — a ticket filed on staging and answered by the live resolver model, measured against a ratified support clock — is **not** touched here and stays the named residual in every drill record.

## 1. Legs the drill records named as skipped or CI-discharge, now executed first-hand

| Record and leg | Was | Now (main `e1d44a841`) |
|---|---|---|
| Notes N9 drill 6, the S-1 end-to-end pin: `dsarDrill.realdb.test.ts` assertion 9 (`notes-support-drills.md:34`, `notes-support-drills-n9-def1-cure.md:111-113`) | **14 skipped**, because no repo-built database was configured | **14 passed** against a real Postgres |
| Buy-and-hold BH-DEF-1: `buyHoldSupportDrills.test.ts`, `buyHoldSupportDrillsResolver.test.ts` (`buy-hold-support-drills-bh-def1-cure.md:78`) | CI-discharge (EACCES locally) | 34 + 1 passed |
| Land LD-DEF-1: `landSupportDrills.test.ts`, `landSupportDrillsResolver.test.ts` (`land-support-drills-ld-def1-cure.md:58`) | CI-discharge (EACCES locally) | 28 + 4 passed |
| Wholesale WS-DEF-1: the four `wholesaleSupportDrills*.test.ts` files (`wholesale-support-drills-ws-def1-cure.md:95-101`) | CI-discharge (EACCES locally) | 12 + 6 + 15 + 1 passed |
| Tax T9: `taxSupportDrills.test.ts`, `taxSupportDrillsResolver.test.ts` | intermittent EACCES | 29 + 1 passed |
| Notes N9: `notesSupportDrills.test.ts`, `notesSupportDrillsResolver.test.ts` | run | 11 + 2 passed |
| Resolver gate battery: `paxSupportResolver.test.ts`, `supportResolverCalibration.test.ts` | run | 3 + 5 passed |

Total: 15 files, 166 tests, RC=0.

**The S-1 pin is not vacuous.** With the borrower check in `gdprService.eraseLeadSubject` disabled (`if (borrowerNotes.length > 0 && false)`), assertion 9 goes red. Assertion 12 also goes red as a knock-on, because the borrower lead is then erased. Restored, it is 14/14 again.

## 2. The resolver legs could not fail on the defect they were written for

Each vertical's (e) cure is a support-only `*_view` read added to the resolver's tool subset, `RESOLVER_TOOL_NAMES` in `server/ai/paxSupportResolver.ts`. The resolver drills prove the resolver grounds its reply in that read.

**Mutation:** remove the cure from the subset, one vertical at a time, then run that vertical's resolver drill.

| Vertical | Read removed | Before the fix |
|---|---|---|
| land | `get_land_payoff_quote_view` | 4 passed — **green** |
| tax | `get_tax_certificate_clock_view` | 1 passed — **green** |
| buy-and-hold | `get_rent_roll_view` | 1 passed — **green** |
| notes | `get_note_delinquency_ladder_book` | 2 passed — **green** |
| wholesale | `get_wholesale_assignments_view` | 1 passed — **green** |

**Why.** The subset was enforced only where tools were OFFERED to the model. The dispatch loop passed whatever name the model returned to `executeSupportTool`, the shared support runtime, which runs any tool in the 136-entry catalog, the interactive agent's mutators included. The drills' scripted model calls the read by name, so it ran whether or not it was in scope.

That is a gate defect, and it is also a product defect. A model can name a tool it was never shown, from its training or because the ticket text names one, and the ticket text is written by the customer. The per-user permission ladder inside `executeSupportTool` still applied, so this was never more than the ticket's own user could do. But the resolver's stated contract, "read / diagnose / decide only … should *propose* a resolution … not silently mutate account state inside an autonomous loop", was not enforced.

## 3. The cure

- **`paxSupportResolver.ts`.** A call whose name is not in `RESOLVER_TOOL_SET` (built from `RESOLVER_TOOL_NAMES`) does not reach `executeSupportTool`. The model gets a plain refusal for that call ("That tool did not run …", built with `toolRefusal`). The refusal is logged with the ticket id and tool name, and the name is not recorded in `toolsUsed`.
- **`tests/unit/supportResolverRunsOnlyItsScope.test.ts` (new).** Its population is every tool in the REAL support catalog, read through `importOriginal`, that the resolver did not offer. The offer is read from the model request itself, not from a copy of the list. The model calls every such tool and none may execute.
  - Vacuity floors: a catalog of ≥120 (136 measured), an offer of ≥40, and ≥50 out of scope. Every offered name must be a real catalog entry.
  - A name in no catalog never runs either.
  - Positive control: offered reads still run.
  - With the fix reverted, 2 of 4 go red.
- **The drill mutations, re-run with the fix:**

| Vertical | After the fix |
|---|---|
| land | 1 failed / 3 passed — **red** |
| tax | 1 failed — **red** |
| buy-and-hold | 1 failed — **red** |
| notes | 1 failed / 1 passed — **red** |
| wholesale | 1 failed — **red** |

  No drill file changed. Each now proves what its record says it proves.

**The handler side was already pinned (control).** The same question was asked of the other half of each cure: the `*_view` case in `executeSupportTool` (`server/ai/supportAgent.ts`). With the case body replaced by `return { success: true, data: {} }`, that vertical's non-resolver drill file goes red each time:

| Vertical | Case | Result |
|---|---|---|
| buy-and-hold | `get_rent_roll_view` | 1 failed / 33 |
| land | `get_land_payoff_quote_view` | 1 failed / 27 |
| tax | `get_tax_certificate_clock_view` | 1 failed / 28 |
| notes | `get_notes_book` | 2 failed / 9 |
| notes | `get_note_delinquency_ladder_book` | 1 failed / 10 |
| wholesale | `get_wholesale_assignments_view` | 2 failed / 31 |

Only the scope was decoration. What each read returns was genuinely pinned.

## 4. What this does not prove

- **The live-LLM leg for all five verticals.** A real model, on staging, choosing the cured read for a real ticket is still unobserved.
- **The support clock.** It is unratified (Tap #7 / R-10), so no time-to-resolution was measured.
- **The other model loops.** They are not changed here. Pax's main chat (`executive.ts`) and `vaService.ts` also dispatch whatever name the model returns, but their offered list is a persona selection, not a permission boundary: the member's permissions and the Pax controls are enforced inside `executeTool`. Whether any of those offers is meant as a boundary is a question for the desk, recorded in `next-moves.md`.
