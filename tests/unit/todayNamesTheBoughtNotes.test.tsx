// @vitest-environment jsdom
/**
 * What Today's note card and cash strip say about the notes a customer bought
 * (2026-12-21). Both read only the notes the customer originated, so an investor
 * with a bought note 40 days late was told "Every note current. $0 due".
 */
import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getTodayLayout, type TodayLedeData } from "../../client/src/components/today/TodayLayout";
import { CashStrip, type AcquiredBookToday } from "../../client/src/components/today/CashStrip";

const text = (el: React.ReactElement) =>
  renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");
const book = (over: Partial<AcquiredBookToday> = {}): AcquiredBookToday =>
  ({ activeNotes: 3, lateCount: 0, undeterminableCount: 0, pendingPayments30: 501, pendingPayments90: 751.5, ...over });
const lede = (persona: "note_investor" | "note_servicer", over: Partial<TodayLedeData>) => {
  const Lede = getTodayLayout(persona).Lede!;
  return text(<Lede data={{ pendingPayments30: 0, lateCount: 0, openDealsCount: 0, openDealsValue: 0, agreedDealsCount: 0, ...over }} />);
};
const strip = (acquired: AcquiredBookToday | null | undefined) =>
  text(<CashStrip isLoading={false} cashOnHand={0} openDealsValue={0} openDealsCount={0} pendingPayments30={0} lateCount={0} acquired={acquired} />);

// (2026-12-30) "this month" became "in the next 30 days": that is what the figure
// covers, and it can now hold two payments of one note.
describe("the note card on Today", () => {
  for (const persona of ["note_investor", "note_servicer"] as const) {
    it(`${persona}: a late bought note is late, and its money has its own name`, () => {
      const out = lede(persona, { acquired: book({ lateCount: 1 }) });
      expect(out).toContain("$501 due on notes you bought in the next 30 days");
      expect(out).toMatch(/1 (note behind|delinquency to work)/);
      expect(out).not.toMatch(/Every note current|queue is clear/);
    });
    it(`${persona}: two books are two figures, never one total`, () => {
      const out = lede(persona, { pendingPayments30: 20, acquired: book() });
      expect(out).toContain("$501 due on notes you bought, $20 on notes you originated in the next 30 days");
      expect(out).not.toContain("$521");
    });
    it(`${persona}: an unread book, or a note with no due date, is not called current`, () => {
      expect(lede(persona, { acquired: null })).toContain("couldn't be read just now");
      expect(lede(persona, { acquired: book({ undeterminableCount: 1 }) })).toContain("1 note you bought has no next due date");
    });
  }
  it("says what it said before to a customer who bought none", () => {
    for (const acquired of [undefined, book({ activeNotes: 0, pendingPayments30: 0, pendingPayments90: 0 })]) {
      expect(lede("note_investor", { pendingPayments30: 20, acquired })).toContain("$20 due across your book in the next 30 days");
      expect(lede("note_investor", { acquired })).toContain("Every note current");
      expect(lede("note_servicer", { acquired })).toContain("Servicing queue is clear");
    }
  });
});

describe("the cash strip on Today", () => {
  it("calls the 90-day figure what it is: payments due, not a cash position", () => {
    const out = text(<CashStrip isLoading={false} cashOnHand={10500} openDealsValue={0} openDealsCount={0} pendingPayments30={3500} lateCount={0} acquired={undefined} />);
    expect(out).toContain("Note payments due $10,500 next 90 days");
    expect(out).not.toMatch(/cash position|projected receipts/i);
  });
  it("reports the bought notes beside the figures above, not inside them", () => {
    expect(strip(book({ lateCount: 1 }))).toContain(
      "Not included above: 3 notes you bought, $501 scheduled in the next 30 days and $752 in 90 days, 1 past due.",
    );
  });
  it("says when they could not be read, and nothing when there are none", () => {
    expect(strip(null)).toContain("couldn't be read just now");
    expect(strip(undefined)).not.toMatch(/you bought/);
    expect(strip(book({ activeNotes: 0 }))).not.toMatch(/you bought/);
  });
});
