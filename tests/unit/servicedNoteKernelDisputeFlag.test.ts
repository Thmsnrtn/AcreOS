/**
 * Q8 Money Ledger P1 — the kernel dispute flagger's refusal discipline.
 *
 * flagServicedNotePaymentDispute may touch ONLY dispute_* columns. The type
 * refuses a wider patch at compile time; these legs pin the RUNTIME refusal
 * (a patch smuggled past the type system — a cast, a JSON body — must still
 * be refused before any database write) and the empty-patch no-op. Both run
 * without a database: the refusal and the no-op happen before the flagger
 * touches the db, which is itself part of what is pinned — if either path
 * ever reached for the db first, these tests would fail on the connection,
 * not pass silently.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe("flagServicedNotePaymentDispute refusal discipline (Q8 P1)", () => {
  it("refuses a patch carrying a non-dispute column", async () => {
    const { flagServicedNotePaymentDispute } = await import(
      "../../server/services/borrower/portalPaymentPosting"
    );
    const smuggled = { disputeId: "dp_1", amount: "0.00" } as unknown as Parameters<
      typeof flagServicedNotePaymentDispute
    >[2];
    await expect(flagServicedNotePaymentDispute(1, 1, smuggled)).rejects.toThrow(
      /refusing non-dispute column "amount"/,
    );
    const smuggledStatus = { status: "failed" } as unknown as Parameters<
      typeof flagServicedNotePaymentDispute
    >[2];
    await expect(flagServicedNotePaymentDispute(1, 1, smuggledStatus)).rejects.toThrow(
      /refusing non-dispute column "status"/,
    );
  });

  it("an all-undefined patch is a no-op that never reaches the database", async () => {
    const { flagServicedNotePaymentDispute } = await import(
      "../../server/services/borrower/portalPaymentPosting"
    );
    await expect(
      flagServicedNotePaymentDispute(1, 1, { disputeId: undefined }),
    ).resolves.toBeUndefined();
  });
});
