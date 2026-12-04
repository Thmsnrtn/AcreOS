/**
 * Q8 Money Ledger S1 — financial_ledger is append-only in the DATABASE
 * (migration 0316), against a real Postgres built from this repository.
 *
 * Proves, on the built schema (migrations/*.sql + scripts/migrate.mjs):
 *   (a) an UPDATE of any non-org column on a platform row is refused;
 *   (b) a DELETE of a platform row is refused;
 *   (c) the org-detach UPDATE — only organization_id -> NULL, the shape of
 *       orgDeletion.ts's explicit statement — succeeds, exercised through
 *       the real deleteOrganization() path;
 *   (d) deleting the org row itself (FK ON DELETE SET NULL) succeeds with
 *       ledger rows present, and the rows survive detached;
 *   (e) the book CHECKs refuse cross-book rows in both directions: a
 *       customer_record row carrying a bucket or a platform category, and a
 *       platform row carrying a customer category or no bucket;
 *   (f) the D3 purge-flag branch: a customer_record row's DELETE is refused
 *       with app.org_purge unset and succeeds with it set 'on' (the row is a
 *       hand-inserted fixture — no production code writes one until S2).
 *
 * Cleanup note: platform fixture rows are never deleted (the trigger refuses,
 * which is the point). They are keyed by a per-run tag in posted_by /
 * external_event_id, their orgs are deleted so the rows detach, and every
 * read below filters by the tag.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("financialLedgerAppendOnly.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tag = `mls1-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgIds: number[] = [];

async function makeOrg(): Promise<number> {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const [org] = await db
    .insert(organizations)
    .values({ name: tag, slug: `${tag}-${orgIds.length}`, ownerId: `${tag}-o${orgIds.length}` } as never)
    .returning();
  orgIds.push(org.id);
  return org.id;
}

async function insertPlatformRow(orgId: number, suffix: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const rows = await db.execute(sql`
    INSERT INTO financial_ledger (organization_id, bucket, category, amount_cents, posted_by, external_event_id)
    VALUES (${orgId}, 'revenue', 'subscription', 100, ${tag}, ${`${tag}:${suffix}`})
    RETURNING id
  `);
  return (rows as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

async function ledgerRow(id: number) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const rows = await db.execute(sql`
    SELECT id, organization_id, book, bucket, category, amount_cents::int AS amount_cents
    FROM financial_ledger WHERE id = ${id}
  `);
  return (rows as unknown as { rows: Array<Record<string, unknown>> }).rows[0];
}

/**
 * Drizzle wraps the driver's error ("Failed query: ..."), and the Postgres
 * message — the trigger's "append-only" text, the violated CHECK's name —
 * rides on `cause`. Assert against the whole chain, not the wrapper.
 */
async function expectPgRefusal(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `expected a refusal matching ${pattern}, but the statement succeeded`).not.toBeNull();
  let text = "";
  let cur: unknown = err;
  while (cur instanceof Error) {
    text += `${cur.message}\n`;
    cur = (cur as { cause?: unknown }).cause;
  }
  expect(text).toMatch(pattern);
}

describe.runIf(realDbAvailable)("financial_ledger book hardening + append-only trigger (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    if (orgIds.length > 0) {
      // Deleting the orgs detaches their ledger rows (FK SET NULL) — the
      // ledger's lawful end-state. The rows themselves stay, by design.
      await db.delete(organizations).where(inArray(organizations.id, orgIds)).catch(() => undefined);
    }
  });

  it("the trigger and the book column are installed by the built schema", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const triggers = await db.execute(sql`
      SELECT count(DISTINCT trigger_name)::int AS n FROM information_schema.triggers
      WHERE event_object_table = 'financial_ledger'
        AND trigger_name = 'financial_ledger_no_mutation_trg'
    `);
    expect((triggers as unknown as { rows: Array<{ n: number }> }).rows[0].n).toBe(1);
    const col = await db.execute(sql`
      SELECT column_default FROM information_schema.columns
      WHERE table_name = 'financial_ledger' AND column_name = 'book'
    `);
    expect((col as unknown as { rows: Array<{ column_default: string }> }).rows[0].column_default).toContain("platform");
  });

  it("(a) UPDATE of a non-org column is refused; (b) DELETE of a platform row is refused", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const orgId = await makeOrg();
    const id = await insertPlatformRow(orgId, "ab");
    await expectPgRefusal(db.execute(sql`UPDATE financial_ledger SET amount_cents = 999 WHERE id = ${id}`), /append-only/);
    await expectPgRefusal(db.execute(sql`UPDATE financial_ledger SET notes = 'rewrite' WHERE id = ${id}`), /append-only/);
    await expectPgRefusal(db.execute(sql`DELETE FROM financial_ledger WHERE id = ${id}`), /append-only/);
    // The row is untouched.
    expect(await ledgerRow(id)).toMatchObject({ amount_cents: 100, organization_id: orgId, book: "platform" });
  });

  it("(c) the org-detach UPDATE succeeds through the real deleteOrganization path", async () => {
    const orgId = await makeOrg();
    const id = await insertPlatformRow(orgId, "detach");
    const { deleteOrganization } = await import("../../server/services/orgDeletion");
    const result = await deleteOrganization(orgId);
    expect(result.orgRowDeleted).toBe(true);
    // Retained and detached, not deleted (financial_ledger is a retained table).
    expect(await ledgerRow(id)).toMatchObject({ organization_id: null, book: "platform" });
  });

  it("(d) deleting the org row (FK SET NULL) succeeds with ledger rows present", async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const orgId = await makeOrg();
    const id = await insertPlatformRow(orgId, "fk");
    await db.delete(organizations).where(eq(organizations.id, orgId));
    expect(await ledgerRow(id)).toMatchObject({ organization_id: null });
  });

  it("(e) the book CHECKs refuse cross-book rows in both directions", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const orgId = await makeOrg();
    // customer_record with a bucket
    await expectPgRefusal(db.execute(sql`
        INSERT INTO financial_ledger (organization_id, book, bucket, category, amount_cents, posted_by, external_event_id)
        VALUES (${orgId}, 'customer_record', 'revenue', 'customer_receipt', 100, ${tag}, ${`${tag}:bad1`})
      `), /financial_ledger_customer_bucket_null_chk/);
    // customer_record with a platform category
    await expectPgRefusal(db.execute(sql`
        INSERT INTO financial_ledger (organization_id, book, bucket, category, amount_cents, posted_by, external_event_id)
        VALUES (${orgId}, 'customer_record', NULL, 'revenue', 100, ${tag}, ${`${tag}:bad2`})
      `), /financial_ledger_customer_category_chk/);
    // platform with a customer category
    await expectPgRefusal(db.execute(sql`
        INSERT INTO financial_ledger (organization_id, book, bucket, category, amount_cents, posted_by, external_event_id)
        VALUES (${orgId}, 'platform', 'revenue', 'customer_receipt', 100, ${tag}, ${`${tag}:bad3`})
      `), /financial_ledger_platform_category_chk/);
    // platform with no bucket
    await expectPgRefusal(db.execute(sql`
        INSERT INTO financial_ledger (organization_id, book, bucket, category, amount_cents, posted_by, external_event_id)
        VALUES (${orgId}, 'platform', NULL, 'revenue', 100, ${tag}, ${`${tag}:bad4`})
      `), /financial_ledger_platform_bucket_chk/);
    // an unknown book value
    await expectPgRefusal(db.execute(sql`
        INSERT INTO financial_ledger (organization_id, book, bucket, category, amount_cents, posted_by, external_event_id)
        VALUES (${orgId}, 'third_book', 'revenue', 'revenue', 100, ${tag}, ${`${tag}:bad5`})
      `), /financial_ledger_book_chk/);
  });

  it("(f) a customer_record row deletes only with the D3 purge flag set", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const orgId = await makeOrg();
    const rows = await db.execute(sql`
      INSERT INTO financial_ledger (organization_id, book, bucket, category, amount_cents, posted_by, external_event_id)
      VALUES (${orgId}, 'customer_record', NULL, 'customer_receipt', 500, ${tag}, ${`${tag}:cust1`})
      RETURNING id
    `);
    const id = (rows as unknown as { rows: Array<{ id: number }> }).rows[0].id;
    // Flag unset: refused.
    await expectPgRefusal(db.execute(sql`DELETE FROM financial_ledger WHERE id = ${id}`), /append-only/);
    // Flag set inside a transaction: allowed.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config(${"app.org_purge"}, 'on', true)`);
      await tx.execute(sql`DELETE FROM financial_ledger WHERE id = ${id}`);
    });
    expect(await ledgerRow(id)).toBeUndefined();
  });
});
