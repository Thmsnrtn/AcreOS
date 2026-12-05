/**
 * Pax creative-finance tool family (promised bar item (c)) — against a REAL
 * database built from this repository. SYNTHETIC data only.
 *
 * get_note_origination_records reads the operator's own recorded origination
 * facts / RMLO completeness / gate snapshot / ATR-determination write for ONE
 * originated note. What is pinned:
 *
 *   - the four readable kinds come back in recorded order, with corrections
 *     marked and the superseded row still shown as superseded;
 *   - the founder-only threshold_release is never returned;
 *   - no identity is returned: not the seller key, not the RMLO's name or
 *     licence identifier, not who recorded or attested a row;
 *   - ORG ISOLATION on both reads: another account's note id reads as "not in
 *     this account", and another account's record that points at this
 *     account's note id never appears;
 *   - a malformed id is a plain refusal, never a throw or a query;
 *   - a row whose stored shape no longer parses is reported unreadable, never
 *     dropped or guessed at;
 *   - the read writes nothing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxCreativeFinanceTools.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `cf${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SELLER = `${tag} Hidden Seller LLC`;
const RMLO_NAME = `${tag} Licensed Originator LLC`;
const LICENCE = `NMLS# ${tag} (as stated)`;
const RECORDER = `${tag}-recorder-user`;
const ATTESTOR = `${tag}-attestor-user`;

const orgIds: number[] = [];
let orgA = 0;
let orgB = 0;
let noteA = 0;
let emptyNoteA = 0;
let noteB = 0;

async function seedNote(orgId: number): Promise<number> {
  const { db } = await import("../../server/db");
  const { notes } = await import("@shared/schema");
  const [row] = await db
    .insert(notes)
    .values({
      organizationId: orgId,
      originalPrincipal: "24000",
      currentBalance: "24000",
      interestRate: "9.5",
      termMonths: 24,
      monthlyPayment: "1102.50",
      startDate: new Date("2026-05-01T00:00:00Z"),
      firstPaymentDate: new Date("2026-06-01T00:00:00Z"),
      status: "active",
      // The notes_atr_origination_gate constraint: an active note states its ATR basis.
      atrExemptionCode: "raw_land",
    } as never)
    .returning();
  return (row as { id: number }).id;
}

async function record(orgId: number, noteId: number, kind: string, detail: Record<string, unknown>, supersedesId?: string) {
  const { db } = await import("../../server/db");
  const { noteOriginationRecords } = await import("@shared/schema");
  const [row] = await db
    .insert(noteOriginationRecords)
    .values({
      organizationId: orgId,
      noteId,
      noteIdAtRecord: noteId,
      kind,
      detail,
      supersedesId: supersedesId ?? null,
      recordedBy: RECORDER,
    } as never)
    .returning();
  return (row as { id: string }).id;
}

const facts = (over: Record<string, unknown> = {}) => ({
  sellerKey: SELLER.toLowerCase(),
  sellerType: "entity",
  dwellingSecured: "no",
  consumerPurpose: "no",
  claimedExclusion: "none",
  balloon: "no",
  negativeAmortization: "no",
  rateType: "fixed",
  firstRateAdjustmentMonths: null,
  rateCapsStated: "unanswered",
  sellerConstructedDwelling: "no",
  consummationDate: "2026-05-01",
  ...over,
});

const zeroCounts = { trackA: 0, trackBRolling: 0, trackBCalendarYear: 0, trackC: 0, unknownDwelling: 0, unknownDwellingCalendarYear: 0, legacyFlagged: 0 };
const noIds = { trackA: [], trackBRolling: [], trackBCalendarYear: [], trackC: [], unknownDwelling: [], unknownDwellingCalendarYear: [], legacyFlagged: [] };

async function recordCount(orgId: number): Promise<number> {
  const { db } = await import("../../server/db");
  const { noteOriginationRecords } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return (await db.select().from(noteOriginationRecords).where(eq(noteOriginationRecords.organizationId, orgId))).length;
}

describe.runIf(realDbAvailable)("get_note_origination_records — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    for (const s of ["a", "b"]) {
      const [org] = await db
        .insert(organizations)
        .values({ name: `${tag}${s}`, slug: `${tag}${s}`, ownerId: `${tag}-o${s}` } as never)
        .returning();
      orgIds.push((org as { id: number }).id);
    }
    [orgA, orgB] = orgIds;
    noteA = await seedNote(orgA);
    emptyNoteA = await seedNote(orgA);
    noteB = await seedNote(orgB);

    const firstFacts = await record(orgA, noteA, "origination_facts", facts({ balloon: "yes" }));
    await record(orgA, noteA, "origination_facts", facts({ balloon: "no", claimedExclusion: "a4" }), firstFacts);
    await record(orgA, noteA, "rmlo_engagement", { originatorName: RMLO_NAME, licenceIdentifierAsStated: LICENCE, engagementDate: "2026-05-01" });
    await record(orgA, noteA, "activation_gate_passed", {
      sellerKey: SELLER.toLowerCase(),
      counts: zeroCounts,
      contributingNoteIds: noIds,
      factsRecordId: null,
      atrBasis: { kind: "exemption", code: "raw_land" },
      elementVerdicts: [{ element: "balloon", verdict: "met", reason: "stated no balloon" }],
      engineVersion: "seller-finance-gate-1",
      activatedAt: "2026-05-02T12:00:00.000Z",
    });
    await record(orgA, noteA, "atr_determination_written", { attestedAt: "2026-05-02T12:00:00.000Z", attestorUserId: ATTESTOR });
    // Founder-only: must never come back through Pax.
    await record(orgA, noteA, "threshold_release", {
      threshold: "creditor_1026_2_a_17_v",
      sellerKey: SELLER.toLowerCase(),
      calendarYear: 2026,
      rollingCount: 6,
      calendarYearCount: 6,
      decisionRef: `${tag}-decision-ref`,
    });
    // A row whose stored shape no longer parses.
    await record(orgA, noteA, "atr_determination_written", { garbage: true });

    // ANOTHER account's row that points at THIS account's note id: must never appear for orgA.
    await record(orgB, noteA, "origination_facts", facts({ sellerType: "natural_person" }));
    await record(orgB, noteB, "origination_facts", facts({ sellerType: "estate_or_trust" }));
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const id of orgIds) {
      await db.execute(sql`DELETE FROM note_origination_records WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM notes WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
    await pool.end().catch(() => undefined);
  });

  const read = async (orgId: number, id: unknown) => {
    const { paxGetNoteOriginationRecords } = await import("../../server/ai/creativeFinanceTools");
    return paxGetNoteOriginationRecords(orgId, id);
  };

  it("returns the four readable kinds in recorded order, with the correction chain marked", async () => {
    const out = await read(orgA, String(noteA));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const records = out.data.records as Array<Record<string, unknown>>;
    expect(records.map((r) => r.kind)).toEqual([
      "origination_facts",
      "origination_facts",
      "rmlo_engagement",
      "activation_gate_passed",
      "atr_determination_written",
      "atr_determination_written",
    ]);
    expect(out.data.noteId).toBe(noteA);
    expect(out.data.recordsOnFile).toBe(6);
    expect(out.data.truncated).toBe(false);
    // The first facts row was corrected by the second: both stay on file, one marked superseded.
    expect(records[0]).toMatchObject({ superseded: true, correctsAnEarlierRecord: false });
    expect(records[1]).toMatchObject({ superseded: false, correctsAnEarlierRecord: true });
    expect((records[0].detail as Record<string, unknown>).balloon).toBe("yes");
    expect((records[1].detail as Record<string, unknown>).balloon).toBe("no");
    expect(records[2].detail).toEqual({ statedFieldsComplete: true });
    expect(records[3].detail).toMatchObject({ engineVersion: "seller-finance-gate-1", atrBasis: { kind: "exemption", code: "raw_land" } });
    expect(records[4].detail).toEqual({ attestedAt: "2026-05-02T12:00:00.000Z" });
  });

  it("says what it is: records, not findings", async () => {
    const out = await read(orgA, noteA);
    if (!out.ok) throw new Error("expected ok");
    expect(String(out.data.coverage)).toMatch(/records, not findings/);
    expect(String(out.data.coverage)).toMatch(/never whether an exclusion applies/);
    expect(String(out.data.notCovered)).toMatch(/determination/);
  });

  it("never returns the founder-only threshold release, or any identity", async () => {
    const out = await read(orgA, noteA);
    if (!out.ok) throw new Error("expected ok");
    const body = JSON.stringify(out.data);
    expect(body).not.toContain("threshold_release");
    expect(body).not.toContain("creditor_1026_2_a_17_v");
    expect(body).not.toContain(`${tag}-decision-ref`);
    expect(body.toLowerCase()).not.toContain(SELLER.toLowerCase()); // seller key
    expect(body).not.toContain(RMLO_NAME);
    expect(body).not.toContain(LICENCE);
    expect(body).not.toContain(RECORDER);
    expect(body).not.toContain(ATTESTOR);
    expect(body).not.toContain("sellerKey");
    expect(body).not.toContain("recordedBy");
  });

  it("ORG ISOLATION (note): another account's note id reads as not in this account, in both directions", async () => {
    for (const [org, id] of [[orgA, noteB], [orgB, noteA]] as const) {
      const out = await read(org, String(id));
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.refusal.what).toMatch(/No originated note with that number is in this account/);
    }
  });

  it("ORG ISOLATION (records): another account's row pointing at this account's note never appears", async () => {
    const a = await read(orgA, noteA);
    if (!a.ok) throw new Error("expected ok");
    const sellerTypes = (a.data.records as Array<{ kind: string; detail?: { sellerType?: string } }>)
      .filter((r) => r.kind === "origination_facts")
      .map((r) => r.detail?.sellerType);
    expect(sellerTypes).toEqual(["entity", "entity"]); // never orgB's "natural_person"
    expect(a.data.recordsOnFile).toBe(6);

    const b = await read(orgB, noteB);
    if (!b.ok) throw new Error("expected ok");
    expect(b.data.recordsOnFile).toBe(1);
    expect((b.data.records as Array<{ detail: { sellerType: string } }>)[0].detail.sellerType).toBe("estate_or_trust");
  });

  it("a note with no records says so", async () => {
    const out = await read(orgA, emptyNoteA);
    if (!out.ok) throw new Error("expected ok");
    expect(out.data.recordsOnFile).toBe(0);
    expect(out.data.records).toEqual([]);
  });

  it("a malformed id is a plain refusal — never a throw, never a query", async () => {
    for (const bad of [undefined, null, "", "abc", "-1", "0", 0, -4, 1.5, "1.5", "1; DROP TABLE notes", "99999999999", 2 ** 31, "  ", {}, [1], true]) {
      const out = await read(orgA, bad);
      expect(out.ok, JSON.stringify(bad)).toBe(false);
      if (!out.ok) expect(out.refusal.what).toBe("That is not a serviced-note number");
    }
    // A whole number with surrounding space is accepted as the same note.
    const ok = await read(orgA, ` ${noteA} `);
    expect(ok.ok).toBe(true);
  });

  it("a row whose stored shape does not parse is reported unreadable, with no detail", async () => {
    const out = await read(orgA, noteA);
    if (!out.ok) throw new Error("expected ok");
    const records = out.data.records as Array<Record<string, unknown>>;
    const bad = records[5];
    expect(bad).toMatchObject({ kind: "atr_determination_written", readable: false });
    expect(bad).not.toHaveProperty("detail");
    expect(records.slice(0, 5).every((r) => r.readable === true)).toBe(true);
  });

  it("is a pure read: no record is written or changed", async () => {
    const before = [await recordCount(orgA), await recordCount(orgB)];
    await read(orgA, noteA);
    await read(orgB, noteB);
    await read(orgA, noteB);
    expect([await recordCount(orgA), await recordCount(orgB)]).toEqual(before);
  });

  it("the executor result for a refusal carries a plain refusal, for a read the data", async () => {
    const { creativeFinanceOutcomeToResult } = await import("../../server/ai/creativeFinanceTools");
    expect(creativeFinanceOutcomeToResult(await read(orgA, noteA))).toMatchObject({ success: true });
    const refused = creativeFinanceOutcomeToResult(await read(orgA, "nope"));
    expect(refused.success).toBe(false);
    expect(refused.data).toBeUndefined();
  });
});
