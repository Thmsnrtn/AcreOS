## 2026-12-22 — Duet lane: product name AcreOS -> Eighty Chains in the lane's reserved files

The founder asked (2026-12-22) that the files this lane holds carry the new
product name, name only. The rest of the repo's rename is handled elsewhere.

Files changed (the three released to this lane on 2026-12-22):
- server/ai/supportAgent.ts: 30 occurrences in tool descriptions, refusal
  sentences, comments, the Pax system prompt, the OpenRouter X-Title header
  and the geocoder User-Agent string.
- server/ai/paxSupportResolver.ts: 5 occurrences in the resolver prompt.
- scripts/resolver-dispositions.json: 3 occurrences in disposition reasons.

One test line followed: tests/unit/aiPromptLeakage.test.ts pins the first
sentence of PAX_SYSTEM_PROMPT, so its expected text now reads "the Eighty
Chains Support Agent".

Left as is, on purpose:
- The HTTP-Referer `https://acreos.fly.dev` in supportAgent.ts is a hostname,
  not the name. Changing it is a deploy question for the founder.
- tests/unit/aiPromptLeakage.test.ts still lists "AcreOS founder" among the
  founder-POV phrases a customer prompt must not hold. The repo-wide rename
  may want "Eighty Chains founder" added there; that file is outside this
  lane's scope.

The founder's message said five reserved files. This lane holds three; the
other files once fenced from it (decisionsInbox.ts, defaultApply.ts,
shared/support/*, paxLearning.ts, agentActionExecutors.ts, supportBrain.ts,
paxAskSummary.ts) are still fenced and were not touched.
