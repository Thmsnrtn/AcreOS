## 2026-12-21 — Running out of AI credit now reaches the founder

The scheduled customer walkthrough could finally say why Pax was not answering
on staging (#1664): "The AI provider is temporarily out of credits." The other
form of that sentence goes on "We've been notified". Nobody was: a refusal for
lack of credit ended in a log line. In production that is every customer's Pax
stopped at once, until somebody happens to look.

**What changed**

- `server/services/aiProviderCredit.ts`: a refusal for lack of credit on our own
  account raises a critical alert (phone, email, founder bell), at most hourly
  per provider. It names the site, so a staging page is not taken for production.
  Every place that calls a model reports to it: both Pax chats, the shared
  gateway (chat, Anthropic, embeddings) and the router.
- It fires on the FIRST refusal, before Pax retries with a shorter answer: by
  then the balance is all but gone.
- A customer whose OWN AI key runs out was told it was ours and to try again
  shortly. They now read that their own key is out of credit and what to do.
  Nobody is paged for that.
- The streaming chat now says the same sentence as the plain one.

**Proof.** `tests/unit/aiCreditRunsOut.realdb.test.ts` drives both real chat
paths, the gateway and the router with a stubbed provider answer. Eight breaks
(each connection removed, the own-key rule removed, any 429 counted) each turned
it red. The first version missed the streaming one, because a smaller call in
the same turn raised the alert instead; it now refuses only the reply. The last
test lists every server file that calls a model, so a new one must report.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

**Left open**

- Staging's AI account has no credit, so Pax answers nobody there and the
  walkthrough stays red until credit is added. That is a purchase: the founder's.
- No early warning. The provider's free key check can return what is left of a
  key's own limit, not the account balance. Auto top-up at the provider is the
  real prevention.
- The founder's own chat and ad pictures call a provider directly and are not
  wired: the founder reads that refusal on the spot.
