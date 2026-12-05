/**
 * Today may not invent work.
 *
 * Found on staging 2026-12-04: a brand-new residential-wholesaler org with
 * zero leads and zero deals was greeted with "2 decisions need your attention
 * today". Both rows were fallback filler — a county land-value snapshot and
 * "review your pipeline for stuck deals" — pushed because the priority list
 * was SHORT, not because anything had happened.
 *
 * The property pinned here is "every row has a measured cause", not "those
 * two titles are gone": the behavioural half drives the one rule with empty
 * and non-empty inputs, and the adoption half proves both production
 * endpoints consume that rule and build no priority rows of their own.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildPaxPriorities } from "../../server/services/today/paxPriorities";
import { stripComments } from "../helpers/stripComments";

const QUIET = { unscoredCount: 0, staleCount: 0, lastCampaignDaysAgo: 0, runsLandMail: true };

describe("buildPaxPriorities never pads", () => {
  it("returns nothing for an org with nothing to act on", () => {
    expect(buildPaxPriorities(QUIET)).toEqual([]);
  });

  it("returns nothing for a quiet note book, however old its last campaign", () => {
    expect(buildPaxPriorities({ ...QUIET, lastCampaignDaysAgo: 999, runsLandMail: false })).toEqual([]);
  });

  it("an org that has never mailed is not told it has gone a long time without mailing", () => {
    // null = no campaign ever (or the read failed). The old sentinel was 999,
    // which rendered "you haven't mailed in 90+ days" on day one.
    expect(buildPaxPriorities({ ...QUIET, lastCampaignDaysAgo: null })).toEqual([]);
    const withLeads = buildPaxPriorities({ ...QUIET, unscoredCount: 2, lastCampaignDaysAgo: null });
    expect(withLeads.map((p) => p.id)).toEqual(["score-leads"]);
  });

  it("returns exactly one row when exactly one count is non-zero", () => {
    expect(buildPaxPriorities({ ...QUIET, unscoredCount: 4 }).map((p) => p.id)).toEqual(["score-leads"]);
    expect(buildPaxPriorities({ ...QUIET, staleCount: 2 }).map((p) => p.id)).toEqual(["follow-up"]);
    expect(buildPaxPriorities({ ...QUIET, lastCampaignDaysAgo: 50 }).map((p) => p.id)).toEqual(["send-campaign"]);
  });

  it("the row count always equals the number of true causes", () => {
    for (const unscoredCount of [0, 3]) {
      for (const staleCount of [0, 12]) {
        for (const lastCampaignDaysAgo of [null, 0, 45, 46, 999]) {
          for (const runsLandMail of [true, false]) {
            const causes =
              (unscoredCount > 0 ? 1 : 0) +
              (staleCount > 0 ? 1 : 0) +
              (runsLandMail && lastCampaignDaysAgo !== null && lastCampaignDaysAgo > 45 ? 1 : 0);
            const rows = buildPaxPriorities({ unscoredCount, staleCount, lastCampaignDaysAgo, runsLandMail });
            expect(rows).toHaveLength(causes);
          }
        }
      }
    }
  });

  it("states the counts it was given", () => {
    const [row] = buildPaxPriorities({ ...QUIET, unscoredCount: 7 });
    expect(row.title).toBe("Score 7 unscored leads");
    expect(row.count).toBe(7);
  });
});

describe("both endpoints consume the one rule", () => {
  it("neither caller turns a missing campaign date into a large number of days", () => {
    for (const file of ["server/routes-today.ts", "server/routes-dashboard.ts"]) {
      const code = stripComments(readFileSync(resolve(__dirname, "../..", file), "utf8"));
      const decl = code.match(/const lastCampaignDaysAgo\s*=[^;]*;/);
      expect(decl, `${file}: lastCampaignDaysAgo declaration`).not.toBeNull();
      expect(decl![0]).toMatch(/:\s*null\s*;/);
    }
  });

  // The two production surfaces that serve Pax priorities. A third must be
  // added here; the vacuity check below fails if either stops matching.
  const CALLERS = ["server/routes-today.ts", "server/routes-dashboard.ts"];

  for (const file of CALLERS) {
    it(`${file} calls buildPaxPriorities and builds no priority rows itself`, () => {
      const code = stripComments(readFileSync(resolve(__dirname, "../..", file), "utf8"));
      expect(code).toContain("buildPaxPriorities(");
      // No hand-built rows and no length-conditioned padding, in any spelling.
      expect(code).not.toMatch(/\bpriorities\s*\.\s*(push|unshift|splice)\s*\(/);
      expect(code).not.toMatch(/\bpriorities\s*\.\s*length\s*(<|<=|===?|!==?)\s*\d/);
      expect(code).not.toMatch(/!\s*priorities\s*\.\s*length/);
    });
  }
});
