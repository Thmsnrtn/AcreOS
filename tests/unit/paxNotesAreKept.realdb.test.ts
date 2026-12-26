/**
 * Pax adds to a record's notes; it never erases them, and it never says it saved
 * a note it did not save.
 *
 * Before: update_lead_status wrote `args.notes` over `leads.notes`, so "mark
 * John as negotiating, he wants $40k" replaced two years of notes. And
 * update_property took a note, dropped it (properties have no notes column) and
 * answered "Property updated successfully".
 *
 * Real database, real executeTool. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("paxNotesAreKept");
const describeReal = realDbAvailable ? describe : describe.skip;
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const STAMP = "\\[Pax \\d{1,2}/\\d{1,2}/\\d{4}\\]";

describeReal("Pax keeps existing notes (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let tools: typeof import("../../server/ai/tools");
  let org: import("../../shared/schema").Organization;
  let otherOrg: import("../../shared/schema").Organization;

  const lead = async (notes: string | null) =>
    (await db.insert(schema.leads).values({ organizationId: org.id, firstName: "John", lastName: "Smith", type: "seller", status: "responded", notes }).returning())[0];
  const property = async (dueDiligenceData: Record<string, unknown> | null) =>
    (await db.insert(schema.properties).values({ organizationId: org.id, apn: `K-${suffix}`, county: "Pima", state: "AZ", sizeAcres: "5", status: "owned", dueDiligenceData: dueDiligenceData as typeof schema.properties.$inferInsert["dueDiligenceData"] }).returning())[0];
  const leadRow = async (id: number) => (await db.select().from(schema.leads).where(drizzle.and(drizzle.eq(schema.leads.id, id), drizzle.eq(schema.leads.organizationId, org.id))))[0];
  const propertyRow = async (id: number) => (await db.select().from(schema.properties).where(drizzle.and(drizzle.eq(schema.properties.id, id), drizzle.eq(schema.properties.organizationId, org.id))))[0];

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    tools = await import("../../server/ai/tools");
    const make = async (tag: string) =>
      (await db.insert(schema.organizations).values({ name: `PN ${tag} ${suffix}`, slug: `pn-${tag}-${suffix}`, ownerId: `pn-${tag}-${suffix}` }).returning())[0];
    org = await make("a");
    otherOrg = await make("b");
  }, 120_000);

  afterAll(async () => {
    if (!db || !org) return;
    const ids = [org.id, otherOrg.id];
    const { inArray } = drizzle;
    await db.delete(schema.activityLog).where(inArray(schema.activityLog.organizationId, ids));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, ids));
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, ids));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, ids));
  }, 120_000);

  it("a status note goes below the lead's existing notes, dated", async () => {
    const l = await lead("Two years of history.");
    const res = await tools.executeTool("update_lead_status", { lead_id: l.id, status: "negotiating", notes: "He wants $40k" }, org);
    expect(res.success).toBe(true);
    const row = await leadRow(l.id);
    expect(row.status).toBe("negotiating");
    expect(row.notes).toMatch(new RegExp(`^Two years of history\\.\\n\\n${STAMP}\\nHe wants \\$40k$`));
  }, 60_000);

  it("a lead with no notes gets just the note; a status change with no note leaves them alone", async () => {
    const l = await lead(null);
    await tools.executeTool("update_lead_status", { lead_id: l.id, status: "negotiating", notes: "first" }, org);
    const first = (await leadRow(l.id)).notes;
    expect(first).toMatch(new RegExp(`^${STAMP}\\nfirst$`));
    await tools.executeTool("update_lead_status", { lead_id: l.id, status: "accepted" }, org);
    expect((await leadRow(l.id)).notes).toBe(first);
  }, 60_000);

  it("notes added at the same moment are all kept", async () => {
    const l = await lead("base");
    const p = await property({ researchNotes: "base" });
    const { appendLeadNote, appendPropertyResearchNote } = await import("../../server/storage/paxNotes");
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => [appendLeadNote(org.id, l.id, `n${i}.`), appendPropertyResearchNote(org.id, p.id, `n${i}.`)]).flat(),
    );
    const leadNotes = (await leadRow(l.id)).notes ?? "";
    const propertyNotes = String(((await propertyRow(p.id)).dueDiligenceData as Record<string, unknown>).researchNotes);
    for (const text of [leadNotes, propertyNotes]) {
      expect(text.startsWith("base\n\n")).toBe(true);
      for (let i = 0; i < 8; i++) expect(text).toContain(`n${i}.`);
    }
  }, 60_000);

  it("a property note is stored where the property page shows it, and the rest of that data is kept", async () => {
    const p = await property({ researchNotes: "Well drilled 2019.", taxesCurrent: true });
    const res = await tools.executeTool("update_property", { property_id: p.id, notes: "Gate code 4411" }, org);
    expect(res.success).toBe(true);
    const dd = (await propertyRow(p.id)).dueDiligenceData as Record<string, unknown>;
    expect(dd.researchNotes).toMatch(new RegExp(`^Well drilled 2019\\.\\n\\n${STAMP}\\nGate code 4411$`));
    expect(dd.taxesCurrent).toBe(true);
    // Never the listing description, which buyers can read.
    expect((await propertyRow(p.id)).description).toBeNull();
    // The answer names the place, and the page reads that key.
    expect(JSON.stringify(res)).toMatch(/Research Notes/);
  }, 60_000);

  it("a property with no due-diligence data takes a note too", async () => {
    const p = await property(null);
    await tools.executeTool("update_property", { property_id: p.id, notes: "Gate code 4411" }, org);
    expect(((await propertyRow(p.id)).dueDiligenceData as Record<string, unknown>).researchNotes).toMatch(/Gate code 4411$/);
  }, 60_000);

  it("another account's records are refused and unchanged", async () => {
    const l = await lead("mine");
    const p = await property({ researchNotes: "mine" });
    const a = await tools.executeTool("update_lead_status", { lead_id: l.id, status: "negotiating", notes: "theirs" }, otherOrg);
    const b = await tools.executeTool("update_property", { property_id: p.id, notes: "theirs" }, otherOrg);
    expect([a.success, b.success]).toEqual([false, false]);
    const { appendLeadNote, appendPropertyResearchNote } = await import("../../server/storage/paxNotes");
    expect(await appendLeadNote(otherOrg.id, l.id, "theirs")).toBeUndefined();
    expect(await appendPropertyResearchNote(otherOrg.id, p.id, "theirs")).toBeUndefined();
    expect((await leadRow(l.id)).notes).toBe("mine");
    expect(((await propertyRow(p.id)).dueDiligenceData as Record<string, unknown>).researchNotes).toBe("mine");
  }, 60_000);
});
