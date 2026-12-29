/**
 * Provisioning or verifying an org's sender identity is an org-level setting:
 * owner and admin only, the same gate as POST /api/email-domains.
 *
 * Before 2026-12-10, `POST /api/org/email-identity/provision` and `/verify`
 * required only a signed-in member, so any non-viewer seat could provision a
 * sender identity for the whole organization (G-1 internal review,
 * 2026-12-08). The real `requirePermission` and the real role table run here;
 * only the team-member lookup is stubbed, keyed by the role under test.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const { provisionIdentity, verifyIdentity } = vi.hoisted(() => ({
  provisionIdentity: vi.fn(async () => ({ ok: true, identityId: 1 })),
  verifyIdentity: vi.fn(async () => ({ ok: true, status: "verified" })),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/orgEmailIdentity", () => ({ provisionIdentity, verifyIdentity }));
vi.mock("../../server/services/unsubscribeTokens", () => ({ resolveToken: vi.fn(), markTokenUsed: vi.fn(), issueToken: vi.fn(), buildUnsubscribeUrl: vi.fn(), buildUnsubscribeMailto: vi.fn() }));
vi.mock("../../server/services/emailSuppressions", () => ({ suppress: vi.fn() }));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ orgId: 4242 }] }) }) }),
  },
}));
vi.mock("../../server/storage", () => ({
  storage: {
    getTeamMember: vi.fn(async (_orgId: number, userId: string) => ({
      id: 1,
      organizationId: 4242,
      userId,
      role: userId.replace(/^user-/, ""),
      isActive: true,
    })),
  },
  db: {},
}));
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, _res: any, next: any) => {
      req.user = { id: req.header("x-test-user") };
      next();
    },
    getOrCreateOrg: (req: any, _res: any, next: any) => {
      req.organization = { id: 4242 };
      next();
    },
  };
});

import { registerDeliverabilityRoutes } from "../../server/routes-deliverability";

function app() {
  const a = express();
  a.use(express.json());
  registerDeliverabilityRoutes(a);
  return a;
}

const CALLS = [
  { path: "/api/org/email-identity/provision", body: { fromAddress: "hello@example.com" }, spy: provisionIdentity },
  { path: "/api/org/email-identity/verify", body: { identityId: 9 }, spy: verifyIdentity },
] as const;

describe("email-identity writes need canAccessSettings (owner/admin)", () => {
  beforeEach(() => {
    provisionIdentity.mockClear();
    verifyIdentity.mockClear();
  });

  for (const { path, body, spy } of CALLS) {
    it.each([["member"], ["va"], ["viewer"]])(`${path}: refuses a %s seat and calls nothing`, async (role) => {
      const res = await request(app()).post(path).set("x-test-user", `user-${role}`).send(body);
      expect(res.status).toBe(403);
      expect(res.body.requiredPermission).toBe("canAccessSettings");
      expect(spy).not.toHaveBeenCalled();
    });

    // Vacuity floor: the same route, same mount, does reach the service for
    // the roles that hold the setting.
    it.each([["owner"], ["admin"]])(`${path}: lets a %s seat through`, async (role) => {
      const res = await request(app()).post(path).set("x-test-user", `user-${role}`).send(body);
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  }
});
