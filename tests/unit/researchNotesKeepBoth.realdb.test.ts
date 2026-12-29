/**
 * Saving the Research Notes box never drops a note added while someone typed.
 * The box saves its whole text, and Pax or a teammate can write to the same
 * notes meanwhile; the save used to put the older copy back over theirs.
 * The real route over a real database. SYNTHETIC data, own organizations.
 */
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("researchNotesKeepBoth.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: "rnk-user" }; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: number }, _res: unknown, next: () => void) => { req.organization = h.org; req.organizationId = h.org.id; next(); },
}));

const tag = `rnk${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
let app: express.Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let notes: typeof import("../../server/storage/paxNotes");
let n = 0;

const property = async (researchNotes?: string, extra: Record<string, unknown> = {}) => (await db.insert(s.properties).values({
  organizationId: h.org.id, apn: `${tag}-${++n}`, county: "Navajo", state: "AZ", sizeAcres: "10",
  dueDiligenceData: { taxesCurrent: true, ...(researchNotes === undefined ? {} : { researchNotes }) }, ...extra,
} as never).returning())[0].id;
const data = async (id: number) => (await db.select().from(s.properties).where(eq(s.properties.id, id)))[0].dueDiligenceData as Record<string, unknown>;
const save = (id: number | string, basedOn: unknown, text: unknown) => request(app).put(`/api/properties/${id}/research-notes`).send({ text, basedOn });

describe.runIf(realDbAvailable)("PUT /api/properties/:id/research-notes", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    notes = await import("../../server/storage/paxNotes");
    for (const x of ["a", "b"]) {
      const [org] = await db.insert(s.organizations).values({ name: `${tag}${x}`, slug: `${tag}${x}`, ownerId: `${tag}${x}` } as never).returning();
      orgIds.push(org.id);
    }
    app = express();
    app.use(express.json());
    const { registerPropertyRoutes } = await import("../../server/routes-properties");
    registerPropertyRoutes(app);
  });
  beforeEach(() => { h.org = { id: orgIds[0] }; });
  afterAll(async () => {
    await deleteOrgRows(db, orgIds).catch(() => undefined);
    for (const org of orgIds) await db.delete(s.organizations).where(eq(s.organizations.id, org)).catch(() => undefined);
  });

  it("with nothing added meanwhile the notes are what was typed, and the rest of the data stays", async () => {
    const id = await property("Well drilled 2019.");
    const res = await save(id, "Well drilled 2019.", "Well drilled 2019. Dry.");
    expect(res.status, res.text).toBe(200);
    expect(res.body.dueDiligenceData.researchNotes).toBe("Well drilled 2019. Dry.");
    expect(await data(id)).toEqual({ taxesCurrent: true, researchNotes: "Well drilled 2019. Dry.", researchNotesUpdatedAt: expect.any(String) });
  });

  it("a note Pax adds meanwhile stays, under the text that was typed", async () => {
    const id = await property("Well drilled 2019.");
    await notes.appendPropertyResearchNote(h.org.id, id, "Gate code 4411", "UTC");
    const pax = String((await data(id)).researchNotes).slice("Well drilled 2019.".length);
    const res = await save(id, "Well drilled 2019.", "Well drilled 2019. Dry.\nCall first.");
    expect(res.body.dueDiligenceData.researchNotes).toBe(`Well drilled 2019. Dry.\nCall first.${pax}`);
    expect(pax).toMatch(/Gate code 4411$/);
  });

  it("the first note typed into an empty box does not replace one added meanwhile", async () => {
    const id = await property();
    await notes.appendPropertyResearchNote(h.org.id, id, "Gate code 4411", "UTC");
    const res = await save(id, "", "Road washed out");
    expect(res.body.dueDiligenceData.researchNotes).toMatch(/Gate code 4411\n\nRoad washed out$/);
  });

  it("two people who rewrote the same notes both keep their words", async () => {
    const id = await property("Old");
    expect((await save(id, "Old", "Ana's version")).status).toBe(200);
    expect((await save(id, "Old", "Bo's version")).body.dueDiligenceData.researchNotes).toBe("Ana's version\n\nBo's version");
    // The same save sent twice is one note.
    expect((await save(id, "Old", "Ana's version\n\nBo's version")).body.dueDiligenceData.researchNotes).toBe("Ana's version\n\nBo's version");
  });

  it("words that only appear inside someone's sentence are not taken for the old notes", async () => {
    const id = await property("Dry");
    await save(id, "Dry", "Drywall in the barn");
    expect((await save(id, "Dry", "Wet")).body.dueDiligenceData.researchNotes).toBe("Drywall in the barn\n\nWet");
  });

  it("clearing the box clears those notes and not the one added meanwhile", async () => {
    const id = await property("Old");
    await notes.appendPropertyResearchNote(h.org.id, id, "Gate code 4411", "UTC");
    expect((await save(id, "Old", "")).body.dueDiligenceData.researchNotes).toMatch(/^\[Pax [^\]]+\]\nGate code 4411$/);
    const plain = await property("Old");
    expect((await save(plain, "Old", "")).body.dueDiligenceData.researchNotes).toBe("");
  });

  it("ten notes and ten saves at once: every note is still there", async () => {
    const id = await property("base");
    await Promise.all(Array.from({ length: 10 }, (_, i) => [
      notes.appendPropertyResearchNote(h.org.id, id, `added ${i}.`, "UTC"), save(id, "base", `typed ${i}.`),
    ]).flat());
    const kept = String((await data(id)).researchNotes);
    for (let i = 0; i < 10; i++) for (const w of [`added ${i}.`, `typed ${i}.`]) expect(kept.split(w), w).toHaveLength(2);
  });

  it("refuses a save without the text it started from, another account's property and a deleted one", async () => {
    const id = await property("Old");
    const deleted = await property("Old", { status: "deleted" });
    expect((await save(id, undefined, "New")).status).toBe(422);
    expect((await save(deleted, "Old", "New")).status).toBe(404);
    h.org = { id: orgIds[1] };
    expect((await save(id, "Old", "New")).status).toBe(404);
    expect((await data(id)).researchNotes).toBe("Old");
    expect((await data(deleted)).researchNotes).toBe("Old");
  });
});
