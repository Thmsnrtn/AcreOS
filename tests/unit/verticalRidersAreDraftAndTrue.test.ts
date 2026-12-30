/**
 * The three vertical Terms riders are DRAFT paper, held from publication, and
 * every product fact they state is true of the code
 * (founder batch 2026-12-17C, G2-4; registers FI-3, FI-5, FI-6, FI-8).
 *
 * A rider is a promise to a customer about what the product does and does not
 * do. The cheapest way for one to become false is for the code to move after
 * the paper was written. So each product claim is registered here with the
 * phrase that makes it in the rider AND a check against the code that makes it
 * true. Dropping the phrase fails; breaking the fact fails.
 *
 * Population: every *.md under docs/legal/riders/ (derived, floor 3) must be in
 * RIDERS, and every RIDERS entry must exist.
 *
 * Publication: a rider is not in force until Tom publishes it (launch call), and
 * acceptance has no versioned record yet (FI-10). So no file the product ships
 * (client/, server/, shared/) may name a rider file.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The publication-held check walks client/, server/ and shared/: a repo-wide sweep.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "../..");
const RIDER_DIR = "docs/legal/riders";
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const code = (p: string) => stripComments(read(p));
/** Every file under a directory, as repo-relative paths. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(relative(process.cwd(), p));
  }
  return out;
}

const RIDERS = {
  wholesale: { file: "wholesale-terms-rider.md", register: "FI-3" },
  "buy-and-hold": { file: "buy-and-hold-terms-rider.md", register: "FI-5" },
  land: { file: "land-terms-rider.md", register: "FI-6" },
} as const;
type RiderKey = keyof typeof RIDERS;
const riderText = (k: RiderKey) => read(`${RIDER_DIR}/${RIDERS[k].file}`).replace(/\s+/g, " ");

/** Module specifiers a source file imports, statically or dynamically. */
function importsOf(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s+["']([^"']+)["']/g)) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

/** True when a file has no route to moving money: no Stripe, no processor routing. */
const MONEY_MODULES = /(^stripe$|customerMoneyRouting|stripeConnect|achAutopay|stripeClient)/;
function movesNoMoney(file: string): string[] {
  const src = code(file);
  const bad = importsOf(src).filter((s) => MONEY_MODULES.test(s.split("/").pop()!));
  if (/\bstripe\s*\.\s*\w+\s*\.\s*(create|update|confirm|capture)\b/.test(src)) bad.push("stripe.*.create/update/confirm/capture call");
  return bad;
}

interface Claim {
  id: string;
  rider: RiderKey;
  phrase: RegExp;
  fact: string;
  holds: () => true | string;
}

const EMD_AND_CLOSE_FILES = [
  "server/routes-earnest-money.ts",
  "server/services/wholesale/disposition.ts",
  "server/routes-wholesale-disposition.ts",
];

const CLAIMS: Claim[] = [
  {
    id: "W2",
    rider: "wholesale",
    phrase: /A state row that counsel has not reviewed is labelled as not yet reviewed/,
    fact: "the single-state rule endpoint marks an unreviewed row preliminary",
    holds: () =>
      /preliminary:\s*!\s*(row\.attorneyReviewedAt|isAttorneyReviewed\(\s*row\s*\))/.test(code("server/routes-wholesaler-rules.ts")) ||
      "routes-wholesaler-rules.ts no longer derives `preliminary` from the row's review",
  },
  {
    id: "W3",
    rider: "wholesale",
    phrase: /does not hold or transmit your earnest money/,
    fact: "the EMD and disposition modules import no money rail",
    holds: () => {
      const bad = EMD_AND_CLOSE_FILES.flatMap((f) => movesNoMoney(f).map((b) => `${f}: ${b}`));
      return bad.length === 0 || bad.join("; ");
    },
  },
  {
    id: "W4",
    rider: "wholesale",
    phrase: /They do not move money, instruct an escrow agent/,
    fact: "EMD release/refund/forfeit are status transitions on a hold row",
    holds: () => {
      const src = code("server/routes-earnest-money.ts");
      // The three terminal routes are registered in one loop over their names
      // (`for (const action of [...]) app.post(\`/api/earnest-money/:id/${action}\`…`).
      const loop = src.match(/for\s*\(\s*const\s+(\w+)\s+of\s+\[([^\]]*)\][^)]*\)\s*\{\s*app\.post\(\s*`\/api\/earnest-money\/:id\/\$\{(\w+)\}`/);
      if (!loop || loop[1] !== loop[3]) return "the terminal-status route loop was not found";
      const routes = [...loop[2].matchAll(/["'](\w+)["']/g)].map((m) => m[1]);
      if (["release", "refund", "forfeit"].some((a) => !routes.includes(a))) return `expected release, refund and forfeit, found ${routes.join(",") || "none"}`;
      return movesNoMoney("server/routes-earnest-money.ts").length === 0 || "routes-earnest-money.ts reaches a money rail";
    },
  },
  {
    id: "B2",
    rider: "buy-and-hold",
    phrase: /only after you attest a permissible purpose/,
    fact: "both tenant writes that record screening facts (create and update) are gated by assertScreeningPermitted",
    holds: () => {
      const src = code("server/routes-rentals.ts");
      // Read each handler from its registration to the next one, so a gate
      // left in one handler does not vouch for another.
      for (const reg of ['app.post("/api/tenants",', 'app.patch("/api/tenants/:id",']) {
        const start = src.indexOf(reg);
        if (start < 0) return `${reg} is not registered`;
        const rest = src.slice(start + reg.length);
        const next = rest.search(/\bapp\.(get|post|patch|put|delete)\(/);
        const body = next < 0 ? rest : rest.slice(0, next);
        if (!/\bassertScreeningPermitted\s*\(/.test(body)) return `${reg} is not gated by assertScreeningPermitted`;
      }
      return true;
    },
  },
  {
    id: "B4",
    rider: "buy-and-hold",
    phrase: /Rent and deposit payments that tenants make through the Service run on your own connected payment-processor account/,
    fact: "every server file that opens a processor charge and touches the rent tables routes through customerMoneyRouting; the deposit letter module moves no money",
    holds: () => {
      // Population, derived: server files that create a Stripe charge
      // (checkout session or payment intent) AND read or write the rent tables.
      const charges = /\b(?:checkout\.sessions|paymentIntents)\.create\(/;
      const rentTables = /\b(?:rentPayments|rentCharges|rentalLeases|leaseTenants)\b/;
      const members = walk("server").filter((p) => /\.ts$/.test(p) && !/\.test\./.test(p)).filter((p) => {
        const src = code(p);
        return charges.test(src) && rentTables.test(src);
      });
      if (members.length === 0) return "no rent charge path found: the population predicate stopped matching";
      // The page is opened by the rent link's own service since 2026-12-28; the route calls it.
      if (!members.includes("server/services/rental/rentCheckoutLink.ts")) return `the rent card checkout route is not in the population (${members.join(", ")})`;
      for (const p of members) {
        const src = code(p);
        if (!importsOf(src).some((s) => s.endsWith("customerMoneyRouting"))) return `${p} opens a rent charge without customerMoneyRouting`;
      }
      if (!/\bbuildRentCardCheckoutParams\(/.test(code("server/routes-rent-ledger.ts"))) return "routes-rent-ledger.ts does not build its checkout with buildRentCardCheckoutParams";
      if (!/\bopenRentCheckout\(/.test(code("server/routes-rent-ledger.ts"))) return "the rent card checkout route does not open its page through rentCheckoutLink.ts";
      const bad = movesNoMoney("server/services/rental/depositDisposition.ts");
      return bad.length === 0 || `depositDisposition.ts: ${bad.join(", ")}`;
    },
  },
  {
    id: "L1",
    rider: "land",
    phrase: /a simplified rate table/,
    fact: "usury.ts checks against a static per-state STATE_USURY_LIMITS table",
    holds: () => /\bconst\s+STATE_USURY_LIMITS\s*:/.test(code("server/services/usury.ts")) || "usury.ts has no STATE_USURY_LIMITS table",
  },
  {
    id: "L3",
    rider: "land",
    phrase: /Borrower payments made through the Service run on your own connected payment-processor account/,
    fact: "borrower payment routes route through customerMoneyRouting",
    holds: () =>
      importsOf(code("server/routes-borrower.ts")).some((s) => s.endsWith("customerMoneyRouting")) ||
      "routes-borrower.ts does not import customerMoneyRouting",
  },
  {
    id: "L4",
    rider: "land",
    phrase: /refunded only when the print provider did not bill for it/,
    fact: "the house-mail lane refunds only through refundUnbilledHouseMail",
    holds: () =>
      /export\s+async\s+function\s+refundUnbilledHouseMail\s*\(/.test(code("server/services/mail/mailLane.ts")) ||
      "mailLane.ts exports no refundUnbilledHouseMail",
  },
];

describe("vertical Terms riders (G2-4)", () => {
  it("the rider population is exactly the register (derived, floor 3)", () => {
    const onDisk = readdirSync(join(ROOT, RIDER_DIR)).filter((f) => f.endsWith(".md")).sort();
    expect(onDisk.length).toBeGreaterThanOrEqual(3);
    expect(onDisk).toEqual(Object.values(RIDERS).map((r) => r.file).sort());
  });

  for (const [key, r] of Object.entries(RIDERS) as [RiderKey, (typeof RIDERS)[RiderKey]][]) {
    it(`${key}: marked DRAFT, not in force, counsel review pending, publication held, register ${r.register}`, () => {
      const head = read(`${RIDER_DIR}/${r.file}`).split("\n").slice(0, 6).join("\n");
      expect(head).toMatch(/^\*\*Status:\*\* DRAFT\. Not in force\./m);
      expect(head).toMatch(/Not yet reviewed by counsel \(FI-1\)/);
      expect(head).toMatch(/Publication is the founder's launch call/);
      expect(head).toMatch(new RegExp(`^\\*\\*Register:\\*\\* ${r.register}\\b`, "m"));
    });

    it(`${key}: every registered claim is made by the rider (per-member vacuity)`, () => {
      const mine = CLAIMS.filter((c) => c.rider === key);
      expect(mine.length).toBeGreaterThanOrEqual(2);
      const text = riderText(key);
      for (const c of mine) expect(text, `${c.id} phrase missing`).toMatch(c.phrase);
    });
  }

  for (const c of CLAIMS) {
    it(`${c.id} is true of the code: ${c.fact}`, () => {
      expect(c.holds()).toBe(true);
    });
  }

  it("no shipped file names a rider: publication stays held (FI-10: no versioned acceptance)", () => {
    const names = Object.values(RIDERS).map((r) => r.file.replace(/\.md$/, ""));
    const hits: string[] = [];
    let scanned = 0;
    const walk = (dir: string) => {
      for (const e of readdirSync(join(ROOT, dir))) {
        if (e === "node_modules" || e.startsWith(".")) continue;
        const p = join(dir, e);
        if (statSync(join(ROOT, p)).isDirectory()) walk(p);
        else if (/\.(tsx?|mjs|js|html|json)$/.test(e)) {
          scanned++;
          const src = /\.(tsx?|mjs|js)$/.test(e) ? code(p) : read(p);
          for (const n of names) if (src.includes(n) || src.includes("legal/riders")) hits.push(`${p}: ${n}`);
        }
      }
    };
    for (const d of ["client", "server", "shared"]) if (existsSync(join(ROOT, d))) walk(d);
    expect(scanned).toBeGreaterThan(1500);
    expect([...new Set(hits)]).toEqual([]);
  });

  it("FI-8: DPA §2.4 names cash buyers as data subjects", () => {
    const dpa = read("docs/legal/data-processing-agreement.md");
    const s24 = dpa.slice(dpa.indexOf("**2.4"), dpa.indexOf("---", dpa.indexOf("**2.4")));
    expect(s24.length).toBeGreaterThan(20);
    expect(s24).toMatch(/^- .*cash buyers/im);
  });

  it("FI-6: ToS §2 reconciles note servicing with the servicer-of-record line, in md and html", () => {
    const md = read("docs/legal/terms-of-service.md");
    const md2 = md.slice(md.indexOf("## 2. Service Description"), md.indexOf("## 3."));
    const html = read("client/src/legal/terms-of-service.html");
    for (const [name, s] of [["md", md2], ["html", html]] as const) {
      expect(s, name).toMatch(/seller-finance note servicing tools/);
      expect(s, name).toMatch(/servicer of record/);
      // the bare role "servicer," beside "note servicing" is the contradiction FI-6 names
      expect(s, name).not.toMatch(/lender, servicer,/);
    }
  });
});
