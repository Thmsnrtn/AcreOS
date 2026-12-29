/**
 * Which emailed replies ask an organization to stop calls, texts or letters
 * (founder decision 2026-12-28: record it for the channel they named). Nobody
 * at the organization can undo a letter stop, so ordinary land talk and other
 * people's quoted words must never read as one.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { channelStopRequests, emailStopRequest } from "../../server/services/emailStopRequest";

const email = (text: string, over: { from?: string; subject?: string } = {}) => ({ from: "seller@example.test", subject: "Re: your land in Mohave County", text, ...over });
const named = (text: string, over: { from?: string; subject?: string } = {}) => Object.keys(channelStopRequests(email(text, over))).sort().join("+");

describe("calls and texts", () => {
  it.each([
    "Stop calling me",
    "stop calling",
    "Please stop calling my cell.",
    "STOP CALLING ME!!!",
    "If you don't stop calling me I will report you",
    "Quit texting me",
    "stop calling and texting me",
    "Don't call me again.",
    "Do not call or text me",
    "don’t call this number anymore",
    "Never call me again",
    "Don't call me, email me instead",
    "Don't call me, mail me.",
    "Please don't call me at home",
    "Stop the calls",
    "please stop all phone calls",
    "Stop sending me text messages",
    "Don't send me any more texts",
    "I don't want any more calls from you",
    "I do not want to be called",
    "No more phone calls please",
    "Take me off your calling list",
    "Remove me from your call list",
    "Remove my phone number",
    "Remove my number from your list",
    "Take my number off your list",
    "Lose my number",
    "Put me on your do not call list",
    "I am on the national do-not-call registry",
    "No calls please",
    "No calls.",
    "No calls or texts please",
    "No calls, no texts",
    "Do not call, email only",
    "No phone calls. Email only.",
    "Please no calls, thanks",
    "Do not call.",
    "Please don't call anymore",
    "Cease and desist calling me",
    "Cease and desist from calling this number",
    "Not interested, no more calls",
    "Stop calling me right now",
    "Do not call me now or ever again",
    "I would like it if you stop calling me",
    "Appreciate if you stop calling me",
    "I told you stop calling me",
    "I asked you people to stop calling me",
    "Don't call me, text me",
    // Asked about texts, so it counts even though they want a call.
    "Don't text me, call me",
    "Stop texting this number, my new number is 555-0100",
    // The audit of the second version, 2026-12-29: words elsewhere in the message undid a plain request.
    "Stop calling me, you have called five times today",
    "Stop calling me while I'm at dinner",
    "You text and call me all day, stop calling me",
    "Call me one more time and I will sue. Stop calling me.",
    "Stop calling me. My new number is not for you.",
    "Stop calling me, you called twice this week",
    "Stop calling me today",
    "You email and call me every day. Stop calling me.",
    "Don't call me now or in the future",
    "Don't call me now, or ever",
    "Don't call me now",
    "Don't call me now, don't bother calling ever again",
    "I said you never call me again",
    "Stop calling me, you called before",
    "Stop calling me, I am at work",
    "Stop calling me before I call my lawyer",
    "Stop calling me. You keep calling until 9 at night",
    "Stop calling me, you called until 9 at night",
    "Stop calling me. Please call me on my cell again and see what happens.",
    "You call my cell every day, call my house every night. Stop calling me.",
    "I have a new number 2 months old and you found it. Stop calling me.",
    "No calls. Not today, not tomorrow.",
    "I have told your company three times now that this land is not for sale. Please stop\ncalling me.",
    "Not selling. Stop calling me.\n\nOn Mon, Dec 21, 2026 at 3:04 PM Acme Land <a@b.test> wrote:\n> Do you still own it?",
  ])("%j", (text) => {
    expect(named(text)).toBe("phone");
    expect(emailStopRequest(email(text))).toBeNull();
  });
});

describe("letters", () => {
  it.each([
    "Stop mailing me letters",
    "Please stop mailing me.",
    "stop sending me letters",
    "Stop sending letters to my house",
    "quit sending us postcards",
    "Stop the postcards",
    "Don't send me any more mail",
    "Do not mail me anything else. Do not mail me.",
    "I don't want your letters",
    "I no longer want to receive your mailers",
    "No more letters please",
    "No more junk mail",
    "Not interested, no more letters",
    "Don't mail me, call me.",
  ])("%j", (text) => expect(named(text)).toBe("mail"));
});

describe("both", () => {
  it.each([
    "Stop calling me and mailing me",
    "Stop calling, texting and mailing me",
    "Do not call, text or mail me",
    "No more letters or phone calls",
    "Stop the letters and calls",
    "Stop calling me. And stop sending me letters.",
  ])("%j", (text) => expect(named(text)).toBe("mail+phone"));

  it("and email too, when they name it: each reader finds its own channel", () => {
    const text = "Stop calling and emailing me";
    expect(named(text)).toBe("phone");
    expect(emailStopRequest(email(text))).toBe(text);
  });
});

describe("not a request about calls, texts or letters", () => {
  it.each([
    "Stop emailing me",
    "Take me off your list",
    "Unsubscribe",
    "Stop contacting me",
    "Call me tomorrow",
    "Stop by the house and call me",
    "I got your letter. How much are you offering?",
    "Please call me at 555-0100, I don't have your number",
    "Take my number and call me",
    "Here is my number, don't lose it",
    "I never got your letter",
    "Don't send the letter to my brother, he sold his half",
    "Don't send mail to my old address, I moved",
    "Stop sending letters to the old address, use PO Box 12",
    // Only the new-address rule holds these back.
    "No more letters, my new address is 9 Elm St",
    "I have moved so please stop sending mail",
    "Stop mailing me letters, I have a new address",
    "Don't call me until Monday",
    "Please don't call before 5",
    "Do not call me at work",
    // The audit of the first version, 2026-12-28: each of these withdrew their consent.
    "You never call me back",
    "They never call me back",
    "You never call me",
    "you guys never call me, I have been waiting",
    "If you never call me back I'll sell to someone else",
    "You don't call me anymore",
    "You never send me any letters",
    "If you stop calling me I might sell",
    "Maybe if you stop calling me I will think about it",
    "Stop calling this number, my new number is 555-0100",
    "Stop calling this number. My new cell number is 555-0100.",
    "Don't call me at home, call my cell",
    "Stop calling this number, my new number is ...",
    "Stop calling me at home. Please call me on my cell.",
    "Stop calling my house, just call me at (555) 555-0100",
    "Don't call me right now, I'm driving",
    "Stop calling me at work",
    "Stop calling me until Monday",
    "Stop calling me unless you have a real offer",
    "Stop calling me before 9",
    "Do not call this number. Please call me at 555-0100.",
    "Don't call me now, I'm at the hospital",
    "Please don't call me today",
    "Do not call me this week",
    "Do not call me yet",
    "No calls yet",
    "Do not call my husband",
    "If you call me again I'll sue",
    "No mail, no letters, nothing. Are you still interested?",
    "No calls, no letters, nothing from you",
    "Any mail from the county goes to my son",
    "Don't call it a swamp, it's dry land",
    "You can stop calling around, I'm ready to sell",
    "I'll stop calling you about it",
    "Please don't stop calling",
    "Why did you stop calling me?",
    "I don't want a call, an email is fine",
    "I don't want to call the county myself",
    "The county will not mail me a tax bill",
    "Do not mail me the contract, email it",
    "My phone stopped ringing",
    "> Stop calling me",
    "On Mon, Dec 21, 2026 Pat <p@b.test> wrote:\n> stop calling me",
  ])("%j", (text) => expect(named(text)).toBe(""));

  it("nor an automatic reply, a bounce, or our own subject line", () => {
    expect(named("This is an automated reply. Do not call me.")).toBe("");
    expect(named("Stop calling me", { from: "mailer-daemon@example.test" })).toBe("");
    expect(named("", { subject: "Re: stop calling me" })).toBe("");
    expect(named("", { subject: "stop calling me" })).toBe("phone");
  });
});

it("reads a hostile message quickly", () => {
  for (const unit of ["stop calling me and ", "stop sending me letters and ", "do not call me or ", "no more calls , ", "remove me from your ", "stop ", "no calls , ", "cease and desist from ", "you never call me ", "if you ", "new phone number , ", "call me and ", "new number 5, 5, ", "call my cell ", "do not call me now ", "stop calling me , and "]) {
    const text = unit.repeat(Math.ceil(20_000 / unit.length));
    const started = performance.now();
    channelStopRequests(email(text));
    expect(performance.now() - started, unit).toBeLessThan(500);
  }
});

/** An email stop reaches every organization and nobody can undo it, so the same two misreadings matter more there. */
it("a complaint that nobody wrote, or a condition, is not a request to stop email", () => {
  for (const text of ["You never email me", "you guys never contact me", "If you stop emailing me I might sell"]) {
    expect(emailStopRequest(email(text)), text).toBeNull();
  }
  for (const text of ["Never email me again", "I said you never email me again", "I would like it if you stop emailing me", "I told you stop emailing me"]) {
    expect(emailStopRequest(email(text)), text).toBe(text);
  }
});
