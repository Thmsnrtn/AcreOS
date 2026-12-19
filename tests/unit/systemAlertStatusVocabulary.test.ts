/**
 * Every status written to or compared against system_alerts is in the
 * vocabulary (shared/alerts/systemAlertStatus.ts).
 *
 * The column is free text. The autonomous health monitor wrote "open", a
 * value outside `new, acknowledged, resolved, dismissed`, so:
 *  - alertAcknowledge (moves only "new") could never acknowledge its alerts;
 *  - autopilot root-cause (reads "new") never saw them;
 *  - the founder's critical-alert count compared against "open", so it
 *    counted ONLY the monitor's alerts and missed every other critical alert.
 *
 * POPULATION: every .ts file under server/ and shared/, comment-stripped.
 * Three shapes are read:
 *  (A) comparisons  `systemAlerts.status, <literal>` (eq / ne / …);
 *  (B) writes       the object passed to `.values(` / `.set(` after
 *                   `.insert(systemAlerts)` / `.update(systemAlerts)`;
 *  (C) raw SQL      `status = '<x>'` / `status IN ('<x>', …)` inside a
 *                   template that names system_alerts.
 * A write span the walker cannot close is COUNTED and must be zero, never
 * skipped. Floors on each shape catch a parser that silently stops matching.
 */
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../helpers/stripComments";
import {
  SYSTEM_ALERT_STATUSES,
  UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ,
  LEGACY_UNRESOLVED_SYSTEM_ALERT_STATUSES,
} from "../../shared/alerts/systemAlertStatus";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
// This gate walks server/ and shared/; under the coverage run that does not fit
// the suite's 30s default, and a killed gate reports nothing about what it guards.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "node_modules" || name.startsWith(".")) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Index just past the group opened at `open` (a "(" or "{"), skipping strings; -1 if it never closes. */
function closeGroup(src: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      for (i++; i < src.length && src[i] !== q; i++) {
        if (src[i] === "\\") i++;
        else if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
          const end = closeGroup(src, i + 1);
          if (end < 0) return -1;
          i = end - 1;
        }
      }
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === ")" || c === "}" || c === "]") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

interface Found { file: string; value: string; shape: "A" | "B" | "C" | "D" }

const FILES = [...walk("server"), ...walk("shared")];
const compared: Found[] = [];
const written: Found[] = [];
const rawSql: Found[] = [];
let writeSpans = 0;
let unclosedWriteSpans: string[] = [];
/**
 * A write whose status is computed, not spelled, cannot be checked against the
 * vocabulary by reading it. Each one is listed here so a new one fails until a
 * reviewer has seen it. (Until 2026-12-19 this was a bare counter that nothing
 * asserted, and its pattern let the space after `status:` satisfy "not a
 * quote", so every literal write was counted as non-literal too: 25 of 25.)
 */
const nonLiteralWrites: string[] = [];
/**
 * An `.insert(systemAlerts)` / `.update(systemAlerts)` whose `.values(` /
 * `.set(` was not found within WRITE_SPAN_REACH characters. The scan skips it,
 * so it is recorded rather than dropped: a skipped write is an unread write.
 */
const unreachedWrites: string[] = [];
const WRITE_SPAN_REACH = 400;
/** Every read of a SET of statuses: `inArray`/`notInArray` on the column, or an IN list in SQL. */
const setReads: { file: string; arg: string }[] = [];
let unclosedSetReads: string[] = [];

for (const file of FILES) {
  const src = stripComments(readFileSync(file, "utf8"));
  for (const m of src.matchAll(/systemAlerts\.status\s*,\s*(['"`])([^'"`]*)\1/g)) {
    compared.push({ file, value: m[2], shape: "A" });
  }
  for (const m of src.matchAll(/\.(insert|update)\(\s*systemAlerts\s*\)/g)) {
    const verb = m[1] === "insert" ? ".values(" : ".set(";
    const at = src.indexOf(verb, m.index!);
    // The write call must follow its table within the same chain.
    if (at < 0 || at - m.index! > WRITE_SPAN_REACH) { unreachedWrites.push(`${file}@${m.index}`); continue; }
    writeSpans++;
    const open = at + verb.length - 1;
    const end = closeGroup(src, open);
    if (end < 0) { unclosedWriteSpans.push(`${file}@${m.index}`); continue; }
    const span = src.slice(open, end);
    for (const s of span.matchAll(/\bstatus\s*:\s*(['"`])([^'"`]*)\1/g)) written.push({ file, value: s[2], shape: "B" });
    for (const q of span.matchAll(/\bstatus\s*:\s*(?![\s'"`])([^,}\n]*)/g)) nonLiteralWrites.push(`${file}: ${q[1].trim()}`);
  }
  for (const m of src.matchAll(/\b(?:not)?inArray\(\s*systemAlerts\.status\s*,/gi)) {
    const open = src.indexOf("(", m.index!);
    const end = closeGroup(src, open);
    if (end < 0) { unclosedSetReads.push(`${file}@${m.index}`); continue; }
    const arg = src.slice(m.index! + m[0].length, end - 1).trim();
    setReads.push({ file, arg });
  }
  // Shape D: the column interpolated into a drizzle sql template. The template
  // never spells "system_alerts", so shape C cannot see it.
  for (const t of src.matchAll(/\$\{\s*systemAlerts\.status\s*\}\s*((?:=|<>|!=)\s*'([a-z_]+)'|(?:NOT\s+)?IN\s*\(([^)]*)\))/gi)) {
    if (t[2]) rawSql.push({ file, value: t[2], shape: "D" });
    else {
      setReads.push({ file, arg: `SQL IN (${t[3]})` });
      for (const v of t[3].matchAll(/'([a-z_]+)'/g)) rawSql.push({ file, value: v[1], shape: "D" });
    }
  }
  if (/system_alerts/.test(src)) {
    for (const t of src.matchAll(/`[^`]*system_alerts[^`]*`/g)) {
      // Unqualified `status`, or `system_alerts.status`. A column qualified by
      // another alias (`d.status` on a joined decisions table) is not this one.
      for (const s of t[0].matchAll(/(?:(?<![\w.])|system_alerts\.)status\s*(?:=|<>|!=)\s*'([a-z_]+)'/gi)) rawSql.push({ file, value: s[1], shape: "C" });
      for (const s of t[0].matchAll(/(?:(?<![\w.])|system_alerts\.)status\s+(?:NOT\s+)?IN\s*\(([^)]*)\)/gi)) {
        setReads.push({ file, arg: `SQL IN (${s[1]})` });
        for (const v of s[1].matchAll(/'([a-z_]+)'/g)) rawSql.push({ file, value: v[1], shape: "C" });
      }
    }
  }
}

const vocab = new Set<string>(SYSTEM_ALERT_STATUSES);
const outside = (xs: Found[]) => xs.filter((x) => !vocab.has(x.value)).map((x) => `${x.shape} ${x.file}: "${x.value}"`);

describe("system_alerts.status vocabulary", () => {
  it("reads the population it claims (vacuity floors)", () => {
    expect(FILES.length).toBeGreaterThan(1000);
    expect(compared.length).toBeGreaterThanOrEqual(20);
    expect(writeSpans).toBeGreaterThanOrEqual(15);
    expect(written.length).toBeGreaterThanOrEqual(10);
    expect(unclosedWriteSpans).toEqual([]);
    expect(unreachedWrites).toEqual([]);
    expect(setReads.length).toBeGreaterThanOrEqual(4);
    expect(unclosedSetReads).toEqual([]);
  });

  it("every compared status literal is in the vocabulary", () => {
    expect(outside(compared)).toEqual([]);
  });

  it("every written status literal is in the vocabulary", () => {
    expect(outside(written)).toEqual([]);
  });

  it("no write computes its status (a computed status cannot be checked by reading it)", () => {
    expect(nonLiteralWrites).toEqual([]);
  });

  it("every raw-SQL status literal against system_alerts is in the vocabulary", () => {
    expect(outside(rawSql)).toEqual([]);
  });

  it("a legacy status is readable but never a member of the writable vocabulary", () => {
    for (const legacy of LEGACY_UNRESOLVED_SYSTEM_ALERT_STATUSES) {
      expect(vocab.has(legacy)).toBe(false);
      expect(UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ).toContain(legacy);
    }
    expect(UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ).toEqual(expect.arrayContaining(["new", "acknowledged"]));
    expect(UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ).not.toContain("resolved");
    expect(UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ).not.toContain("dismissed");
  });

  it("every read of a SET of statuses goes through the shared set, never a restated list", () => {
    // A reader that spells its own list silently disagrees with the vocabulary
    // the day it changes: unitEconomics listed ["new","acknowledged"] and
    // missed legacy "open"; the sentinel_devops resolver listed ('new','open')
    // and missed "acknowledged".
    const restated = setReads
      .filter((r) => r.arg !== "[...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]")
      .map((r) => `${r.file}: ${r.arg}`);
    expect(restated).toEqual([]);
    // The readers this slice fixed stay in the population, counted per SITE
    // (measured 2026-12-19), so a parser that stops matching one of
    // unitEconomics' two dedupes cannot hide behind the other.
    const SET_READ_SITES: Record<string, number> = {
      "server/jobs/autonomousHealthMonitor.ts": 1,
      "server/routes-founder-intelligence.ts": 1,
      "server/services/unitEconomics.ts": 2,
      "server/services/agentDataResolvers.ts": 1,
    };
    for (const [file, sites] of Object.entries(SET_READ_SITES)) {
      expect(setReads.filter((r) => r.file === file).length, file).toBeGreaterThanOrEqual(sites);
    }
  });
});
