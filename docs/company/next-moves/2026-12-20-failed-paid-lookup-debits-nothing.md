## 2026-12-20 — a failed paid lookup costs nothing (confirmed and pinned)

**Lane:** cloud lane. **Stacked on** #1522, because both edit the support remediation map.

The remediation map carried "Paid data lookup failed → credit refund" as a **gap: confirm the refund path is automatic**. I read it against the code, and there is nothing to refund:

- `ProviderRegistry.lookup` debits the org's credit pool only on the success path. That means after `provider.lookup` resolved, for a paid provider, not cached and not served on the customer's own key. The catch path records a circuit-breaker failure and tries the next provider. It never debits.
- The registry's own reads (connected-provider presence, breaker hydration, key resolution) each catch their errors, so a lookup returns `null` rather than throwing past a caller.
- The two callers that pre-debit through the fail-closed gate, `residentialComps` and `countyLandSales`, refund the pre-debit when the result is null, cached or $0. Their own tests already pinned this.

The registry half had no pin. The new `failedPaidLookupDebitsNothing.test.ts` holds it:
- a rejecting provider is not debited;
- a synchronously throwing provider is not debited;
- when the first provider fails and a later one answers, only the answering provider is debited;
- vacuity: the same paid provider answering IS debited.

Mutation: adding a debit to the catch path turns 3 of the 4 tests red; restored and confirmed with `cmp`.

**Residual, not fixed:** if `refundPoolDebit` itself fails in a pre-debit caller, the failure is logged as a warning and the charge stays. Nothing retries it or raises an alert. It is a narrow window, a ledger write failing just after a ledger write succeeded. A follow-up could raise a system alert for it.

The map row now reads **already automatic**, with pointers to the code and the three pins.
