/**
 * The two refusals `leadRepo.mergeLeads` throws, in a module with no db and no
 * reader, so a route can recognise them by class without importing the
 * repository itself.
 *
 * Why not import them from leadRepo: the purpose-ledger census
 * (tests/unit/purposeLedgerCensus.test.ts) follows one import hop from a
 * surface into a reader file, so importing leadRepo into routes.ts would
 * change the census's population for every routes.ts surface, not just this
 * route. That is a census decision, not a side effect of an error import.
 */

/** Refused merge: the two leads are different parcels (DEFECT-0161). */
export class LeadsAreDistinctParcelsError extends Error {
  constructor() {
    super("These leads are different parcels (different APN/county), not duplicates — merging would delete one.");
    this.name = "LeadsAreDistinctParcelsError";
  }
}

/**
 * Refused merge: one of the two leads is not in the organization (absent, or
 * another org's — the read is org-scoped, so the two are indistinguishable,
 * which is the point). A class so the route answers 404, not a server fault.
 */
export class MergeLeadNotFoundError extends Error {
  constructor() {
    super("Lead not found");
    this.name = "MergeLeadNotFoundError";
  }
}
