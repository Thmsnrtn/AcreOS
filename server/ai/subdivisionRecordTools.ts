/**
 * Pax subdivision-family record — record_permit_gate_status (ledger items
 * subdivider(c) and developer(c), the record change: "gate status").
 *
 * Kept apart from server/ai/subdivisionTools.ts so the read family there stays
 * read-only (tests/unit/paxSubdivisionTools.test.ts pins that). This module
 * writes exactly one table, `permit_gates`, and only one row of it. It never
 * files with a county, contacts anyone or creates a gate: it records the
 * operator's own account of where a gate they already track stands. The
 * executor in server/ai/tools.ts writes the "What Pax did" receipt.
 */
import { and, asc, eq, gt } from "drizzle-orm";
import { PERMIT_GATE_STATUSES, permitChecklists, permitGates, properties, type PermitGateStatus } from "@shared/schema";
import { badParcelId, dateOnly, loadParcel, noParcel, type SubdivisionToolOutcome } from "./subdivisionTools";

// ── record_permit_gate_status ──────────────────────────────────────────────
//
// The Pax twin of PATCH /api/permit-gates/:gateId: the same row, the same
// org scope, the same tax-hold refusal on the parent parcel before anything is
// written ("A permit step"), the same subdivision.vendor_milestone emit on a
// genuine transition into "approved". Three deliberate differences:
//   - the gate is named the way get_permit_gates shows it: parent parcel +
//     gate key, plus the checklist id when the parcel has more than one
//     checklist with that gate. The read never shapes a gate's row id, so the
//     writer does not ask for one.
//   - no contact name, email or phone and no notes. The permit reads never
//     shape county contacts, so the writer does not take them either.
//   - every date is checked as a real calendar date before it reaches the
//     database, and nothing is cleared: a field not given is left as it is.
// No date is filled in for the operator: marking a gate approved does not
// invent a completed date.

export type SubdivisionRecordOutcome = SubdivisionToolOutcome & {
  receipt?: { before: unknown; after: unknown; description: string };
};

const NOTHING_RECORDED = "Nothing was recorded on the permit gate";
const FEE_CENTS_MAX = 100_000_000_000;
const REFERENCE_MAX = 120;

function gateRefusal(why: string, unlock: string): SubdivisionRecordOutcome {
  return { ok: false, refusal: { what: NOTHING_RECORDED, why, unlock } };
}

/** A real calendar date written YYYY-MM-DD, or null. */
function calendarDate(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw ? raw : null;
}

const DATE_FIELDS = [
  ["submitted_on", "submittedAt", "submitted date"],
  ["expected_return_on", "expectedReturnAt", "expected-return date"],
  ["completed_on", "completedAt", "completed date"],
] as const;

type GateSnapshot = {
  gateKey: string;
  label: string;
  status: string;
  submittedAt: string | null;
  expectedReturnAt: string | null;
  completedAt: string | null;
  feeCents: number | null;
  referenceNumber: string | null;
};

const snapshot = (g: {
  gateKey: string; label: string; status: string; submittedAt: unknown; expectedReturnAt: unknown;
  completedAt: unknown; feeCents: number | null; referenceNumber: string | null;
}): GateSnapshot => ({
  gateKey: g.gateKey,
  label: g.label,
  status: g.status,
  submittedAt: dateOnly(g.submittedAt),
  expectedReturnAt: dateOnly(g.expectedReturnAt),
  completedAt: dateOnly(g.completedAt),
  feeCents: g.feeCents ?? null,
  referenceNumber: g.referenceNumber ?? null,
});

export async function paxRecordPermitGateStatus(
  orgId: number,
  args: Record<string, unknown>,
): Promise<SubdivisionRecordOutcome> {
  // ── Inputs, checked before anything is read ──────────────────────────────
  const gateKey = typeof args.gate_key === "string" ? args.gate_key.trim() : "";
  if (!gateKey || gateKey.length > 80) {
    return gateRefusal(
      "A gate is named by its gate key, as get_permit_gates shows it",
      "Read the parcel's permit gates and ask again with the gate key",
    );
  }

  if (!(PERMIT_GATE_STATUSES as readonly unknown[]).includes(args.status)) {
    return gateRefusal(
      `A gate's status is one of ${PERMIT_GATE_STATUSES.join(", ")}`,
      "Ask again with one of those statuses",
    );
  }
  const status = args.status as PermitGateStatus;

  const updates: Record<string, unknown> = { status };
  for (const [argName, column, words] of DATE_FIELDS) {
    const raw = args[argName];
    if (raw == null || raw === "") continue;
    const d = calendarDate(raw);
    if (!d) {
      return gateRefusal(
        `The ${words} must be a real date written YYYY-MM-DD`,
        "Ask again with the date, for example 2026-03-06, or leave it out",
      );
    }
    updates[column] = d;
  }

  if (args.fee_cents != null && args.fee_cents !== "") {
    const raw = args.fee_cents;
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 0 || n > FEE_CENTS_MAX) {
      return gateRefusal(
        "The fee must be a whole number of cents, zero or more",
        "Ask again with the fee in cents, or leave it out",
      );
    }
    updates.feeCents = n;
  }

  if (args.reference_number != null && args.reference_number !== "") {
    const ref = typeof args.reference_number === "string" ? args.reference_number.trim() : "";
    if (!ref || ref.length > REFERENCE_MAX) {
      return gateRefusal(
        `A reference number is text of at most ${REFERENCE_MAX} characters`,
        "Ask again with the county's reference number, or leave it out",
      );
    }
    updates.referenceNumber = ref;
  }

  let checklistId: string | null = null;
  if (args.checklist_id != null && args.checklist_id !== "") {
    if (typeof args.checklist_id !== "string" || !/^[0-9a-f-]{36}$/i.test(args.checklist_id)) {
      return gateRefusal(
        "That is not a checklist id",
        "Leave it out, or use a checklist id shown by get_permit_gates",
      );
    }
    checklistId = args.checklist_id;
  }

  // ── The gate, scoped to this org's parent parcel ─────────────────────────
  const parcel = await loadParcel(orgId, args.parcel_id);
  if (parcel === "bad_id") return badParcelId();
  if (!parcel) return noParcel();

  const { db } = await import("../db");
  const matches = await db
    .select({
      id: permitGates.id,
      checklistId: permitGates.checklistId,
      sequence: permitGates.sequence,
      gateKey: permitGates.gateKey,
      label: permitGates.label,
      status: permitGates.status,
      submittedAt: permitGates.submittedAt,
      expectedReturnAt: permitGates.expectedReturnAt,
      completedAt: permitGates.completedAt,
      feeCents: permitGates.feeCents,
      referenceNumber: permitGates.referenceNumber,
    })
    .from(permitGates)
    .innerJoin(permitChecklists, and(
      eq(permitChecklists.id, permitGates.checklistId),
      eq(permitChecklists.organizationId, orgId),
    ))
    .where(and(
      eq(permitGates.organizationId, orgId),
      eq(permitChecklists.parentParcelId, parcel.id),
      eq(permitGates.gateKey, gateKey),
      ...(checklistId ? [eq(permitGates.checklistId, checklistId)] : []),
    ));

  if (matches.length === 0) {
    return gateRefusal(
      "No gate with that key is recorded on this parcel's permit checklists in this account",
      "Read the parcel's permit gates and ask again with a gate key it shows",
    );
  }
  if (matches.length > 1) {
    return gateRefusal(
      "This parcel has more than one checklist with that gate",
      "Ask again with the checklist id from get_permit_gates",
    );
  }
  const before = matches[0];

  // The same tax-hold refusal the PATCH route runs, on the same parent parcel.
  const { taxHoldRefusal } = await import("../services/tax/landExit");
  const hold = await taxHoldRefusal(orgId, parcel.id, "A permit step");
  if (hold) {
    return gateRefusal(hold.message, "Record the gate once the parcel is marketable in Eighty Chains");
  }

  const { clock } = await import("../utils/clock");
  const [updated] = await db
    .update(permitGates)
    .set({ ...updates, updatedAt: clock.now() })
    .where(and(eq(permitGates.id, before.id), eq(permitGates.organizationId, orgId)))
    .returning();
  if (!updated) {
    return gateRefusal(
      "The gate was removed before it could be recorded",
      "Read the parcel's permit gates again",
    );
  }

  // The same post-commit emit the PATCH route fires on a genuine transition
  // into "approved". Fire-and-forget: a resolution failure never undoes the
  // record that just committed.
  if (before.status !== "approved" && status === "approved") {
    try {
      const [parent] = await db
        .select({ address: properties.address, county: properties.county, state: properties.state })
        .from(properties)
        .where(and(eq(properties.id, parcel.id), eq(properties.organizationId, orgId)));
      const [nextGate] = await db
        .select({ label: permitGates.label, contactName: permitGates.contactName })
        .from(permitGates)
        .where(and(
          eq(permitGates.organizationId, orgId),
          eq(permitGates.checklistId, before.checklistId),
          gt(permitGates.sequence, before.sequence),
        ))
        .orderBy(asc(permitGates.sequence))
        .limit(1);
      if (parent) {
        const { emitPermitGateApproved } = await import("../services/subdivisionEvents");
        emitPermitGateApproved(before.status, updated, {
          propertyAddress: parent.address ?? `${parent.county}, ${parent.state}`,
          parentParcelId: parcel.id,
          nextStage: nextGate?.label ?? null,
          nextVendor: nextGate?.contactName ?? null,
          nextStageDays: null,
        });
      }
    } catch (err) {
      const { logger } = await import("../utils/logger");
      logger.warn("[pax] subdivision.vendor_milestone emit resolution failed", {
        orgId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const beforeSnap = snapshot(before);
  const afterSnap = snapshot(updated);
  const changed = (Object.keys(afterSnap) as Array<keyof GateSnapshot>).filter((k) => afterSnap[k] !== beforeSnap[k]);
  const description =
    before.status === status
      ? `Recorded the ${before.label} gate on parcel ${parcel.id} (still ${status})`
      : `Recorded the ${before.label} gate on parcel ${parcel.id} as ${status} (was ${before.status})`;

  return {
    ok: true,
    data: {
      parcelId: parcel.id,
      checklistId: before.checklistId,
      gate: afterSnap,
      changed,
      message: `${description}.`,
      note:
        "This is the operator's own record of the gate. Eighty Chains never files with a county; recording a status here does not submit anything or confirm anything with the county.",
    },
    receipt: {
      before: { parcelId: parcel.id, checklistId: before.checklistId, ...beforeSnap },
      after: { parcelId: parcel.id, checklistId: before.checklistId, ...afterSnap },
      description,
    },
  };
}
