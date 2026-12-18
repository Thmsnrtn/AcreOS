/**
 * The Letter's opening sentence reports ACTIVITY (tasks the system ran), so it
 * must say so — the measured outcomes live in the "This week's outcomes"
 * section (LetterFounderWeek). And on a morning when no task ran, it may not
 * add an unchecked "nothing required action": that clause contradicted the
 * closing needed-line whenever questions were waiting (2026-12-18).
 */
import { describe, expect, it } from "vitest";
import { buildFounderBrief, type FounderBriefInputs } from "../../server/services/autopilot/narrate";

const base = (over: Partial<FounderBriefInputs> = {}): FounderBriefInputs => ({
  frozenSends: null,
  partOfDay: "morning",
  founderName: "Tom",
  pulse: {
    mrr: 0,
    trials: 0,
    weeklySpendUsd: 0,
    envelopeStatus: "green",
    uptimePct: 99.9,
    dispatchesCompletedLast24h: 0,
    dispatchesFlaggedLast24h: 0,
    decisionsWaitingCount: 0,
  },
  openAsks: [],
  plannedFocus: null,
  operatingMode: null,
  trustLedger: [],
  ...over,
});

describe("the Letter labels activity as activity", () => {
  it("a completed-task count is called activity and points at the outcomes", () => {
    const b = buildFounderBrief(base({ pulse: { ...base().pulse, dispatchesCompletedLast24h: 3 } }));
    expect(b.theWord).toMatch(/completed 3 tasks/);
    expect(b.theWord).toMatch(/that is activity; what it achieved is under this week's outcomes/);
  });

  it("no task ran + questions waiting: the opening never claims nothing required action", () => {
    const b = buildFounderBrief(
      base({
        openAsks: [{ askId: 1, summary: "Approve budget?", urgency: "normal", answerFormat: "yes_no" }],
      }),
    );
    expect(b.isFounderNeeded).toBe(true);
    expect(b.theWord).toMatch(/kept watch over the system; no tasks ran\./);
    expect(b.theWord).not.toMatch(/nothing required action/i);
  });
});
