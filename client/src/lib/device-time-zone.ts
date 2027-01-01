import { namedTimeZone } from "@shared/dates/timeZones";

/** The time zone this device is set to, or null when the browser gives none by name. */
export function deviceTimeZone(): string | null {
  try {
    return namedTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return null;
  }
}
