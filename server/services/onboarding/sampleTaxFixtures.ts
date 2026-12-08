/**
 * Sample rows for the tax_lien_deed persona's own screens — /redemption-clock,
 * /auction-worksheet, /quiet-title — so "Try with sample data" demonstrates
 * the persona's signature tools instead of leaving them empty.
 *
 * NO INVENTED STATUTORY NUMBERS. Every redemption period, interest model and
 * sale type below is READ from `STATE_REDEMPTION_RULES`
 * (server/services/redemptionClock.ts), and every redemption deadline is
 * COMPUTED by `computeRedemptionDeadline` from a sale date — never typed in.
 * A state with no encoded rule (or a no-redemption rule) is skipped, not
 * seeded with a guess. What IS fixture is what a person would have typed: the
 * amounts paid, the bid won, the owner and lot labels — all plainly "Sample".
 *
 * Marker: every row's APN starts "SAMPLE-" (SAMPLE_APN_PREFIX), the same marker
 * sample parcels carry, which sampleFilters.ts and the clear path key on.
 */
import { clock } from "../../utils/clock";
import {
  STATE_REDEMPTION_RULES,
  addMonthsIso,
  computeRedemptionDeadline,
} from "../redemptionClock";

const DAY_MS = 86_400_000;
const isoInDays = (days: number): string =>
  new Date(clock.now().getTime() + days * DAY_MS).toISOString().slice(0, 10);

export interface SampleTaxCertFixture {
  /** Index into the persona's property fixtures when the cert is on a sample parcel. */
  propertyIndex?: number;
  state: string;
  county: string;
  apn: string;
  certificateNumber: string;
  saleType: "lien" | "deed" | "redeemable_deed";
  saleDate: string;
  purchaseAmountCents: number;
  bidDownRateBps?: number;
  redemptionDeadline: string;
  status: "active" | "deed_obtained";
  notes: string;
}

export interface SampleTaxLotFixture {
  apn: string;
  county: string;
  state: string;
  address: string;
  city: string;
  saleType: "lien" | "deed" | "redeemable_deed";
  totalTaxOwed: string;
  minimumBid: string;
  acreage: string;
  propertyType: string;
  ownerName: string;
  status: "available" | "watching";
}

export interface SampleTaxFixtures {
  certificates: SampleTaxCertFixture[];
  auction: {
    state: string;
    county: string;
    auctionType: "lien" | "deed" | "redeemable_deed";
    auctionDate: Date;
    redemptionPeriodMonths: number;
    notes: string;
  } | null;
  lots: SampleTaxLotFixture[];
  quietTitle: {
    /** Index into `certificates` of the expired certificate the case is on. */
    certificateIndex: number;
    deedRecordationDate: string;
    summary: string;
    /** Steps already done in the sample case. */
    completedSteps: string[];
  } | null;
}

interface CertSpec {
  state: string;
  county: string;
  apn: string;
  propertyIndex?: number;
  certificateNumber: string;
  /** Days from today to the redemption deadline (negative = already expired). */
  deadlineInDays: number;
  purchaseAmountCents: number;
  bidDownRateBps?: number;
  status: "active" | "deed_obtained";
  notes: string;
}

/**
 * The sale date that puts the deadline `deadlineInDays` out, derived from the
 * state's own encoded period; the stored deadline is then COMPUTED from that
 * sale date so it can never disagree with the clock's math.
 */
function certFromSpec(spec: CertSpec): SampleTaxCertFixture | null {
  const rule = STATE_REDEMPTION_RULES[spec.state];
  if (!rule || rule.interestModel === "no_redemption" || rule.redemptionPeriodMonths <= 0) return null;
  const saleDate = addMonthsIso(isoInDays(spec.deadlineInDays), -rule.redemptionPeriodMonths);
  const redemptionDeadline = computeRedemptionDeadline({ state: spec.state, saleDate });
  if (!redemptionDeadline) return null;
  return {
    propertyIndex: spec.propertyIndex,
    state: spec.state,
    county: spec.county,
    apn: spec.apn,
    certificateNumber: spec.certificateNumber,
    saleType: rule.saleType,
    saleDate,
    purchaseAmountCents: spec.purchaseAmountCents,
    bidDownRateBps: spec.bidDownRateBps,
    redemptionDeadline,
    status: spec.status,
    notes: spec.notes,
  };
}

export function buildSampleTaxFixtures(): SampleTaxFixtures {
  // FL (bid-down lien) and AL (simple annual interest lien): two states, two
  // interest models, both with encoded rules.
  const specs: CertSpec[] = [
    { state: "FL", county: "Marion", apn: "SAMPLE-TX1-151", propertyIndex: 0, certificateNumber: "SAMPLE-0001", deadlineInDays: 21, purchaseAmountCents: 412_500, bidDownRateBps: 1_000, status: "active", notes: "Sample certificate — redemption window closes within 30 days. Demo row, not a real county record." },
    { state: "AL", county: "Jefferson", apn: "SAMPLE-TC3-701", certificateNumber: "SAMPLE-0002", deadlineInDays: 500, purchaseAmountCents: 186_000, status: "active", notes: "Sample certificate — long window, simple annual interest. Demo row, not a real county record." },
    { state: "FL", county: "Alachua", apn: "SAMPLE-TX2-152", propertyIndex: 1, certificateNumber: "SAMPLE-0003", deadlineInDays: -150, purchaseAmountCents: 520_000, bidDownRateBps: 1_000, status: "deed_obtained", notes: "Sample certificate — redemption expired; deed obtained, quiet title under way. Demo row, not a real county record." },
  ];
  const certificates = specs.map(certFromSpec).filter((c): c is SampleTaxCertFixture => c !== null);

  // One sale with a few lots — in the state/county of the first sample cert.
  const saleRule = STATE_REDEMPTION_RULES["FL"];
  const auction = saleRule && saleRule.interestModel !== "no_redemption"
    ? {
        state: "FL",
        county: "Marion",
        auctionType: saleRule.saleType,
        auctionDate: new Date(clock.now().getTime() + 35 * DAY_MS),
        redemptionPeriodMonths: saleRule.redemptionPeriodMonths,
        notes: "Sample sale — demo row for the auction worksheet, not a real county calendar entry.",
      }
    : null;
  const lots: SampleTaxLotFixture[] = auction
    ? [
        { apn: "SAMPLE-TL1-901", county: "Marion", state: "FL", address: "Sample Lot 1, SW 20th St", city: "Ocala", saleType: auction.auctionType, totalTaxOwed: "1840.00", minimumBid: "2065.00", acreage: "1.10", propertyType: "vacant_land", ownerName: "Sample Owner A", status: "available" },
        { apn: "SAMPLE-TL2-902", county: "Marion", state: "FL", address: "Sample Lot 2, NE 8th Ave", city: "Ocala", saleType: auction.auctionType, totalTaxOwed: "960.00", minimumBid: "1175.00", acreage: "0.50", propertyType: "vacant_land", ownerName: "Sample Owner B", status: "watching" },
        { apn: "SAMPLE-TL3-903", county: "Marion", state: "FL", address: "Sample Lot 3, County Rd 475", city: "Ocala", saleType: auction.auctionType, totalTaxOwed: "4210.00", minimumBid: "4520.00", acreage: "2.40", propertyType: "residential", ownerName: "Sample Owner C", status: "available" },
      ]
    : [];

  // Quiet title opens only on an expired certificate (the route's own gate).
  const expiredIndex = certificates.findIndex((c) => c.status === "deed_obtained");
  const quietTitle = expiredIndex >= 0
    ? {
        certificateIndex: expiredIndex,
        deedRecordationDate: isoInDays(-90),
        summary: "Sample quiet-title case — demo row. Step dates are left for your attorney to set from the actual procedure.",
        completedSteps: ["notice_to_lienholders"],
      }
    : null;

  return { certificates, auction, lots, quietTitle };
}
