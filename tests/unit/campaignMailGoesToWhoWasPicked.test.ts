/**
 * What a direct mail campaign prints, for whom, and at what price.
 *
 * A built-in mail template could not be sent at all, a lead missing a fact had
 * no way to be left out by name, "0 sent" answered success, and the price on
 * the screen was the list price against every credit the org had, whatever
 * account the mail would go out on. Real route handlers, with the print
 * service, the lane and storage faked. Nothing is mailed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_MAIL_PIECE_STATUS } from "@shared/schema";
import { CAMPAIGN_TEMPLATES } from "@shared/outreach/templates";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const S = vi.hoisted(() => ({
  campaign: {} as Record<string, unknown>,
  leads: new Map<number, Record<string, unknown>>(),
  held: { recentlyMailed: [] as number[], doNotContact: [] as number[] },
  lane: "house" as "house" | "own_account" | "refused",
  purchased: 1_000_000,
  longLetter: null as string | null,
  letters: [] as string[],
  postcards: [] as Array<{ front: string; back: string }>,
  charged: [] as number[],
  refunded: [] as number[],
  specs: [] as Array<{ kind: string; file?: string }>,
  rejectAll: null as string | null,
  noAnswer: false,
  testEnv: false,
  emails: [] as Array<Record<string, unknown>>,
  emailResult: { success: true } as { success: boolean; error?: string },
}));

vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: (_q: unknown, _r: unknown, next: () => void) => next() }));
vi.mock("../../server/services/credits", () => ({ creditService: {}, usageMeteringService: { recordUsage: async () => undefined } }));
vi.mock("../../server/services/activation", () => ({ recordActivationEventAsync: () => undefined }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: async (m: Record<string, unknown>) => (S.emails.push(m), S.emailResult) },
}));
vi.mock("../../server/services/preMailDedupe", () => ({
  runPreMailDedupe: async ({ leadIds }: { leadIds: number[] }) => {
    const pick = (ids: number[]) => leadIds.filter((id) => ids.includes(id)).map((id) => S.leads.get(id));
    const recentlyMailed = pick(S.held.recentlyMailed);
    const doNotContact = pick(S.held.doNotContact);
    const accepted = leadIds.filter((id) => !S.held.recentlyMailed.includes(id) && !S.held.doNotContact.includes(id));
    return {
      acceptedLeads: accepted.map((id) => ({ id })),
      totals: { input: leadIds.length, accepted: accepted.length, skipped: leadIds.length - accepted.length },
      skipped: { ownedParcel: [], recentlyMailed, returnedMail: [], doNotContact, missingAddress: [] },
    };
  },
}));
vi.mock("../../server/services/mail/mailLane", () => {
  const providerDidNotBill = (e: { providerNotBilled?: boolean; name?: string; status_code?: number }) =>
    e?.providerNotBilled === true || e?.name === "ProviderNotContactedError" || e?.status_code === 422;
  return {
  resolveMailLane: async (_o: number, spec: { kind: string; file?: string }) => {
    S.specs.push(spec);
    if (S.lane === "refused") return { lane: "refused", reason: "no_sender_identity", message: "Add your return address first." };
    if (S.lane === "own_account") return { lane: "own_account", provider: "lob", creditsPerPiece: 0 };
    return { lane: "house", creditsPerPiece: S.longLetter && spec.file?.includes(S.longLetter) ? 200 : 125 };
  },
  chargeHouseMail: async (a: { units: number; lane: { creditsPerPiece: number } }) => {
    S.charged.push(a.units * a.lane.creditsPerPiece);
    return { externalEventId: "e", debitedCents: a.units * a.lane.creditsPerPiece };
  },
  isHouseMailShort: () => false,
  providerDidNotBill,
  refundUnbilledHouseMail: async (_o: number, _c: unknown, failure: object, _r: string, o: { amountCents?: number }) =>
    providerDidNotBill(failure) && (S.refunded.push(o.amountCents ?? 0), true),
  purchasedCreditsAvailable: async () => S.purchased,
  postcardSpec: (size: string) => ({ kind: "postcard", size }),
  letterSpec: (o: { file?: string }) => ({ kind: "letter", ...o }),
  };
});
vi.mock("../../server/services/directMail", () => {
  const answer = () => {
    if (S.noAnswer) throw Object.assign(new Error("lob 502"), { status_code: 502 });
    if (S.rejectAll) throw Object.assign(new Error(S.rejectAll), { status_code: 422 });
    return { id: "x", isTestMode: S.testEnv };
  };
  return {
    directMailService: {
      sendLetter: async (o: { file: string }) => (S.letters.push(o.file), answer()),
      sendPostcard: async (o: { front: string; back: string }) => (S.postcards.push(o), answer()),
    },
    DIRECT_MAIL_COSTS: { letter_1_page: 125, postcard_4x6: 75, postcard_6x9: 95, postcard_6x11: 115 },
    MailAlreadySentError: class extends Error {},
  };
});
const pieceStatuses: unknown[] = [];
// Where each piece has got is saved by campaignMailProgress, pinned against a
// real database by campaignMailSurvivesARestart.realdb.test.ts (2027-01-01).
vi.mock("../../server/services/campaignMailProgress", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  startMailPieces: async (_o: number, _id: number, who: Array<{ leadId: number }>) => new Map(who.map((w) => [w.leadId, w.leadId])),
  takeMailPiece: async () => true,
  settleMailPiece: async (_o: number, _order: unknown, _piece: number, outcome: { status: unknown }) => (pieceStatuses.push(outcome.status), true),
  finishMailOrder: async () => true,
}));
vi.mock("../../server/storage", () => {
  const db = {};
  return {
    storage: {
      getCampaign: async () => S.campaign,
      getDefaultMailSenderIdentity: async () => ({ id: 1, name: "Acme", status: "verified", companyName: "Acme", addressLine1: "1 Main", city: "Austin", state: "TX", zipCode: "78701" }),
      getLead: async (_o: number, id: number) => S.leads.get(id),
      createMailingOrder: async (o: object) => ({ id: 1, ...o }),
      updateMailingOrder: async () => ({}),
    },
    db,
  };
});

type Res = { statusCode: number; body: any; status: (c: number) => Res; json: (b: unknown) => Res };
async function call(method: string, path: string, body: unknown, over: Record<string, unknown> = {}): Promise<Res> {
  const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
  let handler: ((q: unknown, r: unknown) => Promise<unknown>) | undefined;
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (p: string, ...args: unknown[]) => {
      if (m === method && p === path) handler = args[args.length - 1] as typeof handler;
    };
  }
  registerCampaignRoutes(app as never);
  const res = { statusCode: 200, body: undefined } as Res;
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  await handler!({ params: { id: "3" }, body, query: {}, headers: {}, organization: { id: 5, settings: { mailMode: "live" } }, user: { id: "u1", email: "me@example.com" }, ...over }, res);
  return res;
}
const send = (body: object, over?: object) => call("post", "/api/campaigns/:id/send-direct-mail", { pieceType: "letter_1_page", ...body }, over as never);
const estimate = (body: object, over?: object) => call("post", "/api/campaigns/:id/pre-send-check", { pieceType: "letter_1_page", ...body }, over as never);
const testSend = () => call("post", "/api/campaigns/:id/test-send", {});

const lead = (id: number, over: object = {}) => ({
  id, type: "seller", firstName: "Ana", lastName: "Ruiz", address: "2 Elm", city: "Reno", state: "NV", zip: "89501",
  county: "Llano County", propertyAddress: "Lot 7 CR 210, TX", apn: "R-100", ...over,
});
const template = CAMPAIGN_TEMPLATES.en.direct_mail.find((t) => t.id === "dm_blind")!;

beforeEach(() => {
  Object.assign(S, {
    campaign: { id: 3, name: "Fall letters", type: "direct_mail", subject: "About your land", content: "Hello {{firstName}} {{lastName}},\n\nYour {{county}} County land.\nCall me." },
    leads: new Map([11, 12, 13].map((id) => [id, lead(id)])),
    held: { recentlyMailed: [], doNotContact: [] }, lane: "house", purchased: 1_000_000, longLetter: null,
    letters: [], postcards: [], charged: [], refunded: [], specs: [], rejectAll: null, noAnswer: false, testEnv: false,
    emails: [], emailResult: { success: true },
  });
  pieceStatuses.length = 0;
});

describe("nobody is mailed unless they were picked", () => {
  it.each([[{}], [{ leadIds: [] }], [{ leadIds: null }], [{ leadIds: "all" }]])("refuses %j and mails nobody", async (body) => {
    const r = await send(body);
    expect(r.statusCode).toBe(422);
    expect(S.letters).toEqual([]);
    expect(S.charged).toEqual([]);
  });
});

describe("the letter is filled from the lead", () => {
  it("prints this lead's own facts, in paragraphs, with the lead's words escaped", async () => {
    S.leads.set(11, lead(11, { firstName: "Ana <b>", lastName: "O'Neil & Co" }));
    const r = await send({ leadIds: [11] });
    expect(r.body.piecesQueued).toBe(1);
    const [html] = S.letters;
    expect(html).toContain("Ana &lt;b&gt;");
    expect(html).toContain("&amp; Co");
    // Two paragraphs, and "County" is not said twice.
    expect(html.match(/<p>/g)).toHaveLength(2);
    expect(html).toContain("Your Llano County land.<br>");
    expect(html).not.toMatch(/\{\{|<b>/);
  });

  it("a letter written as HTML is printed as written", async () => {
    S.campaign.content = "<div style=\"color:red\"><p>Hi {{firstName}}</p></div>";
    await send({ leadIds: [11] });
    expect(S.letters).toEqual(['<div style="color:red"><p>Hi Ana</p></div>']);
  });

  it("a postcard fills both sides", async () => {
    S.campaign.subject = "Parcel {{apn}}\nin {{state}}";
    await send({ leadIds: [11], pieceType: "postcard_4x6" });
    expect(S.postcards[0].front).toContain("Hello Ana Ruiz");
    // The state the land is in, not the one the mail goes to.
    expect(S.postcards[0].back).toContain("Parcel R-100<br>");
    expect(S.postcards[0].back).toContain("in TX");
  });

  it("the built-in mail template goes out once its [blanks] are replaced, and is refused before that", async () => {
    S.campaign.content = template.content;
    const refused = await send({ leadIds: [11] });
    expect(refused.statusCode).toBe(400);
    expect(refused.body.details.placeholders).toContain("[Your Name]");
    expect(refused.body.message).toContain("If you meant to print the brackets, use ( ) instead.");
    expect(S.charged).toEqual([]);

    S.campaign.content = template.content.replace(/\[[^\]]+\]/g, "Pat");
    const sent = await send({ leadIds: [11] });
    expect(sent.body.piecesQueued, JSON.stringify(sent.body)).toBe(1);
    expect(S.letters[0]).not.toMatch(/\{\{|\[|offerAmount/);
  });

  it("a lead missing a fact the letter uses is left out by name and not charged", async () => {
    S.leads.set(12, lead(12, { firstName: "Bo", lastName: "Tran", county: null }));
    S.leads.set(13, lead(13, { firstName: null, lastName: null }));
    const r = await send({ leadIds: [11, 12, 13] });
    expect(S.letters).toHaveLength(1);
    expect(S.charged).toEqual([125]);
    expect(r.body.leftOut).toEqual([
      { reason: "Missing from the lead: county", count: 1, leads: ["Bo Tran"] },
      { reason: expect.stringMatching(/^Missing from the lead: .*name/), count: 1, leads: ["Unnamed lead"] },
    ]);
    expect(r.body.message).toContain("1 mailed. 2 left out");
  });
});

describe("the result says what happened", () => {
  it("names every reason somebody was passed over", async () => {
    S.held = { recentlyMailed: [12], doNotContact: [13] };
    S.leads.set(14, lead(14, { zip: null }));
    const r = await send({ leadIds: [11, 12, 13, 14, 99] });
    expect(r.body.piecesQueued).toBe(1);
    expect(Object.fromEntries(r.body.leftOut.map((l: { reason: string; count: number }) => [l.reason, l.count]))).toEqual({
      "No complete mailing address": 1,
      "No longer in your leads": 1,
      "Asked not to be mailed": 1,
      "Already mailed in the last 90 days": 1,
    });
  });

  it("everyone left out is an answer with reasons, not a success", async () => {
    S.held = { recentlyMailed: [11], doNotContact: [] };
    const r = await send({ leadIds: [11] });
    expect(r.statusCode).toBe(409);
    expect(r.body.leftOut).toEqual([{ reason: "Already mailed in the last 90 days", count: 1, leads: ["Ana Ruiz"] }]);
    expect(S.charged).toEqual([]);
  });

  it("zero sent is not a success", async () => {
    S.rejectAll = "to.address_line1 is undeliverable";
    const r = await send({ leadIds: [11, 12] });
    expect(r.body).toMatchObject({ success: false, piecesQueued: 0 });
    expect(r.body.message).toMatch(/^Nothing was mailed/);
    expect(r.body.leftOut).toEqual([{ reason: "Not mailed: the mail service refused the address", count: 2, leads: ["Ana Ruiz", "Ana Ruiz"] }]);
    expect(S.refunded).toEqual([125, 125]);
  });

  it("a mail service's own text never reaches the customer", async () => {
    S.rejectAll = "insert into mail_jobs failed: LOB_LIVE_API_KEY acct_991";
    const r = await send({ leadIds: [11] });
    expect(r.body.leftOut).toEqual([{ reason: "Not mailed: the mail service refused this piece", count: 1, leads: ["Ana Ruiz"] }]);
    expect(JSON.stringify(r.body)).not.toMatch(/LOB_LIVE|mail_jobs|acct_991/);
  });

  it("a mail service that never answered is not reported as nothing mailed", async () => {
    S.noAnswer = true;
    const r = await send({ leadIds: [11] });
    expect(r.body).toMatchObject({ success: false, piecesQueued: 0, piecesUnconfirmed: 1 });
    expect(r.body.message).toMatch(/^No piece was confirmed as mailed/);
    expect(r.body.leftOut[0].reason).toContain("may have been mailed");
    expect(S.refunded).toEqual([]);
  });

  it("a test mailing does not count as sent, so the campaign can still be edited", async () => {
    S.testEnv = true;
    const r = await send({ leadIds: [11] }, { organization: { id: 5, settings: { mailMode: "test" } } });
    expect(r.body).toMatchObject({ success: true, isTestMode: true });
    expect(pieceStatuses).toEqual([TEST_MAIL_PIECE_STATUS]);
    // A piece saved as a test is never counted on the campaign (campaignMailSurvivesARestart.realdb).
  });
});

describe("the price is the one the send charges", () => {
  it("own-key mail needs no credits, even with none", async () => {
    S.lane = "own_account";
    S.purchased = 0;
    const r = await estimate({ leadIds: [11, 12] });
    expect(r.body).toMatchObject({ lane: "own_account", totalCost: 0, purchasedCredits: null, hasEnoughCredits: true, recipientCount: 2, refusal: null });
    await send({ leadIds: [11, 12] });
    expect(S.charged).toEqual([]);
  });

  it("house mail compares purchased credits only, whatever the org's balance says", async () => {
    S.purchased = 200;
    const r = await estimate({ leadIds: [11, 12] }, { organization: { id: 5, settings: { mailMode: "live" }, creditBalance: "999999" } });
    expect(r.body).toMatchObject({ lane: "house", perPieceCost: 125, totalCost: 250, purchasedCredits: 200, hasEnoughCredits: false, creditsNeeded: 50 });
  });

  it("the quote and the charge agree, for the same people", async () => {
    S.held = { recentlyMailed: [12], doNotContact: [] };
    const quote = await estimate({ leadIds: [11, 12, 13] });
    const sent = await send({ leadIds: [11, 12, 13] });
    expect(S.charged).toEqual([quote.body.totalCost]);
    expect(quote.body.recipientCount).toBe(sent.body.piecesQueued);
    expect(quote.body.leftOut).toEqual(sent.body.leftOut);
  });

  it("a refused lane and unsendable copy are said before the send", async () => {
    S.lane = "refused";
    expect((await estimate({ leadIds: [11] })).body.refusal).toBe("Add your return address first.");
    S.campaign.content = "Hi [Your Name]";
    expect((await estimate({ leadIds: [11] })).body.refusal).toContain("[Your Name]");
  });

  it("test mode is quoted at nothing", async () => {
    const r = await estimate({ leadIds: [11] }, { organization: { id: 5, settings: { mailMode: "test" } } });
    expect(r.body).toMatchObject({ isTestMode: true, totalCost: 0, hasEnoughCredits: true });
  });

  it("the longest letter sets the price, and one that still costs more is held back and refunded", async () => {
    S.leads.set(12, lead(12, { firstName: "Maximiliana Alexandrina" }));
    await estimate({ leadIds: [11, 12] });
    expect(S.specs[0].file).toContain("Maximiliana");

    // Shorter to write but longer to print: only the per-lead check sees it.
    S.leads.set(13, lead(13, { firstName: "Wide" }));
    S.longLetter = "Wide";
    const r = await send({ leadIds: [12, 13] });
    expect(S.letters).toHaveLength(1);
    expect(S.refunded).toEqual([125]);
    expect(r.body.leftOut[0].reason).toContain("costs more than the price shown");
  });

  it("the credit figures and the two count-only previews ask the same rule", async () => {
    S.purchased = 200;
    const check = await call("post", "/api/campaigns/:id/pre-send-check", { leadIds: [11, 12], pieceType: "letter_1_page" });
    expect(check.body.creditBurn).toMatchObject({ requiredCents: 250, balanceCents: 200, lettersOfRunway: 1, willFallShort: true, shortfallLead: { id: 12 } });
    const cost = await call("get", "/api/campaigns/:id/estimate-cost", undefined, { query: { pieceType: "letter_1_page", recipientCount: "2" } });
    expect(cost.body).toMatchObject({ totalCost: 2.5, currentBalance: 2, canAfford: false, creditsNeeded: 0.5 });
    const counted = await call("post", "/api/direct-mail/estimate", { pieceType: "letter_1_page", recipientCount: 2 });
    expect(counted.body).toMatchObject({ lane: "house", totalCost: 250, purchasedCredits: 200, hasEnoughCredits: false, recipientCount: 2 });
    S.lane = "own_account";
    const own = await call("post", "/api/campaigns/:id/pre-send-check", { leadIds: [11] });
    expect(own.body.creditBurn).toMatchObject({ usingOrgLobCredentials: true, requiredCents: 0, willFallShort: false });
  });
});

describe("Send test email", () => {
  beforeEach(() => {
    S.campaign = { id: 3, name: "Internal name", type: "email", subject: "About {{county}} County", content: "Hi {{firstName}},\n\nLine one\nline two" };
  });

  it("sends the real subject, filled and marked as a test", async () => {
    const r = await testSend();
    expect(r.body.success).toBe(true);
    expect(S.emails).toHaveLength(1);
    expect(S.emails[0]).toMatchObject({ to: "me@example.com", subject: "[TEST] About Sample County", html: "<p>Hi Sam,</p>\n<p>Line one<br>line two</p>" });
  });

  it("reports a refusal as a refusal, with the reason", async () => {
    S.emailResult = { success: false, error: "Your address is on the suppression list." };
    const r = await testSend();
    expect(r.statusCode).toBe(400);
    expect(r.body.message).toContain("was not sent. Your address is on the suppression list.");
  });

  it("refuses what the real send would refuse", async () => {
    S.campaign.content = "Hi {{firstName}}, from [Your Name]";
    const r = await testSend();
    expect(r.statusCode).toBe(400);
    expect(S.emails).toEqual([]);
  });
});
