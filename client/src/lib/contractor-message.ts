/**
 * Links that open the person's OWN phone or mail program with a repair job
 * already written. RangeMeridian sends nothing: they read it, change it and
 * press send there.
 */
import { NAMES_ITSELF } from "@shared/rental/leaseLabel";

export interface RepairJob {
  title: string;
  description: string | null;
  /** Set on a cleaning made from a stay: its description names the guest. */
  reservationId?: string | null;
  property?: {
    address: string | null; city: string | null; state: string | null;
    zip: string | null; county: string | null; apn: string | null;
  } | null;
  unitLabel?: string | null;
}

const text = (v: string | null | undefined) => v?.trim() || null;

/** "12 Oak St, Unit 3B, Austin, TX 78701"; null when nothing says where it is. */
export function jobPlace({ property: p, unitLabel }: RepairJob): string | null {
  const unit = text(unitLabel);
  const unitPart = unit && !/^whole\b/i.test(unit) ? (NAMES_ITSELF.test(unit) ? unit : `Unit ${unit}`) : null;
  const address = text(p?.address);
  const county = text(p?.county);
  const place = address
    ? [address, unitPart, text(p?.city), [text(p?.state), text(p?.zip)].filter(Boolean).join(" ")]
    : [text(p?.apn) && `Parcel ${text(p?.apn)}`, unitPart, county && (/\b(county|parish)$/i.test(county) ? county : `${county} County`), text(p?.state)];
  return place.filter(Boolean).join(", ") || null;
}

function jobLines(job: RepairJob): string[] {
  const place = jobPlace(job);
  const details = job.reservationId ? null : text(job.description);
  return [...(place ? [`Property: ${place}`] : []), `Problem: ${job.title.trim()}`, ...(details ? [`Details: ${details}`] : [])];
}

/** The number to dial, without an extension; the first when two were saved; null when it can't be one. */
function dialable(phone: string | null | undefined): string | null {
  const main = (phone ?? "").split(/\s*(?:ext\.?|x|#)\s*\d/i)[0];
  const count = (v: string) => v.replace(/\D/g, "").length;
  // More digits than one number has: two were saved, so take the first.
  const one = count(main) > 11 ? main.split(/[/,;&]|\bor\b/i).find((p) => count(p) >= 7) ?? main : main;
  const digits = one.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 ? `${one.trim().startsWith("+") ? "+" : ""}${digits}` : null;
}

export function contractorLinks(
  contractor: { phone: string | null; email: string | null },
  job: RepairJob,
): { call: string | null; text: string | null; email: string | null } {
  const lines = jobLines(job);
  const phone = dialable(contractor.phone);
  const email = text(contractor.email);
  return {
    call: phone && `tel:${phone}`,
    // "?&body=" is the one form both iPhone and Android read.
    text: phone && `sms:${phone}?&body=${encodeURIComponent(lines.join("\n"))}`,
    email: email && `mailto:${encodeURIComponent(email).replace(/%40/g, "@")}?subject=${encodeURIComponent(`Repair: ${job.title.trim()}`)}&body=${encodeURIComponent(lines.join("\r\n"))}`,
  };
}
