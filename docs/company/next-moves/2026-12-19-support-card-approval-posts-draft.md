## 2026-12-19 — a support card's approval posts the reply it shows

**Founder decision (2026-12-19):** support runs itself — "the system should be
able to handle 99.9% of support requests autonomously"; the founder does not
address every ticket.

**What was wrong.** A `support_escalation` card's "Resolve Ticket"
recommendation mapped onto `sophie_csm:resolve_stale_ticket`. Every approval —
the founder's tap or the default-after-N-days job — was refused by the
confidence cascade, because the card's payload carried no `orgId`. Had it run,
it would have answered an escalated question with the canned "following up,
I'll close this" note, not the drafted reply on the card. Nothing pinned it:
the 16 neighbouring suites (262 tests) were green on the defect.

**What shipped.**
- New executor `sophie_csm:post_drafted_reply` posts the card's `reply` word for
  word through the one support-reply writer, in the ticket's org, and marks the
  ticket resolved (the customer's reply reopens it) — the same semantics as the
  30-minute autonomous executor's support path. No reply → refusal, never canned
  or regenerated text. It is cascade-gated (not exempt), pinned in
  `cascadeFailsClosed.test.ts`.
- `RECOMMENDATION_EXECUTORS.resolve` now maps to it, so the tap and the default
  job run the same thing.
- `createFromEscalation` stores the drafted reply (genius second opinion first,
  else the first draft; never the placeholder) as `actionPayload.reply`, the
  same text as `recommendedAction`, plus the ticket's `orgId`. Only a card with
  a real draft carries `action: "resolve"`, so a draftless card can never be
  default-applied.
- `approve()` refuses a draftless support card BEFORE the approved write: the
  card stays open and nothing runs.

**Proof.** `supportCardApprovalPostsDraft.test.ts` + `supportCardApprovalInbox.test.ts`
(15 tests): 10 red on main. Mutations M1–M8 (canned content, pre-check removed,
recommendation always written, placeholder accepted as a draft, no-reply
refusal removed, map reverted, orgId dropped, draft precedence flipped) each
turn at least one red. Neighbours 262/262.

**Next moves.**
1. Default-apply is OFF for every class by seed (`{}`). Turning it on for
   `support_escalation` is one toggle in the Decisions door; it is a backstop
   only — the autonomous executor works support cards every 30 minutes.
2. Show the measured share of tickets handled without the founder on the
   Letter. `customerSupportAutoResolver.getResolutionStats` has zero callers and
   hard-codes `escalatedToFounder: 0`; build the real count before any surface
   reads it.
3. Measure why tickets escalate (low-confidence defers loop 24h at a time in the
   executor) once real tickets exist.

**Addendum (same PR): billing, legal and account-standing cards are kept for the founder.** Tom confirmed default-apply auto-send directly (desk 7870871695), and the ruling records that "any class touching billing, legal, or account standing remains excluded from auto-send". Default-apply skipped only cards with a dollar impact, so a billing support card would have auto-sent. `createFromEscalation` now stamps such cards with `contextBundle.defaultApplyExcluded` (reason), using the legal-intake classifier and an account-standing pattern. `planDefaultApply` skips any card so marked ("kept for the founder: …"). The founder's tap still sends the reply. The 30-minute autonomous executor's support path is unchanged by this PR and is a follow-up to align.
