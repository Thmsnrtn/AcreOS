/**
 * DEFECT-0277: the suppressed-piece repayment runs at boot (founder word
 * 2026-12-17), not only when someone runs the script.
 *
 * A one-shot that is built but never called repays nothing, so this pins the
 * chain end to end, comments stripped (a comment naming the call is not the
 * call): runScheduledJobs calls the boot hook, the boot hook imports the
 * service module and calls the one-shot, and the one-shot is exported there.
 * The behaviour itself — repays, logs, writes its marker, retries what did
 * not land — is proved on a real database in
 * repaySuppressedMailRefunds.realdb.test.ts.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const code = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

describe("the DEFECT-0277 repayment is wired to boot", () => {
  it("runScheduledJobs calls the boot hook", () => {
    expect(code("server/jobs/runScheduledJobs.ts")).toMatch(/\bseedFounderDecisionCardsOnStartup\(\s*\)/);
  });

  it("the boot hook imports the service and calls the one-shot", () => {
    const hook = code("server/jobs/seedFounderDecisionCards.ts");
    const m = hook.match(
      /import\(\s*["']\.\.\/services\/mail\/suppressedRefundRepay["']\s*\)\s*\.then\(\s*\(\s*\{\s*repaySuppressedMailRefundsOnce\s*\}\s*\)\s*=>\s*repaySuppressedMailRefundsOnce\(\s*\)\s*\)/,
    );
    expect(m, "seedFounderDecisionCardsOnStartup no longer runs repaySuppressedMailRefundsOnce").not.toBeNull();
  });

  it("the one-shot is exported by the service the hook imports", () => {
    expect(code("server/services/mail/suppressedRefundRepay.ts")).toMatch(/export async function repaySuppressedMailRefundsOnce\(/);
  });
});
