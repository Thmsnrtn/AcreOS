/**
 * Listing Syndication Service
 *
 * Generates formatted listing descriptions for different syndication platforms
 * based on property data and business type. Supports residential, commercial,
 * and land listings across platform-specific formats.
 *
 * Platform mapping:
 *   - Residential: Zillow, Redfin, Facebook Marketplace
 *   - Commercial:  LoopNet, Crexi, Facebook Marketplace
 *   - Land:        Facebook Marketplace
 */

import logger from "../utils/logger";
import type { BusinessType } from "./onboarding";
import { clock } from "../utils/clock";
import type { PropertyListing } from "@shared/schema";
import { calculateMonthlyPayment, carriedPrincipal } from "@shared/notes/monthlyPayment";

// ─── Types ───────────────────────────────────────────────────────────────────

export type SyndicationPlatform =
  | "zillow"
  | "redfin"
  | "loopnet"
  | "crexi"
  | "facebook_marketplace";

export type ListingCategory = "residential" | "commercial" | "land";

export interface ResidentialDetails {
  bedrooms: number;
  bathrooms: number;
  sqft: number;
  yearBuilt?: number;
  upgrades?: string[];
  lotSizeSqft?: number;
  garageSpaces?: number;
  hoa?: number;
}

export interface CommercialDetails {
  noi: number;
  capRate: number;
  tenants?: string[];
  leaseType?: string;
  occupancyRate?: number;
  buildingSqft: number;
  zoning?: string;
  parkingSpaces?: number;
}

export interface LandDetails {
  acreage: number;
  zoning?: string;
  access?: string;
  utilities?: string[];
  topography?: string;
  floodZone?: string;
  mineralRights?: boolean;
}

export interface PropertyData {
  address: string;
  city: string;
  state: string;
  zip: string;
  price: number;
  description?: string;
  category: ListingCategory;
  residential?: ResidentialDetails;
  commercial?: CommercialDetails;
  land?: LandDetails;
  photos?: string[];
}

export interface SyndicationResult {
  platform: SyndicationPlatform;
  title: string;
  body: string;
  category: ListingCategory;
  generatedAt: string;
}

// ─── Platform availability by listing category ──────────────────────────────

const PLATFORM_MAP: Record<ListingCategory, SyndicationPlatform[]> = {
  residential: ["zillow", "redfin", "facebook_marketplace"],
  commercial: ["loopnet", "crexi", "facebook_marketplace"],
  land: ["facebook_marketplace"],
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function categoryFromBusinessType(businessType: BusinessType): ListingCategory {
  switch (businessType) {
    case "commercial":
      return "commercial";
    case "land_flipper":
      return "land";
    case "residential_wholesaler":
    case "fix_and_flip":
    case "buy_and_hold":
      return "residential";
    case "note_investor":
    case "hybrid":
      return "residential";
    default:
      return "residential";
  }
}

function formatPrice(price: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(price);
}

function formatNumber(n: number): string {
  return new Intl.NumberFormat("en-US").format(n);
}

// ─── Service ─────────────────────────────────────────────────────────────────

export class ListingSyndicationService {
  /**
   * Returns the syndication platforms available for a given business type.
   */
  getAvailablePlatforms(businessType: BusinessType): SyndicationPlatform[] {
    const category = categoryFromBusinessType(businessType);
    return PLATFORM_MAP[category];
  }

  /**
   * Generates a formatted listing description for the given property,
   * business type, and target platform.
   */
  generateListingDescription(
    property: PropertyData,
    businessType: BusinessType,
    platform: SyndicationPlatform,
  ): SyndicationResult {
    const category = property.category ?? categoryFromBusinessType(businessType);
    const available = PLATFORM_MAP[category];

    if (!available.includes(platform)) {
      logger.warn(`Platform "${platform}" is not available for category "${category}"`, {
        source: "ListingSyndication",
        metadata: { platform, category, businessType },
      });
    }

    const title = this.buildTitle(property, category);
    const body = this.buildBody(property, category, platform);

    logger.info(`Generated syndication listing for ${platform}`, {
      source: "ListingSyndication",
      metadata: { platform, category, address: property.address },
    });

    return {
      platform,
      title,
      body,
      category,
      generatedAt: clock.now().toISOString(),
    };
  }

  // ── Title builders ───────────────────────────────────────────────────────

  private buildTitle(property: PropertyData, category: ListingCategory): string {
    const location = `${property.city}, ${property.state}`;
    const price = formatPrice(property.price);

    switch (category) {
      case "residential": {
        const r = property.residential;
        const beds = r ? `${r.bedrooms}BD/${r.bathrooms}BA` : "";
        return `${beds} Home in ${location} - ${price}`.trim();
      }
      case "commercial": {
        const c = property.commercial;
        const sqft = c ? `${formatNumber(c.buildingSqft)} SF` : "";
        return `Commercial Property ${sqft} in ${location} - ${price}`.trim();
      }
      case "land": {
        const l = property.land;
        const acres = l ? `${l.acreage} Acres` : "Land";
        return `${acres} in ${location} - ${price}`.trim();
      }
    }
  }

  // ── Body builders ────────────────────────────────────────────────────────

  private buildBody(
    property: PropertyData,
    category: ListingCategory,
    platform: SyndicationPlatform,
  ): string {
    switch (category) {
      case "residential":
        return this.buildResidentialBody(property, platform);
      case "commercial":
        return this.buildCommercialBody(property, platform);
      case "land":
        return this.buildLandBody(property, platform);
    }
  }

  private buildResidentialBody(
    property: PropertyData,
    platform: SyndicationPlatform,
  ): string {
    const r = property.residential;
    const lines: string[] = [];

    lines.push(
      `${formatPrice(property.price)} | ${property.address}, ${property.city}, ${property.state} ${property.zip}`,
    );
    lines.push("");

    if (r) {
      lines.push(
        `${r.bedrooms} Bedrooms | ${r.bathrooms} Bathrooms | ${formatNumber(r.sqft)} Sq Ft`,
      );
      if (r.yearBuilt) lines.push(`Year Built: ${r.yearBuilt}`);
      if (r.lotSizeSqft) lines.push(`Lot Size: ${formatNumber(r.lotSizeSqft)} Sq Ft`);
      if (r.garageSpaces) lines.push(`Garage: ${r.garageSpaces}-car`);
      if (r.hoa) lines.push(`HOA: ${formatPrice(r.hoa)}/mo`);
      lines.push("");
    }

    if (property.description) {
      lines.push(property.description);
      lines.push("");
    }

    if (r?.upgrades && r.upgrades.length > 0) {
      lines.push("Recent Upgrades:");
      for (const upgrade of r.upgrades) {
        lines.push(`  - ${upgrade}`);
      }
      lines.push("");
    }

    if (platform === "zillow" || platform === "redfin") {
      lines.push("Schedule a showing today. Pre-approval recommended.");
    } else if (platform === "facebook_marketplace") {
      lines.push("Message for details or to schedule a walkthrough.");
    }

    return lines.join("\n").trim();
  }

  private buildCommercialBody(
    property: PropertyData,
    platform: SyndicationPlatform,
  ): string {
    const c = property.commercial;
    const lines: string[] = [];

    lines.push(
      `${formatPrice(property.price)} | ${property.address}, ${property.city}, ${property.state} ${property.zip}`,
    );
    lines.push("");

    if (c) {
      lines.push(`Building Size: ${formatNumber(c.buildingSqft)} SF`);
      lines.push(`NOI: ${formatPrice(c.noi)} | Cap Rate: ${c.capRate.toFixed(2)}%`);
      if (c.occupancyRate != null) lines.push(`Occupancy: ${c.occupancyRate}%`);
      if (c.leaseType) lines.push(`Lease Type: ${c.leaseType}`);
      if (c.zoning) lines.push(`Zoning: ${c.zoning}`);
      if (c.parkingSpaces) lines.push(`Parking: ${c.parkingSpaces} spaces`);
      lines.push("");

      if (c.tenants && c.tenants.length > 0) {
        lines.push("Current Tenants:");
        for (const tenant of c.tenants) {
          lines.push(`  - ${tenant}`);
        }
        lines.push("");
      }
    }

    if (property.description) {
      lines.push(property.description);
      lines.push("");
    }

    if (platform === "loopnet" || platform === "crexi") {
      lines.push("Contact listing broker for financials and due diligence materials.");
    } else if (platform === "facebook_marketplace") {
      lines.push("Investment opportunity. Message for property details and financials.");
    }

    return lines.join("\n").trim();
  }

  private buildLandBody(
    property: PropertyData,
    platform: SyndicationPlatform,
  ): string {
    const l = property.land;
    const lines: string[] = [];

    lines.push(
      `${formatPrice(property.price)} | ${property.address}, ${property.city}, ${property.state} ${property.zip}`,
    );
    lines.push("");

    if (l) {
      lines.push(`Acreage: ${l.acreage} acres`);
      if (l.zoning) lines.push(`Zoning: ${l.zoning}`);
      if (l.access) lines.push(`Access: ${l.access}`);
      if (l.topography) lines.push(`Topography: ${l.topography}`);
      if (l.floodZone) lines.push(`Flood Zone: ${l.floodZone}`);
      if (l.mineralRights != null) {
        lines.push(`Mineral Rights: ${l.mineralRights ? "Included" : "Not included"}`);
      }
      lines.push("");

      if (l.utilities && l.utilities.length > 0) {
        lines.push(`Utilities: ${l.utilities.join(", ")}`);
        lines.push("");
      }
    }

    if (property.description) {
      lines.push(property.description);
      lines.push("");
    }

    lines.push("Message for more information or to schedule a site visit.");

    return lines.join("\n").trim();
  }
}

export const listingSyndicationService = new ListingSyndicationService();

// ─── Legacy platform syndication API ─────────────────────────────────────────
// These exports are used by routes-elite-features.ts for the original
// land-focused syndication workflow (Land.com, LandFlip, Facebook, Craigslist).

export type LegacySyndicationPlatform =
  | "land_com"
  | "landflip"
  | "landsearch"
  | "facebook_marketplace"
  | "craigslist"
  | "landwatch"
  | "lands_of_america";

export interface PlatformConfig {
  id: LegacySyndicationPlatform;
  name: string;
  apiAvailable: boolean;
  requiresPartnerAccount: boolean;
  partnerSignupUrl: string;
  /**
   * "customer_account": posting runs on the CUSTOMER's own account with the
   * channel (founder decision 2026-10-20 #3 — customers bring their own
   * listing accounts). "none": no account involved (Craigslist paste text).
   * There are no platform credentials for any channel: the old `envKeys`
   * read RangeMeridian's own process.env, so one RangeMeridian account would have posted
   * every customer's listings — and Facebook used the founder's Meta ads
   * token from a customer route.
   */
  connection: "customer_account" | "none";
}

/** The customer's own credentials for one listing channel. */
export interface ChannelCredentials {
  apiKey?: string;
  brokerId?: string;
  memberId?: string;
  accessToken?: string;
  pageId?: string;
  catalogId?: string;
}

/**
 * Resolves an org's OWN account credentials for a listing channel. No
 * per-org listing-channel connect flow or credential store exists yet, so
 * this answers null for every org and channel — and every API channel then
 * refuses honestly instead of posting from a RangeMeridian account. A real connect
 * flow replaces `resolve`; nothing else changes. (An object, not a bare
 * function, so tests can drive the connected path.)
 */
export const channelCredentialStore = {
  async resolve(_organizationId: number, _platform: LegacySyndicationPlatform): Promise<ChannelCredentials | null> {
    return null;
  },
};

export async function customerAccountConnected(organizationId: number, platform: LegacySyndicationPlatform): Promise<boolean> {
  if (PLATFORMS[platform]?.connection === "none") return true;
  return (await channelCredentialStore.resolve(organizationId, canonicalPlatform(platform))) !== null;
}

function channelNeedsCustomerAccount(listing: NormalizedListing, platform: LegacySyndicationPlatform, deepLinkUrl?: string): LegacySyndicationResult {
  const name = PLATFORMS[platform].name;
  return {
    platform,
    success: false,
    error: `${name} is not connected to your own account`,
    requiresManualAction: true,
    deepLinkUrl: deepLinkUrl ?? PLATFORMS[platform].partnerSignupUrl,
    manualInstructions: `Automatic posting to ${name} runs on your own ${name} account, and RangeMeridian can't connect one yet. Post this listing on ${name} yourself.`,
  };
}

export const PLATFORMS: Record<LegacySyndicationPlatform, PlatformConfig> = {
  land_com: {
    id: "land_com",
    name: "Land.com",
    apiAvailable: true,
    requiresPartnerAccount: true,
    partnerSignupUrl: "https://www.land.com/data-feed/",
    connection: "customer_account",
  },
  landflip: {
    id: "landflip",
    name: "LandFlip",
    apiAvailable: true,
    requiresPartnerAccount: true,
    partnerSignupUrl: "https://www.landflip.com/list-land/",
    connection: "customer_account",
  },
  landsearch: {
    id: "landsearch",
    name: "LandSearch",
    apiAvailable: true,
    requiresPartnerAccount: true,
    partnerSignupUrl: "https://landsearch.com/partners",
    connection: "customer_account",
  },
  facebook_marketplace: {
    id: "facebook_marketplace",
    name: "Facebook Marketplace",
    apiAvailable: true,
    requiresPartnerAccount: true,
    partnerSignupUrl: "https://www.facebook.com/business/help/1351675628644884",
    connection: "customer_account",
  },
  craigslist: {
    id: "craigslist",
    name: "Craigslist",
    apiAvailable: false,
    requiresPartnerAccount: false,
    partnerSignupUrl: "https://craigslist.org/post",
    connection: "none",
  },
  landwatch: {
    id: "landwatch",
    name: "LandWatch",
    apiAvailable: true,
    requiresPartnerAccount: true,
    partnerSignupUrl: "https://www.landwatch.com/advertise",
    connection: "customer_account",
  },
  lands_of_america: {
    id: "lands_of_america",
    name: "Lands of America",
    apiAvailable: true,
    requiresPartnerAccount: true,
    partnerSignupUrl: "https://www.landsofamerica.com/advertise/",
    connection: "customer_account",
  },
};

export interface NormalizedListing {
  propertyId: number;
  organizationId: number;
  title: string;
  description: string;
  askingPrice: number;
  pricePerAcre: number;
  acreage: number;
  address: string;
  city: string;
  state: string;
  zip: string;
  county: string;
  latitude: number;
  longitude: number;
  propertyType: string;
  zoning?: string;
  photos: string[];
  sellerFinancingAvailable: boolean;
  /** Dollars. The listing stores a percent of the price; `listingContentForChannels` works this out. */
  downPaymentMin?: number;
  /** Dollars a month, on the price less that down payment. */
  monthlyPaymentMin?: number;
  interestRate?: number;
  termYears?: number;
  termMonths?: number;
  /** Terms the customer entered that the ad does not state, and why. For the customer, never the buyer. */
  termsLeftOut?: string[];
  contactName: string;
  contactPhone?: string;
  contactEmail?: string;
  /** A public page for the listing, when the seller has one. The app has none to offer. */
  listingUrl?: string;
  apn?: string;
}

export interface LegacySyndicationResult {
  platform: LegacySyndicationPlatform;
  success: boolean;
  listingId?: string;
  listingUrl?: string;
  deepLinkUrl?: string;
  preformattedText?: string;
  error?: string;
  requiresManualAction?: boolean;
  manualInstructions?: string;
}

async function syndicateToLandCom(listing: NormalizedListing, creds: ChannelCredentials | null): Promise<LegacySyndicationResult> {
  const apiKey = creds?.apiKey;
  const brokerId = creds?.brokerId;

  if (!apiKey || !brokerId) return channelNeedsCustomerAccount(listing, "land_com");

  try {
    const resp = await fetch("https://api.land.com/v2/listings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Broker-ID": brokerId,
      },
      body: JSON.stringify({
        listingType: "for_sale",
        propertyType: "land",
        title: listing.title,
        description: listing.description,
        price: listing.askingPrice,
        acres: listing.acreage,
        address: {
          street: listing.address,
          city: listing.city,
          state: listing.state,
          zip: listing.zip,
          county: listing.county,
        },
        coordinates: { lat: listing.latitude, lng: listing.longitude },
        photos: listing.photos.map((url, i) => ({ url, order: i + 1 })),
        financing: listing.sellerFinancingAvailable
          ? {
              available: true,
              downPaymentMin: listing.downPaymentMin,
              monthlyPaymentMin: listing.monthlyPaymentMin,
              interestRate: listing.interestRate,
              termYears: listing.termYears,
            }
          : { available: false },
        contact: {
          name: listing.contactName,
          phone: listing.contactPhone,
          email: listing.contactEmail,
        },
        sourceId: `acreos_${listing.propertyId}`,
        sourceUrl: listing.listingUrl,
      }),
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      return { platform: "land_com", success: false, error: err.message || `HTTP ${resp.status}` };
    }

    const data = await resp.json();
    return {
      platform: "land_com",
      success: true,
      listingId: data.id || data.listing_id,
      listingUrl: data.url || `https://www.land.com/land/for-sale/${data.id}/`,
    };
  } catch (err: any) {
    return { platform: "land_com", success: false, error: err.message };
  }
}

async function syndicateToLandFlip(listing: NormalizedListing, creds: ChannelCredentials | null): Promise<LegacySyndicationResult> {
  const apiKey = creds?.apiKey;
  const memberId = creds?.memberId;

  if (!apiKey || !memberId) {
    return channelNeedsCustomerAccount(
      listing,
      "landflip",
      `https://www.landflip.com/list-land/?prefill_price=${listing.askingPrice}&prefill_acres=${listing.acreage}&prefill_state=${listing.state}&prefill_county=${listing.county}`,
    );
  }

  try {
    const resp = await fetch(`https://www.landflip.com/api/v2/listings`, {
      method: "POST",
      headers: {
        "X-API-Key": apiKey,
        "X-Member-ID": memberId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: listing.title,
        description: listing.description,
        price: listing.askingPrice,
        acreage: listing.acreage,
        state: listing.state,
        county: listing.county,
        city: listing.city,
        zip: listing.zip,
        latitude: listing.latitude,
        longitude: listing.longitude,
        property_type: listing.propertyType,
        zoning: listing.zoning,
        photos: listing.photos,
        seller_financing: listing.sellerFinancingAvailable,
        down_payment: listing.downPaymentMin,
        monthly_payment: listing.monthlyPaymentMin,
        external_id: `acreos_${listing.propertyId}`,
      }),
    });

    if (!resp.ok) throw new Error(`LandFlip API error ${resp.status}`);

    const data = await resp.json();
    return {
      platform: "landflip",
      success: true,
      listingId: String(data.id),
      listingUrl: `https://www.landflip.com/listing/${data.id}`,
    };
  } catch (err: any) {
    return { platform: "landflip", success: false, error: err.message };
  }
}

async function syndicateToFacebookMarketplace(listing: NormalizedListing, creds: ChannelCredentials | null): Promise<LegacySyndicationResult> {
  // The org's OWN Meta Page and catalog. This read META_ACCESS_TOKEN — the
  // token for RangeMeridian's own ad account, which only the founder may reach
  // (founder ruling 2026-08-13) — from a customer route.
  const accessToken = creds?.accessToken;
  const pageId = creds?.pageId;
  const catalogId = creds?.catalogId;

  if (!accessToken || !pageId || !catalogId) return channelNeedsCustomerAccount(listing, "facebook_marketplace");

  try {
    const resp = await fetch(`https://graph.facebook.com/v21.0/${catalogId}/products?access_token=${accessToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        retailer_id: `acreos_${listing.propertyId}`,
        name: listing.title,
        description: listing.description,
        price: `${listing.askingPrice} USD`,
        currency: "USD",
        availability: "in stock",
        condition: "new",
        link: listing.listingUrl,
        image_link: listing.photos[0] || "",
        additional_image_link: listing.photos.slice(1, 10).join(","),
        google_product_category: "216",
        custom_label_0: listing.state,
        custom_label_1: listing.county,
        custom_label_2: `${listing.acreage} acres`,
        custom_label_3: listing.sellerFinancingAvailable ? "Seller Financing" : "",
      }),
    });

    if (!resp.ok) throw new Error(`Meta API error ${resp.status}`);

    const data = await resp.json();
    return {
      platform: "facebook_marketplace",
      success: true,
      listingId: data.id,
      listingUrl: `https://www.facebook.com/marketplace/item/${data.id}`,
    };
  } catch (err: any) {
    return { platform: "facebook_marketplace", success: false, error: err.message };
  }
}

const adDollars = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;

/** The seller-financing lines a buyer reads: one per term that is known, none for a term that isn't. */
function sellerFinancingLines(listing: NormalizedListing): string {
  return [
    "SELLER FINANCING AVAILABLE",
    listing.downPaymentMin !== undefined && `• Down Payment: ${adDollars(listing.downPaymentMin)}`,
    listing.monthlyPaymentMin !== undefined && `• Monthly Payments: ${adDollars(listing.monthlyPaymentMin)}/month`,
    listing.interestRate !== undefined && `• Interest Rate: ${listing.interestRate}%`,
    listing.termMonths !== undefined && `• Term: ${listing.termMonths} months`,
  ].filter(Boolean).join("\n");
}

/** Tells the customer, never the buyer, when the text gives a buyer no way to reach them. */
function withContactNote(result: LegacySyndicationResult, listing: NormalizedListing): LegacySyndicationResult {
  if (listing.contactPhone || listing.contactEmail) return result;
  const note = "No phone or email is saved for your company, so the text has none. Add them in Settings, under Company contact details, or type one in before you post.";
  return { ...result, manualInstructions: [result.manualInstructions, note].filter(Boolean).join(" ") };
}

async function generateCraigslistPost(listing: NormalizedListing): Promise<LegacySyndicationResult> {
  const formattedText = `
${listing.title}
$${listing.askingPrice.toLocaleString()}

${listing.acreage} acres in ${listing.county} County, ${listing.state}

${listing.description}

${listing.sellerFinancingAvailable ? `${sellerFinancingLines(listing)}
` : ""}

Property Details:
• Acreage: ${listing.acreage} acres
• County: ${listing.county}, ${listing.state}
• Zoning: ${listing.zoning || "Check with county"}
• APN: ${listing.apn || "See listing"}

${listing.listingUrl ? `View more photos and details: ${listing.listingUrl}

` : ""}Contact: ${listing.contactName}
${listing.contactPhone ? `Phone: ${listing.contactPhone}` : ""}
${listing.contactEmail ? `Email: ${listing.contactEmail}` : ""}
  `.trim();

  const stateMap: Record<string, string> = {
    AZ: "phoenix", CA: "sfbay", TX: "dallas", FL: "miami", NM: "albuquerque",
    NV: "lasvegas", UT: "saltlake", CO: "denver", OR: "portland", WA: "seattle",
    ID: "boise", MT: "montana", WY: "wyoming", SD: "sd", ND: "nd",
  };
  const area = stateMap[listing.state.toUpperCase()] || "sfbay";
  const deepLinkUrl = `https://${area}.craigslist.org/d/land/search/lnd`;

  return {
    platform: "craigslist",
    success: true,
    deepLinkUrl,
    preformattedText: formattedText,
    requiresManualAction: true,
    manualInstructions: `Craigslist doesn't have a public API. Use the pre-formatted text below to quickly post your listing. Click "Open Craigslist" to go to the land listings section.${(listing.termsLeftOut ?? []).map((why) => ` ${why}`).join("")}`,
  };
}

/**
 * The posting a platform request actually lands on (DEFECT-0182 audit):
 * Lands of America goes out through the Land.com network, and the result
 * comes back as `land_com`. Every occupied-channel check and every recorded
 * target must key on this, or a request for one name re-posts over a live
 * posting recorded under the other.
 */
export function canonicalPlatform(platform: string): LegacySyndicationPlatform {
  return (platform === "lands_of_america" ? "land_com" : platform) as LegacySyndicationPlatform;
}

/** Known platforms only, canonical, each once. */
export function normalizePlatformRequest(requested: unknown): LegacySyndicationPlatform[] {
  if (!Array.isArray(requested)) return [];
  const known = new Set(Object.keys(PLATFORMS));
  return [
    ...new Set(
      requested
        .filter((p): p is string => typeof p === "string" && known.has(p))
        .map(canonicalPlatform),
    ),
  ];
}

export async function syndicateListing(
  listing: NormalizedListing,
  platforms: LegacySyndicationPlatform[],
): Promise<LegacySyndicationResult[]> {
  const results = await Promise.all(
    platforms.map(async (platform) => {
      // The listing's OWN org's account for this channel — never RangeMeridian's.
      const creds = PLATFORMS[platform]?.connection === "customer_account"
        ? await channelCredentialStore.resolve(listing.organizationId, canonicalPlatform(platform))
        : null;
      switch (platform) {
        case "land_com":
        case "lands_of_america":
          return syndicateToLandCom(listing, creds);
        case "landflip":
          return syndicateToLandFlip(listing, creds);
        case "facebook_marketplace":
          return syndicateToFacebookMarketplace(listing, creds);
        case "craigslist":
          return withContactNote(await generateCraigslistPost(listing), listing);
        default:
          // LandWatch / LandSearch: no adapter exists. Say so plainly.
          return {
            platform,
            success: false,
            error: `RangeMeridian has no ${PLATFORMS[platform]?.name ?? platform} integration`,
            requiresManualAction: true,
            deepLinkUrl: PLATFORMS[platform]?.partnerSignupUrl,
            manualInstructions: `RangeMeridian can't post to ${PLATFORMS[platform]?.name ?? platform}. Post this listing there yourself.`,
          } as LegacySyndicationResult;
      }
    }),
  );

  return results;
}

/** The per-platform status the publish route reports for one channel result. */
export type PublishResultStatus = "sent" | "manual" | "missing_credentials" | "failed";

/**
 * Map one channel result to the status POST /api/listings/:id/publish
 * reports (L-P3 resolution, 2026-11-18). A result that carries copy for the
 * operator to post by hand — Craigslist's ready-to-paste text: success with
 * `requiresManualAction` and no provider listing id — is "manual", NEVER
 * "sent": nothing was posted, and calling it sent made the Listings UI
 * toast "Published to 1 platform" for a listing that went nowhere. "sent"
 * is reserved for a provider acceptance with a listing id behind it.
 */
export function publishStatusForResult(r: LegacySyndicationResult): PublishResultStatus {
  if (r.success && r.requiresManualAction && !r.listingId) return "manual";
  if (r.success) return "sent";
  return r.error?.toLowerCase().includes("not configured") ? "missing_credentials" : "failed";
}

/**
 * DELETE one provider listing. Success means the provider ANSWERED 2xx
 * (DEFECT-0173): this returned `{ success: true }` whenever `fetch` resolved,
 * so a 401, 404 or 500 read as "taken down". Callers must pass the external
 * id of a target the caller's org owns — see POST /api/syndication/take-down.
 */
export async function takeDownListing(
  platform: LegacySyndicationPlatform,
  externalListingId: string,
  organizationId: number,
): Promise<{ success: boolean; httpStatus?: number; error?: string }> {
  const id = encodeURIComponent(externalListingId);
  // The take-down runs on the same customer-owned account the posting did.
  const creds = await channelCredentialStore.resolve(organizationId, canonicalPlatform(platform));
  let url: string;
  let init: RequestInit;
  if (platform === "land_com") {
    const apiKey = creds?.apiKey;
    if (!apiKey) return { success: false, error: "Land.com is not connected to your own account; take the listing down there yourself" };
    url = `https://api.land.com/v2/listings/${id}`;
    init = { method: "DELETE", headers: { Authorization: `Bearer ${apiKey}` } };
  } else if (platform === "facebook_marketplace") {
    const token = creds?.accessToken;
    const catalogId = creds?.catalogId;
    if (!token || !catalogId) return { success: false, error: "Facebook is not connected to your own account; take the listing down there yourself" };
    url = `https://graph.facebook.com/v21.0/${catalogId}/products/${id}?access_token=${token}`;
    init = { method: "DELETE" };
  } else {
    return { success: false, error: `Take-down not supported for ${platform}` };
  }
  try {
    const resp = await fetch(url, init);
    if (!resp.ok) {
      return { success: false, httpStatus: resp.status, error: `Provider answered HTTP ${resp.status}; the listing may still be live` };
    }
    return { success: true, httpStatus: resp.status };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Channels whose listings RangeMeridian can delete through a provider API. */
export const TAKE_DOWN_PLATFORMS: readonly string[] = ["land_com", "facebook_marketplace"];

export async function buildNormalizedListing(
  property: any,
  org: any,
  overrides?: Partial<NormalizedListing>,
): Promise<NormalizedListing> {
  const acreage = parseFloat(property.sizeAcres || property.acreage || "0");
  const askingPrice = parseFloat(property.listPrice || property.askingPrice || property.marketValue || "0");

  return {
    propertyId: property.id,
    organizationId: property.organizationId,
    title: property.name || `${acreage} Acres — ${property.county || ""} County, ${property.state || ""}`,
    // Facts only: the fallback used to promise "Seller financing available
    // with low down payment" on every listing, whatever the seller offered.
    description: property.description || `${acreage} acre parcel in ${property.county || ""} County, ${property.state || ""}.${property.zoning ? ` Zoned ${property.zoning}.` : ""}`,
    askingPrice,
    pricePerAcre: acreage > 0 ? askingPrice / acreage : 0,
    acreage,
    address: property.address || "",
    city: property.city || "",
    state: property.state || "",
    zip: property.zip || "",
    county: property.county || "",
    latitude: property.latitude || 0,
    longitude: property.longitude || 0,
    propertyType: property.propertyType || "vacant land",
    zoning: property.zoning,
    photos: property.photos?.map((p: any) => p.url || p) || [],
    // Seller financing is offered only when the seller says so.
    sellerFinancingAvailable: false,
    contactName: org?.name || "Real Estate Professional",
    // What they typed under Settings → Company contact details, as the flyer
    // reads it. This read `org.phone` and `org.email`, columns that do not
    // exist, so no ad ever told a buyer how to reach the seller.
    contactPhone: org?.settings?.companyPhone?.trim() || undefined,
    contactEmail: org?.settings?.companyEmail?.trim() || undefined,
    apn: property.apn,
    ...overrides,
  };
}

function parseOptionalNumber(v: string | null | undefined): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * The seller's terms as a buyer reads them.
 *
 * `property_listings.down_payment_min` is a PERCENT of the asking price (the
 * form's "Min down payment %"). Until 2026-12-30 it went out as dollars, so a
 * $59,000 parcel at 10% was advertised with "Down Payment: $10".
 *
 * The price, the down payment, the rate and the term settle the monthly
 * payment. When the customer left it blank it is worked out from them; when
 * they entered one that doesn't fit, the ad doesn't state it, and they are told
 * why. A term that isn't known is left out, never guessed.
 */
function sellerTermsForChannels(listing: PropertyListing, askingPrice: number): Partial<NormalizedListing> {
  const percent = parseOptionalNumber(listing.downPaymentMin);
  const interestRate = parseOptionalNumber(listing.interestRate);
  const termMonths = listing.termMonths && listing.termMonths > 0 ? listing.termMonths : undefined;
  const entered = parseOptionalNumber(listing.monthlyPaymentMin);
  const termsLeftOut: string[] = [];

  let downPaymentMin: number | undefined;
  if (percent !== undefined && (percent < 0 || percent > 100)) {
    termsLeftOut.push(`The down payment saved on this listing (${percent}%) isn't a share of the price, so the text leaves it out.`);
  } else if (percent !== undefined && askingPrice > 0) {
    downPaymentMin = Math.round(askingPrice * percent) / 100;
  }

  let monthlyPaymentMin = entered !== undefined && entered > 0 ? entered : undefined;
  const loan = downPaymentMin === undefined ? 0 : carriedPrincipal(askingPrice, downPaymentMin);
  if (loan > 0 && interestRate !== undefined && interestRate >= 0 && termMonths !== undefined) {
    const worksOutTo = calculateMonthlyPayment(loan, interestRate, termMonths);
    if (monthlyPaymentMin === undefined) {
      monthlyPaymentMin = worksOutTo;
    } else if (Math.abs(monthlyPaymentMin - worksOutTo) > 1) {
      // A payment rounded to the dollar still agrees.
      termsLeftOut.push(
        `You entered ${adDollars(monthlyPaymentMin)} a month, but these terms work out to ${adDollars(worksOutTo)}, so the text leaves the monthly payment out.`,
      );
      monthlyPaymentMin = undefined;
    }
  }

  return {
    downPaymentMin,
    monthlyPaymentMin,
    interestRate,
    termMonths,
    termYears: termMonths ? Math.round(termMonths / 12) : undefined,
    termsLeftOut,
  };
}

/**
 * What the customer wrote on the listing, as the overrides every channel
 * publishes. Every publish path builds its NormalizedListing through this, so
 * the title, description, photos and terms the seller entered are what reach
 * the channel — the property record only fills what the listing left blank.
 */
export function listingContentForChannels(listing: PropertyListing): Partial<NormalizedListing> {
  const content: Partial<NormalizedListing> = {
    askingPrice: parseFloat(listing.askingPrice || "0"),
    sellerFinancingAvailable: listing.sellerFinancingAvailable === true,
  };
  if (listing.title?.trim()) content.title = listing.title.trim();
  if (listing.description?.trim()) content.description = listing.description.trim();
  const photos = [...(listing.photos ?? [])]
    .filter((p) => typeof p?.url === "string" && p.url.trim() !== "")
    .sort((a, b) => Number(!!b.isPrimary) - Number(!!a.isPrimary) || (a.order ?? 0) - (b.order ?? 0))
    .map((p) => p.url.trim());
  if (photos.length > 0) content.photos = photos;
  if (content.sellerFinancingAvailable) {
    Object.assign(content, sellerTermsForChannels(listing, content.askingPrice ?? 0));
  }
  return content;
}
