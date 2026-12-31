import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * A comparable-sales read under a property's cache key. Each one is a metered
 * query the customer pays for, so saving a property must not refetch it.
 */
export function isPaidCompsRead(key: QueryKey): boolean {
  return key[0] === "/api/properties" && typeof key[2] === "string" && key[2].startsWith("comps");
}

/** What a sale changes: the property, the rent its leases are charged, and Finance. */
export const SALE_KEYS: ReadonlyArray<QueryKey> = [
  ["/api/properties"], ["/api/leases"], ["/api/rent-charges/scheduled-preview"], ["/api/finance/portfolio-summary"],
];

/** Closing a sale deal, undoing it, or saving the property can each change all of them. */
export function refreshAfterSale(queryClient: QueryClient): void {
  for (const queryKey of SALE_KEYS) {
    void queryClient.invalidateQueries({ queryKey, predicate: (q) => !isPaidCompsRead(q.queryKey) });
  }
}
