/** A daily window in which a person does not want to be interrupted. Wraps midnight when it starts after it ends. */
export interface QuietHours {
  enabled?: boolean;
  startHour?: number;
  endHour?: number;
}

const hourOr = (h: number | undefined, fallback: number) => (typeof h === "number" && Number.isInteger(h) && h >= 0 && h <= 23 ? h : fallback);

/** The settings card opens on 7 PM to 8 AM; a window saved without hours means those. */
export function quietWindow(saved: QuietHours | null | undefined): { startHour: number; endHour: number } | null {
  if (saved?.enabled !== true) return null;
  return { startHour: hourOr(saved.startHour, 19), endHour: hourOr(saved.endHour, 8) };
}

/** The hour of the day, 0 to 23, in a time zone. An unknown zone reads as UTC. */
export function hourIn(timezone: string, now: Date): number {
  try {
    const h = parseInt(new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", hour12: false }).format(now), 10);
    // Some ICU versions print midnight as "24".
    return Number.isFinite(h) ? h % 24 : now.getUTCHours();
  } catch {
    return now.getUTCHours();
  }
}

export function isQuietAt({ startHour, endHour }: { startHour: number; endHour: number }, hour: number): boolean {
  if (startHour === endHour) return false;
  return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour;
}
