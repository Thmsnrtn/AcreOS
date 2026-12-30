/**
 * Joining a team never removes the person's own company, and opens the team's
 * (2026-12-28). Real routes, real middleware, real database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import { rateLimit } from "express-rate-limit";
import request from "supertest";
import { eq } from "drizzle-orm";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("joiningKeepsYourCompany.realdb.test.ts");

type Req = { header: (n: string) => string | undefined; user: unknown; cookies: Record<string, string> };
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (r: unknown, _res: unknown, next: () => void) => {
    const req = r as Req;
    const id = req.header("x-test-user");
    req.user = { id, email: `${id}@joining.test` };
    req.cookies = Object.fromEntries((req.header("cookie") ?? "").split("; ").filter(Boolean).map((c) => c.split("=") as [string, string]));
    next();
  },
}));
vi.mock("../../server/services/inviteRateLimit", () => ({
  checkInviteCreateLimit: async () => ({ allowed: true, limit: 100, retryAfterSeconds: 0 }),
  checkInviteAcceptLimit: async () => ({ allowed: true }),
}));

const tag = `join${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("joining a team keeps your own company — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let team = 0;
  let ACTIVE_ORG_COOKIE = "";
  const made: number[] = [];

  async function company(owner: string, more: Partial<typeof import("@shared/schema").organizations.$inferInsert> = {}): Promise<number> {
    const [org] = await db.insert(s.organizations).values({ name: `${owner}-co`, slug: `${owner}-co`, ownerId: owner, ...more }).returning();
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: owner, role: "owner" });
    made.push(org.id);
    return org.id;
  }
  const accept = async (person: string, to = team) => {
    const { hashInviteToken, inviteTokenLast4 } = await import("../../server/utils/inviteTokens");
    const token = `${person}-${to}-0123456789abcdef`;
    await db.insert(s.organizationInvitations).values({
      organizationId: to, email: `${person}@joining.test`, role: "member", invitedByUserId: `${tag}-boss`,
      inviteTokenHash: hashInviteToken(token), inviteTokenLast4: inviteTokenLast4(token), expiresAt: new Date(Date.now() + 86_400_000),
    } as typeof s.organizationInvitations.$inferInsert);
    const res = await request(app).post("/api/organization/invitations/accept").set("x-test-user", person).send({ token });
    expect(res.status, res.text).toBe(200);
    return res;
  };
  const exists = async (id: number) => (await db.select().from(s.organizations).where(eq(s.organizations.id, id))).length === 1;
  /** The company the person's next request works in. */
  const opens = async (person: string, cookie?: string) => {
    const req = request(app).get("/which").set("x-test-user", person);
    return (await (cookie ? req.set("Cookie", cookie) : req)).body.id;
  };
  const cookieOf = (res: request.Response) => String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg, ...picker } = await import("../../server/middleware/getOrCreateOrg");
    ({ ACTIVE_ORG_COOKIE } = picker);
    app.get("/which", rateLimit({ windowMs: 60_000, limit: 10_000 }), isAuthenticated, getOrCreateOrg, (req, res) => void res.json({ id: (req as unknown as { organization: { id: number } }).organization.id }));
    team = await company(`${tag}-boss`, { onboardingCompleted: true, seatCount: 10 } as object);
  }, 120_000);
  afterAll(async () => {
    if (made.length) await deleteOrgRows(db, made).catch(() => undefined); // The team's audit rows are append-only.
  }, 90_000);

  it("a company holding only bought notes is still there afterwards", async () => {
    const person = `${tag}-investor`;
    const own = await company(person);
    await db.insert(s.acquiredNotes).values({ organizationId: own, noteNumber: "N-1", payerName: "Ann", paymentDueDay: 1, nextPaymentDate: "2027-01-01", firstPaymentDate: "2026-02-01", acquisitionDate: "2026-01-01", acquisitionPriceCents: 1, originalPrincipalCents: 1_000_000, currentBalanceCents: 900_000, interestRateBps: 900, termMonths: 60, paymentAmountCents: 20_000, originationDate: "2026-01-01", maturityDate: "2031-01-01" } as unknown as typeof s.acquiredNotes.$inferInsert);
    await accept(person);
    expect(await exists(own)).toBe(true);
    expect(await db.select().from(s.acquiredNotes).where(eq(s.acquiredNotes.organizationId, own))).toHaveLength(1);
  });

  it("even an empty company is left alone, and a paid one", async () => {
    for (const [name, more] of [["empty", {}], ["paid", { stripeSubscriptionId: `sub_${tag}`, subscriptionTier: "pro" }]] as const) {
      const own = await company(`${tag}-${name}`, more);
      await accept(`${tag}-${name}`);
      expect(await exists(own), name).toBe(true);
    }
  });

  it("the person lands in the team, and can go back to their own", async () => {
    const person = `${tag}-switcher`;
    const own = await company(person, { onboardingCompleted: true });
    expect(await opens(person)).toBe(own);
    const cookie = cookieOf(await accept(person));
    expect(await opens(person, cookie)).toBe(team);
    expect(await opens(person, cookie.replace(String(team), String(own)))).toBe(own);
  });

  it("a company picked in the switcher opens, even one that was never set up", async () => {
    const person = `${tag}-picker`;
    const own = await company(person);
    const unfinishedTeam = await company(`${tag}-boss2`, { seatCount: 10 } as object);
    const pick = (id: number) => `${ACTIVE_ORG_COOKIE}=${id}`;

    expect(await opens(person, cookieOf(await accept(person)))).toBe(team);
    expect(await opens(person, pick(own))).toBe(own);
    // The team just joined opens too, though it has not finished setting up.
    expect(await opens(person, cookieOf(await accept(person, unfinishedTeam)))).toBe(unfinishedTeam);
    expect(await opens(person, pick(team))).toBe(team);

    // "Re-run onboarding" marks a company as not set up; it stays the one picked.
    await db.update(s.organizations).set({ onboardingCompleted: true }).where(eq(s.organizations.id, own));
    expect(await opens(person, pick(own))).toBe(own);
    await db.update(s.organizations).set({ onboardingCompleted: false }).where(eq(s.organizations.id, own));
    expect(await opens(person, pick(own))).toBe(own);
  });

  it("on a new device: the team, unless their own company is one they set up or pay for", async () => {
    for (const [name, more, lands] of [
      ["unused", {}, "team"],
      ["setup", { onboardingCompleted: true }, "own"],
      ["payer", { stripeSubscriptionId: `sub2_${tag}` }, "own"],
      ["founder", { isFounder: true }, "own"],
    ] as const) {
      const person = `${tag}-new-${name}`;
      const own = await company(person, more);
      await accept(person);
      expect(await opens(person), name).toBe(lands === "team" ? team : own);
    }
  });

  it("someone on no other team opens their own unfinished company, and one removed from the team goes back to theirs", async () => {
    const alone = `${tag}-alone`;
    const own = await company(alone);
    expect(await opens(alone)).toBe(own);
    await accept(alone);
    expect(await opens(alone)).toBe(team);
    await db.update(s.teamMembers).set({ isActive: false }).where(eq(s.teamMembers.userId, alone));
    expect(await opens(alone)).toBe(own);
  });
});
