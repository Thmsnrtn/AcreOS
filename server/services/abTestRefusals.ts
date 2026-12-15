/**
 * The refusal the outreach A/B test engine gives by class (census slice 32).
 *
 * Db-free on purpose, so a route can answer by `instanceof` without importing
 * the engine's storage. `abTestEngine.ts` re-exports it, so existing importers
 * keep working.
 */

export const AB_TEST_ID_TAKEN_COPY =
  "That test id is already in use. Choose a different id for this test.";

/**
 * Test ids are caller-supplied and global, while orgs are not: an id another
 * organization already owns is refused rather than overwritten. The message is
 * fixed copy and never names the other organization.
 */
export class AbTestIdTakenError extends Error {
  readonly code = "ab_test_id_taken" as const;
  constructor(readonly testId: string) {
    super(AB_TEST_ID_TAKEN_COPY);
    this.name = "AbTestIdTakenError";
  }
}
