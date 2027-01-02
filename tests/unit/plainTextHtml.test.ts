/**
 * Typed words become HTML in one place, and HTML comes out as it went in.
 *
 * Campaigns, sequences and buyer emails wrapped a whole message in one <p>, so
 * its line breaks vanished and "<40 acres>" lost its words.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { customerCopyToHtml, isHtmlCopy, plainTextToHtml } from "../../shared/outreach/plainTextHtml";
import { CAMPAIGN_TEMPLATES } from "../../shared/outreach/templates";
import { campaignCopyRefusal, leftoverPlaceholders, unfillableMergeTokens } from "../../shared/outreach/campaignMergeTokens";
import { stripComments } from "../helpers/stripComments";

describe("typed words", () => {
  it("keeps paragraphs and line breaks", () => {
    expect(plainTextToHtml("Hi Ana,\r\n\r\nLine one\nline two\n\n\nBye\n")).toBe("<p>Hi Ana,</p>\n<p>Line one<br>line two</p>\n<p>Bye</p>");
  });
  it.each(["under <40 acres>", "from <John Smith>", "a < b and c > d", "I <3 land", "Tom & Ann", "<a lot> of land", "<strong offer> here"])(
    "%j is words: nothing is lost",
    (text) => {
      expect(isHtmlCopy(text)).toBe(false);
      const inside = customerCopyToHtml(text).slice("<p>".length, -"</p>".length);
      expect(inside).not.toMatch(/[<>]/);
      expect(inside.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")).toBe(text);
    },
  );
  it("a script tag typed as words is shown, not run", () => {
    expect(customerCopyToHtml("<script>alert(1)</script>")).not.toContain("<script");
  });
});

describe("HTML", () => {
  it.each(["<p>Hi</p>", "Hi<br>there", "Hi<br/>there\n\nyou", '<a href="https://x.test?a=1&b=2">see</a>', "<!DOCTYPE html><html></html>", "<TABLE border=\"0\"><tr><td>1</td></tr></TABLE>"])(
    "%j comes out unchanged",
    (html) => expect(customerCopyToHtml(html)).toBe(html),
  );
});

describe("every sender of typed words uses it", () => {
  it.each([
    "server/routes-campaigns.ts",
    "server/services/sequenceProcessor.ts",
    "server/services/wholesale/buyerBlastSend.ts", // 2027-01-02: the blast's emails moved here from routes-buyer-blasts.ts
    "server/services/communications.ts",
    "server/routes-communications.ts",
    "server/routes-inbound-email.ts",
    "server/ai/tools.ts",
    "client/src/pages/inbox.tsx",
  ])("%s wraps no message by hand", (file) => {
    const code = stripComments(readFileSync(resolve(__dirname, "../..", file), "utf8"));
    expect(code).toMatch(/(plainTextToHtml|customerCopyToHtml)\(/);
    expect(code).not.toMatch(/html:\s*`<p>\$\{[^}]*\}<\/p>`/);
  });
});

describe("built-in templates can be sent", () => {
  const all = Object.values(CAMPAIGN_TEMPLATES).flatMap((byChannel) =>
    Object.entries(byChannel).flatMap(([channel, list]) => list.map((t) => ({ channel: channel as "email" | "sms" | "direct_mail", ...t }))),
  );
  it("covers every channel", () => {
    expect(new Set(all.map((t) => t.channel))).toEqual(new Set(["email", "sms", "direct_mail"]));
  });
  it.each(all)("$channel $id asks for nothing the send cannot fill", (t) => {
    const text = `${t.subject ?? ""}\n${t.content}`;
    expect(unfillableMergeTokens(text, t.channel)).toEqual([]);
    const filled = text.replace(/\[[^\]\n]+\]/g, "Pat");
    expect(campaignCopyRefusal(t.channel, [["content", filled]])).toBeNull();
  });
  it("sees a [blank] in either language, and not a normal bracket", () => {
    expect(leftoverPlaceholders("I am [Your Name], [Your Phone]")).toEqual(["[Your Name]", "[Your Phone]"]);
    expect(leftoverPlaceholders("Soy [Su nombre]")).toEqual(["[Su nombre]"]);
    expect(leftoverPlaceholders("Lots [1] and [2]")).toEqual([]);
    expect(leftoverPlaceholders("See https://x.test/lots?area[id]=a&f[x][y]=b")).toEqual([]);
    expect(leftoverPlaceholders("See https://x.test/[Your Page]")).toEqual(["[Your Page]"]);
  });
});
