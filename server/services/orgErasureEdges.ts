/**
 * orgErasureEdges.ts — what org erasure does with rows that carry no tenant key.
 *
 * `deleteOrganization` sweeps every table that has `organization_id` or
 * `org_id`. Dozens of tables have neither: a property photo belongs to an org
 * only through its property, a campaign variant only through its campaign.
 * Their foreign keys are NO ACTION, so until 2026-12-06 the sweep could not
 * delete `properties` for any org that had ever uploaded a photo — the photo
 * row held the property, the property held the org, and the erasure returned
 * `orgRowDeleted: false` with the customer's data still in place (baseline
 * data audit D-1, issue #1099).
 *
 * The cure is NOT "delete whatever points at the org's rows". Some of those
 * rows are not the customer's: a published help article written from a support
 * ticket, the platform's county discovery queue, the other side of a two-party
 * record. So every such edge carries a written decision:
 *
 *   delete — the child row is the customer's data and goes with its parent.
 *   detach — the child row is the platform's; only the link is removed
 *            (the column is set NULL; it must be nullable).
 *   retain — the row is kept and the erasure reports it as a residual with
 *            this reason. Used where another organization is a party, which
 *            is a decision this code may not take on its own.
 *
 * The POPULATION is read from the database's own constraint catalogue at run
 * time (`blockingEdgePopulation`), never from this list — a list that defines
 * its own population agrees with itself. An edge the catalogue shows and this
 * register does not decide is reported by name as a residual, and
 * `orgErasureUnkeyedChildren.realdb.test.ts` fails on it, so adding a table
 * with a new such edge without deciding it here is the thing that goes red.
 *
 * Pure on purpose: no db import. The caller passes the catalogue rows in and
 * runs the SQL this module builds. That SQL is Drizzle's, never `sql.raw`:
 * every table and column goes in through `sql.identifier` (and must also be a
 * plain lower-case name, so a multi-column key cannot slip through as one) and
 * the org id is a bound parameter.
 */
import { sql, type SQL } from "drizzle-orm";

export type EdgeStep =
  /**
   * Delete the child rows that belong to the org — or, with `unlessTrue`, only
   * those whose boolean column of that name is not TRUE.
   */
  | { do: "delete"; unlessTrue?: string }
  /** Set the referencing column NULL on the child rows that belong to the org. */
  | { do: "detach" }
  /** Keep the rows; if any exist the erasure reports the table as a residual. */
  | { do: "retain" };

export interface EdgeDecision {
  steps: EdgeStep[];
  why: string;
}

/** One single-column foreign key, as the constraint catalogue describes it. */
export interface FkEdge {
  child: string;
  childColumn: string;
  parent: string;
  parentColumn: string;
}

export const edgeKey = (e: FkEdge): string => `${e.child}.${e.childColumn}->${e.parent}`;

const del = (why: string): EdgeDecision => ({ steps: [{ do: "delete" }], why });
const detach = (why: string): EdgeDecision => ({ steps: [{ do: "detach" }], why });
const retain = (why: string): EdgeDecision => ({ steps: [{ do: "retain" }], why });

/**
 * Keyed `child.column->parent`. The parent is part of the key so that a column
 * repointed at a different table is an undecided edge again.
 */
export const ERASURE_EDGE_DECISIONS: Readonly<Record<string, EdgeDecision>> = {
  // ── The customer's own records, held through a parent ─────────────────────
  "ab_test_variants.test_id->ab_tests": del("a variant of the org's A/B test"),
  "campaign_delivery_events.campaign_id->campaigns": del("delivery history of the org's campaign"),
  "campaign_delivery_events.lead_id->leads": del("delivery history naming the org's lead"),
  "campaign_variants.campaign_id->campaigns": del("a variant of the org's campaign"),
  "custom_field_values.definition_id->custom_field_definitions": del("a value the org entered in its own custom field"),
  "deal_checklists.deal_id->deals": del("the checklist on the org's deal"),
  "due_diligence_items.property_id->properties": del("due-diligence items on the org's property"),
  "land_credit_scores.property_id->properties": del("a score computed for the org's property"),
  "mailing_order_pieces.mailing_order_id->mailing_orders": del("the pieces of the org's mailing order (recipient names and addresses)"),
  "mailing_order_pieces.lead_id->leads": del("a mail piece addressed to the org's lead"),
  "negotiation_moves.thread_id->negotiation_threads": del("moves in the org's negotiation thread"),
  "photo_analysis.photo_id->property_photos": del("analysis of the org's photo"),
  "photo_analysis.property_id->properties": del("photo analysis for the org's property"),
  "processed_feedback.feedback_id->user_feedback": del("the processed form of feedback the org's user wrote"),
  "property_photos.property_id->properties": del("photos of the org's property"),
  "sequence_enrollments.sequence_id->campaign_sequences": del("enrollments in the org's sequence"),
  "sequence_enrollments.lead_id->leads": del("the org's lead enrolled in a sequence"),
  "sequence_steps.sequence_id->campaign_sequences": del("the steps of the org's sequence"),
  "support_actions.case_id->support_cases": del("actions taken on the org's support case"),
  "support_actions.message_id->support_messages": del("an action tied to a message in the org's support case"),
  "support_messages.case_id->support_cases": del("the messages of the org's support case"),
  "support_ticket_messages.ticket_id->support_tickets": del("the messages of the org's support ticket"),
  "team_messages.conversation_id->team_conversations": del("messages in the org's team conversation"),
  "valuation_predictions.property_id->properties": del("a valuation computed for the org's property"),
  // workflow_runs.workflow_id->workflows is no longer decided here: migration
  // 0321 made it ON DELETE CASCADE, so a run dies with its workflow and the
  // edge leaves the NO ACTION / RESTRICT population this register covers. If
  // that FK ever goes back to NO ACTION, the realdb census reports it undecided.

  // ── A link from the customer's record to a template; the record decides ───
  // A checklist or item is deleted through its deal / property above. These
  // two edges only matter for a row whose template is the org's but whose
  // deal / property is not; that row keeps its content and loses the link.
  "deal_checklists.template_id->checklist_templates": detach("the checklist is deleted through its deal; a checklist elsewhere that copied this org's template keeps its own content"),
  "due_diligence_items.template_id->due_diligence_templates": detach("the item is deleted through its property; an item elsewhere that copied this org's template keeps its own content"),

  // ── Platform records that merely point at the customer ────────────────────
  "knowledge_base_articles.source_ticket_id->support_tickets": {
    steps: [
      // An unpublished draft is text lifted from the customer's ticket that no
      // one has reviewed (its only safeguard is a pattern-based redactor).
      { do: "delete", unlessTrue: "is_published" },
      // A published article was reviewed and published as platform help; it
      // stays, with the pointer back to the customer's ticket removed.
      { do: "detach" },
    ],
    why: "an unpublished draft written from the org's ticket is deleted; a published help article is platform content and only loses its link to the ticket",
  },
  "county_discovery_queue.first_requested_by->organizations": detach("the platform's county queue; the county stays queued, without the name of who first asked"),

  // ── The frozen marketplace (ladder-gated, founder decision 2026-10-20) ────
  // The org's own listing and its own bids go. Anything a SECOND organization
  // put there — its bid, the deal room both sides wrote in, the completed
  // sale — is kept and reported: this code does not delete another tenant's
  // rows, and does not decide for the other party.
  "marketplace_listings.property_id->properties": del("the org's listing of its own property"),
  "marketplace_listings.seller_organization_id->organizations": del("the org's own listing"),
  "marketplace_bids.bidder_organization_id->organizations": del("the org's own bids"),
  "marketplace_bids.listing_id->marketplace_listings": retain("another organization bid on this org's listing; that bid is the other organization's record"),
  "deal_rooms.listing_id->marketplace_listings": retain("a deal room on this org's listing holds both parties' messages and documents"),
  "marketplace_transactions.listing_id->marketplace_listings": retain("a completed sale has a buyer and a seller; erasing one party's copy removes the other party's record"),
  "marketplace_transactions.buyer_organization_id->organizations": retain("a completed sale has a buyer and a seller; erasing one party's copy removes the other party's record"),
  "marketplace_transactions.seller_organization_id->organizations": retain("a completed sale has a buyer and a seller; erasing one party's copy removes the other party's record"),

  // ── Another organization's rows that name this one ────────────────────────
  "white_label_configs.parent_organization_id->organizations": retain("another organization is configured as this one's white-label child; what happens to the child is not this erasure's decision"),
  "note_ownership_of_record.owner_org_id->organizations": retain("another organization's servicing record names this one as the note's owner (the key is RESTRICT by design)"),
  "servicer_remittances.owner_org_id->organizations": retain("another organization's remittance record names this one as the owner it paid (the key is RESTRICT by design)"),
};

export interface PopulationInput {
  /** Every single-column NO ACTION / RESTRICT foreign key in the schema. */
  edges: FkEdge[];
  /** Tables the sweep deletes by tenant key (retained tables excluded). */
  sweptTables: ReadonlySet<string>;
  /** The tenant key spellings; a key to `organizations` under one of these is the sweep's own business. */
  tenantKeyColumns: readonly string[];
}

export interface EdgeInPopulation extends FkEdge {
  decision: EdgeDecision | null;
  /** 1 for a child of a swept table or of `organizations`; +1 per level below. */
  depth: number;
}

/**
 * The edges that can stop an erasure and that the tenant-key sweep cannot
 * clear on its own:
 *
 *   (a) a child WITHOUT a tenant key whose parent's rows the erasure deletes —
 *       the parent being a swept table, `organizations`, or another such child
 *       this register deletes (so the population is closed over levels); and
 *   (b) any key to `organizations` under a column that is not a tenant key —
 *       there the blocking rows belong to ANOTHER organization, whatever keys
 *       the child table has.
 */
export function blockingEdgePopulation(input: PopulationInput, decisions: Readonly<Record<string, EdgeDecision>>): EdgeInPopulation[] {
  const tenantKeys = new Set(input.tenantKeyColumns);
  const depthOf = new Map<string, number>([["organizations", 0]]);
  for (const t of input.sweptTables) depthOf.set(t, 0);

  const out = new Map<string, EdgeInPopulation>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const e of input.edges) {
      if (e.child === e.parent || e.child === "organizations") continue;
      const parentDepth = depthOf.get(e.parent);
      if (parentDepth === undefined) continue;
      const childSwept = input.sweptTables.has(e.child);
      const secondaryOrgRef = e.parent === "organizations" && !tenantKeys.has(e.childColumn);
      if (childSwept && !secondaryOrgRef) continue;
      const key = edgeKey(e);
      const decision = decisions[key] ?? null;
      const depth = parentDepth + 1;
      const seen = out.get(key);
      if (!seen || seen.depth < depth) {
        out.set(key, { ...e, decision, depth });
        changed = true;
      }
      // Rows this register deletes are themselves parents: their children join.
      // An undecided edge counts too — it has to be decided before anything
      // below it can be trusted, and the walk must not hide its children.
      const deletesRows = decision === null || decision.steps.some((s) => s.do === "delete");
      if (!childSwept && deletesRows && (depthOf.get(e.child) ?? -1) < depth) {
        if (depth > 16) throw new Error(`orgErasureEdges: foreign-key cycle through ${e.child}; decide it by hand`);
        depthOf.set(e.child, depth);
        changed = true;
      }
    }
  }
  return [...out.values()].sort((a, b) => b.depth - a.depth || edgeKey(a).localeCompare(edgeKey(b)));
}

/** A table or column name as a Drizzle identifier; refuses anything but a plain lower-case name. */
const ident = (name: string): SQL => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`orgErasureEdges: refusing identifier '${name}'`);
  return sql`${sql.identifier(name)}`;
};

export interface SqlContext {
  orgId: number;
  /** Table → the condition matching the org's rows by tenant key (the sweep's own predicate). */
  tenantPredicateByTable: ReadonlyMap<string, SQL>;
  population: readonly EdgeInPopulation[];
}

/**
 * The condition selecting the rows of `table` that belong to the org: by
 * tenant key for a swept table, by id for `organizations`, and for a child
 * with no tenant key, through every edge this register DELETES it by.
 * Returns null when nothing ties the table's rows to the org.
 */
function orgMemberPredicate(table: string, ctx: SqlContext, trail: readonly string[] = []): SQL | null {
  if (table === "organizations") {
    if (!Number.isInteger(ctx.orgId) || ctx.orgId <= 0) throw new Error(`orgErasureEdges: invalid org id ${ctx.orgId}`);
    return sql`${ident("id")} = ${ctx.orgId}`;
  }
  const byKey = ctx.tenantPredicateByTable.get(table);
  if (byKey) return byKey;
  if (trail.includes(table)) return null;
  const parts: SQL[] = [];
  for (const e of ctx.population) {
    if (e.child !== table || !e.decision) continue;
    for (const step of e.decision.steps) {
      if (step.do !== "delete") continue;
      const through = edgeRowsPredicate(e, ctx, [...trail, table]);
      if (through) parts.push(step.unlessTrue ? sql`(${through} AND ${ident(step.unlessTrue)} IS NOT TRUE)` : through);
    }
  }
  return parts.length > 0 ? sql`(${sql.join(parts, sql` OR `)})` : null;
}

/** The condition selecting the child rows that reference one of the org's parent rows through this edge. */
function edgeRowsPredicate(e: FkEdge, ctx: SqlContext, trail: readonly string[] = []): SQL | null {
  const parentRows = orgMemberPredicate(e.parent, ctx, trail);
  if (!parentRows) return null;
  return sql`${ident(e.childColumn)} IN (SELECT ${ident(e.parentColumn)} FROM ${ident(e.parent)} WHERE ${parentRows})`;
}

export interface EdgeStatement {
  kind: "delete" | "detach";
  query: SQL;
}

/** The statements that carry out one edge's decision, in order. Empty for retain / undecided. */
export function edgeStatements(e: EdgeInPopulation, ctx: SqlContext): EdgeStatement[] {
  if (!e.decision) return [];
  const rows = edgeRowsPredicate(e, ctx);
  if (!rows) return [];
  const out: EdgeStatement[] = [];
  for (const step of e.decision.steps) {
    if (step.do === "delete") {
      // A table with a tenant key is in this population only because one of
      // its columns names ANOTHER organization. Its rows belong to whichever
      // org their key says; the sweep deletes this org's, and nothing here may
      // delete anyone else's.
      if (ctx.tenantPredicateByTable.has(e.child)) {
        throw new Error(`orgErasureEdges: ${edgeKey(e)} would delete rows of a tenant-keyed table through another organization's reference; such an edge may only be retained or detached`);
      }
      const only = step.unlessTrue ? sql` AND ${ident(step.unlessTrue)} IS NOT TRUE` : sql``;
      out.push({ kind: "delete", query: sql`DELETE FROM ${ident(e.child)} WHERE ${rows}${only}` });
    } else if (step.do === "detach") {
      out.push({ kind: "detach", query: sql`UPDATE ${ident(e.child)} SET ${ident(e.childColumn)} = NULL WHERE ${rows}` });
    }
  }
  return out;
}

/** `SELECT count(*)` of the child rows still referencing the org through this edge. */
export function edgeCountQuery(e: FkEdge, ctx: SqlContext): SQL | null {
  const rows = edgeRowsPredicate(e, ctx);
  return rows ? sql`SELECT count(*)::int AS n FROM ${ident(e.child)} WHERE ${rows}` : null;
}
