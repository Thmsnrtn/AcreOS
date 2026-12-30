/**
 * Founder ruling 2026-12-17C G2-3 (FI-5's ToS half, and FI-8's tenant and
 * applicant categories). DRAFT paper; publication is Tom's launch call.
 *
 *   - ToS §2's role list says RangeMeridian is not a consumer reporting agency.
 *   - ToS §8's FCRA bullet no longer bans every FCRA-regulated use "without
 *     RangeMeridian's prior written consent" (a consent RangeMeridian has no process to
 *     give, which made the Service's own screening flow a breach of its own
 *     Terms). The records-only attested screening flow is the permitted path;
 *     the ban targets pulling consumer reports, and FCRA decisions, outside it.
 *   - DPA §2.4 names tenants and rental applicants as data subjects.
 *
 * Both copies of the Terms are read: the served HTML and docs/legal. The
 * paper's factual claims are pinned to the code they describe: the screening
 * routes really are gated on a permissible-purpose attestation, and nothing
 * in server/ integrates a consumer reporting agency.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The CRA check walks server/: a repo-wide sweep.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const MD = "docs/legal/terms-of-service.md";
const HTML = "client/src/legal/terms-of-service.html";
const DPA = "docs/legal/data-processing-agreement.md";

const read = (p: string) => fs.readFileSync(p, "utf8");
/** Plain text: tags dropped, entities for quotes/dash/section/ampersand decoded, whitespace collapsed. */
const plain = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;|&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"')
    .replace(/&#8217;|&rsquo;|&#39;/g, "'")
    .replace(/&mdash;|&#8212;/g, "—")
    .replace(/&sect;/g, "§")
    // &amp; last, so an escaped entity ("&amp;sect;") is not decoded twice.
    .replace(/&amp;/g, "&")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** One numbered section of the Terms, as plain text, from either copy. */
function section(src: string, n: string): string {
  const text = plain(src);
  const start = text.search(new RegExp(`(^|\\s)${n}\\. [A-Z]`));
  expect(start, `section ${n} found`).toBeGreaterThan(-1);
  const next = Number(n) + 1;
  const rest = text.slice(start + 3);
  const end = rest.search(new RegExp(`(^|\\s)${next}\\. [A-Z]`));
  return end === -1 ? text.slice(start) : text.slice(start, start + 3 + end);
}

const COPIES = [MD, HTML] as const;

describe("ToS §2 — RangeMeridian is not a consumer reporting agency", () => {
  it.each(COPIES)("%s: the role list names it", (p) => {
    const s2 = section(read(p), "2");
    expect(s2).toMatch(/AcreOS is not a [^.]*consumer reporting agency[^.]*\./);
  });
});

describe("ToS §8 — the attested screening flow is the permitted path", () => {
  it.each(COPIES)("%s: the consent-only ban is gone", (p) => {
    const s8 = section(read(p), "8");
    expect(s8).not.toMatch(/prior written consent/i);
    expect(s8).not.toMatch(/appropriate FCRA certifications/i);
  });

  it.each(COPIES)("%s: the ban targets pulling reports and FCRA decisions OUTSIDE the flow, and names the flow", (p) => {
    const s8 = section(read(p), "8");
    expect(s8).toMatch(/consumer report/i);
    expect(s8).toMatch(/outside the Service's attested screening flow/);
    expect(s8).toMatch(/permissible purpose/);
    expect(s8).toMatch(/does not (obtain|pull)[^.]*consumer reports/);
    expect(s8).toMatch(/adverse-action/);
    // Pax output is never a consumer report.
    expect(s8).toMatch(/Pax[^.]*(as|into) a consumer report/);
  });

  it("the two copies say the same §8 FCRA terms", () => {
    // Bullet by bullet, from each copy's own list syntax: a markdown "- " line
    // and an HTML <li>. Each item is compared whole, so a word changed in one
    // copy only, or an item present in one copy only, fails.
    const md = read(MD)
      .split("\n")
      .filter((l) => /^- /.test(l) && /consumer report/.test(l))
      .map((l) => plain(l.slice(2)));
    const html = [...read(HTML).matchAll(/<li>([\s\S]*?)<\/li>/g)]
      .map((m) => plain(m[1]))
      .filter((x) => /consumer report/.test(x));
    expect(md.length).toBeGreaterThanOrEqual(2);
    expect(html).toEqual(md);
  });
});

describe("DPA §2.4 — tenants and applicants are data subjects", () => {
  it("names them", () => {
    const dpa = read(DPA);
    const block = dpa.slice(dpa.indexOf("**2.4 Categories of Data Subjects:**"), dpa.indexOf("## Article 3"));
    expect(block.length).toBeGreaterThan(40);
    expect(block).toMatch(/^- The Controller's tenants\b.*$/m);
    expect(block).toMatch(/^- The Controller's rental applicants\b.*$/m);
    // the existing categories stay
    expect(block).toMatch(/leads \(property owners and sellers\)/);
    expect(block).toMatch(/borrowers/);
  });
});

describe("the paper's facts are the code's facts", () => {
  it("screening writes are gated on a permissible-purpose attestation (the 'attested' flow is real)", () => {
    const src = stripComments(read("server/routes-rentals.ts"));
    // Each tenant write that can record screening facts is its own handler:
    // read each one's body, from its registration to the next, so removing
    // the gate from either one fails here even though others remain.
    const handler = (reg: string) => {
      const start = src.indexOf(reg);
      expect(start, `${reg} is registered`).toBeGreaterThan(-1);
      const next = src.slice(start + reg.length).search(/\bapp\.(get|post|patch|put|delete)\(/);
      return next < 0 ? src.slice(start) : src.slice(start, start + reg.length + next);
    };
    for (const reg of ['app.post("/api/tenants",', 'app.patch("/api/tenants/:id",']) {
      expect(handler(reg), `${reg} is gated on a permissible-purpose attestation`).toMatch(/\bassertScreeningPermitted\(/);
    }
    expect(stripComments(read("server/services/fcraAttestation.ts"))).toMatch(/export (async )?function assertScreeningPermitted/);
  });

  it("nothing in server/ integrates a consumer reporting agency (the 'records-only' flow is real)", () => {
    const CRA = /\b(transunion|experian|equifax|smartmove|rentprep|checkr|mysmartmove|rentspree)\b/i;
    const hits: string[] = [];
    let files = 0;
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|mjs|js)$/.test(e.name) && !/\.test\./.test(e.name)) {
          files++;
          if (CRA.test(read(p))) hits.push(p);
        }
      }
    };
    walk("server");
    expect(files, "population floor: server/ was read").toBeGreaterThan(500);
    expect(hits).toEqual([]);
  });
});
