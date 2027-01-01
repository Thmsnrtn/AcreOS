/**
 * Two saves of a customer's own connection at the same moment take turns: both
 * are kept in order and the last one is in use. Without the lock in
 * setByokCredential the second hits the one-live-row index and is lost.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("savingOwnKeysTakesTurns.realdb.test.ts");
vi.stubEnv("FIELD_ENCRYPTION_KEY", "ab".repeat(32));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe.runIf(realDbAvailable)("saving your own connection twice at once", () => {
  const tag = `turns${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  const orgs: number[] = [];

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    for (let i = 0; i < 4; i++) {
      const [org] = await db.insert(s.organizations).values({ name: tag, slug: `${tag}-${i}`, ownerId: tag } as never).returning();
      orgs.push(org.id);
    }
  }, 180_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgs.length) await deleteOrgRows(db, orgs).catch(() => undefined);
  }, 180_000);

  it("keeps every save, with exactly one in use", async () => {
    const { getByokCredential, setByokCredential } = await import("../../server/services/byok/key-vault");
    for (const organizationId of orgs) {
      const numbers = [1, 2, 3, 4].map((n) => `AC1:token:+1512555010${n}`);
      const saves = await Promise.allSettled(numbers.map((plaintext) => setByokCredential({ organizationId, channel: "twilio", plaintext })));
      expect(saves.map((r) => r.status)).toEqual(Array(4).fill("fulfilled"));
      const rows = await db.select().from(s.byokCredentials).where(orm.eq(s.byokCredentials.organizationId, organizationId));
      expect([rows.length, rows.filter((r) => r.revokedAt === null).length]).toEqual([4, 1]);
      expect(numbers).toContain(await getByokCredential({ organizationId, channel: "twilio" }));
    }
  });
});
