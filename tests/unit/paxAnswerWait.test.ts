/**
 * The walkthrough's wait for Pax's answer (tests/e2e-customer-journey/pax-answer.ts).
 *
 * It used to watch only for an answer, so a refusal the page was already
 * showing in words took the full minute and came back as "never populated".
 */
import { describe, expect, it } from "vitest";
import { waitForPaxAnswer } from "../e2e-customer-journey/pax-answer";

/** A page whose answer and notice change with a clock only the wait advances. */
function page(at: (seconds: number) => { answer?: string; refusal?: string }, status: number | null = 200) {
  let ms = 0;
  return {
    elapsed: () => ms / 1000,
    probe: {
      readAnswer: async () => at(ms / 1000).answer ?? "",
      readRefusal: async () => at(ms / 1000).refusal ?? "",
      chatStatus: () => status,
      timeoutMs: 60_000,
      pause: async (n: number) => { ms += n; },
      now: () => ms,
    },
  };
}

const ANSWER = "You have 8 properties and 4 new leads waiting.";

describe("waiting for Pax's answer", () => {
  it("returns as soon as an answer is on the page", async () => {
    const p = page((s) => (s >= 7 ? { answer: ANSWER } : {}));
    await waitForPaxAnswer(p.probe);
    expect(p.elapsed()).toBe(7);
  });

  it("stops at once when the page says the message was refused, and repeats what it says", async () => {
    const p = page((s) => (s >= 2 ? { refusal: "You've used this month's\n  Pax messages.  See plans" } : {}), 429);
    await expect(waitForPaxAnswer(p.probe)).rejects.toThrow(
      `the page says "You've used this month's Pax messages. See plans" (the chat request answered 429)`,
    );
    expect(p.elapsed()).toBe(2);
  });

  it("waits the full minute through silence, then says nothing was shown and what the request got", async () => {
    const answered = page(() => ({}), 200);
    await expect(waitForPaxAnswer(answered.probe)).rejects.toThrow(
      "in 60s, and the page shows no reason (the chat request answered 200)",
    );
    expect(answered.elapsed()).toBe(60);
    await expect(waitForPaxAnswer(page(() => ({}), null).probe)).rejects.toThrow("the chat request got no response");
  });

  it("does not take a stray character for an answer", async () => {
    await expect(waitForPaxAnswer(page(() => ({ answer: "  …  " })).probe)).rejects.toThrow("never populated");
  });
});
