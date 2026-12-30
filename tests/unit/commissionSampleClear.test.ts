/**
 * AG5-3 — removeCommissionsForDeals (commissionService) against its real
 * sealed records store.
 *
 * The defect (vertical audit batch 5): commission records live in an
 * organizationIntegrations blob keyed by dealId; the sample-data clear
 * never touched them, so a commission on a cleared deal kept counting in
 * YTD summaries/statements/forecast inputs and stayed payable against a
 * deal that no longer exists. The clear now removes exactly the records
 * whose deals it deleted (sampleSeeder.test.ts pins that derivation at the
 * module boundary); this suite pins the store seam itself:
 *
 *   (a) removal drops exactly the named deals' records and persists the
 *       surviving set — the YTD summaries then read zero residue;
 *   (b) an empty or non-matching deal set removes nothing and writes
 *       nothing;
 *   (c) a removed record is no longer payable, while a surviving record
 *       still takes payments.
 *
 * The db is the established provider-keyed drizzle fake
 * (agentInvestorCommissionRoutes.test.ts pattern) with one extension: an
 * update APPLIES its set to the stored row, so post-write reads through
 * the service see the new state.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

const ORG = 9;
/** The middle of a year, so its year is 2026 in every time zone. The summaries take the year as an argument (2026-12-30). */
const CLOSED_AT = new Date("2026-06-15T12:00:00Z");

const H = vi.hoisted(() => {
  process.env.FIELD_ENCRYPTION_KEY ||= "0".repeat(64);
  return {
    members: [] as Array<Record<string, unknown>>,
    rows: {} as Record<string, Record<string, unknown> | undefined>,
    writes: [] as Array<Record<string, unknown>>,
    membersTable: null as unknown,
  };
});

/** Which organization_integrations provider a drizzle WHERE clause selects. */
function providerIn(where: unknown): string | null {
  const wanted = new Set(["commission_config", "commission_records", "commission_split_config"]);
  const seen = new Set<unknown>();
  const stack: unknown[] = [where];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string" && wanted.has(v)) return v;
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    for (const child of Object.values(v as Record<string, unknown>)) stack.push(child);
  }
  return null;
}

/** Every number appearing anywhere in a drizzle WHERE clause graph. */
function numbersIn(where: unknown): Set<number> {
  const out = new Set<number>();
  const seen = new Set<unknown>();
  const stack: unknown[] = [where];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "number") out.add(v);
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    for (const child of Object.values(v as Record<string, unknown>)) stack.push(child);
  }
  return out;
}

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => {
  const select = () => {
    let table: unknown;
    const q: any = {};
    q.from = (t: unknown) => {
      table = t;
      return q;
    };
    q.where = (w: unknown) => {
      const rows = () => {
        if (table === H.membersTable) return H.members;
        const p = providerIn(w);
        const row = p ? H.rows[p] : undefined;
        return row ? [row] : [];
      };
      return {
        limit: async () => rows(),
        then: (ok: (r: unknown) => unknown, bad: (e: unknown) => unknown) =>
          Promise.resolve(rows()).then(ok, bad),
      };
    };
    return q;
  };
  const insert = () => ({
    values: async (v: Record<string, unknown>) => {
      H.writes.push(v);
      if (typeof v.provider === "string") H.rows[v.provider] = { id: 99, ...v };
    },
  });
  const update = () => ({
    set: (v: Record<string, unknown>) => ({
      where: async (w: unknown) => {
        H.writes.push(v);
        const ids = numbersIn(w);
        for (const row of Object.values(H.rows)) {
          if (row && ids.has(row.id as number)) Object.assign(row, v);
        }
      },
    }),
  });
  return { db: { select, insert, update } };
});

const MEMBER = {
  id: 41,
  organizationId: ORG,
  userId: "user-1",
  displayName: "Avery Agent",
  email: "avery@example.com",
  isActive: true,
};

function makeRecord(dealId: number, totalOwedCents: number, paidCents = 0) {
  const now = CLOSED_AT;
  return {
    id: `comm_${dealId}_41_1`,
    organizationId: ORG,
    teamMemberId: 41,
    dealId,
    dealClosedAt: now,
    salePrice: 20_000_00,
    commissionRatePercent: 2.5,
    commissionAmountCents: totalOwedCents,
    flatBonusCents: 0,
    totalOwedCents,
    paidCents,
    status: paidCents >= totalOwedCents ? "paid" : paidCents > 0 ? "partial" : "owed",
    createdAt: now,
    updatedAt: now,
  };
}

async function seedRecords() {
  const { sealIntegrationCredentials } = await import(
    "../../server/services/integrationCredentials"
  );
  H.rows.commission_records = {
    id: 5,
    organizationId: ORG,
    provider: "commission_records",
    credentials: sealIntegrationCredentials(
      {
        records: [
          makeRecord(101, 500_00), // the cleared sample deal's record
          makeRecord(202, 700_00), // a real deal's record
          makeRecord(303, 900_00, 100_00), // another real deal, partly paid
        ],
      },
      ORG,
    ),
  };
}

beforeAll(async () => {
  const { teamMembers } = await import("@shared/schema");
  H.membersTable = teamMembers;
});

beforeEach(() => {
  H.members = [MEMBER];
  H.rows = {};
  H.writes = [];
});

describe("removeCommissionsForDeals — the AG5-3 store seam", () => {
  it("drops exactly the named deals' records; the YTD summaries then read zero residue from them", async () => {
    await seedRecords();
    const svc = await import("../../server/services/commissionService");

    const removed = await svc.removeCommissionsForDeals(ORG, [101]);
    expect(removed).toBe(1);
    expect(H.writes).toHaveLength(1);

    const summaries = await svc.getAgentCommissionSummaries(ORG, 2026);
    expect(summaries).toHaveLength(1);
    const s = summaries[0];
    expect(s.ytdDeals).toBe(2);
    expect(s.ytdOwedCents).toBe(700_00 + 900_00);
    expect(s.ytdPaidCents).toBe(100_00);
    expect(s.records.map((r) => r.dealId).sort()).toEqual([202, 303]);
  });

  it("an empty or non-matching deal set removes nothing and writes nothing", async () => {
    await seedRecords();
    const svc = await import("../../server/services/commissionService");

    expect(await svc.removeCommissionsForDeals(ORG, [])).toBe(0);
    expect(await svc.removeCommissionsForDeals(ORG, [999])).toBe(0);
    expect(H.writes).toHaveLength(0);

    const summaries = await svc.getAgentCommissionSummaries(ORG, 2026);
    expect(summaries[0].ytdDeals).toBe(3);
    expect(summaries[0].ytdOwedCents).toBe(500_00 + 700_00 + 900_00);
  });

  it("a removed record is no longer payable; a surviving record still takes payments", async () => {
    await seedRecords();
    const svc = await import("../../server/services/commissionService");

    await svc.removeCommissionsForDeals(ORG, [101]);
    await expect(svc.recordCommissionPayment(ORG, "comm_101_41_1", 100_00)).rejects.toThrow(
      "Commission record not found",
    );

    const updated = await svc.recordCommissionPayment(ORG, "comm_202_41_1", 200_00);
    expect(updated.paidCents).toBe(200_00);
    expect(updated.status).toBe("partial");
  });

  it("an org with no records store at all is a clean no-op", async () => {
    const svc = await import("../../server/services/commissionService");
    expect(await svc.removeCommissionsForDeals(ORG, [101])).toBe(0);
    expect(H.writes).toHaveLength(0);
  });
});
