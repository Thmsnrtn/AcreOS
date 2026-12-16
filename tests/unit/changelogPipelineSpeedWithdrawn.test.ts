/**
 * Bar (g) batch E — the customer changelog may not claim a virtualized deals
 * board or a measured pipeline load time that nothing backs.
 *
 * An earlier entry said large pipelines (a thousand or more deals) load in
 * under a second on first paint thanks to virtualized columns. The deals board
 * (client/src/pages/deals.tsx) does not window its columns — VirtualTable has
 * no consumer there — and no load time was ever measured. The entry is now a
 * withdrawal notice.
 *
 * Coupled to the code, not to the wording: over EVERY changelog entry, in the
 * module and in the served JSON (the two populations the app reads), any
 * virtualization claim must be backed by a windowing primitive actually
 * imported by the deals board, and any sub-second load-time claim is refused
 * outright (nothing in the repo measures one). Withdrawal and correction notes
 * — parentheticals that begin "(Withdrawn" or "(Correction" — are the record
 * of what was removed and are excluded from the claim text, never the entry.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { CUSTOMER_CHANGELOG } from "../../client/src/data/customer-changelog";

const ROOT = path.resolve(__dirname, "../..");

type Entry = { title: string; body: string };
type Release = { changes: Entry[] };

const served: Release[] = JSON.parse(readFileSync(path.join(ROOT, "client/public/customer-changelog.json"), "utf8"));

const POPULATIONS: Record<string, Entry[]> = {
  module: (CUSTOMER_CHANGELOG as unknown as Release[]).flatMap((r) => r.changes),
  served: served.flatMap((r) => r.changes),
};

/** Remove "(Withdrawn …)" / "(Correction …)" notes, balanced on parentheses. */
function claimText(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "(" && /^\((Withdrawn|Correction)\b/.test(s.slice(i))) {
      let depth = 0;
      let j = i;
      for (; j < s.length; j++) {
        if (s[j] === "(") depth++;
        else if (s[j] === ")" && --depth === 0) break;
      }
      i = j + 1;
      continue;
    }
    out += s[i++];
  }
  return out;
}

const dealsBoard = stripComments(readFileSync(path.join(ROOT, "client/src/pages/deals.tsx"), "utf8"));
const WINDOWING_IMPORT = /from\s+["'](react-window|react-virtualized|@tanstack\/react-virtual|@\/components\/VirtualTable)["']/;

const VIRTUALIZATION_CLAIM = /virtuali[sz]ed|windowed (columns|rows|list)/i;
const SPEED_CLAIM = /(under|less than|below) (a|one|1) second|sub-second|\b\d+\s?ms\b/i;
const PIPELINE_SUBJECT = /pipeline|deals? board|kanban|\bdeals\b/i;

describe("changelog makes no unbacked pipeline speed or virtualization claim", () => {
  for (const [name, entries] of Object.entries(POPULATIONS)) {
    describe(name, () => {
      it("reads the population (vacuity)", () => {
        expect(entries.length).toBeGreaterThanOrEqual(20);
        expect(entries.filter((e) => PIPELINE_SUBJECT.test(`${e.title} ${e.body}`)).length).toBeGreaterThanOrEqual(1);
      });

      it("records the withdrawal of the pipeline-rendering claim", () => {
        const hit = entries.filter((e) => /^\(Withdrawn 2026-12-16: this entry originally said large pipelines/.test(e.body));
        expect(hit.length).toBe(1);
        expect(hit[0].title).toMatch(/claim withdrawn/i);
      });

      it("no pipeline entry claims a sub-second load time", () => {
        const bad = entries
          .filter((e) => PIPELINE_SUBJECT.test(`${e.title} ${claimText(e.body)}`))
          .filter((e) => SPEED_CLAIM.test(`${e.title} ${claimText(e.body)}`))
          .map((e) => e.title);
        expect(bad).toEqual([]);
      });

      it("a virtualization claim is backed by a windowing import on the deals board", () => {
        const claims = entries.filter((e) => VIRTUALIZATION_CLAIM.test(`${e.title} ${claimText(e.body)}`)).map((e) => e.title);
        if (!WINDOWING_IMPORT.test(dealsBoard)) expect(claims).toEqual([]);
      });
    });
  }

  it("claimText keeps the claim and drops only the note", () => {
    expect(claimText("Loads fast. (Withdrawn 2026-12-16: it (really) said x.) Tail")).toBe("Loads fast.  Tail");
    expect(claimText("Plain body")).toBe("Plain body");
  });
});
