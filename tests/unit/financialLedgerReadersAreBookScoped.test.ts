/**
 * Q8 Money Ledger S1 — every financial_ledger reader is book-scoped.
 *
 * Migration 0316 gives financial_ledger a `book` discriminator ('platform' |
 * 'customer_record', design q8-money-ledger-dedup-design-2026-11.md §2.4).
 * The DB CHECKs already make customer rows structurally invisible to bucket
 * and platform-category filters (customer rows carry bucket = NULL and a
 * disjoint category set). This ratchet pins the second, explicit layer the
 * design requires: every platform read carries an explicit book predicate,
 * so the scoping is visible in code and a future reader cannot silently
 * start summing across both books.
 *
 * WHAT THIS PINS
 * --------------
 * 1. POPULATION, DERIVED NOT TRUSTED. The set of production files under
 *    server/ that reference the `financialLedger` Drizzle table is derived by
 *    sweeping the tree and must EQUAL the enumerated set below. A new reader
 *    in a new file goes red until it is enumerated here and book-scoped.
 *    Per-file vacuity: every enumerated file must actually contain a
 *    `financialLedger` reference (a ratchet that matches nothing must fail).
 * 2. PER-QUERY PREDICATE. For each enumerated file, the number of
 *    `financialLedger.book` references must be >= the number of
 *    `.from(financialLedger)` read queries — removing any one query's
 *    predicate goes red. Raw-SQL reads are pinned separately (point 4).
 * 3. WRITERS. No production file may write a row with
 *    book = 'customer_record' (that writer is S2's postCustomerRecord), and
 *    the platform posting functions in server/services/financial-ledger.ts
 *    set book: "platform" explicitly (>= 3 sites: postRevenue, postOpexSpent,
 *    postRefund). The remaining writers (creditPool, the founder
 *    recovery-transfer route, the Atlas bucket-transfer action, the house
 *    mail lane) rely on the DB default 'platform', which the realdb suite
 *    financialLedgerAppendOnly.realdb.test.ts proves.
 * 4. RAW SQL. The only production files whose source contains a raw
 *    `FROM financial_ledger` read are enumerated: creditPool.ts (gate-mode
 *    usage SELECT inside its INSERT…SELECT — carries `book = 'platform'`)
 *    and solene/verifyQueue.ts (diagnostic check strings keyed by the
 *    globally-unique external_event_id — the debit-ledger check carries
 *    `book = 'platform'`; the dunning check is a deliberate whole-table
 *    ABSENCE check — "confirm no rows were written for this action" — and
 *    stays unpredicated by design, named here so the exception is a
 *    decision, not an oversight).
 * 5. THE CARVE-OUT. server/services/orgDeletion.ts contains exactly the one
 *    lawful ledger mutation — the org-detach UPDATE the append-only trigger
 *    honours — and no DELETE FROM financial_ledger anywhere in production.
 * 6. THE MIGRATION PAIR. migrations/0316_financial_ledger_book_hardening.sql
 *    and its scripts/migrate.mjs mirror both carry the book CHECKs and the
 *    append-only trigger (the journal-sync lint pins the number pairing;
 *    this pins the content).
 */

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

function serverFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts") && !/\.test\.|\.spec\./.test(e.name)) out.push(p);
    }
  };
  walk(path.join(ROOT, "server"));
  return out;
}

const stripped = new Map<string, string>();
function srcOf(rel: string): string {
  if (!stripped.has(rel)) {
    stripped.set(rel, stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8")));
  }
  return stripped.get(rel)!;
}

const count = (haystack: string, re: RegExp): number => (haystack.match(re) ?? []).length;

/**
 * Every production file that references the financialLedger table, with the
 * role it plays. Derived-set equality is asserted below: this list is the
 * S0 Item 4 population (audit-q8-money-ledger-s0, SIGNED as amended) carried
 * onto the current tree.
 */
const LEDGER_FILES: Record<string, string> = {
  "server/services/financial-ledger.ts": "the posting service: postRevenue / postOpexSpent / postRefund + getBucketBalance / getContributionMargin",
  "server/services/creditPool.ts": "credit-pool writer (Drizzle inserts + gate-mode raw-SQL INSERT…SELECT) and pool-usage reader",
  "server/services/financial-ledger-invariant.ts": "startup invariant probe + book/bucket separation assertion",
  "server/routes-finance-ledger.ts": "founder ledger reads (bucket balances, revenue/opex series, per-org rollups, feature/provider costs) + recovery-transfer writer",
  "server/routes-founder-bridge.ts": "founder bridge ledger reads",
  "server/routes-founder-inspector-finance.ts": "org finance inspector ledger reads + single-row cost-event read",
  "server/routes-founder-pulse.ts": "founder pulse revenue read",
  "server/routes-outreach-mail.ts": "mail spend history read",
  "server/jobs/morningBrief.ts": "morning brief bucket rollups + per-org revenue/opex reads",
  "server/jobs/founderChatBackgroundTaskRunner.ts": "background founder-chat provider spend read (aliased drizzle imports)",
  "server/services/founder-chat/tools/inquiry.ts": "Atlas inquiry reads (bucket rollups, series, per-org, provider summary)",
  "server/services/founder-chat/tools/synthesis.ts": "Atlas synthesis reads (revenue/opex totals, provider spend, forecast runout)",
  "server/services/founder-chat/tools/action.ts": "Atlas bucket-transfer writer + counter-entry read-back",
  "server/services/finance/runwayModel.ts": "runway model bucket balance + opex window reads",
  "server/services/finance/platformCosts.ts": "the platform's own costs over a window (runway model, running-costs warning)",
  "server/services/finance/scaleUpTriggers.ts": "scale-up trigger revenue read",
  "server/services/unitEconomics.ts": "per-org variable-cost reads",
  "server/services/reconciliation.ts": "Stripe-vs-ledger revenue reconciliation read (dynamic import)",
  "server/services/reserveFloorChecker.ts": "reserve floor bucket + revenue reads",
  "server/services/outreachStopLoss.ts": "outreach mail/data spend read",
  "server/services/audit/detectors/taxReserveDetector.ts": "tax reserve detector revenue read",
  "server/services/mail/mailLane.ts": "house mail lane writer + org-scoped read-back",
  "server/services/campaignMailProgress.ts": "what already came back of a campaign mailing's charge, by its own refund keys",
  "server/services/mail/mailRefundState.ts": "what came back of a mailing's credits, by its own refund keys",
};

/** Raw-SQL `FROM financial_ledger` readers (no Drizzle table reference). */
const RAW_SQL_READERS: Record<string, string> = {
  "server/services/creditPool.ts": "gate-mode INSERT…SELECT usage subquery — carries book = 'platform'",
  "server/services/solene/verifyQueue.ts": "Solene diagnostic check strings: debit-ledger check carries book = 'platform'; dunning absence check is deliberately whole-table",
  "server/services/mail/suppressedRefundRepay.ts": "DEFECT-0277 one-shot refund repayment: candidate search (refunded sum, house debit, already-refunded probe) + read-back — every read carries book = 'platform'",
};

/**
 * The population is files that reference the `financialLedger` Drizzle TABLE,
 * an identifier. A quoted string that merely names it is not a reference:
 * the job-output register (server/jobs/jobOutputReaders.ts) names the output
 * "financialLedger.amountCents" as data and reads nothing, and the bare
 * substring scan pulled it into the population (2026-12-18). Single- and
 * double-quoted literals are blanked one line at a time, so a stray quote can
 * never swallow more than its own line; template literals are left intact
 * because `${financialLedger.x}` inside one IS a reference.
 */
function withoutQuotedStrings(source: string): string {
  return source.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
}

describe("financialLedger readers are book-scoped (Q8 S1)", () => {
  it("the enumerated population equals the derived population", () => {
    const derived = serverFiles()
      .filter((abs) => /\bfinancialLedger\b/.test(withoutQuotedStrings(stripComments(fs.readFileSync(abs, "utf8")))))
      .map((abs) => path.relative(ROOT, abs))
      .sort();
    expect(derived).toEqual(Object.keys(LEDGER_FILES).sort());
  });

  it("every enumerated file exists and really references financialLedger (vacuity guard)", () => {
    for (const rel of Object.keys(LEDGER_FILES)) {
      expect(fs.existsSync(path.join(ROOT, rel)), rel).toBe(true);
      expect(/\bfinancialLedger\b/.test(srcOf(rel)), rel).toBe(true);
    }
    // The schema declaration carries the book column with the platform default.
    const schema = fs.readFileSync(path.join(ROOT, "shared/schema/finance.ts"), "utf8");
    expect(schema).toContain('book: text("book").notNull().default("platform")');
    expect(schema).toContain('bucket: text("bucket"),');
  });

  it("every read query carries a book predicate (per-file: book refs >= read queries)", () => {
    for (const rel of Object.keys(LEDGER_FILES)) {
      const src = srcOf(rel);
      const reads = count(src, /\.from\(\s*financialLedger\s*\)/g);
      const bookRefs = count(src, /financialLedger\.book\b/g);
      expect(
        bookRefs,
        `${rel}: ${reads} read queries but only ${bookRefs} financialLedger.book references — a read is missing its book predicate`,
      ).toBeGreaterThanOrEqual(reads);
    }
  });

  it("no production writer writes a customer_record row yet, and the posting service sets book explicitly", () => {
    for (const abs of serverFiles()) {
      const rel = path.relative(ROOT, abs);
      const src = srcOf(rel);
      expect(src, rel).not.toMatch(/book:\s*["']customer_record["']/);
    }
    const posting = srcOf("server/services/financial-ledger.ts");
    expect(count(posting, /book:\s*"platform"/g)).toBeGreaterThanOrEqual(3);
  });

  it("the raw-SQL reader population is exactly the enumerated set, with its predicates", () => {
    const derived = serverFiles()
      .filter((abs) => /FROM\s+financial_ledger\b/.test(stripComments(fs.readFileSync(abs, "utf8"))))
      .map((abs) => path.relative(ROOT, abs))
      .sort();
    expect(derived).toEqual(Object.keys(RAW_SQL_READERS).sort());
    expect(srcOf("server/services/creditPool.ts")).toContain("book = 'platform'");
    expect(srcOf("server/services/solene/verifyQueue.ts")).toContain("book = 'platform' AND external_event_id IN");
    // The refund repayment reads the ledger four times; each read names the
    // platform book (with or without its alias), so the counts must match.
    const repay = srcOf("server/services/mail/suppressedRefundRepay.ts");
    const repayReads = count(repay, /FROM\s+financial_ledger\b/g);
    expect(repayReads).toBeGreaterThanOrEqual(4);
    expect(count(repay, /\b(?:\w+\.)?book\s*=\s*'platform'/g)).toBe(repayReads);
  });

  it("orgDeletion holds the only lawful ledger mutation, and nothing deletes ledger rows in production", () => {
    const orgDeletion = srcOf("server/services/orgDeletion.ts");
    expect(orgDeletion).toContain("UPDATE financial_ledger SET organization_id = NULL");
    for (const abs of serverFiles()) {
      const rel = path.relative(ROOT, abs);
      const src = srcOf(rel);
      expect(src, rel).not.toMatch(/DELETE\s+FROM\s+["']?financial_ledger/i);
      expect(src, rel).not.toMatch(/\.delete\(\s*financialLedger\s*\)/);
      expect(src, rel).not.toMatch(/\.update\(\s*financialLedger\s*\)/);
    }
  });

  it("the 0316 migration and its migrate.mjs mirror both carry the CHECKs and the trigger", () => {
    const sqlFile = fs.readFileSync(
      path.join(ROOT, "migrations/0316_financial_ledger_book_hardening.sql"),
      "utf8",
    );
    const mirror = fs.readFileSync(path.join(ROOT, "scripts/migrate.mjs"), "utf8");
    for (const text of [sqlFile, mirror]) {
      expect(text).toContain("financial_ledger_book_chk");
      expect(text).toContain("financial_ledger_platform_bucket_chk");
      expect(text).toContain("financial_ledger_customer_bucket_null_chk");
      expect(text).toContain("financial_ledger_platform_category_chk");
      expect(text).toContain("financial_ledger_customer_category_chk");
      expect(text).toContain("financial_ledger_refuse_mutation");
      expect(text).toContain("financial_ledger_no_mutation_trg");
      expect(text).toContain("app.org_purge");
    }
    expect(mirror).toMatch(/\/\/\s*0316\s*—/);
  });
});
