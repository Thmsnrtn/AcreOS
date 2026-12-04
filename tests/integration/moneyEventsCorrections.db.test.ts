/**
 * ME-DEF-1 — money_events corrections (supersede-and-replace, Shape B;
 * migration 0317) against a REAL database.
 *
 * The defect: a correction was a new positive row linked to its target only
 * by prose in `notes`, so the month reader summed original + correction and
 * counted both. The cure is a structured `corrects_event_id` pointer: the
 * correction carries the full corrected amount and inherits the target's
 * org/kind/vertical/subject/receivedDate; month sums and counts cover live
 * rows only; the by-subject list flags superseded rows and nulls their
 * variance. Every one of those properties is SQL — an anti-join, a UNIQUE
 * index, a self-join — so only Postgres can prove them; this suite follows
 * the repo's real-DB pattern and skips where no schema-built database is
 * provided (and is REQUIRED in the jobs that build one).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("moneyEventsCorrections.db");

describe.runIf(realDbAvailable)("money_events corrections supersede-and-replace (ME-DEF-1)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let eq: typeof import("drizzle-orm").eq;
  let inArray: typeof import("drizzle-orm").inArray;
  let svc: typeof import("../../server/services/settlementRail/moneyEvents");

  const tag = `medef1-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let A = 0;
  let B = 0;

  const JAN = { start: "2026-01-01", next: "2026-02-01" } as const;
  const subject = { subjectType: "deal", subjectId: `${tag}-main` } as const;

  let originalId = 0;
  let correctionId = 0;
  let headId = 0;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    ({ eq, inArray } = await import("drizzle-orm"));
    svc = await import("../../server/services/settlementRail/moneyEvents");

    const [a] = await db
      .insert(s.organizations)
      .values({ name: `${tag}-a`, slug: `${tag}-a`, ownerId: `${tag}-owner-a` })
      .returning();
    const [b] = await db
      .insert(s.organizations)
      .values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-owner-b` })
      .returning();
    A = a.id;
    B = b.id;
  });

  afterAll(async () => {
    if (!A) return;
    await db.delete(s.moneyEvents).where(inArray(s.moneyEvents.organizationId, [A, B]));
    await db.delete(s.organizations).where(inArray(s.organizations.id, [A, B]));
  });

  it("(g) an ordinary row (no correctsEventId) is recorded exactly as supplied", async () => {
    const row = await svc.recordMoneyEvent({
      organizationId: A,
      kind: "assignment_fee_received",
      vertical: "wholesale",
      ...subject,
      amountCents: 100_00,
      receivedDate: "2026-01-10",
      expectedAmountCents: 110_00,
      sourceName: "Title Co",
    });
    originalId = row.id;
    expect(row.correctsEventId).toBeNull();
    expect(row.amountCents).toBe(100_00);
    expect(row.receivedDate).toBe("2026-01-10");

    const sum = await svc.sumMoneyReceivedInMonth(A, JAN.start, JAN.next);
    expect(sum.totalCents).toBe(100_00);
    expect(sum.byKind).toEqual([{ kind: "assignment_fee_received", totalCents: 100_00, count: 1 }]);
  });

  it("(a)+(b) a correction restates the month: superseded original excluded from sum AND count", async () => {
    const correction = await svc.recordMoneyEvent({
      organizationId: A,
      kind: "assignment_fee_received",
      vertical: "wholesale",
      ...subject,
      amountCents: 95_00,
      receivedDate: "2026-01-10",
      expectedAmountCents: 110_00,
      correctsEventId: originalId,
    });
    correctionId = correction.id;
    expect(correction.correctsEventId).toBe(originalId);

    const sum = await svc.sumMoneyReceivedInMonth(A, JAN.start, JAN.next);
    // NOT 195_00 / count 2 (the defect): the corrected figure, counted once.
    expect(sum.totalCents).toBe(95_00);
    expect(sum.byKind).toEqual([{ kind: "assignment_fee_received", totalCents: 95_00, count: 1 }]);
  });

  it("(c) a two-link chain leaves exactly the head counted", async () => {
    const head = await svc.recordMoneyEvent({
      organizationId: A,
      kind: "assignment_fee_received",
      vertical: "wholesale",
      ...subject,
      amountCents: 97_50,
      receivedDate: "2026-01-10",
      expectedAmountCents: 100_00,
      correctsEventId: correctionId,
    });
    headId = head.id;

    const sum = await svc.sumMoneyReceivedInMonth(A, JAN.start, JAN.next);
    expect(sum.totalCents).toBe(97_50);
    expect(sum.byKind).toEqual([{ kind: "assignment_fee_received", totalCents: 97_50, count: 1 }]);
  });

  it("(h) the list returns every row, superseded rows flagged, with null variance on superseded rows", async () => {
    const rows = await svc.listMoneyEventsForSubject(A, subject.subjectType, subject.subjectId);
    expect(rows.map((r) => r.id).sort()).toEqual([originalId, correctionId, headId].sort());

    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(originalId)?.supersededByEventId).toBe(correctionId);
    expect(byId.get(correctionId)?.supersededByEventId).toBe(headId);
    expect(byId.get(headId)?.supersededByEventId).toBeNull();

    // The original's variance (100_00 − 110_00) is history once superseded.
    expect(svc.moneyEventListVarianceCents(byId.get(originalId)!)).toBeNull();
    expect(svc.moneyEventListVarianceCents(byId.get(correctionId)!)).toBeNull();
    // The live head carries the operative variance: 97_50 − 100_00.
    expect(svc.moneyEventListVarianceCents(byId.get(headId)!)).toBe(-250);
  });

  it("(d) a cross-org correction is refused, as is a correction of a missing row", async () => {
    await expect(
      svc.recordMoneyEvent({
        organizationId: B,
        kind: "assignment_fee_received",
        vertical: "wholesale",
        ...subject,
        amountCents: 1_00,
        receivedDate: "2026-01-10",
        correctsEventId: headId,
      }),
    ).rejects.toThrow(/not found/);

    await expect(
      svc.recordMoneyEvent({
        organizationId: A,
        kind: "assignment_fee_received",
        vertical: "wholesale",
        ...subject,
        amountCents: 1_00,
        receivedDate: "2026-01-10",
        correctsEventId: 999_999_999,
      }),
    ).rejects.toThrow(/not found/);
  });

  it("(e) an already-superseded target is refused by the service, and the UNIQUE index backstops it", async () => {
    await expect(
      svc.recordMoneyEvent({
        organizationId: A,
        kind: "assignment_fee_received",
        vertical: "wholesale",
        ...subject,
        amountCents: 1_00,
        receivedDate: "2026-01-10",
        correctsEventId: originalId,
      }),
    ).rejects.toThrow(/already superseded/);

    // The structural backstop: even bypassing the service, a second row
    // correcting the same target cannot be inserted.
    await expect(
      db.insert(s.moneyEvents).values({
        organizationId: A,
        kind: "assignment_fee_received",
        vertical: "wholesale",
        ...subject,
        amountCents: 1_00,
        receivedDate: "2026-01-10",
        correctsEventId: originalId,
      }),
    ).rejects.toThrow();
  });

  it("(f) a correction inherits kind/vertical/subject/receivedDate even when the caller supplies different values", async () => {
    const target = await svc.recordMoneyEvent({
      organizationId: A,
      kind: "other_received",
      vertical: "tax",
      subjectType: "certificate",
      subjectId: `${tag}-inherit`,
      amountCents: 50_00,
      receivedDate: "2026-02-14",
    });
    const correction = await svc.recordMoneyEvent({
      organizationId: A,
      // Every inheritable field deliberately wrong:
      kind: "redemption_received",
      vertical: "wholesale",
      subjectType: "deal",
      subjectId: `${tag}-elsewhere`,
      receivedDate: "2026-03-15",
      amountCents: 55_00,
      correctsEventId: target.id,
    });
    expect(correction.kind).toBe("other_received");
    expect(correction.vertical).toBe("tax");
    expect(correction.subjectType).toBe("certificate");
    expect(correction.subjectId).toBe(`${tag}-inherit`);
    expect(correction.receivedDate).toBe("2026-02-14");
    expect(correction.amountCents).toBe(55_00);
  });
});
