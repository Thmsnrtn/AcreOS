/**
 * Founder ruling 2026-12-17C G2-2 (FI-3): an `unrestricted` wholesaler state
 * rule that counsel has not reviewed is a PRELIMINARY reading of state law. It
 * warns at the offer and document gates and needs the operator's recorded
 * acknowledgement. A row is silent `unrestricted` again only when ITS
 * `attorney_reviewed_at` is set. The TX row, whose own summary names a
 * marketing disclosure duty while its status said `unrestricted`, is
 * reconciled to `advertising_restricted`.
 *
 * Against a REAL database built from this repo. The population is DERIVED:
 * every row the seed left `unrestricted` and unreviewed, read from the table,
 * with a floor so an emptied seed cannot pass vacuously.
 *
 * FALSIFYING on pre-ruling main: every unreviewed `unrestricted` row returns
 * `warn: false` (silent pass), the offer gate sends without an ack, the
 * background sync proceeds, and TX is seeded `unrestricted`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("unreviewedStateRuleWarns.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

const tag = `g22-${Math.random().toString(36).slice(2, 10)}`;
const USER_ID = `${tag}-user`;
/** A synthetic code that is not a US state, for the reviewed/unreviewed toggle. */
const CONTROL = "ZQ";
/** The seed today leaves seven states unrestricted (AZ FL GA NV OH NC TN). */
const UNREVIEWED_FLOOR = 7;
let org = 0;

async function q(text: TemplateStringsArray, ...vals: unknown[]) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql(text, ...vals));
  return (r as unknown as { rows: Array<Record<string, any>> }).rows;
}
const acks = () => q`SELECT * FROM audit_log WHERE organization_id = ${org} AND action = 'wholesale.compliance_ack' ORDER BY id`;

/** The reconciling UPDATE, read from the migration runner the deploy runs. */
function txReconcileStatement(): string {
  const src = fs.readFileSync("scripts/migrate.mjs", "utf8");
  const m = src.match(/`(UPDATE "wholesaler_state_rules"[\s\S]*?WHERE "state" = 'TX'[^`]*)`/);
  if (!m) throw new Error("the TX reconcile UPDATE is missing from scripts/migrate.mjs");
  return m[1];
}

describe.runIf(realDbAvailable)("G2-2 — an unreviewed `unrestricted` state rule warns; only a reviewed row is silent", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let unreviewed: string[] = [];

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [o] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    org = o.id;
    unreviewed = (await q`
      SELECT state FROM wholesaler_state_rules
      WHERE status = 'unrestricted' AND attorney_reviewed_at IS NULL AND state <> ${CONTROL}
      ORDER BY state`).map((r) => r.state as string);
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    await q`DELETE FROM wholesaler_state_rules WHERE state = ${CONTROL}`;
    await pool.end();
  });

  it("the population is the seed's own unreviewed `unrestricted` rows, above its floor", () => {
    expect(unreviewed.length).toBeGreaterThanOrEqual(UNREVIEWED_FLOOR);
    expect(unreviewed).not.toContain("TX");
  });

  it("every one of them WARNS at the compliance check — never a silent pass, never a block", async () => {
    const { checkAssignmentCompliance } = await import("../../server/routes-wholesaler-rules");
    for (const state of unreviewed) {
      const r = await checkAssignmentCompliance(state);
      expect(r, state).toMatchObject({ blocked: false, warn: true, recommendation: "consult_counsel", attorneyReviewed: false });
      expect(r.summary, state).toMatch(new RegExp(`^${state}'s wholesaling rules have not been reviewed by counsel\\.`));
      expect(r.summary, state).toMatch(/duties are yours/);
    }
  });

  it("a row is silent again only when ITS review is stamped — and loud again when the stamp is cleared", async () => {
    const { checkAssignmentCompliance } = await import("../../server/routes-wholesaler-rules");
    await q`
      INSERT INTO wholesaler_state_rules (state, status, recommendation, summary)
      VALUES (${CONTROL}, 'unrestricted', 'unrestricted', 'Synthetic control row.')
      ON CONFLICT (state) DO UPDATE SET status = 'unrestricted', attorney_reviewed_at = NULL`;
    expect(await checkAssignmentCompliance(CONTROL)).toMatchObject({ blocked: false, warn: true, attorneyReviewed: false });

    await q`UPDATE wholesaler_state_rules SET attorney_reviewed_at = now(), attorney_reviewed_by = ${tag} WHERE state = ${CONTROL}`;
    expect(await checkAssignmentCompliance(CONTROL)).toMatchObject({ blocked: false, warn: false, attorneyReviewed: true });

    // A review stamp on ANOTHER row does not quiet this one.
    await q`UPDATE wholesaler_state_rules SET attorney_reviewed_at = NULL WHERE state = ${CONTROL}`;
    expect(await checkAssignmentCompliance(CONTROL)).toMatchObject({ warn: true });
  });

  it("the offer gate refuses without an ack and RECORDS one with it, for every unreviewed state", async () => {
    const { offerComplianceGate } = await import("../../server/services/wholesale/offerCompliance");
    for (const state of unreviewed) {
      const before = (await acks()).length;
      const property = { id: 900_000 + unreviewed.indexOf(state), status: "under_contract", state };
      const refused = await offerComplianceGate({ organizationId: org, userId: USER_ID, property, surface: "buyer_blast", acknowledged: false });
      expect(refused, state).toMatchObject({ ok: false, status: 409, body: { error: "wholesaler_compliance_warn" } });
      expect((await acks()).length, state).toBe(before);

      const ok = await offerComplianceGate({ organizationId: org, userId: USER_ID, property, surface: "buyer_blast", acknowledged: true });
      expect(ok, state).toMatchObject({ ok: true, applies: true });
      const rows = await acks();
      expect(rows.length, state).toBe(before + 1);
      expect(rows[rows.length - 1].metadata, state).toMatchObject({ state, attorneyReviewed: false, recommendation: "consult_counsel" });
    }
  });

  it("the background channel sync, which cannot acknowledge, skips every unreviewed state", async () => {
    const { unattendedOfferRefusal } = await import("../../server/services/wholesale/offerCompliance");
    for (const state of unreviewed) {
      expect(await unattendedOfferRefusal({ status: "under_contract", state }), state).toMatch(/acknowledgement/);
    }
  });

  it("the rules directory serves each unreviewed row as needing acknowledgement, never as silently permitted", async () => {
    const { registerWholesalerRuleRoutes } = await import("../../server/routes-wholesaler-rules");
    const app = express();
    app.use(express.json());
    registerWholesalerRuleRoutes(app);
    const list = await request(app).get("/api/wholesaler-rules");
    expect(list.status).toBe(200);
    const byState = new Map<string, { silentlyPermitted: boolean }>(list.body.rules.map((r: { state: string; silentlyPermitted: boolean }) => [r.state, r]));
    for (const state of unreviewed) expect(byState.get(state)?.silentlyPermitted, state).toBe(false);
    expect(list.body.needsAcknowledgementCount).toBeGreaterThanOrEqual(unreviewed.length);

    for (const state of unreviewed) {
      const one = await request(app).get(`/api/wholesaler-rules/${state}`);
      expect(one.body, state).toMatchObject({ preliminary: true, rule: { state, silentlyPermitted: false } });
    }
  });

  describe("TX is reconciled", () => {
    it("the row the database holds is advertising_restricted, and still names the equitable-interest duty", async () => {
      const [tx] = await q`SELECT status, advertising_restricted, recommendation, summary FROM wholesaler_state_rules WHERE state = 'TX'`;
      expect(tx).toMatchObject({ status: "advertising_restricted", advertising_restricted: true, recommendation: "consult_counsel" });
      expect(tx.summary).toMatch(/equitable interest/);
      const { checkAssignmentCompliance } = await import("../../server/routes-wholesaler-rules");
      expect(await checkAssignmentCompliance("TX")).toMatchObject({ blocked: false, warn: true });
    });

    it("the migration's UPDATE reconciles an unreviewed `unrestricted` TX row and never touches a reviewed one", async () => {
      const { pool } = await import("../../server/db");
      const stmt = txReconcileStatement();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`UPDATE wholesaler_state_rules SET status = 'unrestricted', advertising_restricted = false, recommendation = 'unrestricted', attorney_reviewed_at = NULL WHERE state = 'TX'`);
        await client.query(stmt);
        const a = await client.query(`SELECT status, advertising_restricted, recommendation FROM wholesaler_state_rules WHERE state = 'TX'`);
        expect(a.rows[0]).toEqual({ status: "advertising_restricted", advertising_restricted: true, recommendation: "consult_counsel" });

        // Idempotent: a second run changes nothing.
        const again = await client.query(stmt);
        expect(again.rowCount).toBe(0);

        // A row counsel has stamped is never overwritten.
        await client.query(`UPDATE wholesaler_state_rules SET status = 'unrestricted', attorney_reviewed_at = now() WHERE state = 'TX'`);
        const reviewed = await client.query(stmt);
        expect(reviewed.rowCount).toBe(0);
        const b = await client.query(`SELECT status FROM wholesaler_state_rules WHERE state = 'TX'`);
        expect(b.rows[0].status).toBe("unrestricted");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("a fresh database is seeded with TX advertising_restricted (the seed literal, not only the UPDATE)", () => {
      const src = fs.readFileSync("scripts/migrate.mjs", "utf8");
      const seed = src.match(/VALUES \('TX','([a-z_]+)',(true|false),(true|false),'([a-z_]+)'/);
      expect(seed, "TX seed row").not.toBeNull();
      expect(seed!.slice(1)).toEqual(["advertising_restricted", "false", "true", "consult_counsel"]);
    });
  });
});
