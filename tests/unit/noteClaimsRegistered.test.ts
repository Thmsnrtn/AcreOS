/**
 * Bar (g), note_investor: the servicing claims are registered, and each
 * register line rests on something that is actually true.
 *
 * The 2026-12-08 claims pass (docs/evidence/2026-12-08/claims-pass-note_investor.md)
 * left three rows open:
 *   N-7  "…closes the deal, and services the note after" / "prepares borrower
 *        reminders for your tap" (landing) — UNTRACED (true)
 *   N-11 the changelog's delinquency-stages, tape-provenance and portfolio P&L
 *        lines — UNTRACED (true)
 *   N-4  "Notes serviced on schedule: receipts generated, late payments flagged,
 *        borrower statements produced at month-end" — overclaim: receipts go
 *        out only for payments on the lender's own processor, and an acquired
 *        note outside Reg-Z scope gets a recorded skip reason, not a statement.
 * Batch E did not register N-7/N-11 because the notes (a) PASS re-walk was
 * desk-side only. The record is now in the repo, so they are registered in
 * scripts/audit-public-claims.ts, and N-4 is rewritten to its true scope.
 *
 * A register line is only as good as what backs it. So this test does not
 * stop at "the line exists": it reads the walk record for the steps the
 * sources cite, couples the changelog's stage list to LADDER_STAGES, runs the
 * statements predicate, and checks the receipt flag on both payment paths.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { LADDER_STAGES, LADDER_STAGE_LABEL } from "../../shared/notes/delinquency";
import { qualifiesForRegZStatementSync } from "../../server/services/periodicStatements/predicate";
import { CUSTOMER_CHANGELOG } from "../../client/src/data/customer-changelog";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const AUDIT = "scripts/audit-public-claims.ts";
const WALK = "docs/evidence/2026-11-23/note-investor-a-rewalk.md";

/** Every string a file renders: literals, template pieces and JSX text, whitespace-normalised. */
function literals(rel: string): string[] {
  const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, kind);
  const out: string[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) {
      out.push(n.head.text);
      for (const s of n.templateSpans) out.push(s.literal.text);
    } else if (ts.isJsxText(n)) out.push(n.text);
    ts.forEachChild(n, walk);
  });
  return out.map((l) => l.replace(/\s+/g, " "));
}

/** The register, read by parse: CLAIMS entries and buildSources() entries, as property maps. */
function register(): { claims: Record<string, string>[]; sources: Record<string, string>[] } {
  const sf = ts.createSourceFile(AUDIT, read(AUDIT), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const props = (o: ts.ObjectLiteralExpression) => {
    const m: Record<string, string> = {};
    for (const p of o.properties) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
      const v = p.initializer;
      if (ts.isStringLiteralLike(v)) m[p.name.text] = v.text;
    }
    return m;
  };
  const claims: Record<string, string>[] = [];
  const sources: Record<string, string>[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isVariableDeclaration(n) && n.name.getText() === "CLAIMS" && n.initializer && ts.isArrayLiteralExpression(n.initializer)) {
      for (const e of n.initializer.elements) if (ts.isObjectLiteralExpression(e)) claims.push(props(e));
    }
    if (ts.isFunctionDeclaration(n) && n.name?.text === "buildSources") {
      n.forEachChild(function inner(m): void {
        if (ts.isObjectLiteralExpression(m) && m.properties.some((p) => p.name?.getText() === "ref")) sources.push(props(m));
        ts.forEachChild(m, inner);
      });
    }
    ts.forEachChild(n, walk);
  });
  return { claims, sources };
}

/** The register lines this change adds, with the surface each anchor must live on. */
const NOTE_LINES = [
  { row: "N-7", anchor: "prepares borrower reminders for your tap", surface: "client/src/pages/landing/copy.ts", inapp: false },
  {
    row: "N-4",
    anchor:
      "Notes serviced on schedule: late payments flagged from the payment record, receipts generated for payments on your own processor, and monthly borrower statements produced, with the reason recorded when a loan is out of scope.",
    surface: "client/src/pages/landing/Quotes.tsx",
    inapp: false,
  },
  { row: "N-11", anchor: "Notes you hold now show where each borrower sits", surface: "client/src/data/customer-changelog.ts", inapp: true },
  { row: "N-11", anchor: "Import a note tape and see where each value on the note record came from", surface: "client/src/data/customer-changelog.ts", inapp: true },
  { row: "N-11", anchor: "A dedicated /portfolio-pnl view rolls up a year of sale proceeds", surface: "client/src/data/customer-changelog.ts", inapp: true },
];

/** Walk steps the note sources cite as PASS. */
const CITED_STEPS = ["templates-installed", "tape-preview", "tape-refuse-partial", "tape-commit", "carried-book", "ladder-stages"];

describe("note_investor (g): the servicing claims are registered", () => {
  const { claims, sources } = register();

  it("the register parses (vacuity)", () => {
    // Object-literal entries only; the /trust lines are spread in from TRUST_LINES.
    expect(claims.length).toBeGreaterThan(25);
    expect(sources.length).toBeGreaterThan(25);
  });

  for (const line of NOTE_LINES) {
    it(`${line.row}: "${line.anchor.slice(0, 48)}…" is a register line on its own surface`, () => {
      const entry = claims.find((c) => c.anchor === line.anchor);
      expect(entry, "no register line carries this anchor").toBeDefined();
      expect(entry!.surface === "inapp", "surface tag").toBe(line.inapp);
      expect(literals(line.surface).some((l) => l.includes(line.anchor)), `anchor not rendered by ${line.surface}`).toBe(true);
    });
  }

  it("the wedge's 'services the note after' is backed by a source that cites the in-repo walk", () => {
    expect(claims.some((c) => c.anchor?.includes("closes the deal, and services the note after"))).toBe(true);
    const backing = sources.filter((s) => /services the note after the close/i.test(s.content ?? ""));
    expect(backing.length).toBe(1);
    expect(backing[0].ref).toContain(WALK);
  });

  it("every file a note source cites exists", () => {
    const noteSources = sources.filter((s) => /note register/.test(s.name ?? ""));
    expect(noteSources.length, "note sources (vacuity)").toBe(3);
    for (const s of noteSources) {
      const files = (s.ref.match(/[\w./-]+\.(?:ts|tsx|md)\b/g) ?? []).map((f) =>
        f.includes("/") ? f : `docs/evidence/2026-11-23/${f}`,
      );
      expect(files.length, `${s.name} cites no file`).toBeGreaterThan(0);
      for (const f of files) expect(existsSync(path.join(ROOT, f)), `${s.name} cites missing ${f}`).toBe(true);
    }
  });
});

describe("note_investor (g): what the register lines rest on is true", () => {
  it("the walk record is the 14/14 PASS re-walk, and every step the sources cite passed", () => {
    const walk = read(WALK);
    expect(walk).toMatch(/\*\*14\/14 PASS\*\*/);
    expect(walk).toContain("walk-notes-2026-11-23-2069ad7f");
    for (const step of CITED_STEPS) {
      const line = walk.split("\n").find((l) => l.includes(`\`${step}\``));
      expect(line, `step ${step} not in the walk record`).toBeDefined();
      expect(line!, `step ${step} did not pass`).toMatch(/— PASS\b/);
    }
  });

  it("the changelog's delinquency stages are exactly the ladder's stages", () => {
    const body = CUSTOMER_CHANGELOG.flatMap((e) => e.changes).find((c) => c.title === "Delinquency stages on notes")?.body;
    expect(body).toBeDefined();
    expect([...LADDER_STAGES]).toEqual(["current", "past_due_under_30", "stage_30", "stage_60", "stage_90_plus"]);
    const listed = body!.match(/— (.+?) past due —/)?.[1];
    expect(listed).toBe("current, under 30 days, 30, 60, or 90+ days");
    // Each label's leading phrase is what the sentence names, in ladder order.
    const named = ["current", "under 30 days", "30", "60", "90+"];
    LADDER_STAGES.forEach((s, i) => expect(LADDER_STAGE_LABEL[s].toLowerCase()).toContain(named[i]));
  });

  it("a receipt goes out only for a payment on the lender's own processor", () => {
    const processor = stripComments(read("server/services/borrower/portalPaymentPosting.ts"));
    const operator = stripComments(read("server/routes-finance.ts"));
    expect(processor).toMatch(/paymentMethod: "card",\s*now,\s*sendReceipt: true/);
    expect(operator).toMatch(/source: "operator_recorded",[\s\S]{0,120}sendReceipt: false/);
  });

  it("an out-of-scope loan gets a recorded reason, not a statement", () => {
    const base = { isConsumerPurpose: true, collateralIsDwelling: true, servicingArrangement: "self_serviced" };
    const row = (o: Partial<typeof base>) => ({ kind: "acquired_note" as const, row: { ...base, ...o } as never });
    expect(qualifiesForRegZStatementSync(row({})).qualifies).toBe(true);
    for (const out of [row({ isConsumerPurpose: false }), row({ collateralIsDwelling: false })]) {
      const r = qualifiesForRegZStatementSync(out);
      expect(r.qualifies).toBe(false);
      expect(r.skipReason).toBeTruthy();
    }
    expect(stripComments(read("server/services/periodicStatements/index.ts"))).toMatch(/reason: predicate\.skipReason/);
  });

  it("the overclaiming card is gone from every landing literal", () => {
    for (const f of ["client/src/pages/landing/Quotes.tsx", "client/src/pages/landing/copy.ts"]) {
      expect(literals(f).some((l) => l.includes("borrower statements produced at month-end")), f).toBe(false);
    }
  });

  it("reminders are prepared for a tap, never sent unattended (the pin that proves it is still there)", () => {
    const pin = read("tests/unit/financeLadderAsksThroughKernel.test.ts");
    expect(pin).toContain("send_borrower_reminder");
  });
});
