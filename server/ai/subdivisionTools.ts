/**
 * Pax subdivision-family read tools — shared by the subdivider and developer
 * verticals (developer derives the subdivider persona and runs the same
 * lots / permits / plats workspace).
 *
 * Three READS, no writes. Each reports only what is STORED for one parent
 * parcel of the calling organization:
 *   - get_permit_gates — the permit checklists and gates the operator tracks
 *     (status, dates, fee, reference number). County contact names, emails and
 *     phones are deliberately not shaped here.
 *   - get_subdivision_decision — the decision desk, through the SAME function
 *     the desk route calls (`readSubdivisionDesk`): latest buildability screen
 *     run, the recorded pursue / pass decisions, pricing locks and how each is
 *     graded, and the critical path over the stored gates.
 *   - get_lot_pricing — the parcel's stored lot-pricing ruleset and any locked
 *     grid. It does NOT compute a grid: computing is the preview route's job.
 *
 * Standing limits: the app never files with a county — a permit gate here is
 * the operator's own record of where a submission stands, and nothing in this
 * file submits, advances or changes one. Draw disbursement and construction
 * management are not part of this family. A parcel with nothing recorded is
 * reported as having nothing recorded; no figure is ever estimated here. The
 * organization always comes from the session (`orgId`), never from a
 * model-supplied argument.
 *
 * The one subdivision-family RECORD, record_permit_gate_status, lives in
 * server/ai/subdivisionRecordTools.ts so this file stays read-only.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { lotPricingRules, permitChecklists, permitGates } from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";

export type SubdivisionToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const NOT_COVERED =
  "It covers only what is recorded in THIS account for this parcel — it does not include anything " +
  "filed with or held by the county, or another account's records.";

export const noParcel = (): SubdivisionToolOutcome => ({
  ok: false,
  refusal: {
    what: "No parcel with that id is in this account",
    why: "It may have been removed, or the id came from another list",
    unlock: "Ask me to list your properties and pick the parent parcel you mean",
  },
});

export const badParcelId = (): SubdivisionToolOutcome => ({
  ok: false,
  refusal: {
    what: "That is not a parcel id",
    why: "A parcel id is a whole number from the property list, not an address or an APN",
    unlock: "Ask me to list your properties and use the id it shows",
  },
});

function parseParcelId(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export const dateOnly = (v: unknown): string | null => (v ? String(v).slice(0, 10) : null);

export async function loadParcel(orgId: number, raw: unknown) {
  const id = parseParcelId(raw);
  if (id === null) return "bad_id" as const;
  const { loadOrgProperty } = await import("../services/underwriting/verticalDecision");
  return loadOrgProperty(orgId, id);
}

export async function paxGetPermitGates(orgId: number, parcelId: unknown): Promise<SubdivisionToolOutcome> {
  const parcel = await loadParcel(orgId, parcelId);
  if (parcel === "bad_id") return badParcelId();
  if (!parcel) return noParcel();
  const { db } = await import("../db");

  const checklists = await db
    .select()
    .from(permitChecklists)
    .where(and(eq(permitChecklists.organizationId, orgId), eq(permitChecklists.parentParcelId, parcel.id)))
    .orderBy(asc(permitChecklists.createdAt));

  const gates = checklists.length
    ? await db
        .select()
        .from(permitGates)
        .where(and(eq(permitGates.organizationId, orgId), inArray(permitGates.checklistId, checklists.map((c) => c.id))))
        .orderBy(asc(permitGates.sequence))
    : [];

  return {
    ok: true,
    data: {
      parcelId: parcel.id,
      checklistCount: checklists.length,
      checklists: checklists.map((c) => ({
        id: c.id,
        title: c.title ?? null,
        county: `${c.countyName}, ${c.countyState}`,
        templateKey: c.templateKey ?? null,
        completedAt: c.completedAt ? new Date(c.completedAt).toISOString() : null,
        gates: gates
          .filter((g) => g.checklistId === c.id)
          .map((g) => ({
            sequence: g.sequence,
            gateKey: g.gateKey,
            label: g.label,
            status: g.status,
            submittedAt: dateOnly(g.submittedAt),
            expectedReturnAt: dateOnly(g.expectedReturnAt),
            completedAt: dateOnly(g.completedAt),
            feeCents: g.feeCents ?? null,
            referenceNumber: g.referenceNumber ?? null,
          })),
      })),
      note:
        checklists.length === 0
          ? "No permit checklist is recorded for this parcel — say so; never describe a permit status that is not recorded."
          : "These are the operator's own records of each gate. Eighty Chains never files with a county; a gate marked submitted or approved reflects what the operator recorded, not a county confirmation.",
      coverage: `Coverage: the permit checklists and gates recorded for this parcel. ${NOT_COVERED}`,
    },
  };
}

export async function paxGetSubdivisionDecision(orgId: number, parcelId: unknown): Promise<SubdivisionToolOutcome> {
  const parcel = await loadParcel(orgId, parcelId);
  if (parcel === "bad_id") return badParcelId();
  if (!parcel) return noParcel();
  const { readSubdivisionDesk } = await import("../services/subdivision/deskRead");
  const desk = await readSubdivisionDesk(orgId, parcel);
  return {
    ok: true,
    data: {
      ...desk,
      note:
        desk.decisions.length === 0
          ? "No pursue / pass decision is recorded for this parcel — say so; never imply a decision was made."
          : "Decisions are the operator's recorded calls with their stated rationale and review date; report them as recorded.",
      coverage: `Coverage: the decision desk's recorded screen run, decisions and pricing locks for this parcel. ${NOT_COVERED}`,
    },
  };
}

export async function paxGetLotPricing(orgId: number, parcelId: unknown): Promise<SubdivisionToolOutcome> {
  const parcel = await loadParcel(orgId, parcelId);
  if (parcel === "bad_id") return badParcelId();
  if (!parcel) return noParcel();
  const { db } = await import("../db");

  const [row] = await db
    .select()
    .from(lotPricingRules)
    .where(and(eq(lotPricingRules.organizationId, orgId), eq(lotPricingRules.parentParcelId, parcel.id)))
    .limit(1);

  if (!row) {
    return {
      ok: true,
      data: {
        parcelId: parcel.id,
        rules: null,
        lockedGrid: null,
        note: "No lot-pricing ruleset is recorded for this parcel — say so; never quote a lot price that was not set or locked.",
        coverage: `Coverage: the lot-pricing ruleset stored for this parcel. ${NOT_COVERED}`,
      },
    };
  }

  const grid = row.lockedGrid ?? null;
  return {
    ok: true,
    data: {
      parcelId: parcel.id,
      rules: {
        name: row.name,
        basePriceSource: row.basePriceSource,
        fixedPerAcreCents: row.fixedPerAcreCents ?? null,
        premiumRules: row.rules ?? [],
      },
      lockedGrid: grid
        ? {
            lockedAt: row.lockedAt ? new Date(row.lockedAt).toISOString() : null,
            lotCount: grid.length,
            totalAskingCents: grid.reduce((s, l) => s + Number(l.askingPriceCents ?? 0), 0),
            lots: grid.map((l) => ({
              childParcelId: l.childParcelId,
              basePriceCents: l.basePriceCents,
              premiumPct: l.premiumPct,
              askingPriceCents: l.askingPriceCents,
              override: l.override === true,
            })),
          }
        : null,
      note: grid
        ? "The locked grid is the operator's frozen asking prices. The ruleset may have been edited since the lock; the grid is what was locked."
        : "A ruleset is recorded but no grid is locked — say so; never quote an asking price that was not locked.",
      coverage: `Coverage: the lot-pricing ruleset and locked grid stored for this parcel. ${NOT_COVERED}`,
    },
  };
}

/** Plain-words converter for the executors. */
export function subdivisionOutcomeToResult(o: SubdivisionToolOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
