## 2026-12-20 — A pre-debited ATTOM lookup that throws gives its credits back

**Lane:** cloud lane. **Branch:** `claude/predebit-refund-on-throw-*`.

## What was wrong

Two services pay for an ATTOM lookup *before* calling the vendor:
`server/services/residentialComps.ts` and `server/services/countyLandSales.ts`.
Both debit the org's credit pool through the fail-closed gate, call
`providerRegistry.lookup(…, { poolPreDebited: true })`, and refund the
pre-debit when the registry returns nothing or a cache hit.

They did not refund when the lookup **threw**. `providerRegistry.lookup` catches
a provider's own failure, but two awaits sit outside that catch: the
circuit-breaker gate (`this.breaker.shouldAllow`) and the BYOK key resolution
(`resolveDataProviderKey`). If either rejects, the lookup rejects, and the
customer keeps paying for a lookup that never reached the vendor.

This is dormant today, because the ATTOM spend cap is $0. It becomes live the
day ATTOM is switched on.

## What changed

Both services wrap the pre-debited lookup in a try/catch. On a throw they refund
the pre-debit (non-fatal, logged on failure) and then rethrow, so the route's
error behaviour is unchanged. A BYOK lookup was never debited, so it refunds
nothing.

## Proof

- New tests: `residentialComps.test.ts` +2 and `countyLandSalesForOrg.test.ts`
  +2, for the throwing lookup (refund once, still rejects) and BYOK + throw (no
  debit, no refund). 61/61 with `residentialCompsHold`.
- Mutations: restoring either service from main turns its throw test red
  (2 of 2).

## The remediation map, row "Paid data lookup failed"

`docs/support/autonomous-remediation-map.md` still says **gap: confirm the
refund path is automatic**. I did not edit that row here, because three of my
open drafts (#1522, #1523, #1525) edit the same file. What I checked:

- the registry debits **only after** a successful, non-cached, paid lookup
  (`provider-registry.ts`, the `debitPaidLookup` call), so a failed registry
  lookup is never charged;
- the two pre-debited services refund on no data, a cache hit, and now a throw;
- `routes-avm.ts`, `routes-ai-draft.ts` and `routes-misc.ts` (SMS) refund
  their debits on failure;
- comps, skip trace and Pax empty replies are #1531, #1534 and #1533.

Once those land, the row can read **automatic** with these pointers.

**Not done:** a provider that reports a cost *below* the pre-debit still keeps
the full pre-debit. I did not refund the difference, because the debit is a
credit-weight action (`comps_lookup`, `valuation_lookup`), not the provider's
cents, and the two are not guaranteed equal.
