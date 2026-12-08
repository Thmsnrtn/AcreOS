/**
 * Every Stripe customer AcreOS creates carries the signed-in user's own email
 * (risk-money audit M6, #1099).
 *
 * The mail-credit recharge created its customer as `<userId>@unknown.acreos`,
 * with a comment promising the billing flow would repair it "on first real
 * touch". Nothing did: every later checkout and the portal reuse
 * `org.stripeCustomerId` as is. So Stripe's receipts, invoices and
 * failed-payment notices for that org went to an address that does not exist,
 * and a failed renewal was never seen by the customer.
 *
 * POPULATION: every `createCustomer(` call under server/, found by walking the
 * TypeScript AST (comments are never visited). Its email argument must read an
 * `.email` property — the user's — and may not be a string the server made up.
 */
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import ts from "typescript";
import { listServerSources, parseSource, rel } from "./../helpers/serverPopulation";

// Walks every server source file; the budget is declared, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const FLOOR = 5; // the call sites when this was written

function sites() {
  const out: Array<{ site: string; email: string; madeUp: boolean; readsEmail: boolean }> = [];
  for (const file of listServerSources()) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes("createCustomer(")) continue;
    const sf = parseSource(file, text);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
        const arg = node.arguments[0];
        if (name === "createCustomer" && arg) {
          let madeUp = false;
          let readsEmail = false;
          const walk = (n: ts.Node) => {
            if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isStringLiteral(n)) {
              if (/@/.test(n.getText(sf))) madeUp = true;
            }
            if (ts.isPropertyAccessExpression(n) && n.name.text === "email") readsEmail = true;
            ts.forEachChild(n, walk);
          };
          walk(arg);
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          out.push({ site: `${rel(file)}:${line}`, email: arg.getText(sf), madeUp, readsEmail });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

describe("Stripe customers carry the user's real email (risk-money audit M6)", () => {
  const found = sites();

  it("reads the whole population", () => {
    expect(found.length).toBeGreaterThanOrEqual(FLOOR);
    expect(found.map((s) => s.site.split(":")[0])).toContain("server/routes-outreach-mail.ts");
  });

  it("every createCustomer call passes the user's email, never an address the server made up", () => {
    expect(found.filter((s) => s.madeUp || !s.readsEmail).map((s) => `${s.site} ${s.email}`)).toEqual([]);
  });

  it("the walk tells the two apart", () => {
    const probe = (src: string) => {
      const sf = parseSource("probe.ts", src);
      let r = { madeUp: false, readsEmail: false };
      const v = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && n.arguments[0]) {
          const w = (m: ts.Node) => {
            if ((ts.isTemplateExpression(m) || ts.isStringLiteral(m) || ts.isNoSubstitutionTemplateLiteral(m)) && /@/.test(m.getText(sf))) r.madeUp = true;
            if (ts.isPropertyAccessExpression(m) && m.name.text === "email") r.readsEmail = true;
            ts.forEachChild(m, w);
          };
          w(n.arguments[0]);
        }
        ts.forEachChild(n, v);
      };
      v(sf);
      return r;
    };
    expect(probe("createCustomer(`${userId}@unknown.acreos`, id)")).toEqual({ madeUp: true, readsEmail: false });
    expect(probe("createCustomer(req.user?.email ?? null, id)")).toEqual({ madeUp: false, readsEmail: true });
  });
});
