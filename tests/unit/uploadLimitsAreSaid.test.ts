/**
 * A photo page takes as many photos as it says, and a file over a limit is told
 * what the limit is.
 *
 * The photo routes are written for up to 10 photos, but the shared upload
 * middleware stopped every request at 5, and the error it raised had no status,
 * so the sixth photo (or one photo over 10 MB) came back as a 500 "something
 * went wrong on our end".
 *
 * The real routes, the real middleware and the real last error handler. Photo
 * storage is not configured here, so an upload that gets past the limits is
 * refused with the 503 that says so: that 503 is the proof it got past.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

vi.mock("../../server/auth", () => ({
  isAuthenticated: (_req: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (_req: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: { select: () => ({ from: () => ({ where: async () => [{ id: "r1" }] }) }) } }));
vi.mock("../../server/storage", () => ({ db: {}, storage: { getLead: async () => ({ id: 5 }) } }));

import { registerRehabPhotoRoutes } from "../../server/routes-rehab-photos";
import { registerMoveInspectionRoutes } from "../../server/routes-move-inspections";
import fieldScoutRouter from "../../server/routes-field-scout";
import { createUploadMiddleware } from "../../server/middleware/fileUploadSecurity";
import { terminalErrorHandler } from "../../server/middleware/terminalErrorHandler";

const ROOT = path.resolve(__dirname, "../..");
const app = express();
app.use((req, _res, next) => {
  Object.assign(req, { organization: { id: 7 }, organizationId: 7, user: { id: "u1" } });
  next();
});
registerRehabPhotoRoutes(app);
registerMoveInspectionRoutes(app);
app.use("/api", fieldScoutRouter);
app.post("/one", createUploadMiddleware({ maxSizeMB: 1 }).single("file"), (_req, res) => res.json({ ok: true }));
app.use(terminalErrorHandler);

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const send = (url: string, count: number, field = "photos", bytes = JPEG) => {
  let r = request(app).post(url);
  for (let i = 0; i < count; i++) r = r.attach(field, bytes, `p${i}.jpg`);
  return r;
};

beforeEach(() => {
  delete process.env.DOCUMENTS_S3_BUCKET;
});

const INSPECTION = "3f6d1f0e-9c1b-4a86-8a5e-2f1f6b0c7d11";
const PHOTO_ROUTES = ["/api/leads/5/photos", "/api/rehabs/r1/photos", `/api/inspections/${INSPECTION}/photos`];

describe.each(PHOTO_ROUTES)("%s", (url) => {
  it("takes ten photos at once", async () => {
    const res = await send(url, 10);
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body.message).toMatch(/was not saved/);
  });

  it("answers eleven with the limit, not a fault of ours", async () => {
    const res = await send(url, 11);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "TOO_MANY_FILES", message: "Upload up to 10 files at a time. Nothing was uploaded." });
  });

  it("answers a photo that is too big with the limit", async () => {
    const res = await send(url, 1, "photos", Buffer.concat([JPEG, Buffer.alloc(10 * 1024 * 1024)]));
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ error: "FILE_TOO_LARGE", message: "Each file can be up to 10 MB. Nothing was uploaded." });
  });
});

describe("a one-file upload", () => {
  it("says a wrong field and a refused file type plainly, and still takes a good one", async () => {
    expect((await send("/one", 1, "file")).status).toBe(200);
    const wrong = await send("/one", 1, "other");
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe("BAD_UPLOAD");
    const type = await request(app).post("/one").attach("file", JPEG, "run.exe");
    expect(type.status).toBe(400);
    expect(type.body.message).toBe("Disallowed file type: .exe");
  });
});

describe("population: every route that takes several files", () => {
  const dir = path.join(ROOT, "server");
  const sources = fs.readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.includes(".test."))
    .map((f) => ({ f: `server/${f}`, src: stripComments(fs.readFileSync(path.join(dir, f), "utf8")) }));

  it("is one of the three proven above, and nothing else builds its own multer", () => {
    expect(sources.length).toBeGreaterThan(500);
    const many = sources.filter(({ src }) => /[uU]pload\w*\.array\(/.test(src)).map(({ f }) => f).sort();
    expect(many).toEqual(["server/middleware/fileUploadSecurity.ts", "server/routes-field-scout.ts", "server/routes-move-inspections.ts", "server/routes-rehab-photos.ts"]);
    expect(sources.filter(({ src }) => /from ["']multer["']/.test(src)).map(({ f }) => f)).toEqual(["server/middleware/fileUploadSecurity.ts"]);
  });
});
