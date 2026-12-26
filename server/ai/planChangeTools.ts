/**
 * Pax records a subdivision plan change (developer / subdivider bar item (c),
 * record-change half, "plan").
 *
 *   record_subdivision_plan_change — the Pax twin of PATCH /api/plans/:planId
 *   (routes-subdivision-plans.ts, SD-7) for the plan's record fields: its
 *   status (draft, engineer_review, county_submitted, recorded, abandoned),
 *   its name and its notes. Exactly as the route does, a genuine move into
 *   county_submitted or recorded fires the plan-lifecycle events through the
 *   same `emitPlanStatusChange`, so the account's own automations on "plat
 *   submitted" and "phase recorded" run as they do from the plan screen.
 *
 * It sits in APPROVAL_REQUIRED_TOOLS (server/services/approvalKernel.ts): it
 * runs only on the approval kernel's human-approved replay, never on Pax's
 * word, because a status move can start the account's automations. The
 * kernel's witnessed audit is the receipt, and the result carries the values
 * the change replaced, so nothing is lost silently.
 *
 * Where it is stricter than the route, on purpose:
 *  - a plan whose parent parcel is deleted is refused (the route reads the
 *    plan without looking at the parent's live-book state);
 *  - a recorded plan is not moved back to another status — the schema calls
 *    "recorded" the state that locks the plan, and the route allows the move;
 *  - an ask that would change nothing is refused, so no empty change is
 *    recorded and no update stamp moves.
 * The tax hold is checked through the same `taxHoldRefusal` the route's
 * `refuseRedeemableDeedSpend` uses, in the same words.
 *
 * Not here: the plan's drawing (GeoJSON). Lot polygons and road centerlines
 * are drawn on the map, and Pax does not author geometry.
 *
 * WHAT THIS NEVER DOES: it files nothing with a county, records no plat with a
 * recorder, contacts no one itself and moves no money. "county_submitted" and
 * "recorded" are the operator's record of what happened outside AcreOS. The
 * organization always comes from the session (`orgId`), never from a
 * model-supplied argument.
 */
import { and, eq } from "drizzle-orm";
import { properties, subdivisionPlans, SUBDIVISION_PLAN_STATUSES, type SubdivisionPlanStatus } from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import { logger } from "../utils/logger";

export type PlanChangeOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const NOTHING = "The plan was not changed";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The route's limits (updateSchema): name 1..120. Notes are capped so one ask stays a readable record. */
const NAME_MAX = 120;
const NOTES_MAX = 4000;

const refuse = (why: string, unlock: string): PlanChangeOutcome => ({ ok: false, refusal: { what: NOTHING, why, unlock } });

const STATUS_WORDS: Readonly<Record<SubdivisionPlanStatus, string>> = {
  draft: "draft",
  engineer_review: "with the engineer",
  county_submitted: "submitted to the county",
  recorded: "recorded",
  abandoned: "abandoned",
};

export async function paxRecordSubdivisionPlanChange(orgId: number, args: Record<string, unknown>): Promise<PlanChangeOutcome> {
  const rawId = typeof args.plan_id === "string" ? args.plan_id.trim() : "";
  if (!UUID.test(rawId)) {
    return refuse("That is not a subdivision plan id", "Ask me for the parcel's plans and use the id of the one you mean");
  }

  let status: SubdivisionPlanStatus | undefined;
  if (args.status !== undefined && args.status !== null && args.status !== "") {
    if (typeof args.status !== "string" || !(SUBDIVISION_PLAN_STATUSES as readonly string[]).includes(args.status.trim())) {
      return refuse(
        `A plan's status is one of: ${SUBDIVISION_PLAN_STATUSES.join(", ")}`,
        "Say which of those the plan is now, then ask me again",
      );
    }
    status = args.status.trim() as SubdivisionPlanStatus;
  }
  let name: string | undefined;
  if (args.name !== undefined && args.name !== null) {
    const t = typeof args.name === "string" ? args.name.trim() : "";
    if (t.length === 0 || t.length > NAME_MAX) {
      return refuse(`A plan's name is plain text of 1 to ${NAME_MAX} characters`, "Give the plan a shorter name, then ask me again");
    }
    name = t;
  }
  let notes: string | undefined;
  if (args.notes !== undefined && args.notes !== null) {
    if (typeof args.notes !== "string" || args.notes.length > NOTES_MAX) {
      return refuse(`A plan's notes are plain text of up to ${NOTES_MAX} characters`, "Shorten the notes, then ask me again");
    }
    notes = args.notes;
  }
  if (status === undefined && name === undefined && notes === undefined) {
    return refuse("The ask names no status, name or notes to change", "Say what about the plan changed, then ask me again");
  }

  const { db } = await import("../db");
  const { liveProperty } = await import("../storage/liveBook");

  const [existing] = await db
    .select()
    .from(subdivisionPlans)
    .where(and(eq(subdivisionPlans.id, rawId), eq(subdivisionPlans.organizationId, orgId)))
    .limit(1);
  if (!existing) {
    return refuse("No subdivision plan with that id is in this account", "Ask me for the parcel's plans and use the id of the one you mean");
  }

  // The parent's live-book state, and the columns the lifecycle events label the parcel with.
  const [parent] = await db
    .select({ address: properties.address, county: properties.county, state: properties.state })
    .from(properties)
    .where(and(eq(properties.id, existing.parentParcelId), eq(properties.organizationId, orgId), liveProperty()))
    .limit(1);
  if (!parent) {
    return refuse("The plan's parcel has been deleted from this account", "Restore the parcel first if the plan still matters");
  }

  if (existing.status === "recorded" && status !== undefined && status !== "recorded") {
    return refuse(
      "The plan is recorded, and a recorded plat locks the plan",
      "Save a new plan for any re-plat rather than moving the recorded one back",
    );
  }

  const updates: Record<string, unknown> = {};
  if (status !== undefined && status !== existing.status) updates.status = status;
  if (name !== undefined && name !== existing.name) updates.name = name;
  if (notes !== undefined && notes !== (existing.notes ?? "")) updates.notes = notes;
  if (Object.keys(updates).length === 0) {
    return refuse("The plan already reads exactly that", "Nothing needs recording");
  }

  // V-Tax-1 T4b: the route's gate, in the route's words.
  const { taxHoldRefusal } = await import("../services/tax/landExit");
  const hold = await taxHoldRefusal(orgId, existing.parentParcelId, "Changing a subdivision plan");
  if (hold) return refuse(hold.message, "Change the plan once the tax position is resolved");

  const { clock } = await import("../utils/clock");
  const [updated] = await db
    .update(subdivisionPlans)
    .set({ ...updates, updatedAt: clock.now() })
    .where(and(eq(subdivisionPlans.id, existing.id), eq(subdivisionPlans.organizationId, orgId)))
    .returning();

  // The route's lifecycle events, through the same emitter (fire-and-forget; never throws).
  const { emitPlanStatusChange } = await import("../services/subdivisionEvents");
  emitPlanStatusChange(existing.status, updated, parent, { parentParcelId: existing.parentParcelId });

  logger.info("[pax] recorded a subdivision plan change on an approved ask", { orgId, planId: existing.id, fields: Object.keys(updates) });

  const changed: Record<string, { from: string | null; to: string | null }> = {};
  if ("status" in updates) changed.status = { from: existing.status, to: updated.status };
  if ("name" in updates) changed.name = { from: existing.name, to: updated.name };
  if ("notes" in updates) changed.notes = { from: existing.notes ?? null, to: updated.notes ?? null };

  const statusMoved = "status" in updates;
  return {
    ok: true,
    data: {
      message:
        `Recorded the change to plan "${updated.name}", as approved` +
        (statusMoved ? `: it is now ${STATUS_WORDS[updated.status as SubdivisionPlanStatus] ?? updated.status}. ` : ". ") +
        "This is a record in this account only — Eighty Chains filed nothing with the county, recorded nothing with a recorder and contacted no one itself.",
      planId: updated.id,
      parentParcelId: existing.parentParcelId,
      versionNumber: updated.versionNumber,
      changed,
      caveats: [
        ...(statusMoved && (updated.status === "county_submitted" || updated.status === "recorded")
          ? ["The account's own automations on a plat submitted or a phase recorded run from this change, as they do from the plan screen."]
          : []),
        "The plan's drawing is unchanged; lots and roads are edited on the map.",
      ],
    },
  };
}

export function planChangeOutcomeToResult(o: PlanChangeOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
