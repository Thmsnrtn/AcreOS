/**
 * What "Try with sample data" actually loads, per business type.
 *
 * The onboarding card used to say "2 to 5 sample leads" for everyone. The
 * numbers below are the row counts of each business type's fixture set in
 * server/services/onboarding/sampleSeeder.ts (`buildSampleFixtures`);
 * tests/unit/personaFit.test.ts executes the real seeder fixtures and fails
 * if this table drifts from them, so the sentence the customer reads is a
 * measured count, never a promised range.
 *
 * Browser-safe, no imports beyond types.
 */
import type { BusinessType } from "../models/persona-mapping";

export interface SampleSetCounts {
  leads: number;
  properties: number;
  deals: number;
  notes: number;
}

export const SAMPLE_SET_COUNTS: Readonly<Record<BusinessType, SampleSetCounts>> = {
  land_flipper: { leads: 5, properties: 3, deals: 2, notes: 1 },
  note_investor: { leads: 4, properties: 3, deals: 1, notes: 3 },
  hybrid: { leads: 3, properties: 2, deals: 1, notes: 1 },
  residential_wholesaler: { leads: 4, properties: 2, deals: 2, notes: 0 },
  fix_and_flip: { leads: 3, properties: 2, deals: 2, notes: 0 },
  buy_and_hold: { leads: 2, properties: 2, deals: 2, notes: 0 },
  commercial: { leads: 2, properties: 1, deals: 1, notes: 0 },
  short_term_rental: { leads: 2, properties: 2, deals: 2, notes: 0 },
  creative_finance: { leads: 2, properties: 2, deals: 2, notes: 1 },
  developer: { leads: 2, properties: 1, deals: 1, notes: 0 },
  subdivider: { leads: 2, properties: 2, deals: 2, notes: 0 },
  tax_lien_deed: { leads: 2, properties: 2, deals: 2, notes: 0 },
  multifamily: { leads: 2, properties: 1, deals: 1, notes: 0 },
  mobile_home: { leads: 2, properties: 3, deals: 1, notes: 1 },
  agent_investor: { leads: 2, properties: 1, deals: 1, notes: 0 },
};
