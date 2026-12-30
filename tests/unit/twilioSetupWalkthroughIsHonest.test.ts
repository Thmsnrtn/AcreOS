/**
 * The customer Twilio setup walkthrough (founder ruling 2026-12-17:
 * telephony is BYOK; RangeMeridian gives a walkthrough, never the account).
 *
 * The walkthrough is a help-centre guide in client/src/data/help-content-data.ts
 * (served verbatim as /help-content.json — staticDataServedAsData.test.ts pins
 * the two equal). This file pins what the copy CLAIMS against the product:
 *
 *   1. the steps run in the order a new Twilio account meets them — the
 *      profile approval comes before buying a number (Twilio refuses the
 *      purchase until then), and connecting comes last;
 *   2. every place it sends the customer is a real place, read from the
 *      code that renders it: the provider-keys page title and route, the
 *      settings tab that holds the A2P guide, and the credential format the
 *      page asks for AND the server validates;
 *   3. no help copy — the whole help population, not just this guide —
 *      says RangeMeridian carries the account, the identity checks, the number or
 *      a shared texting rail.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { HELP_FAQ_ITEMS, HELP_FEATURE_GUIDES } from "../../client/src/data/help-content-data";
import { PAX_SETTINGS_COPY } from "../../shared/pax-glossary-core";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

const GUIDE_TITLE = "Texts & calls on your own Twilio account";
const guide = HELP_FEATURE_GUIDES.find((g) => g.title === GUIDE_TITLE);

function stepIndex(pattern: RegExp): number {
  const steps = guide?.details ?? [];
  const i = steps.findIndex((s) => pattern.test(s));
  expect(i, `no step matches ${pattern}`).toBeGreaterThanOrEqual(0);
  return i;
}

describe("the walkthrough exists and runs in the order Twilio enforces", () => {
  it("is a help-centre guide", () => {
    expect(guide, `${GUIDE_TITLE} is missing from HELP_FEATURE_GUIDES`).toBeDefined();
  });

  it("account → profile → approval → number → A2P → connect", () => {
    const order = [
      stepIndex(/^Create a Twilio account/),
      stepIndex(/Trust Hub/),
      stepIndex(/approve the profile/),
      stepIndex(/Buy a US local phone number/),
      stepIndex(/A2P 10DLC/),
      stepIndex(/^Connect the account/),
    ];
    for (let k = 1; k < order.length; k++) {
      expect(order[k], `step ${k} is out of order: ${JSON.stringify(order)}`).toBeGreaterThan(order[k - 1]);
    }
  });

  it("says Twilio will not sell a number before the profile is approved", () => {
    expect(guide!.details[stepIndex(/approve the profile/)]).toMatch(/will not sell you a phone number until/);
  });
});

describe("every place the walkthrough sends the customer is real", () => {
  const byok = read("client/src/pages/settings/byok.tsx");

  it("the provider-keys page: its rendered title, and its route", () => {
    const title = byok.match(/useDocumentTitle\("([^"]+)"\)/)?.[1];
    expect(title, "byok.tsx no longer sets a document title").toBeTruthy();
    expect(guide!.details[stepIndex(/^Connect the account/)]).toContain(`Settings → ${title}`);
    expect(read("client/src/App.tsx")).toMatch(/<Route path="\/settings\/byok">/);
  });

  it("the credential format is the one the page asks for and the server validates", () => {
    const pageFormat = byok.match(/twilio:\s*\{[\s\S]*?help:\s*"[^"]*Format:\s*([^"\s]+)"/)?.[1];
    expect(pageFormat, "byok.tsx no longer states a Twilio format").toBeTruthy();
    const serverFormat = read("server/routes-byok.ts").match(/Twilio key must be formatted ([^"\s]+)"/)?.[1];
    expect(serverFormat, "routes-byok.ts no longer states a Twilio format").toBeTruthy();
    expect(serverFormat).toBe(pageFormat);
    expect(guide!.details[stepIndex(/^Connect the account/)]).toContain(` as ${pageFormat}.`);
  });

  it("the A2P step names the settings tab that renders the A2P guide", () => {
    expect(guide!.details[stepIndex(/A2P 10DLC/)]).toContain(`Settings → ${PAX_SETTINGS_COPY.bucketLabel}`);
    const settings = read("client/src/pages/settings.tsx");
    const tab = settings.indexOf('<TabsContent value="integrations"');
    const rendered = settings.indexOf("<A2pRegistrationGuide />");
    expect(tab, "settings.tsx has no integrations tab").toBeGreaterThanOrEqual(0);
    expect(rendered, "settings.tsx no longer renders the A2P guide").toBeGreaterThan(tab);
    const nextTab = settings.indexOf("<TabsContent", tab + 1);
    expect(nextTab === -1 || rendered < nextTab, "the A2P guide moved out of the integrations tab").toBe(true);
    expect(settings).toMatch(/<TabsTrigger value="integrations"[\s\S]{0,300}PAX_SETTINGS_COPY\.bucketLabel/);
  });
});

describe("no help copy says RangeMeridian carries the customer's telephony", () => {
  const population = [
    ...HELP_FEATURE_GUIDES.flatMap((g) => [g.title, g.description, ...g.details]),
    ...HELP_FAQ_ITEMS.flatMap((f) => [f.question, f.answer]),
  ];

  it("reads the whole help population, not one guide", () => {
    expect(HELP_FEATURE_GUIDES.length).toBeGreaterThanOrEqual(7);
    expect(HELP_FAQ_ITEMS.length).toBeGreaterThanOrEqual(10);
    expect(population.every((s) => typeof s === "string" && s.length > 0)).toBe(true);
  });

  const FORBIDDEN: Array<[string, RegExp]> = [
    ["a shared or platform texting rail", /\b(shared|platform)\b[^.]{0,40}\b(SMS|text(ing)?|call(ing)?|telephony)\b/i],
    ["RangeMeridian doing the customer's Twilio steps", /\bRangeMeridian\b[^.]{0,20}\b(registers|verifies|buys|purchases|provisions|sets up|handles)\b/i],
    ["a number from RangeMeridian", /\b(RangeMeridian|we)\b[^.]{0,30}\b(gives?|provides?|assigns?)\b[^.]{0,20}\b(phone )?number\b/i],
    ["texting or calling on RangeMeridian's account", /\bon RangeMeridian'?s?\b[^.]{0,10}\baccount\b/i],
  ];

  for (const [what, re] of FORBIDDEN) {
    it(`never claims ${what}`, () => {
      const hits = population.filter((s) => re.test(s));
      expect(hits, `help copy claims ${what}`).toEqual([]);
    });
  }

  it("the walkthrough says out loud that the account and its checks are the customer's", () => {
    expect(guide!.description).toMatch(/your own Twilio account/);
    expect(guide!.description).toMatch(/Twilio bills you directly/);
    expect(guide!.details.join(" ")).toMatch(/RangeMeridian never texts or calls from its own account for you, and never verifies or registers with Twilio on your behalf/);
  });
});
