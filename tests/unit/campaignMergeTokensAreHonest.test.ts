/**
 * DEFECT-0169 residue: the campaign form and Pipeline page say only what is
 * true.
 *
 * 1. Merge tokens. The form listed twelve {{variables}}, including
 *    {{offerAmount}}, {{acreage}} and {{assessedValue}}. Email filled five of
 *    them, SMS three, and direct mail none, so a postcard reading "{{offerAmount}}"
 *    was printed with the braces showing. `campaignMergeTokens.ts` is now the
 *    one table. The send routes fill from it and refuse what it does not hold
 *    (driven end to end in campaignSendHonesty.test.ts and
 *    campaignMailFailedPieceIsRefundedWithItsRecord.test.ts). The form renders
 *    its help line from it.
 * 2. The "Blind-offer formula" (offerPercent / offerBase) was not in
 *    campaignFormSchema. It was stripped on submit, never sent, and its help
 *    text claimed AcreOS "computes per-row {{offerAmount}} at send time".
 * 3. The "Recipients" select (recipientFilter) was likewise never sent.
 *    Recipients are chosen in the send dialog.
 * 4. The Pipeline page walks at most 200 pages of 100 rows and used to stop
 *    there without saying so. It now says so when it reaches the bound.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import {
  fillMergeTokens,
  fillableMergeTokens,
  isCampaignChannel,
  unfillableMergeTokens,
  campaignCopyRefusal,
} from "../../shared/outreach/campaignMergeTokens";

const read = (p: string) => stripComments(readFileSync(resolve(__dirname, "../..", p), "utf8"));

describe("the merge-token table", () => {
  // Rewritten 2026-12-31: this pinned direct mail filling nothing, so every
  // built-in mail template was refused at send. It fills the facts on the lead.
  it("names what each channel fills, and direct mail never offers an amount", () => {
    expect(fillableMergeTokens("email")).toEqual(["firstName", "lastName", "email", "county", "state"]);
    expect(fillableMergeTokens("sms")).toEqual(["firstName", "lastName", "county"]);
    expect(fillableMergeTokens("direct_mail")).toEqual(["firstName", "lastName", "county", "state", "apn"]);
  });

  it("reports every distinct unfillable token once, in order, including spaced forms", () => {
    const text = "{{firstName}} {{ offerAmount }} {{acreage}} {{offerAmount}} {{state}}";
    expect(unfillableMergeTokens(text, "email")).toEqual(["offerAmount", "acreage"]);
    expect(unfillableMergeTokens(text, "sms")).toEqual(["offerAmount", "acreage", "state"]);
    expect(unfillableMergeTokens(text, "direct_mail")).toEqual(["offerAmount", "acreage"]);
    expect(unfillableMergeTokens("no tokens here, {single} braces", "direct_mail")).toEqual([]);
    expect(unfillableMergeTokens(null, "email")).toEqual([]);
  });

  it("fills only the channel's tokens and leaves the rest exactly as written", () => {
    const out = fillMergeTokens("Hi {{ firstName }}, {{county}} / {{state}} / {{offerAmount}}", "sms", {
      firstName: "Ana",
      lastName: "Ruiz",
      county: "Travis",
    });
    expect(out).toBe("Hi Ana, Travis / {{state}} / {{offerAmount}}");
  });

  it("the refusal copy names the tokens and what the channel does fill", () => {
    expect(campaignCopyRefusal("direct_mail", [["content", "{{offerAmount}}"]])?.message).toMatch(
      /\{\{offerAmount\}\}.*Direct mail fills only \{\{firstName\}\}, \{\{lastName\}\}, \{\{county\}\}, \{\{state\}\}, \{\{apn\}\}/,
    );
    expect(campaignCopyRefusal("sms", [["content", "{{state}}"]])?.message).toContain(
      "Text messages fills only {{firstName}}, {{lastName}}, {{county}}",
    );
  });

  it("isCampaignChannel accepts the three channels and nothing else", () => {
    for (const c of ["email", "sms", "direct_mail"]) expect(isCampaignChannel(c)).toBe(true);
    for (const c of ["toString", "constructor", "", undefined, "mail"]) expect(isCampaignChannel(c)).toBe(false);
  });
});

describe("the send routes fill through the table, never a hand-rolled chain", () => {
  // A second `.replace(/\{\{firstName\}\}/…)` chain beside the table is how
  // the form and the send drifted apart in the first place.
  const routes = read("server/routes-campaigns.ts");

  it("no hand-rolled {{token}} replacement survives in the campaign routes", () => {
    expect(routes).not.toMatch(/\.replace\(\s*\/\\\{\\\{/);
  });

  it("each send path consults the table (population: email, sms, direct mail)", () => {
    // Rewritten 2026-12-31: the three asked the table one by one; they now ask
    // campaignCopyRefusal, which also refuses "[Your Name]" blanks.
    for (const channel of ["email", "sms"]) {
      expect(routes, channel).toContain(`campaignCopyRefusal("${channel}"`);
    }
    expect(read("server/services/campaignMail.ts")).toContain('campaignCopyRefusal("direct_mail"');
    expect(routes).toContain("mailCopyRefusal(campaign, pieceType)");
    expect(routes).toMatch(/fillMergeTokens\(htmlTemplate, "email"/);
    expect(routes).toMatch(/fillMergeTokens\(subject, "email"/);
    expect(routes).toMatch(/fillMergeTokens\(messageBody, "sms"/);
  });
});

describe("the campaign form says only what is true", () => {
  const form = read("client/src/components/campaigns-content.tsx");

  it("the Variables help line renders from the table", () => {
    expect(form).toMatch(/fillableMergeTokens\(campaignType\)/);
    // The old twelve-token literal advertised tokens no channel filled.
    for (const t of ["offerAmount", "acreage", "assessedValue", "marketValue", "landUseCode", "lastSalePrice", "ownerType", "apn"]) {
      expect(form, t).not.toContain(`{{${t}}}`);
    }
  });

  it("the dead blind-offer formula and recipient filter are gone, with their claims", () => {
    expect(form).not.toMatch(/offerPercent|offerBase|recipientFilter/);
    expect(form).not.toMatch(/at send time/);
    expect(form).toContain('href="/blind-offer-wizard"');
    expect(form).toContain('data-testid="text-recipients-chosen-at-send"');
  });
});

describe("the Pipeline page says when its walk stopped at the bound", () => {
  it("flags a walk that reached 20,000 rows, and only then", async () => {
    const { PIPELINE_ROW_BOUND, pipelineWalkMayBeShort } = await import("../../client/src/pages/pipeline");
    expect(PIPELINE_ROW_BOUND).toBe(20_000);
    expect(pipelineWalkMayBeShort(new Array(PIPELINE_ROW_BOUND - 1))).toBe(false);
    expect(pipelineWalkMayBeShort(new Array(PIPELINE_ROW_BOUND))).toBe(true);
  });

  it("the notice is rendered from that predicate", () => {
    const page = read("client/src/pages/pipeline.tsx");
    expect(page).toMatch(/pipelineWalkMayBeShort\(leads\)\s*\|\|\s*pipelineWalkMayBeShort\(deals\)/);
    expect(page).toContain('data-testid="text-pipeline-walk-bound"');
  });
});
