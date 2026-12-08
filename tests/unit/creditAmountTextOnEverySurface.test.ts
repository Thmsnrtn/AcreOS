/**
 * A credit amount reads as credits beside the usage it buys, everywhere a
 * balance or a cost is shown (follow-up to risk-money audit M14, #1099).
 *
 * After a $10 pack (666 credits) the dashboard said "$6.66" — the usage value
 * of the balance, which is true (1 credit = 1¢ of usage) but read as money
 * missing, because the pack was sold as credits. `creditAmountText` renders
 * both halves; this pins its arithmetic and that every surface that shows a
 * credit balance or cost uses it rather than dividing by 100 itself.
 *
 * POPULATION: every client file that reads `/api/credits/balance`. A new one
 * must render through creditAmountText too, or be listed here with a reason.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { creditAmountText, creditsForPackPrice } from "../../shared/billing/credit-packs";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

describe("creditAmountText", () => {
  it.each([
    [666, "666 credits", "$6.66"],
    [1, "1 credit", "$0.01"],
    [0, "0 credits", "$0.00"],
    [123_456, "123,456 credits", "$1,234.56"],
    [-50, "-50 credits", "-$0.50"],
  ])("%d → %s · %s", (n, credits, usage) => {
    expect(creditAmountText(n)).toEqual({ credits, usage });
  });

  it("a $10 pack reads as the 666 credits it sold, not only as $6.66", () => {
    expect(creditAmountText(creditsForPackPrice(1000)).credits).toBe("666 credits");
  });
});

const ROOT = path.resolve(__dirname, "../..");
/** Files that read the balance but render no amount, and why. */
const RENDERS_NO_AMOUNT: Record<string, string> = {
  "client/src/components/billing/CheckoutReturnHandler.tsx": "only invalidates the balance query after checkout",
};

function filesReadingBalance(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
        if (stripComments(fs.readFileSync(p, "utf8")).includes('"/api/credits/balance"')) {
          out.push(path.relative(ROOT, p).split(path.sep).join("/"));
        }
      }
    }
  };
  walk(path.join(ROOT, "client/src"));
  return out.sort();
}

describe("every surface showing a credit balance renders it through creditAmountText", () => {
  const files = filesReadingBalance();

  it("the population is the surfaces this was written over (vacuity floor)", () => {
    for (const f of [
      "client/src/components/low-balance-alert.tsx",
      "client/src/components/cost-confirmation-modal.tsx",
      "client/src/components/usage-dashboard.tsx",
    ]) {
      expect(files, f).toContain(f);
    }
  });

  it.each(files.filter((f) => !(f in RENDERS_NO_AMOUNT)))("%s", (file) => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
    expect(src, "renders through creditAmountText").toMatch(/\bcreditAmountText\(/);
    // The old shape: a balance or cost divided by 100 and printed as dollars.
    expect(src.match(/\b(balance|estimatedCost)\b[^;\n]{0,24}\/\s*100\b/g) ?? []).toEqual([]);
  });
});
