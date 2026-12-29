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
    "Don't call me until Monday",
    "Please don't call before 5",
    "Do not call me at work",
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
  for (const unit of ["stop calling me and ", "stop sending me letters and ", "do not call me or ", "no more calls , ", "remove me from your ", "stop "]) {
    const text = unit.repeat(Math.ceil(20_000 / unit.length));
    const started = performance.now();
    channelStopRequests(email(text));
    expect(performance.now() - started, unit).toBeLessThan(500);
  }
});
