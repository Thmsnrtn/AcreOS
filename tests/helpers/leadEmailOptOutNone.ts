/**
 * For tests about SOMETHING ELSE on the counterparty email path: no lead at
 * the address has opted out. The check (sends audit SND-1) reads the leads
 * table and fails CLOSED, so a test whose db mock cannot answer its query
 * would otherwise see every counterparty send refused. The check's own
 * behaviour is proven against a real database in optOutsHold.realdb.test.ts.
 *
 *   vi.mock("../../server/services/leadEmailOptOut", async () =>
 *     (await import("../helpers/leadEmailOptOutNone")).leadEmailOptOutNone);
 */
export const leadEmailOptOutNone = {
  leadAtAddressHasOptedOut: async () => false,
};
