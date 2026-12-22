/**
 * The "Safety net outside the app" registry (client/src/data/external-watchdogs-data:
 * EXTERNAL_WATCHDOGS), served to the browser as data — /external-watchdogs.json —
 * instead of being bundled into the founder console's JS (founder-bundle diet
 * Slice 2 option B, founder ruling #1043 7889212889). The data module stays the
 * ONE source of truth; only the browser reads the copy, and a unit pin proves
 * the copy is the module's data verbatim (tests/unit/staticDataServedAsData.test.ts).
 *
 * Regenerate the copy after editing the module:
 *   npx tsx -e 'import {EXTERNAL_WATCHDOGS} from "./client/src/data/external-watchdogs-data"; import fs from "node:fs"; fs.writeFileSync("client/public/external-watchdogs.json", JSON.stringify(EXTERNAL_WATCHDOGS, null, 2)+"\n")'
 *
 * Shell-first like every static-data consumer: while the registry is in flight
 * the section renders its header plus a visible loading state; a failed or
 * wrong-shape load surfaces a visible error, never a silently empty list. An
 * empty list is a wrong shape: the panel's subject is "what is watching while I
 * sleep", and a panel that shows nothing would read as "nothing to arm".
 */
import type { ExternalWatchdogInfo } from "@/data/external-watchdogs-data";
import { EXTERNAL_WATCHDOGS_URL, useStaticData, type StaticDataState } from "./static-data";

const isStringList = (value: unknown, minLength: number): value is string[] =>
  Array.isArray(value) &&
  value.length >= minLength &&
  value.every((s) => typeof s === "string" && s.length > 0);

/** Runtime shape check — a 200 that is not the registry must fail loudly. */
export function isExternalWatchdogs(value: unknown): value is ExternalWatchdogInfo[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const keys = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
    const w = entry as Record<string, unknown>;
    for (const field of ["key", "title", "what", "stateLine"] as const) {
      if (typeof w[field] !== "string" || (w[field] as string).length === 0) return false;
    }
    // Every entry names at least one secret to set and one step to take: the
    // panel renders "Secret(s) to set" and a numbered list from these.
    if (!isStringList(w.secrets, 1) || !isStringList(w.how, 1)) return false;
    // The key is the React key and the testid suffix; a repeat would collapse
    // two rows into one open/closed state.
    if (keys.has(w.key as string)) return false;
    keys.add(w.key as string);
  }
  return true;
}

export function useExternalWatchdogs(): StaticDataState<ExternalWatchdogInfo[]> {
  const { data, error } = useStaticData<unknown>(EXTERNAL_WATCHDOGS_URL);
  if (error) return { data: null, error: true };
  if (data === null) return { data: null, error: false };
  if (!isExternalWatchdogs(data)) return { data: null, error: true };
  return { data, error: false };
}
