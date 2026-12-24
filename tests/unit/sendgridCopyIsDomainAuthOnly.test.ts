/**
 * A SendGrid key authenticates a sending domain. It does not send email.
 *
 * Desk verdict 7888651582 (tree main 8f2734444): no email adapter resolves the
 * org's SendGrid credential. The only email transport, emailService.ts, is
 * Amazon SES, using the org's own SES keys or the platform's. The key is used
 * for save/test probes, masked status, and SendGrid domain authentication.
 * The BYOK copy told customers otherwise ("Email sending.", "Send
 * professional emails from your verified domain"). Pax's needs-you card named
 * "your SendGrid sender" as the identity an email would go out from.
 *
 * Tom's ruling (7888612269, item 4) was to verify first, then rewrite with the
 * desk's exact copy. This test pins that copy. It also fails if any SendGrid
 * string in those files claims sending again, and if Pax names a SendGrid
 * sender.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { stripComments } from "../helpers/stripComments";

const ROOT = resolve(__dirname, "../..");
const read = (f: string) => readFileSync(resolve(ROOT, f), "utf8");

/** Every string and template literal in a file, read by the TypeScript parser (comments are never visited). */
function literals(file: string): string[] {
  const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isJsxText(n)) out.push(n.getText());
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

/** The desk's corrected copy, verbatim (7888651582). */
const COPY: Array<{ file: string; text: string }> = [
  {
    file: "client/src/components/settings/ByokSettings.tsx",
    text: "Authenticate your sending domain (DKIM/SPF) in your own SendGrid account. RangeMeridian sends email through Amazon SES — connect an Amazon SES key to send on your own account.",
  },
  {
    file: "client/src/pages/settings/byok.tsx",
    text: "Domain authentication (DKIM/SPF) for your sending domain, in your own SendGrid account. Email is sent via Amazon SES, not SendGrid.",
  },
  {
    file: "client/src/pages/settings/byok.tsx",
    text: "Send on your own Amazon SES account, or authenticate your domain with SendGrid for better deliverability.",
  },
  {
    file: "client/src/components/integrations-settings.tsx",
    text: "Connect your SendGrid account to authenticate your sending domain (DKIM/SPF) under your own account. RangeMeridian delivers email through Amazon SES — a SendGrid key is used for domain authentication only, not for sending.",
  },
];

/** The BYOK copy surfaces the verdict covers. */
const SURFACES = [...new Set(COPY.map((c) => c.file))];

/** A SendGrid string that claims SendGrid sends. The corrected copy names SES as the sender. */
const SENDING_CLAIM = /\bemail sending\b|\bsend(s|ing)?\b[^.]{0,40}\b(e-?mails?|messages?)\b|\b(e-?mails?|messages?)\b[^.]{0,40}\b(sent|delivered|go(es)? out)\b/i;
const DISCLAIMS = /Amazon SES/;

describe("SendGrid BYOK copy says domain authentication, not sending", () => {
  for (const c of COPY) {
    it(`${c.file} carries the corrected copy: "${c.text.slice(0, 48)}…"`, () => {
      expect(literals(c.file)).toContain(c.text);
    });
  }

  it("no SendGrid string on these surfaces claims SendGrid sends", () => {
    for (const f of SURFACES) {
      const sg = literals(f).filter((s) => /sendgrid/i.test(s));
      expect(sg.length, `${f} has SendGrid copy to read`).toBeGreaterThan(0);
      for (const s of sg) {
        if (SENDING_CLAIM.test(s)) expect(s, `${f}: "${s}"`).toMatch(DISCLAIMS);
      }
    }
  });

  it("the sending-claim pattern catches the copy this replaced", () => {
    for (const old of [
      "Email sending.",
      "Send professional emails from your verified domain with better deliverability",
      "Connect your SendGrid account to send emails from your own verified domain.",
      "SendGrid sends your emails from your domain.",
      "Your emails go out through SendGrid.",
    ]) expect(SENDING_CLAIM.test(old), old).toBe(true);
  });
});

describe("Pax does not name a SendGrid sender", () => {
  const src = stripComments(read("server/routes-pax-insights.ts"));
  const start = src.indexOf("async function resolveSendingIdentities(");
  const body = src.slice(start, src.indexOf("\n}\n", start));

  it("the identity resolver is found", () => {
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain('identities.email = "your Amazon SES sender"');
  });

  it("a SendGrid key alone never becomes the email identity", () => {
    expect(body).not.toMatch(/active\.has\(\s*["']sendgrid["']\s*\)/);
    expect(src).not.toMatch(/SendGrid sender/i);
  });
});
