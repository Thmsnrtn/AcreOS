/**
 * What RangeMeridian says about A/B tests. No send ever split a campaign
 * between two versions, so a test could be created and "completed" with a
 * winner picked from zero sends. Nothing new can be created; what was saved
 * before stays readable.
 */
export const AB_TESTS_NOT_RUN =
  "RangeMeridian sends one version of a campaign to everyone, so it cannot run an A/B test. " +
  "To compare two messages, create two campaigns and send each one to different leads.";

export const AB_TEST_NO_SENDS =
  "This test has no recorded sends, so there is nothing to compare and no winner to pick. " +
  "RangeMeridian sends one version of a campaign to everyone.";

/** True when every version really went out to somebody. */
export function abTestHasSends(sentPerVersion: ReadonlyArray<number | null | undefined>): boolean {
  return sentPerVersion.length >= 2 && sentPerVersion.every((sent) => (sent ?? 0) > 0);
}
