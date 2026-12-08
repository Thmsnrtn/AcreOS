/**
 * First-value call to action on /today (D11 front-door fix 2, extended by the
 * founder's 2026-12-08 ratification).
 *
 * "A home that does not tell a new user what to do first is not a home."
 * Each audience gets ONE button that opens the real flow where its first
 * object is made — no new flow, no mock numbers — and the button is gone for
 * good once that object exists, read from real rows:
 *
 *   note investor        "Import your first tape"      /notes?action=new
 *                        while GET /api/notes/acquired total is 0
 *   land flipper/hybrid  "Make your first offer"       /blind-offer-wizard
 *                        while GET /api/today/first-offer says madeAnOffer:false
 *   tax lien / deed      "Add your first certificate"  /redemption-clock?action=new
 *                        while the org has no certificate on the clock
 *   buy-and-hold         "Set up your first lease"     /leases
 *                        while the org has no lease
 *   wholesale            "Underwrite your first deal"  /deals?action=new
 *                        while the org has no deal with an offer amount set
 *
 * The last three read GET /api/today/first-value (server/services/growth/
 * firstValue.ts): org-scoped, sample-book rows and soft-deleted deals excluded,
 * each read the same population the page it opens lists. The founder ruled
 * the tax referent is a certificate on the redemption clock (the design's
 * earlier "Add your first watch" form is retired). Every other persona keeps
 * Today exactly as it was.
 *
 * Copy: verbatim, no experience claim (D17), no send of any kind (D6).
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePersona } from "@/hooks/use-persona";
import { useOrganization } from "@/hooks/use-organization";
import { resolveChecklistBusinessType } from "@/lib/onboarding-checklist";
import type { FirstValueStatus } from "@shared/growth/firstValue";

/** The pinned copy and the real flow it opens. */
export const FIRST_TAPE_CTA = {
  label: "Import your first tape",
  // /notes?action=new opens NotesImportDialog, whose default intent is
  // "acquired" — the note-tape import itself (notes.tsx, notes-import-dialog.tsx).
  href: "/notes?action=new",
} as const;

/**
 * Land: "Make your first offer" opens the blind-offer wizard at its first step
 * (county). A new org can enter it with nothing set up; pricing needs a dated
 * comp (pulled for the county, or pasted), and a recorded decision needs a
 * parcel. "Made an offer" is read from real rows (GET /api/today/first-offer).
 */
export const FIRST_OFFER_CTA = {
  label: "Make your first offer",
  href: "/blind-offer-wizard",
} as const;

/** Land flippers, and the land side of hybrid. Persona stays authoritative. */
export function isLandFirstOfferAudience(
  persona: string | null | undefined,
  businessType: string | null | undefined,
): boolean {
  return persona === "land_investor" && (businessType === "land_flipper" || businessType === "hybrid");
}

/** Null until the answer is known: never flash at someone who may have made an offer. */
export function firstOfferCtaFor(
  persona: string | null | undefined,
  businessType: string | null | undefined,
  madeAnOffer: boolean | null | undefined,
): typeof FIRST_OFFER_CTA | null {
  if (!isLandFirstOfferAudience(persona, businessType)) return null;
  if (typeof madeAnOffer !== "boolean") return null;
  return madeAnOffer ? null : FIRST_OFFER_CTA;
}

/**
 * Tax lien / deed: the redemption clock's own `?action=new` door opens its
 * Add-certificate dialog (redemption-clock.tsx reads the param into the
 * dialog's initial open state).
 */
export const FIRST_CERTIFICATE_CTA = {
  label: "Add your first certificate",
  href: "/redemption-clock?action=new",
} as const;

/**
 * Buy-and-hold: /leases, where the rent roll's empty state sends a landlord
 * with no lease (rent-roll.tsx, rent-roll-empty-cta) and whose "New lease"
 * form records the first one. /leases reads no `action` param, so none is sent.
 */
export const FIRST_LEASE_CTA = {
  label: "Set up your first lease",
  href: "/leases",
} as const;

/**
 * Wholesale: /deals?action=new opens the create-deal dialog, whose form carries
 * the offer amount — "underwritten" means a deal with that number set.
 */
export const FIRST_UNDERWRITTEN_DEAL_CTA = {
  label: "Underwrite your first deal",
  href: "/deals?action=new",
} as const;

export type FirstObjectAudience = "certificate" | "lease" | "underwrittenDeal";

const FIRST_OBJECT_CTAS = {
  certificate: FIRST_CERTIFICATE_CTA,
  lease: FIRST_LEASE_CTA,
  underwrittenDeal: FIRST_UNDERWRITTEN_DEAL_CTA,
} as const;

type FirstObjectCta = (typeof FIRST_OBJECT_CTAS)[FirstObjectAudience];

/**
 * Which first object this user is asked for, if any. Persona stays
 * authoritative. The lease CTA is for buy_and_hold only — the ratified
 * audience: a short-term rental's first object is a booking (the STR
 * onboarding lands on /leases?tab=bookings), and multifamily / mobile-home
 * were not part of the ratification. An unknown business type (org not
 * loaded, or its read failed) is not buy_and_hold.
 */
export function firstObjectAudienceFor(
  persona: string | null | undefined,
  businessType: string | null | undefined,
): FirstObjectAudience | null {
  if (persona === "tax_delinquent") return "certificate";
  if (persona === "wholesaler") return "underwrittenDeal";
  if (persona === "landlord" && businessType === "buy_and_hold") return "lease";
  return null;
}

/** Is this audience's first object known to exist? Undefined until the answer is known. */
function firstObjectDone(
  audience: FirstObjectAudience,
  status: Partial<FirstValueStatus> | null | undefined,
): boolean | null | undefined {
  if (!status) return undefined;
  if (audience === "certificate") return status.hasCertificate;
  if (audience === "lease") return status.hasLease;
  return status.hasUnderwrittenDeal;
}

/**
 * Null means "render nothing": not one of these audiences, or the answer is not
 * known (loading, failed, or — for the certificate — the caller's role cannot
 * use the clock, which the server reports as null), or the object exists.
 */
export function firstObjectCtaFor(
  persona: string | null | undefined,
  businessType: string | null | undefined,
  status: Partial<FirstValueStatus> | null | undefined,
): FirstObjectCta | null {
  const audience = firstObjectAudienceFor(persona, businessType);
  if (!audience) return null;
  const done = firstObjectDone(audience, status);
  if (typeof done !== "boolean") return null;
  return done ? null : FIRST_OBJECT_CTAS[audience];
}

/**
 * Who sees what. Null means "render nothing": not a note investor, or the
 * book's size is not known yet (never flash a CTA at a user who may already
 * have notes), or the user is past first value.
 */
export function firstValueCtaFor(
  persona: string | null | undefined,
  acquiredNoteTotal: number | null | undefined,
): typeof FIRST_TAPE_CTA | null {
  if (persona !== "note_investor") return null;
  if (typeof acquiredNoteTotal !== "number") return null;
  return acquiredNoteTotal === 0 ? FIRST_TAPE_CTA : null;
}

/**
 * `secondary`: Today passes it while the page's one primary first step (the
 * empty-state card) is showing, so this door is offered as an outline button
 * instead of a second filled "start here". Same link, same label.
 */
export function FirstValueCta({ secondary = false }: { secondary?: boolean } = {}) {
  const persona = usePersona();
  const isNoteInvestor = persona === "note_investor";
  // Keyed under the "/api/notes" prefix so the import dialog's existing
  // invalidateQueries({ queryKey: ["/api/notes"] }) retires the CTA the
  // moment the first tape lands.
  const { data, isError: notesFailed } = useQuery<{ total: number }>({
    queryKey: ["/api/notes", "acquired", "first-value"],
    queryFn: async () => {
      const res = await fetch("/api/notes/acquired?limit=1", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load notes (${res.status})`);
      return res.json();
    },
    enabled: isNoteInvestor,
  });

  // Org not loaded => business type unknown => no land CTA (the resolver's
  // land_flipper fallback must not fire while loading).
  const { data: org, isError: orgFailed } = useOrganization();
  const businessType = org
    ? resolveChecklistBusinessType(org.onboardingData?.businessType, org.investorType)
    : undefined;
  const isLand = isLandFirstOfferAudience(persona, businessType);
  const offer = useQuery<{ madeAnOffer: boolean }>({
    queryKey: ["/api/today/first-offer"],
    enabled: isLand,
    // Re-ask on every Today visit until true, so it retires right after the
    // first offer is recorded; once true it is permanent.
    staleTime: (q) => (q.state.data?.madeAnOffer ? Infinity : 0),
  });

  const objectAudience = firstObjectAudienceFor(persona, orgFailed ? undefined : businessType);
  const firstObject = useQuery<FirstValueStatus>({
    queryKey: ["/api/today/first-value"],
    enabled: objectAudience !== null,
    // As first-offer: re-ask on every Today visit until this audience's object
    // exists, so the CTA retires right after it is made; once true, permanent.
    staleTime: (q) => (objectAudience && firstObjectDone(objectAudience, q.state.data) === true ? Infinity : 0),
  });

  // FAILED IS NOT EMPTY: these are first-run prompts ("you have no notes yet",
  // "you have not made an offer", "you have no certificate"). A read that
  // failed proves none of them, so a failed read never feeds a prompt.
  const cta =
    firstValueCtaFor(persona, notesFailed ? undefined : data?.total) ??
    firstOfferCtaFor(persona, orgFailed ? undefined : businessType, offer.isError ? undefined : offer.data?.madeAnOffer) ??
    firstObjectCtaFor(persona, orgFailed ? undefined : businessType, firstObject.isError ? undefined : firstObject.data);
  if (!cta) return null;

  return (
    <Button
      asChild
      variant={secondary ? "outline" : "default"}
      className={secondary ? "mt-4 min-h-11 pointer-fine:sm:min-h-10 px-4" : "mt-4 min-h-11 pointer-fine:sm:min-h-10 px-4 shadow-acr-1"}
    >
      <Link href={cta.href} data-testid="button-first-value-cta">
        {cta.label}
        <ArrowRight className="w-4 h-4" aria-hidden="true" />
      </Link>
    </Button>
  );
}
