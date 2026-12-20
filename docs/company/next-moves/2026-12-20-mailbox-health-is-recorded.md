## 2026-12-20 — A broken mailbox connection is recorded as broken, so support can see it

**What was wrong.** `connected_mailboxes.status` documents "connected" | "error" | "revoked", but nothing ever wrote "error". If a customer's Clerk link was gone, or Gmail/Outlook refused the token, the row still read "connected". Support's integration check (#1525: `readConnectedAccountHealth`, where anything but "connected" means "reconnect, here") would therefore call a dead mailbox healthy. #1525 named this residual.

**What changed.**
- New `server/services/mailbox/mailboxHealth.ts`:
  - `mailboxHealthFromError` maps two errors to "error": no token from Clerk (`MailboxNotConnectedError`, whose reason is the client's own non-secret message) and a provider refusal (401/403, which stores a FIXED reason and never the upstream body). Every other provider failure is transient and changes nothing.
  - `recordMailboxHealth` writes the row, scoped to the org, the row id and non-revoked rows. It never throws.
- `server/routes-mailbox.ts`: list, read, summary and send now record what they saw. A failure marks the row; the next success on an "error" row marks it "connected" again and clears the reason. A healthy row costs no extra write. Responses are unchanged.

**Proof.**
- `tests/unit/mailboxHealthIsRecorded.realdb.test.ts`: 6/6 on real Postgres, through the real routes with only the provider call scripted. It covers:
  - no token → error, another org's row untouched;
  - success → recovered;
  - 401 on send → error with the fixed reason, upstream body not stored;
  - 503 → nothing changes;
  - a revoked row is never resurrected;
  - a wrong-org write touches nothing.
- Mutations, 6 of 6 red:
  - org predicate dropped;
  - revoked filter dropped;
  - upstream text stored;
  - transient failures flip the row;
  - no recovery on success;
  - no record on the list route.
- Mailbox neighbours (acts-as-owner, send outcome, client) still pass.

**Next.** Once #1525 lands, its remediation-map line "mailbox `status:error` has no writer" can be struck. That line is in #1525's branch, not main, so this PR does not edit it.
