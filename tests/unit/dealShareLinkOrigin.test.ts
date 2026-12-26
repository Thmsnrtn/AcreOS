/**
 * The link a person sends their attorney (2026-12-21): it sits on the
 * organization's own verified domain when that is where they are working, and
 * on the main address when APP_URL is unset. It used to fall back to a host
 * with no DNS, and it named our address to a white-label customer's attorney.
 */
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_ORIGIN } from "../../shared/brand";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/storage", () => ({ storage: { getDeal: async () => ({ id: 3 }) }, db: { execute: async () => undefined } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/services/closingEvidence", () => ({}));
vi.mock("../../server/services/closingChecklistGenerator", () => ({}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _res: unknown, next: () => void) => { req.organization = { id: 7 }; next(); },
}));

import { registerClosingRoutes } from "../../server/routes-closing";

const saved = process.env.APP_URL;
afterEach(() => {
  if (saved === undefined) delete process.env.APP_URL;
  else process.env.APP_URL = saved;
});

async function shareLink(domainOwner: number | null): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.whiteLabelOrg = domainOwner === null ? null : { orgId: domainOwner, brandName: "B", primaryColor: "#000", domain: "brand.example" };
    next();
  });
  registerClosingRoutes(app);
  const res = await request(app).post("/api/deals/3/share").send({});
  expect(res.status).toBe(200);
  return String(res.body.url).replace(/[0-9a-f]{64}$/, "TOKEN");
}

describe("POST /api/deals/:id/share", () => {
  it("falls back to the main address when APP_URL is unset", async () => {
    delete process.env.APP_URL;
    expect(await shareLink(null)).toBe(`${APP_ORIGIN}/shared/deal/TOKEN`);
  });

  it("uses APP_URL when it is set", async () => {
    process.env.APP_URL = "https://app.example.test/";
    expect(await shareLink(null)).toBe("https://app.example.test/shared/deal/TOKEN");
  });

  it("keeps the organization's own domain, and never another organization's", async () => {
    process.env.APP_URL = "https://app.example.test";
    expect(await shareLink(7)).toBe("https://brand.example/shared/deal/TOKEN");
    expect(await shareLink(8)).toBe("https://app.example.test/shared/deal/TOKEN");
  });
});
