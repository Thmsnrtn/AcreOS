/**
 * Journey-proof harness — the realdb driver (CI rehearsal).
 *
 * Executes a walk spec against the real API sequence on a real database
 * built from this repository — the same environment the `test` workflow's
 * shards run in (ACREOS_REAL_DATABASE_URL + ACREOS_REQUIRE_REAL_DB).
 *
 * The driver never imports server code at module scope: route modules and
 * server/db are imported dynamically inside methods, AFTER the rehearsal
 * test file has registered its mocks (auth passthrough, email-transport
 * spy) and called useRealDb(). Importing server code at the top of this
 * file would run before the mocks and before DATABASE_URL is pointed at
 * the real database.
 *
 * NO SEND: the email transport is a spy owned by the test file (passed in
 * as `sentCount`). The driver reports its count; the runner fails the walk
 * if it is ever non-zero.
 */
import express from "express";
import request from "supertest";
import type { WalkDriver } from "../runner";
import type { WalkSpec } from "../walk-spec";

export interface RealDbDriverOptions {
  /** Reads the test file's transport-spy counter. The driver never owns the spy. */
  sentCount: () => number;
  /** Operator values for manual steps, if a rehearsal ever needs them. */
  manualInputs?: Record<string, string>;
}

export class RealDbDriver implements WalkDriver {
  readonly name = "realdb" as const;
  readonly label = "CI realdb rehearsal (Postgres built from this repo)";
  private app: express.Express | null = null;
  private userId = "";
  private orgId = 0;

  constructor(private readonly opts: RealDbDriverOptions) {}

  sentCount = (): number | null => {
    return this.opts.sentCount();
  };

  async version(): Promise<{ sha: string }> {
    // A rehearsal runs against a local checkout, not a deployed image.
    return { sha: "unknown" };
  }

  async collectManualInput(step: { collects?: { key: string; prompt: string }[] }): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const c of step.collects ?? []) {
      const value = this.opts.manualInputs?.[c.key];
      if (value === undefined) throw new Error(`manual input ${c.key} not provided (${c.prompt})`);
      out[c.key] = value;
    }
    return out;
  }

  async setupOrg(spec: WalkSpec, tag: string): Promise<{ orgId: number | string }> {
    const { db } = await import("../../../server/db");
    const { organizations } = await import("@shared/schema");
    this.userId = `${tag}-user`;
    const [org] = await db
      .insert(organizations)
      .values({
        name: `${tag} ${spec.org.nameSuffix}`,
        slug: tag,
        ownerId: `${tag}-owner`,
        legalEntityName: `${tag} ${spec.org.nameSuffix}`,
        ...(spec.org.timezone && { timezone: spec.org.timezone }),
        onboardingCompleted: true,
        onboardingData: { businessType: spec.org.businessType },
      } as never)
      .returning();
    this.orgId = org.id;
    // Every product path that sets organizations.owner_id writes the owner's
    // active member row (server/services/orgOwnerRow.ts), so a walk org has one
    // too. Without it a workflow notice has nobody to reach.
    const { ensureActiveOwnerRow } = await import("../../../server/services/orgOwnerRow");
    await ensureActiveOwnerRow(db, { organizationId: org.id, userId: `${tag}-owner` });
    this.app = await this.buildApp(spec);
    return { orgId: org.id };
  }

  private async buildApp(spec: WalkSpec): Promise<express.Express> {
    const app = express();
    app.use(express.json());
    const orgId = this.orgId;
    const userId = this.userId;
    app.use(async (req: any, _res, next) => {
      const { storage } = await import("../../../server/storage");
      req.organization = await storage.getOrganization(orgId);
      req.organizationId = orgId;
      req.user = { id: userId };
      next();
    });
    for (const route of spec.realdbRoutes ?? []) {
      const mod: any = await import(route.module);
      if (route.kind === "router") {
        app.use(route.mount ?? "/", mod.default);
      } else {
        const register = mod[route.exportName ?? ""];
        if (typeof register !== "function") {
          throw new Error(`realdb route ${route.module} exports no function ${route.exportName ?? ""}`);
        }
        register(app);
      }
    }
    return app;
  }

  api: WalkDriver["api"] = async (method, path, body) => {
    if (!this.app) throw new Error("realdb driver: setupOrg must run before api");
    const req = request(this.app);
    const lower = method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
    const res = body === undefined ? await req[lower](path) : await req[lower](path).send(body as Record<string, unknown>);
    return { status: res.status, body: res.body };
  };

  sql: WalkDriver["sql"] = async (query, params = []) => {
    const { pool } = await import("../../../server/db");
    const result = await pool.query(query, params);
    return result.rows as Record<string, unknown>[];
  };

  async cleanup(spec: WalkSpec, orgId: number | string): Promise<void> {
    const { pool } = await import("../../../server/db");
    const numericOrg = Number(orgId);
    // One LITERAL statement per table, from a fixed allowlist — never a
    // dynamic-table DELETE (`DELETE FROM "${table}" …`). A template whose
    // table is interpolated cannot be resolved by the raw-SQL scanner
    // (tests/unit/rawSqlColumnsExist.test.ts counts it unresolved, and the
    // ratchet ceiling does not move for it), and a delete whose target is
    // data is exactly the shape that gate exists to keep visible. A spec
    // that names a table with no literal statement here fails loudly:
    // add the statement (in the spec's FK-safe order) in the same change
    // that adds the table to a spec.
    // Set when the walk wrote chained (hash-linked) audit_log rows: those are
    // append-only by trigger and cannot be deleted, and they hold an FK on the
    // org, so the org row stays with them — deliberately, and only for a spec
    // that names "audit_log" below. A spec that writes audit rows WITHOUT
    // naming it still fails loudly at the org DELETE, so no walk retains its
    // org by accident.
    let retainOrgForAuditTrail = false;
    for (const table of spec.cleanupTables) {
      switch (table) {
        // audit_log is never deleted (migrate.mjs audit_log_chain_block): the
        // entry records that this walk writes it, e.g. a compliance
        // acknowledgement (specs/wholesale.ts, contract-compliance).
        case "audit_log": {
          const chained = await pool.query(
            `SELECT count(*)::int AS n FROM audit_log WHERE organization_id = $1 AND row_hash IS NOT NULL`,
            [numericOrg],
          );
          retainOrgForAuditTrail = (chained.rows[0]?.n ?? 0) > 0;
          break;
        }
        case "activity_log":
          await pool.query(`DELETE FROM activity_log WHERE organization_id = $1`, [numericOrg]);
          break;
        case "team_members":
          await pool.query(`DELETE FROM team_members WHERE organization_id = $1`, [numericOrg]);
          break;
        case "borrower_sessions":
          await pool.query(`DELETE FROM borrower_sessions WHERE organization_id = $1`, [numericOrg]);
          break;
        case "notes":
          await pool.query(`DELETE FROM notes WHERE organization_id = $1`, [numericOrg]);
          break;
        case "property_listings":
          await pool.query(`DELETE FROM property_listings WHERE organization_id = $1`, [numericOrg]);
          break;
        case "offer_letters":
          await pool.query(`DELETE FROM offer_letters WHERE organization_id = $1`, [numericOrg]);
          break;
        case "target_counties":
          await pool.query(`DELETE FROM target_counties WHERE organization_id = $1`, [numericOrg]);
          break;
        case "buyer_blast_recipients":
          await pool.query(`DELETE FROM buyer_blast_recipients WHERE organization_id = $1`, [numericOrg]);
          break;
        case "buyer_blasts":
          await pool.query(`DELETE FROM buyer_blasts WHERE organization_id = $1`, [numericOrg]);
          break;
        case "buyer_property_matches":
          await pool.query(`DELETE FROM buyer_property_matches WHERE organization_id = $1`, [numericOrg]);
          break;
        case "buyer_profiles":
          await pool.query(`DELETE FROM buyer_profiles WHERE organization_id = $1`, [numericOrg]);
          break;
        case "outcomes":
          await pool.query(`DELETE FROM outcomes WHERE organization_id = $1`, [numericOrg]);
          break;
        case "decision_snapshots":
          await pool.query(`DELETE FROM decision_snapshots WHERE organization_id = $1`, [numericOrg]);
          break;
        case "scenarios":
          await pool.query(`DELETE FROM scenarios WHERE organization_id = $1`, [numericOrg]);
          break;
        case "generated_documents":
          await pool.query(`DELETE FROM generated_documents WHERE organization_id = $1`, [numericOrg]);
          break;
        case "contract_assignments":
          await pool.query(`DELETE FROM contract_assignments WHERE organization_id = $1`, [numericOrg]);
          break;
        case "deal_pattern_matches":
          await pool.query(`DELETE FROM deal_pattern_matches WHERE organization_id = $1`, [numericOrg]);
          break;
        case "deal_patterns":
          await pool.query(`DELETE FROM deal_patterns WHERE organization_id = $1`, [numericOrg]);
          break;
        case "outcome_telemetry":
          await pool.query(`DELETE FROM outcome_telemetry WHERE organization_id = $1`, [numericOrg]);
          break;
        case "deals":
          await pool.query(`DELETE FROM deals WHERE organization_id = $1`, [numericOrg]);
          break;
        case "properties":
          await pool.query(`DELETE FROM properties WHERE organization_id = $1`, [numericOrg]);
          break;
        case "lead_conversions":
          await pool.query(`DELETE FROM lead_conversions WHERE organization_id = $1`, [numericOrg]);
          break;
        case "leads":
          await pool.query(`DELETE FROM leads WHERE organization_id = $1`, [numericOrg]);
          break;
        // Buy-and-hold (specs/buy-and-hold.ts), in its FK-safe order.
        case "activity_log":
          await pool.query(`DELETE FROM activity_log WHERE organization_id = $1`, [numericOrg]);
          break;
        case "notifications":
          await pool.query(`DELETE FROM notifications WHERE organization_id = $1`, [numericOrg]);
          break;
        case "event_mesh_events":
          await pool.query(`DELETE FROM event_mesh_events WHERE org_id = $1`, [numericOrg]);
          break;
        case "workflows":
          await pool.query(`DELETE FROM workflows WHERE organization_id = $1`, [numericOrg]);
          break;
        case "rent_payment_allocations":
          await pool.query(`DELETE FROM rent_payment_allocations WHERE organization_id = $1`, [numericOrg]);
          break;
        case "rent_payments":
          await pool.query(`DELETE FROM rent_payments WHERE organization_id = $1`, [numericOrg]);
          break;
        case "rent_charges":
          await pool.query(`DELETE FROM rent_charges WHERE organization_id = $1`, [numericOrg]);
          break;
        case "lease_tenants":
          await pool.query(`DELETE FROM lease_tenants WHERE organization_id = $1`, [numericOrg]);
          break;
        case "rental_leases":
          await pool.query(`DELETE FROM rental_leases WHERE organization_id = $1`, [numericOrg]);
          break;
        case "tenants":
          await pool.query(`DELETE FROM tenants WHERE organization_id = $1`, [numericOrg]);
          break;
        case "rental_units":
          await pool.query(`DELETE FROM rental_units WHERE organization_id = $1`, [numericOrg]);
          break;
        // Notes (specs/notes.ts), in its FK-safe order. note_events and
        // note_field_observations are append-only and refuse a direct DELETE
        // (their rows leave only with their note), so they have no statement
        // here: deleting acquired_notes cascades to them.
        case "note_assignments":
          await pool.query(`DELETE FROM note_assignments WHERE organization_id = $1`, [numericOrg]);
          break;
        case "note_payoff_quotes":
          await pool.query(`DELETE FROM note_payoff_quotes WHERE organization_id = $1`, [numericOrg]);
          break;
        case "note_acquisitions":
          await pool.query(`DELETE FROM note_acquisitions WHERE organization_id = $1`, [numericOrg]);
          break;
        case "acquired_notes":
          await pool.query(`DELETE FROM acquired_notes WHERE organization_id = $1`, [numericOrg]);
          break;
        // Tax (specs/tax.ts), in its FK-safe order. tax_events is append-only
        // and refuses a direct DELETE; deleting tax_certificates cascades to it.
        case "tax_certificates":
          await pool.query(`DELETE FROM tax_certificates WHERE organization_id = $1`, [numericOrg]);
          break;
        case "tax_sale_listings":
          await pool.query(`DELETE FROM tax_sale_listings WHERE organization_id = $1`, [numericOrg]);
          break;
        case "tax_sale_auctions":
          await pool.query(`DELETE FROM tax_sale_auctions WHERE organization_id = $1`, [numericOrg]);
          break;
        case "tax_county_watches":
          await pool.query(`DELETE FROM tax_county_watches WHERE organization_id = $1`, [numericOrg]);
          break;
        case "tax_procedure_objects":
          await pool.query(`DELETE FROM tax_procedure_objects WHERE organization_id = $1`, [numericOrg]);
          break;
        case "tasks":
          await pool.query(`DELETE FROM tasks WHERE organization_id = $1`, [numericOrg]);
          break;
        case "mail_sender_identities":
          await pool.query(`DELETE FROM mail_sender_identities WHERE organization_id = $1`, [numericOrg]);
          break;
        case "simulated_actions":
          await pool.query(`DELETE FROM simulated_actions WHERE organization_id = $1`, [numericOrg]);
          break;
        // The walk user's own row (tests/journey/rehearsal-persona.ts creates
        // it for the walks that start in the onboarding wizard). Keyed by the
        // driver's user id, never by anything the spec passes.
        case "walk_user":
          await pool.query(`DELETE FROM users WHERE id = $1`, [this.userId]);
          break;
        default:
          throw new Error(
            `realdb cleanup: no literal cleanup statement for table ${JSON.stringify(table)} — add one to the allowlist in tests/journey/drivers/realdb.ts`,
          );
      }
    }
    // The owner's row is setupOrg's, not the spec's, so it goes for every walk.
    await pool.query(`DELETE FROM team_members WHERE organization_id = $1`, [numericOrg]);
    if (retainOrgForAuditTrail) return;
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [numericOrg]);
  }
}
