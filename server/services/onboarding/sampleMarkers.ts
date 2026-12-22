/**
 * The sample-book markers: how a row "Try with sample data" seeded says so.
 *
 * This module imports NOTHING, and must stay that way. sampleSeeder.ts
 * imports storage, storage reaches the whole-book reads, and those import
 * sampleFilters.ts — so sampleSeeder sits in an import cycle with every
 * "not the sample book" predicate. sampleFilters builds its APN pattern at
 * module load, and when it was handed sampleSeeder's exports mid-cycle the
 * pattern read `undefined%`: every realDeal / realProperty / realNote
 * predicate matched nothing and the sample book counted as the customer's
 * own (DEFECT-0137 silently off). A leaf module cannot be in a cycle, so a
 * reader of these markers always sees them defined.
 *
 * Read the markers from HERE in server code; sampleSeeder re-exports them
 * only for callers outside the cycle (`sampleMarkersAreALeaf.test.ts`).
 */
export const SAMPLE_LEAD_SOURCE = "sample_data" as const;
export const SAMPLE_APN_PREFIX = "SAMPLE-" as const;
/** The LIKE pattern for "this APN is a sample parcel". */
export const SAMPLE_APN_LIKE = `${SAMPLE_APN_PREFIX}%` as const;
// The recorded_by signature a sample seed writes on the note-origination
// activation record (noteRepo.createNote's opts). The seller-finance
// counter reads recorded_by to tell a deleted SAMPLE note's orphaned
// activation record from a real deleted note's — an unsigned sample note
// leaves a phantom seller-finance deal behind after the clear. Defined
// once so every seed path signs identically (the phantom-deal fix,
// PR #1114; the demo seeder's signing is the N1 fold-in in
// demoDataSeeder.ts).
export const SAMPLE_SEEDER_RECORDED_BY = "system:sampleSeeder" as const;
