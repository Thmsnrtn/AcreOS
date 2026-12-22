## 2026-12-20 — Support reads the customer's own connections, and says where to reconnect

**Lane:** cloud lane (draft PR, base main).

**What changed.** Support's `check_integration_health` used to answer from the wrong records:
- For Stripe it checked AcreOS's own platform key (`process.env.STRIPE_SECRET_KEY`), which says nothing about the customer's Stripe Connect account.
- For Twilio it read `org.twilioAccountSid`. That is not a column, so every customer was told "Missing API credentials", even with their own Twilio number connected.
- It counted AcreOS's environment Lob and Regrid keys as the customer's.
- It never looked at connected mailboxes.

It now calls `readConnectedAccountHealth` (`server/services/connectedAccountHealth.ts`). That function reads, for one org only:
- the Stripe Connect account and its charges flag;
- the customer's Twilio, Lob, Regrid and SendGrid keys: whether a key exists in the vault or the legacy integration row, and the result of its last connection test;
- the connected mailboxes the customer has not disconnected.

Every connection that needs the customer comes back with the in-app place to fix it. The places come from `paxPlaces.ts`; this change adds `stripeConnect` and `mailbox`, each pinned to its client page. The reader never decrypts or returns a credential.

**Evidence.**
- `connectedAccountHealth.realdb.test.ts` passes 8/8 on a local Postgres 16 database. It covers a seeded other org, a revoked mailbox, a disabled row and a vault-only key.
- Mutations: 7/8 go red. The eighth swaps the mailbox place for the BYOK place, and both render the same text, so that mutation is equivalent.
- `integrationHealthReadsCustomerAccounts.test.ts` pins the handler to the reader. It fails 2 of its tests against main's handler.

**Still open (named, not built).**
- Retrying the work that queued behind a broken connection.
- Listing channels are not read yet.
- A mailbox token failure is never written as `status: "error"`, because that status has no writer. The reader handles the status, but until something writes it, a broken mailbox reads as connected. The fix is to record the failure where the Clerk token fetch fails.

**Files.** `server/ai/supportAgent.ts` is one of the files released to Duet's parked (c). This change touches only the `check_integration_health` case body and its tool description.
