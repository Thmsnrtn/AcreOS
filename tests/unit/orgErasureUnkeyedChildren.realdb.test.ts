/**
 * Org erasure completes for an org that has rows with no tenant key — against
 * a database built from this repository. SYNTHETIC data.
 *
 * Before 2026-12-06 one uploaded photo was enough to stop an erasure: the
 * photo row (no `organization_id`) held its property under a NO ACTION key,
 * `DELETE FROM properties` failed on every pass, and the run ended with the
 * organizations row and the customer's records still there (data audit D-1,
 * issue #1099). A mock cannot show this — the refusal is the database's.
 *
 *   1. POPULATION. Every key that can stop an erasure this way is enumerated
 *      here from `information_schema` — a different catalogue view and a
 *      different walk from the one the deleter uses — and each must carry a
 *      written decision in orgErasureEdges.ts. A decision for an edge the
 *      schema no longer has is also a failure. Adding a table with such a key
 *      and not deciding it is what goes red.
 *   2. Every statement the register produces is valid against the real schema
 *      (EXPLAIN), and every `detach` targets a nullable column.
 *   3. BEHAVIOUR. An org holding photos, analyses, delivery events, checklists,
 *      support messages, workflow runs and custom-field values is erased with
 *      no residual. A second org holding the same shapes is untouched.
 *   4. Platform records are detached, not deleted; an unreviewed help draft
 *      written from the org's ticket is deleted.
 *   5. Another organization's row is never deleted: the erasure keeps it,
 *      names it, and completes on a re-run once it is resolved.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("orgErasureUnkeyedChildren.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `oeuc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
const TENANT_KEYS = ["organization_id", "org_id"];
/** The sweep's deliberate retentions (orgDeletion.ts RETAINED_TABLES) — restated, not imported. */
const RETAINED = new Set(["audit_events", "financial_ledger", "mrr_snapshots", "purpose_ledger"]);

type Row = Record<string, unknown>;
const rowsOf = (res: unknown): Row[] => (res as { rows: Row[] }).rows;

async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return rowsOf(await db.execute(sql.raw(text)));
}
const one = async (text: string): Promise<number> => Number((await q(text))[0].id);
const count = async (text: string): Promise<number> => Number((await q(`SELECT count(*)::int AS n FROM ${text}`))[0].n);

async function newOrg(suffix: string): Promise<number> {
  const id = await one(`INSERT INTO organizations (name, slug, owner_id) VALUES ('${tag}${suffix}', '${tag}${suffix}', '${tag}-o${suffix}') RETURNING id`);
  orgIds.push(id);
  return id;
}

/** The shapes D-1 named, one of each, hung off a fresh org. */
async function seedOrgWithUnkeyedChildren(orgId: number, s: string) {
  const property = await one(`INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES (${orgId}, '${tag}-${s}', 'Test', 'TX', 1) RETURNING id`);
  const photo = await one(`INSERT INTO property_photos (property_id, url, storage_key) VALUES (${property}, 'https://example.invalid/${tag}${s}.jpg', '${tag}/${s}') RETURNING id`);
  const analysis = await one(`INSERT INTO photo_analysis (photo_id, property_id) VALUES (${photo}, ${property}) RETURNING id`);
  const lead = await one(`INSERT INTO leads (organization_id, first_name, last_name) VALUES (${orgId}, 'Synthetic', '${tag}${s}') RETURNING id`);
  const campaign = await one(`INSERT INTO campaigns (organization_id, name, type) VALUES (${orgId}, '${tag}${s}', 'email') RETURNING id`);
  const deliveryEvent = await one(`INSERT INTO campaign_delivery_events (campaign_id, lead_id, channel) VALUES (${campaign}, ${lead}, 'email') RETURNING id`);
  const deal = await one(`INSERT INTO deals (organization_id, property_id, type) VALUES (${orgId}, ${property}, 'acquisition') RETURNING id`);
  const template = await one(`INSERT INTO checklist_templates (organization_id, name, items) VALUES (${orgId}, '${tag}${s}', '[]'::jsonb) RETURNING id`);
  const checklist = await one(`INSERT INTO deal_checklists (deal_id, items, template_id) VALUES (${deal}, '[]'::jsonb, ${template}) RETURNING id`);
  const ticket = await one(`INSERT INTO support_tickets (organization_id, user_id, subject, description) VALUES (${orgId}, '${tag}-u${s}', 'synthetic', 'synthetic') RETURNING id`);
  const ticketMessage = await one(`INSERT INTO support_ticket_messages (ticket_id, role, content) VALUES (${ticket}, 'user', 'synthetic') RETURNING id`);
  const workflow = await one(`INSERT INTO workflows (organization_id, name, trigger, actions) VALUES (${orgId}, '${tag}${s}', '{}'::jsonb, '[]'::jsonb) RETURNING id`);
  const workflowRun = await one(`INSERT INTO workflow_runs (workflow_id) VALUES (${workflow}) RETURNING id`);
  const fieldDef = await one(`INSERT INTO custom_field_definitions (organization_id, entity_type, field_name, field_label, field_type) VALUES (${orgId}, 'lead', '${tag}${s}', 'Synthetic', 'text') RETURNING id`);
  const fieldValue = await one(`INSERT INTO custom_field_values (definition_id, entity_id) VALUES (${fieldDef}, ${lead}) RETURNING id`);
  return { property, photo, analysis, lead, campaign, deliveryEvent, deal, template, checklist, ticket, ticketMessage, workflow, workflowRun, fieldDef, fieldValue };
}

/** Unkeyed children whose FK to their parent is ON DELETE CASCADE (0321): erased, but by the database, not an edge unit. */
const CASCADES_WITH_PARENT = new Set(["workflow_runs"]);

/** Every unkeyed child row a seed created, as `table WHERE id = n`. */
const unkeyedRowsOf = (s: Awaited<ReturnType<typeof seedOrgWithUnkeyedChildren>>): Array<[string, number]> => [
  ["property_photos", s.photo],
  ["photo_analysis", s.analysis],
  ["campaign_delivery_events", s.deliveryEvent],
  ["deal_checklists", s.checklist],
  ["support_ticket_messages", s.ticketMessage],
  ["workflow_runs", s.workflowRun],
  ["custom_field_values", s.fieldValue],
];

describe.runIf(realDbAvailable)("org erasure and rows with no tenant key — real database", () => {
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const { deleteOrganization } = await import("../../server/services/orgDeletion");
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    await attempt(q(`DELETE FROM white_label_configs WHERE tenant_id LIKE '${tag}%'`));
    await attempt(q(`DELETE FROM knowledge_base_articles WHERE slug LIKE '${tag}%'`));
    await attempt(q(`DELETE FROM county_discovery_queue WHERE county LIKE '${tag}%'`));
    if (orgIds.length > 0) {
      await attempt(q(`DELETE FROM marketplace_bids WHERE bidder_organization_id IN (${orgIds.join(",")})`));
      for (const id of orgIds) {
        if ((await count(`organizations WHERE id = ${id}`)) > 0) await attempt(deleteOrganization(id));
      }
    }
    await pool.end();
  });

  it("every key that can stop an erasure has a written decision, and every decision is for a real key", async () => {
    const { ERASURE_EDGE_DECISIONS, blockingEdgePopulation, edgeKey, edgeStatements, edgeCountQuery } = await import(
      "../../server/services/orgErasureEdges"
    );
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");

    // The schema's own account, through information_schema (the deleter reads pg_constraint).
    const fks = (await q(`
      SELECT kcu.table_name AS child, kcu.column_name AS child_column,
             ccu.table_name AS parent, ccu.column_name AS parent_column
      FROM information_schema.referential_constraints rc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_schema = rc.constraint_schema AND kcu.constraint_name = rc.constraint_name
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_schema = rc.constraint_schema AND ccu.constraint_name = rc.constraint_name
      WHERE rc.constraint_schema = 'public' AND rc.delete_rule IN ('NO ACTION', 'RESTRICT')
    `)) as Array<{ child: string; child_column: string; parent: string; parent_column: string }>;
    expect(fks.length).toBeGreaterThan(300); // not vacuous: the catalogue was read

    const keyedRows = (await q(`
      SELECT DISTINCT c.table_name, c.column_name, c.data_type
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.column_name IN ('organization_id', 'org_id') AND c.table_name <> 'organizations'
    `)) as Array<{ table_name: string; column_name: string; data_type: string }>;
    const swept = new Set(keyedRows.map((r) => r.table_name).filter((t) => !RETAINED.has(t)));
    expect(swept.size).toBeGreaterThan(300);

    // This file's own walk: start from what the sweep deletes, follow keys
    // down through children that have no tenant key.
    const reach = new Set<string>([...swept, "organizations"]);
    const mine = new Map<string, (typeof fks)[number]>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const e of fks) {
        if (e.child === e.parent || e.child === "organizations" || !reach.has(e.parent)) continue;
        const childSwept = swept.has(e.child);
        const namesAnotherOrg = e.parent === "organizations" && !TENANT_KEYS.includes(e.child_column);
        if (childSwept && !namesAnotherOrg) continue;
        const key = `${e.child}.${e.child_column}->${e.parent}`;
        if (!mine.has(key)) {
          mine.set(key, e);
          grew = true;
        }
        const d = ERASURE_EDGE_DECISIONS[key];
        if (!childSwept && !reach.has(e.child) && (!d || d.steps.some((s) => s.do === "delete"))) {
          reach.add(e.child);
          grew = true;
        }
      }
    }

    // Known members, so a walk that silently stops finding them fails here.
    for (const known of [
      "property_photos.property_id->properties", // one level
      "photo_analysis.photo_id->property_photos", // two levels: its parent has no tenant key either
      "county_discovery_queue.first_requested_by->organizations", // straight to the org, other column name
      "servicer_remittances.owner_org_id->organizations", // a tenant-keyed table naming ANOTHER org
    ]) {
      expect([...mine.keys()], known).toContain(known);
    }
    // 39 since migration 0321 made workflow_runs.workflow_id ON DELETE CASCADE
    // (40 before): that edge left the population, and the register with it.
    expect(mine.size).toBeGreaterThanOrEqual(39);
    expect([...mine.keys()], "workflow_runs.workflow_id cascades since 0321").not.toContain("workflow_runs.workflow_id->workflows");

    const undecided = [...mine.keys()].filter((k) => !ERASURE_EDGE_DECISIONS[k]).sort();
    expect(undecided, "keys that can stop an erasure and have no decision in orgErasureEdges.ts").toEqual([]);
    const stale = Object.keys(ERASURE_EDGE_DECISIONS).filter((k) => !mine.has(k)).sort();
    expect(stale, "decisions for keys this schema does not have").toEqual([]);

    // The production walk, fed the same catalogue rows, sees the same population.
    const population = blockingEdgePopulation(
      {
        edges: fks.map((e) => ({ child: e.child, childColumn: e.child_column, parent: e.parent, parentColumn: e.parent_column })),
        sweptTables: swept,
        tenantKeyColumns: TENANT_KEYS,
      },
      ERASURE_EDGE_DECISIONS,
    );
    expect(population.map(edgeKey).sort()).toEqual([...mine.keys()].sort());

    // Every statement is valid SQL against this schema, and a detach can only
    // be written to a column that accepts NULL.
    const nullable = new Set(
      (await q(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND is_nullable = 'YES'`)).map((r) => String(r.c)),
    );
    const predicateText = new Map<string, string>();
    for (const r of keyedRows) {
      if (RETAINED.has(r.table_name)) continue;
      const literal = /char|text/.test(r.data_type) ? `'1'` : `1`;
      const prev = predicateText.get(r.table_name);
      const part = `"${r.column_name}" = ${literal}`;
      predicateText.set(r.table_name, prev ? `${prev} OR ${part}` : part);
    }
    const tenantPredicateByTable = new Map([...predicateText].map(([t, p]) => [t, sql.raw(p)]));
    const ctx = { orgId: 1, tenantPredicateByTable, population };
    let explained = 0;
    for (const edge of population) {
      for (const st of edgeStatements(edge, ctx)) {
        await db.execute(sql`EXPLAIN ${st.query}`);
        explained++;
        if (st.kind === "detach") expect(nullable.has(`${edge.child}.${edge.childColumn}`), `${edgeKey(edge)} detaches a NOT NULL column`).toBe(true);
      }
      const countQuery = edgeCountQuery(edge, ctx);
      expect(countQuery, edgeKey(edge)).toBeTruthy();
      await db.execute(sql`EXPLAIN ${countQuery!}`);
    }
    expect(explained).toBeGreaterThanOrEqual(30);
  }, 120_000);

  it("erases an org holding photos, analyses, events, checklists, messages and runs — and leaves a second org untouched", async () => {
    const { deleteOrganization } = await import("../../server/services/orgDeletion");
    const a = await newOrg("a");
    const b = await newOrg("b");
    const A = await seedOrgWithUnkeyedChildren(a, "a");
    const B = await seedOrgWithUnkeyedChildren(b, "b");

    // Platform records that point at org A.
    const draft = await one(`INSERT INTO knowledge_base_articles (title, slug, content, category, is_published, is_draft, source_ticket_id) VALUES ('draft', '${tag}-draft', 'synthetic', 'general', false, true, ${A.ticket}) RETURNING id`);
    const published = await one(`INSERT INTO knowledge_base_articles (title, slug, content, category, is_published, is_draft, source_ticket_id) VALUES ('published', '${tag}-pub', 'synthetic', 'general', true, false, ${A.ticket}) RETURNING id`);
    const queued = await one(`INSERT INTO county_discovery_queue (state, county, first_requested_by) VALUES ('TX', '${tag}-county', ${a}) RETURNING id`);
    // Org B's checklist built from org A's template: B's record, A's link.
    const crossChecklist = await one(`INSERT INTO deal_checklists (deal_id, items, template_id) VALUES (${B.deal}, '[{"k":"b"}]'::jsonb, ${A.template}) RETURNING id`);

    // Vacuity guard: every row exists before the erasure.
    for (const [table, id] of [...unkeyedRowsOf(A), ...unkeyedRowsOf(B)]) expect(await count(`${table} WHERE id = ${id}`), table).toBe(1);

    const result = await deleteOrganization(a);

    expect(result.residualReasons).toEqual({});
    expect(result.residualTables).toEqual([]);
    expect(result.orgRowBlockedBy).toBeNull();
    expect(result.orgRowDeleted).toBe(true);
    expect(await count(`organizations WHERE id = ${a}`)).toBe(0);
    expect(await count(`properties WHERE organization_id = ${a}`)).toBe(0);

    // A's unkeyed rows are gone, and the result says so table by table.
    for (const [table, id] of unkeyedRowsOf(A)) {
      expect(await count(`${table} WHERE id = ${id}`), table).toBe(0);
      // A run dies by CASCADE with its workflow (migration 0321), which no edge
      // unit deletes, so it is checked gone above but has no count of its own.
      if (!CASCADES_WITH_PARENT.has(table)) expect(result.deletedRowsByTable[table], table).toBeGreaterThanOrEqual(1);
    }

    // B is untouched: same rows, same parents.
    for (const [table, id] of unkeyedRowsOf(B)) expect(await count(`${table} WHERE id = ${id}`), `org B ${table}`).toBe(1);
    expect(await count(`properties WHERE organization_id = ${b}`)).toBe(1);
    expect(await count(`leads WHERE organization_id = ${b}`)).toBe(1);
    expect(await q(`SELECT template_id FROM deal_checklists WHERE id = ${B.checklist}`)).toEqual([{ template_id: B.template }]);

    // B's checklist that used A's template keeps its content and loses the link.
    expect(await q(`SELECT template_id, items FROM deal_checklists WHERE id = ${crossChecklist}`)).toEqual([{ template_id: null, items: [{ k: "b" }] }]);
    expect(result.detachedRowsByEdge["deal_checklists.template_id->checklist_templates"]).toBe(1);

    // The unreviewed draft is deleted; the published article stays, unlinked.
    expect(await count(`knowledge_base_articles WHERE id = ${draft}`)).toBe(0);
    expect(await q(`SELECT source_ticket_id FROM knowledge_base_articles WHERE id = ${published}`)).toEqual([{ source_ticket_id: null }]);
    // The county stays queued, without who asked.
    expect(await q(`SELECT first_requested_by FROM county_discovery_queue WHERE id = ${queued}`)).toEqual([{ first_requested_by: null }]);
    expect(result.detachedRowsByEdge["county_discovery_queue.first_requested_by->organizations"]).toBe(1);
  }, 180_000);

  it("never deletes another organization's row: it is kept and named, and a re-run completes once it is resolved", async () => {
    const { deleteOrganization } = await import("../../server/services/orgDeletion");
    const seller = await newOrg("s");
    const bidder = await newOrg("d");
    const property = await one(`INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES (${seller}, '${tag}-s', 'Test', 'TX', 1) RETURNING id`);
    const listing = await one(`INSERT INTO marketplace_listings (seller_organization_id, property_id, listing_type, title, asking_price) VALUES (${seller}, ${property}, 'sale', '${tag}', 1000) RETURNING id`);
    const bid = await one(`INSERT INTO marketplace_bids (listing_id, bidder_organization_id, bid_amount) VALUES (${listing}, ${bidder}, 900) RETURNING id`);

    const first = await deleteOrganization(seller);
    expect(first.orgRowDeleted).toBe(false);
    expect(first.orgRowBlockedBy).toBeTruthy();
    expect(first.residualTables).toContain("marketplace_bids");
    expect(first.residualReasons.marketplace_bids).toMatch(/1 row\(s\) kept by decision \(marketplace_bids\.listing_id->marketplace_listings\)/);
    // The other organization's bid is still there; so is the org, to re-run.
    expect(await count(`marketplace_bids WHERE id = ${bid}`)).toBe(1);
    expect(await count(`organizations WHERE id = ${seller}`)).toBe(1);

    // Resolved by a person (here: the bid withdrawn) — the same call completes.
    await q(`DELETE FROM marketplace_bids WHERE id = ${bid}`);
    const second = await deleteOrganization(seller);
    expect(second.residualTables).toEqual([]);
    expect(second.orgRowDeleted).toBe(true);
    expect(await count(`marketplace_listings WHERE id = ${listing}`)).toBe(0);

    // The bidder's OWN bids go with the bidder.
    const otherProperty = await one(`INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES (${bidder}, '${tag}-d', 'Test', 'TX', 1) RETURNING id`);
    const third = await newOrg("t");
    const thirdProperty = await one(`INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES (${third}, '${tag}-t', 'Test', 'TX', 1) RETURNING id`);
    const thirdListing = await one(`INSERT INTO marketplace_listings (seller_organization_id, property_id, listing_type, title, asking_price) VALUES (${third}, ${thirdProperty}, 'sale', '${tag}t', 1000) RETURNING id`);
    const ownBid = await one(`INSERT INTO marketplace_bids (listing_id, bidder_organization_id, bid_amount) VALUES (${thirdListing}, ${bidder}, 800) RETURNING id`);
    expect(otherProperty).toBeGreaterThan(0);
    const bidderGone = await deleteOrganization(bidder);
    expect(bidderGone.residualTables).toEqual([]);
    expect(bidderGone.orgRowDeleted).toBe(true);
    expect(await count(`marketplace_bids WHERE id = ${ownBid}`)).toBe(0);
    // …and the third org's listing, which is not the bidder's, stays.
    expect(await count(`marketplace_listings WHERE id = ${thirdListing}`)).toBe(1);
  }, 180_000);

  it("an org that another organization names as its white-label parent is not erased past that row", async () => {
    const { deleteOrganization } = await import("../../server/services/orgDeletion");
    const parent = await newOrg("p");
    const child = await newOrg("c");
    const config = await one(`INSERT INTO white_label_configs (tenant_id, organization_id, parent_organization_id, brand_name, support_email, features, revenue_share, limits, billing_email) VALUES ('${tag}-wl', ${child}, ${parent}, 'Synthetic', 'synthetic@example.invalid', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'synthetic@example.invalid') RETURNING id`);

    const result = await deleteOrganization(parent);
    expect(result.orgRowDeleted).toBe(false);
    expect(result.orgRowBlockedBy).toMatch(/white_label_configs/);
    expect(result.residualReasons.white_label_configs).toMatch(/1 row\(s\) kept by decision \(white_label_configs\.parent_organization_id->organizations\)/);
    // The child organization's own config row is untouched.
    expect(await q(`SELECT organization_id, parent_organization_id FROM white_label_configs WHERE id = ${config}`)).toEqual([
      { organization_id: child, parent_organization_id: parent },
    ]);
  }, 120_000);
});
