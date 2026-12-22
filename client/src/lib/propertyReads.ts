import type { QueryKey } from "@tanstack/react-query";

/**
 * A comparable-sales read under a property's cache key. Each one is a metered
 * query the customer pays for, so saving a property must not refetch it.
 */
export function isPaidCompsRead(key: QueryKey): boolean {
  return key[0] === "/api/properties" && typeof key[2] === "string" && key[2].startsWith("comps");
}
