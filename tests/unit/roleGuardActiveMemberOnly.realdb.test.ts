/**
 * `requireRole` admits only an ACTIVE team_members row of an allowed role, in
 * THIS org (Lens 23 finding #2: without the isActive predicate an off-boarded
 * admin kept full role-gated access). Driven through the real middleware
 * against a real Postgres (skips without ACREOS_REAL_DATABASE_URL).
 *
 * Until 2026-12-08 nothing pinned the predicate: dropping `isActive` from the
 * guard's lookup left all 30 test files that name requireRole green. The
 * lookup is now one function, activeOrgRole, shared with Today's first-value
 * CTA; this file pins the guard's side of it.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("roleGuardActiveMemberOnly.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `rg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgs: number[] = [];

describe.runIf(realDbAvailable)("requireRole (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  const schema = () => import("@shared/schema");
  const database = async () => (await import("../../server/db")).db;

  const mkOrg = async (n: string) => {
    const db = await database();
    const { organizations } = await schema();
    const [o] = await db.insert(organizations).values({ name: `${tag}${n}`, slug: `${tag}${n}`, ownerId: `${tag}${n}` }).returning();
    orgs.push(o.id);
    return o.id;
  };
  const member = async (org: number, userId: string, role: string, isActive = true) => {
    const db = await database();
    const { teamMembers } = await schema();
    await db.insert(teamMembers).values({ organizationId: org, userId, role, isActive });
  };

  /** Runs requireRole(["owner","admin"]) for this user in this org; returns the HTTP outcome. */
  const guard = async (orgId: number, userId: string): Promise<number> => {
    const { requireRole } = await import("../../server/middleware/roleGuard");
    let status = 0;
    const res = {
      status(c: number) {
        status = c;
        return this;
      },
      json() {
        return this;
      },
      setHeader() {},
    };
    let passed = false;
    await requireRole(["owner", "admin"])(
      { user: { id: userId }, organization: { id: orgId } } as never,
      res as never,
      () => {
        passed = true;
      },
    );
    return passed ? 200 : status;
  };

  afterAll(async () => {
    const db = await database();
    const { eq } = await import("drizzle-orm");
    const s = await schema();
    for (const o of orgs) {
      await db.delete(s.teamMembers).where(eq(s.teamMembers.organizationId, o)).catch(() => undefined);
      await db.delete(s.organizations).where(eq(s.organizations.id, o)).catch(() => undefined);
    }
  });

  it("an active admin and owner pass; an inactive admin, a member, a viewer and a non-member are refused", async () => {
    const o = await mkOrg("a");
    await member(o, `${tag}-owner`, "owner");
    await member(o, `${tag}-admin`, "admin");
    await member(o, `${tag}-gone`, "admin", false);
    await member(o, `${tag}-member`, "member");
    await member(o, `${tag}-viewer`, "viewer");
    expect(await guard(o, `${tag}-owner`)).toBe(200);
    expect(await guard(o, `${tag}-admin`)).toBe(200);
    expect(await guard(o, `${tag}-gone`), "an off-boarded admin").toBe(403);
    expect(await guard(o, `${tag}-member`)).toBe(403);
    expect(await guard(o, `${tag}-viewer`)).toBe(403);
    expect(await guard(o, `${tag}-stranger`)).toBe(403);
  });

  it("an admin of another org is not an admin of this one", async () => {
    const a = await mkOrg("b");
    const b = await mkOrg("c");
    await member(b, `${tag}-badmin`, "admin");
    expect(await guard(a, `${tag}-badmin`)).toBe(403);
    expect(await guard(b, `${tag}-badmin`)).toBe(200);
  });
});
