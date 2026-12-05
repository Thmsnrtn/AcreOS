/**
 * Persona fit — the few "does this surface belong to this persona at all"
 * rules that a vocabulary string cannot carry. Wording lives in
 * personaVocabulary.ts; this file holds only membership.
 */
import type { Persona } from "@shared/models/auth";
import type { BusinessType } from "@shared/models/persona-mapping";
import { SAMPLE_SET_COUNTS } from "@shared/onboarding/sampleSetCounts";
import { getTerm } from "./personaVocabulary";

/** Personas that hold, originate or service notes as their book. */
const NOTE_BOOK_PERSONAS: ReadonlySet<Persona> = new Set<Persona>(["note_investor", "note_originator", "note_servicer"]);

/** The persona's book is notes (not parcels or rentals). */
export function isNoteBookPersona(persona: Persona | null | undefined): boolean {
  return persona != null && NOTE_BOOK_PERSONAS.has(persona);
}

/**
 * Today's "first deal" ladder (shared/growth/firstDeal.ts) is the outbound
 * acquisition loop: import a list, send outreach, answer replies, make an
 * offer, close. It does not describe a note investor, originator or servicer,
 * whose first step is a tape or a note — so the card is not shown to them.
 */
export function firstDealLadderFits(persona: Persona | null | undefined): boolean {
  return !isNoteBookPersona(persona);
}

/**
 * Whether the Finance door's note-ledger controls (Create Note, Borrower
 * Portal, Import notes, the "No notes serviced" empty state) belong on screen.
 * Notes are the book for the note personas, and a land investor routinely
 * holds seller-financed paper. For every other persona they appear only once
 * a note actually exists — real data is never hidden.
 */
export function financeShowsNoteLedger(persona: Persona | null | undefined, noteCount: number): boolean {
  return isNoteBookPersona(persona) || persona === "land_investor" || persona == null || noteCount > 0;
}

/**
 * The onboarding "Try with sample data" description: the counts the seeder
 * really loads for this business type (shared/onboarding/sampleSetCounts.ts,
 * held equal to the real fixtures by a test), named in the persona's own
 * words. A note investor is told "note opportunities", not "leads".
 */
export function sampleSetDescription(businessType: BusinessType, persona: Persona): string {
  const c = SAMPLE_SET_COUNTS[businessType];
  const count = (n: number, noun: string) => `${n} ${noun.toLowerCase()}`;
  const parts = [
    count(c.leads, getTerm("entity.lead.plural", persona)),
    count(c.properties, getTerm("entity.property.plural", persona)),
    count(c.deals, getTerm("entity.deal.plural", persona)),
  ];
  if (c.notes > 0) parts.push(`${c.notes} note${c.notes === 1 ? "" : "s"}`);
  return `Pax loads a small set of realistic sample records matched to your business type — ${parts.join(", ")} — so Today is alive from the start.`;
}

/**
 * The Finance door's first tab. For the personas whose book is notes (and
 * land investors, who hold seller-financed paper) it is "Notes"; for the rest
 * it is the persona's overview — the same tab, the same content behind it.
 * (A word here rather than a vocabulary key: "Notes" as a key value would
 * become a forbidden land term in dealsFinanceSpeakPersonaVocabulary.)
 */
export function financeFirstTabLabel(persona: Persona | null | undefined): string {
  return financeShowsNoteLedger(persona, 0) ? "Notes" : "Overview";
}
