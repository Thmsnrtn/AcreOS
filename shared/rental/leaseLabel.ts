// ============================================================================
// How a lease is named to a person: where it is and who lives there.
// ----------------------------------------------------------------------------
// The rent roll listed leases by the first eight characters of a database id.
// With six $1,400 units in one state, the payment picker offered six choices
// that differed only by that code, and a wrong pick credits the wrong tenant.
//
// A piece that is not recorded is SAID to be missing. There is no fallback to
// an id: a code tells the reader nothing and looks like an answer.
//
// Pure and browser-safe: no DB, no clock, no imports beyond its sibling.
// ============================================================================
import { tenantDisplayName, type TenantNameParts } from "./tenantName";

export interface LeasePlace {
  address?: string | null;
  city?: string | null;
  county?: string | null;
  state?: string | null;
  apn?: string | null;
  /** The label on the lease. Blank means the tenant has the whole property. */
  unitLabel?: string | null;
}

const text = (v: string | null | undefined): string | null => (v && v.trim() !== "" ? v.trim() : null);

/** "Unit 3B" already says what it is; "3B" does not. */
export const NAMES_ITSELF = /^(unit|apt|apartment|suite|ste|lot|pad|space|site|house|whole)\b/i;

/** "12 Oak St, Austin · unit 3B" */
export function leasePlaceLabel(p: LeasePlace): string {
  const address = text(p.address);
  const city = text(p.city);
  let where: string;
  if (address) {
    where = city && !address.toLowerCase().includes(city.toLowerCase()) ? `${address}, ${city}` : address;
  } else {
    const parcel = [text(p.county), text(p.state)].filter(Boolean).join(", ");
    const apn = text(p.apn);
    const known = [parcel, apn ? `APN ${apn}` : ""].filter(Boolean).join(" ");
    where = known ? `No address recorded (${known})` : "No address recorded";
  }
  const unit = text(p.unitLabel);
  return `${where} · ${unit ? (NAMES_ITSELF.test(unit) ? unit : `unit ${unit}`) : "whole property"}`;
}

/** For a lease whose name did not arrive with it. */
export const LEASE_NAME_MISSING = "No address, unit or tenant recorded";

/** How many joint tenants are named in full; past that, two are and the rest are counted. */
const NAMED = 3;

/** "Sam Ortiz and Lee Chan". Pass the tenants primary first. */
function leaseTenantsLabel(tenants: readonly TenantNameParts[]): string {
  if (tenants.length === 0) return "no tenant attached";
  const names = tenants.map((t) => tenantDisplayName(t) ?? "tenant with no name recorded");
  if (names.length === 1) return names[0];
  if (names.length > NAMED) return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "12 Oak St, Austin · unit 3B · Sam Ortiz and Lee Chan" */
export function leaseLabel(place: LeasePlace, tenants: readonly TenantNameParts[]): string {
  return `${leasePlaceLabel(place)} · ${leaseTenantsLabel(tenants)}`;
}
