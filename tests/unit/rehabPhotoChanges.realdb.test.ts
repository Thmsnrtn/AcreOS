/**
 * A rehab photo can be moved to another tag or removed (2027-01-01).
 *
 * A photo put up with the wrong tag, or on the wrong rehab, stayed there: there
 * was no way to change or remove one. Removing takes the row and the stored
 * file together, and a file that can't be deleted keeps the row.
 *
 * The real routes, document store and database; only the S3 client is a double.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

const h = vi.hoisted(() => ({ org: 0, deletes: [] as unknown[], storeDown: false }));
useRealDb("rehabPhotoChanges.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: object, _res: unknown, next: () => void) => { Object.assign(req, { user: { id: "photo-user" } }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: object, _res: unknown, next: () => void) => { Object.assign(req, { organization: { id: h.org }, organizationId: h.org }); next(); },
}));
vi.mock("@aws-sdk/client-s3", () => {
  class DeleteObjectCommand { constructor(public input: unknown) {} }
  class S3Client {
    async send(cmd: unknown) {
      if (h.storeDown) throw new Error("S3 unavailable");
      if (cmd instanceof DeleteObjectCommand) h.deletes.push(cmd.input);
      return {};
    }
  }
  return { S3Client, DeleteObjectCommand };
});

const tag = `rpc-${Math.random().toString(36).slice(2, 10)}`;

describe.runIf(realDbAvailable)("changing a rehab photo (real database)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let api: ReturnType<typeof request>;
  let mine = { org: 0, rehab: "", otherRehab: "" };
  let theirs = { org: 0, rehab: "", otherRehab: "" };

  beforeAll(async () => {
    vi.stubEnv("DOCUMENTS_S3_BUCKET", "acre-docs");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIA_TEST");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    s = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    const account = async (slug: string) => {
      const [o] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: slug }).returning();
      const places = await db.insert(s.properties).values(["1", "2"].map((no) => ({ organizationId: o.id, apn: `${slug}-${no}`, county: "Knox", state: "TN", sizeAcres: "0.2" }))).returning();
      const made = await db.insert(s.rehabs).values(places.map((p) => ({ organizationId: o.id, propertyId: p.id, name: p.apn, purchaseClosingCents: 0 }))).returning();
      return { org: o.id, rehab: made[0].id, otherRehab: made[1].id };
    };
    mine = await account(tag);
    theirs = await account(`${tag}x`);
    const { registerRehabPhotoRoutes } = await import("../../server/routes-rehab-photos");
    const app = express();
    app.use(express.json());
    registerRehabPhotoRoutes(app);
    api = request(app);
  }, 120_000);
  afterAll(async () => { await deleteOrgRows(db, [mine.org, theirs.org]); vi.unstubAllEnvs(); });
  beforeEach(() => { h.org = mine.org; h.deletes = []; h.storeDown = false; });

  const photo = async (who: { org: number; rehab: string }, s3Key = `s3://acre-docs/org/${who.org}/rehabs/a.jpg`) =>
    (await db.insert(s.rehabPhotos).values({ organizationId: who.org, rehabId: who.rehab, tag: "after", s3Key }).returning())[0].id;
  const row = async (id: string) => (await db.select().from(s.rehabPhotos).where(eq(s.rehabPhotos.id, id)))[0];
  const url = (rehab: string, id: string) => `/api/rehabs/${rehab}/photos/${id}`;

  it("moves to another tag, or to none", async () => {
    const id = await photo(mine);
    const still = await photo(mine);
    expect((await api.patch(url(mine.rehab, id)).send({ tag: "before" })).body).toEqual({ photo: { id, tag: "before" } });
    expect((await row(id)).tag).toBe("before");
    expect((await api.patch(url(mine.rehab, id)).send({ tag: null })).status).toBe(200);
    expect((await row(id)).tag).toBeNull();
    expect((await row(still)).tag).toBe("after");
  });

  it("refuses a tag it doesn't have, and anything else in the request", async () => {
    const id = await photo(mine);
    for (const body of [{ tag: "kitchen" }, {}, { tag: "before", s3Key: "s3://acre-docs/org/1/x.jpg" }]) {
      expect((await api.patch(url(mine.rehab, id)).send(body)).status).toBe(422);
    }
    expect((await row(id)).tag).toBe("after");
  });

  it("is removed with its file", async () => {
    const id = await photo(mine);
    const still = await photo(mine);
    expect((await api.delete(url(mine.rehab, id))).body).toEqual({ deleted: true, id });
    expect(await row(id)).toBeUndefined();
    expect(h.deletes).toEqual([{ Bucket: "acre-docs", Key: `org/${mine.org}/rehabs/a.jpg` }]);
    expect(await row(still)).toBeDefined();
  });

  it("stays when its file can't be deleted", async () => {
    const id = await photo(mine);
    h.storeDown = true;
    expect((await api.delete(url(mine.rehab, id))).status).toBe(500);
    expect(await row(id)).toBeDefined();
  });

  it("never deletes another organization's file, even when the record names it", async () => {
    const id = await photo(mine, `s3://acre-docs/org/${theirs.org}/rehabs/a.jpg`);
    expect((await api.delete(url(mine.rehab, id))).status).toBe(500);
    expect(h.deletes).toEqual([]);
    expect(await row(id)).toBeDefined();
  });

  it("a record whose file was never kept is just removed", async () => {
    const id = await photo(mine, "rehabs/r1/old.jpg");
    h.storeDown = true;
    expect((await api.delete(url(mine.rehab, id))).status).toBe(200);
    expect(await row(id)).toBeUndefined();
  });

  it("another organization's photo, and another rehab's, can't be reached", async () => {
    const foreign = await photo(theirs);
    const own = await photo(mine);
    for (const at of [url(theirs.rehab, foreign), url(mine.rehab, foreign), url(mine.otherRehab, own)]) {
      expect((await api.patch(at).send({ tag: "before" })).status).toBe(404);
      expect((await api.delete(at)).status).toBe(404);
    }
    expect((await row(foreign)).tag).toBe("after");
    expect((await row(own)).tag).toBe("after");
    expect(h.deletes).toEqual([]);
  });
});
