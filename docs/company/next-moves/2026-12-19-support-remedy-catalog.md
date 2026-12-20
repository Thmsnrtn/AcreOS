## 2026-12-19 — Support remedy catalog: the autonomous support pass can fix things, not only answer

**Founder direction:** support should remedy technical issues autonomously, not only reply. Only what truly needs the founder should reach him.

**What changed**
- `shared/support/remedyCatalog.ts` is the canonical map. It lists:
  - each support case class, with its diagnose reads, its remedies in order, and what to say when they don't fix it;
  - `FOUNDER_SUPPORT_CASES`: legal, refunds and pricing, account ownership, security reports, code defects, customer-processor money, contracts;
  - `REMEDY_TOOLS_NOT_ADMITTED`, with the reason each is refused.
- The remedy lane is DERIVED from `ALWAYS_ASK_SUPPORT_TOOLS`, never restated.
- `resolveTicketWithPax` (the pass on every new ticket) adopts the catalog:
  - it can now run `retry_failed_jobs` and `resolve_alert` at once;
  - `resync_stripe`, `apply_billing_fix`, `fix_common_issue` and `reset_user_preferences` freeze as one-tap customer asks;
  - it gets five more diagnose reads;
  - the playbook is rendered into its prompt;
  - a turn that runs a remedy cannot also record the reply.
- Legal-intake tickets no longer get Pax's first-response pass. The founder ask said "nothing has been answered … on your behalf" while Pax could answer seconds later. The hold follows the classifier, so a failed ask still holds the ticket.
- Human-readable map with the gap queue: `docs/support/autonomous-remediation-map.md`.

**Tests**
- `supportRemedyCatalog.test.ts`: adoption both ways against the real offer, refused tools never offered, lane equals enforcement, same-turn draft refused.
- 4 new legal-hold cases in `supportFirstResponse.test.ts`.
- Six capability pins updated to the new truth, not deleted.
- 9 mutations all red.

**Next moves**
1. Land the sibling honesty PR (fake bulk-fix counts, zero-row integrity fix, the stuck-job retry claim, and others). Then admit each honest tool to the catalog by adding it to `SUPPORT_CASE_CLASSES` and `RESOLVER_TOOL_NAMES`, and deleting its `REMEDY_TOOLS_NOT_ADMITTED` line.
2. Gap queue from the map:
   - reconnect-link remedy for disconnected BYO identities and channels;
   - row-level import fixes;
   - an org-scoped cache refresh;
   - a real BullMQ re-queue for stuck jobs;
   - confirm failed paid lookups refund credits automatically.
3. `retry_failed_jobs` sees only jobs this server process still remembers. A real "failed jobs for this org" read over BullMQ would make it complete.
4. A ticket whose remedy is waiting for the customer's tap still resolves on a confident reply (the customer reopens it by replying). Consider keeping it open until the ask settles.
