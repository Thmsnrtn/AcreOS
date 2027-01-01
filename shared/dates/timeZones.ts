// The time zones an account can be set to, and what each is called.
//
// `organizations.timezone` decides what "today" is for due dates, late payments
// and which day or year a payment counts in. Pure and browser-safe.

/** The zones US accounts use, in the order the list shows them. */
export const US_TIME_ZONES: readonly { value: string; label: string }[] = [
  { value: "America/New_York", label: "Eastern Time" },
  { value: "America/Chicago", label: "Central Time" },
  { value: "America/Denver", label: "Mountain Time" },
  { value: "America/Phoenix", label: "Arizona (no daylight saving)" },
  { value: "America/Los_Angeles", label: "Pacific Time" },
  { value: "America/Anchorage", label: "Alaska Time" },
  { value: "Pacific/Honolulu", label: "Hawaii Time" },
  { value: "America/Puerto_Rico", label: "Puerto Rico and US Virgin Islands" },
  { value: "Pacific/Guam", label: "Guam" },
];

/**
 * The zone when it is a named one ("America/Denver"), else null. Offsets such
 * as "+05:00" are refused although some runtimes take them: Postgres reads
 * their sign the other way round.
 */
export function namedTimeZone(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64 || !/^[A-Za-z]+\/[A-Za-z]/.test(value)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** What people call a zone. One off the list reads as its city: "Detroit (Eastern Time)". */
export function timeZoneLabel(zone: string): string {
  const listed = US_TIME_ZONES.find((z) => z.value === zone);
  if (listed) return listed.label;
  const city = zone.split("/").at(-1)!.replace(/_/g, " ");
  try {
    // Any recent day: "Eastern Time" was worded differently for some cities long ago.
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" })
      .formatToParts(new Date(Date.UTC(2026, 0, 1)))
      .find((p) => p.type === "timeZoneName")?.value;
    return name && !name.includes(city) ? `${city} (${name})` : city;
  } catch {
    return city;
  }
}
