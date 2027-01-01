/**
 * `rental_leases.monthly_rent_cents` is the rent a lease STARTED at. Scheduled
 * increases live in `lease_rent_schedule`, so a place that reads the column to
 * say what the rent IS goes wrong the month an increase takes effect, and looks
 * right until then. On 2027-01-01 eight did: the renewal email to the tenant,
 * Pax, the Leases page, the property card, the Rent roll, the forecast and the
 * property analytics among them.
 *
 * So every read of the starting rent under server/, client/src/ and shared/ is
 * listed here by file, with how many and why it is right. A new one fails this
 * test: say the rent with `currentLeaseRents` or `leaseRentForMonths`
 * (server/services/rental/leaseRent.ts; `currentRentCents` on a screen), or list
 * it with the reason it means the starting rent.
 *
 * Read with the TypeScript parser, so a comment is never a read. What it cannot
 * see is a whole lease row handed on unread; the screen that shows the rent out
 * of one names the field, and that is a read.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, REPO_ROOT, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const NOT_A_LEASE = "the rent typed into a calculator, not a lease's";

const STARTING_RENT_READS: Record<string, { reads: number; why: string }> = {
  "server/services/rental/leaseRent.ts": { reads: 2, why: "the helper: every month's rent is worked out from the starting rent" },
  "server/services/rental/rentChargeGenerator.ts": { reads: 2, why: "billing works out each month from the starting rent and the steps" },
  "shared/rental/rentSchedule.ts": { reads: 1, why: "billing works out each month from the starting rent and the steps" },
  "shared/rental/perSqft.ts": { reads: 2, why: "applies the steps to it for the month asked about" },
  "server/routes-rentals.ts": { reads: 9, why: "writing a new lease, applying the steps at renewal, and the starting rent sent beside the rent now" },
  // 2027-01-01: 8 -> 6. The suggested late fee now takes the rent of the month that is late.
  "server/routes-rent-ledger.ts": { reads: 6, why: "percentage rent and $/sqft apply the steps to it; the rest pass on the rent the caller worked out for the late month" },
  "server/services/cashFlowForecaster.ts": { reads: 1, why: "handed to leaseRentForMonths, which adds the steps" },
  "server/services/leaseExpiryDetector.ts": { reads: 1, why: "handed to currentLeaseRents through resolveLeaseContext" },
  "server/services/rental/leaseSigningPacket.ts": { reads: 3, why: "the terms of the lease being signed, which starts at this rent" },
  "server/ai/buyHoldTools.ts": { reads: 1, why: "said as startingMonthlyRentCents beside the rent now" },
  "server/ai/commercialLeaseTools.ts": { reads: 3, why: "$/sqft applies the steps to it, and it is said as startingMonthlyRentCents" },
  "server/services/onboarding/sampleSeeder.ts": { reads: 2, why: "writes the sample leases" },
  "server/routes-rent-roll-import.ts": { reads: 1, why: "writes the imported lease" },
  "shared/schema/rental.ts": { reads: 1, why: "the column itself" },
  "shared/rental/lateFeeProposal.ts": { reads: 1, why: "the rent the suggested late fee is given; which rent is the caller's choice" },
  "client/src/components/rentals/commercial-panel.tsx": { reads: 2, why: "the rent steps card starts from the starting rent and adds each step" },
  "client/src/components/rentals/lease-row-actions.tsx": { reads: 1, why: "a lease just made by renewing, which has no steps yet" },
  "client/src/components/properties/property-list-parts.tsx": { reads: 1, why: "a prop; the Properties page passes the rent now" },
  "client/src/pages/properties.tsx": { reads: 1, why: "the same prop on its way to the card" },
  "client/src/pages/rent-roll.tsx": { reads: 1, why: "a prop of the payment form; the page passes the rent now" },
  "client/src/components/flip/FlipDecisionPanel.tsx": { reads: 1, why: NOT_A_LEASE },
  "client/src/pages/flip-analyzer.tsx": { reads: 1, why: NOT_A_LEASE },
  "server/routes-flip-analyzer.ts": { reads: 1, why: NOT_A_LEASE },
  "server/routes-flip-decision.ts": { reads: 2, why: NOT_A_LEASE },
  "server/services/economics/engines/rentalAcquisition.ts": { reads: 1, why: NOT_A_LEASE },
  "server/services/economics/engines/rentalReturns.ts": { reads: 1, why: NOT_A_LEASE },
  "server/services/flipUnderwriting.ts": { reads: 1, why: NOT_A_LEASE },
  "shared/calculators/rentalAcquisition.ts": { reads: 2, why: NOT_A_LEASE },
  "shared/economics/fields/rentalAcquisition.ts": { reads: 1, why: NOT_A_LEASE },
};

/** Where the rent now is stated, and what says it there. */
const STATES_THE_RENT_NOW: Record<string, "currentLeaseRents" | "leaseRentForMonths" | "currentRentCents"> = {
  "server/services/rentalEvents.ts": "currentLeaseRents",
  "server/ai/buyHoldTools.ts": "currentLeaseRents",
  "server/ai/commercialLeaseTools.ts": "currentLeaseRents",
  "server/routes-rentals.ts": "currentLeaseRents",
  "server/routes-rent-ledger.ts": "currentLeaseRents",
  "server/routes-investor-analytics.ts": "currentLeaseRents",
  "server/services/cashFlowForecaster.ts": "leaseRentForMonths",
  "client/src/pages/leases.tsx": "currentRentCents",
  "client/src/pages/properties.tsx": "currentRentCents",
  "client/src/pages/rent-roll.tsx": "currentRentCents",
};

const sources = () =>
  ["server", "client/src", "shared"].flatMap((root) => listServerSources(path.join(REPO_ROOT, root)));

const parse = (file: string, text: string) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

function each(node: ts.Node, see: (n: ts.Node) => void): void {
  see(node);
  ts.forEachChild(node, (child) => each(child, see));
}

/** Reads of the starting rent: `x.monthlyRentCents`, `x["…"]`, `{ … } = x`, a picked column, and raw SQL. */
function startingRentReads(file: string, text: string): number {
  if (!/monthlyRentCents|monthly_rent_cents/.test(text)) return 0;
  let n = 0;
  each(parse(file, text), (node) => {
    if (ts.isPropertyAccessExpression(node) && /^(monthlyRentCents|monthly_rent_cents)$/.test(node.name.text)) n += 1;
    else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && (node.propertyName ?? node.name).getText() === "monthlyRentCents") n += 1;
    else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      if (node.text === "monthlyRentCents") n += 1;
      n += node.text.match(/\bmonthly_rent_cents\b/g)?.length ?? 0;
    }
  });
  return n;
}

function uses(file: string, name: string): number {
  let n = 0;
  each(parse(file, fs.readFileSync(path.join(REPO_ROOT, file), "utf8")), (node) => {
    if (ts.isCallExpression(node) && node.expression.getText() === name) n += 1;
    else if (ts.isPropertyAccessExpression(node) && node.name.text === name) n += 1;
  });
  return n;
}

describe("who reads the rent a lease started at", () => {
  it("is exactly the list above", () => {
    const files = sources();
    expect(files.length, "files read").toBeGreaterThan(2_000);
    const found: Record<string, number> = {};
    for (const file of files) {
      const reads = startingRentReads(file, fs.readFileSync(file, "utf8"));
      if (reads > 0) found[rel(file)] = reads;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(STARTING_RENT_READS).map(([file, { reads }]) => [file, reads])));
    for (const [file, { why }] of Object.entries(STARTING_RENT_READS)) expect(why.length, file).toBeGreaterThan(15);
  });

  it.each(Object.entries(STATES_THE_RENT_NOW))("%s says the rent now through %s", (file, name) => {
    expect(uses(file, name)).toBeGreaterThan(0);
  });

  it.each([
    ["a field", "const a = l.monthlyRentCents;", 1],
    ["an optional field", "const a = l?.monthlyRentCents ?? 0;", 1],
    ["a field by name", 'const a = l["monthlyRentCents"];', 1],
    ["taken apart", "const { monthlyRentCents } = l;", 1],
    ["taken apart and renamed", "const f = ({ monthlyRentCents: rent }: L) => rent;", 1],
    ["hand-written SQL", "sql`SELECT ${x}, monthly_rent_cents FROM rental_leases WHERE id = ${y}`;", 1],
    ["a row that query returned", "const a = r.monthly_rent_cents;", 1],
    ["in a page", "const A = () => <b>{usd(l.monthlyRentCents)}</b>;", 1],
    ["written, not read", "const row = { monthlyRentCents: 5 };", 0],
    ["a comment", "// l.monthlyRentCents\nconst a = 1;", 0],
  ])("sees %s", (_shape, text, reads) => {
    expect(startingRentReads("x.tsx", text)).toBe(reads);
  });
});
