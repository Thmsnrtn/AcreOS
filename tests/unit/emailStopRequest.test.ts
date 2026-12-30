/**
 * Which emailed replies ask an organization to stop emailing. The answer is
 * acted on for good (nobody at the organization can undo it), so ordinary land
 * talk, our own quoted footer and automatic replies must never read as one.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { emailStopRequest, ownHtml } from "../../server/services/emailStopRequest";
import { htmlToPlainText } from "../../server/services/esign/sealedDocumentPdf";

const asked = (text: string, over: { from?: string; subject?: string } = {}) =>
  emailStopRequest({ from: "seller@example.test", subject: "Re: your land in Mohave County", text, ...over }) !== null;

const FOOTER = "You are receiving this email because you are a contact in our CRM system.\nUnsubscribe from marketing emails";

describe("a clear request to stop", () => {
  it.each([
    "stop",
    "STOP!!",
    "Stop please",
    "Unsubscribe",
    "unsubscribe me",
    "Please un-subscribe",
    "Stop. I'm not selling.",
    "Cancel",
    "REMOVE",
    "Please remove me.",
    "take me off your list",
    "Hi Bob,\n\nPlease take me off of your mailing list.\n\nThanks,\nPat",
    "Take us off this list please",
    "Please remove my name from your database",
    "Remove my email address from your list.",
    "You didn’t remove me from your list like I asked",
    "Stop emailing me",
    "please stop e-mailing me about my property",
    "If you don't stop emailing me I will report you",
    "I told you before, stop emailing me.",
    "Stop calling and emailing me",
    "Stop contacting me!",
    "Quit sending me these emails",
    "stop sending me offers",
    "How do I stop getting these emails?",
    "Please stop all contact",
    "How do I unsubscribe?",
    "I would like to unsubscribe from this",
    "Opt out",
    "please opt me out",
    "I want to opt out of these emails",
    "Do not contact me again",
    "Don't email me anymore",
    "Never contact me again",
    "I'm not interested, please do not email me.",
    "I do not want any more emails from you",
    "I don't want to be contacted",
    "I no longer wish to receive your emails.",
    "No more emails please",
    "Put me on your do not contact list",
    "Leave me alone",
    "I have told your company three times now that this land is not for sale. Please take\nme off your list.",
    "Not selling. Take me off your list.\n\nOn Mon, Dec 21, 2026 at 3:04 PM Acme Land <inbox+1-ab@replies.example.test>\nwrote:\n> Do you still own it?",
    // They answered underneath our message.
    `On Mon, Dec 21, 2026, Acme Land wrote:\n> Do you still own it?\n> Unsubscribe from marketing emails\n\nTake me off your list`,
  ])("%j", (text) => {
    expect(asked(text)).toBe(true);
  });

  it("an empty email with it as the subject they typed", () => {
    expect(asked("", { subject: "Unsubscribe" })).toBe(true);
    expect(asked("Sent from my iPhone", { subject: "STOP" })).toBe(true);
  });

  it("gives back the sentence, for the record", () => {
    expect(emailStopRequest({ from: "a@b.test", text: "Hello.\nPlease take me off your list. Thanks." })).toBe("Please take me off your list");
  });
});

describe("not a request", () => {
  it.each([
    "",
    "I'm not going to stop you, make an offer",
    "stop by the house Tuesday",
    "Can you stop by Friday?",
    "I can't stop thinking about selling",
    "Please don't stop emailing me",
    "Don't take me off your list",
    "I don't want to be removed from your list",
    "I'll stop emailing you if I don't hear back",
    "Once we close I will take my name off your list myself",
    "I hit unsubscribe by accident, I do want to talk",
    "The fence line runs to the road's end. Quit claim deed is fine",
    "The lease starts in May, and when it would cancel, end, or renew is up to me",
    "Take my name off the title and we have a deal",
    "Remove me from the deed first",
    "Remove the trailer before closing",
    "I'd opt out of the HOA if I could",
    "Not interested at that price",
    "No thanks",
    "Yes, I still own it.",
    "Don't email me the contract, mail it",
    "Do not contact me until I have talked to my brother",
    "Please don't contact me before Friday",
    "Don't contact me unless you can pay 40k",
    // For a while, not for good: a person has to read these.
    "Stop emailing me until June",
    "Please stop contacting me until after the holidays",
    "No more emails until June please",
    "Take me off your list until June",
    "I do not want to receive less than 40k",
    // About other channels: an emailed stop is for email only.
    "Stop calling me, email is better",
    "Please stop texting me",
    "Don't call me, just email",
    "Take me off your calling list",
    "Stop mailing me letters",
    // Our own message, quoted in each way mail programs quote.
    `Yes, I still own it.\n\n> ${FOOTER.replace(/\n/g, "\n> ")}`,
    `Yes, I still own it.\n\nOn Mon, Dec 21, 2026 at 3:04 PM Acme Land <a@b.test> wrote:\n\n${FOOTER}`,
    `Yes, I still own it.\n\nOn Mon, Dec 21, 2026 at 3:04 PM Acme Land and Cattle Company\n<a@b.test> wrote:\n\n${FOOTER}`,
    `Yes, I still own it.\n\n-----Original Message-----\nFrom: Acme\n\n${FOOTER}`,
    `Yes, I still own it.\n________________________________\nFrom: Acme <a@b.test>\nSent: Monday\n\n${FOOTER}`,
    `Sí, todavía es mío.\n\nEl lun, 21 dic 2026 a las 15:04, Acme (<a@b.test>) escribió:\n\n${FOOTER}`,
    `Yes, I still own it.\n\n${FOOTER}`,
    "Yes, I still own it.\n\nUnsubscribe <https://app.example.test/u/abc>",
    // Their own signature.
    "Call me.\n\n-- \nPat Seller, Realtor\nUnsubscribe from my newsletter",
  ])("%j", (text) => {
    expect(asked(text)).toBe(false);
  });

  it("our own subject coming back", () => {
    expect(asked("", { subject: "Re: Unsubscribe" })).toBe(false);
  });

  it("an automatic reply, whatever it says", () => {
    expect(asked("I am out of the office. Please do not email me.")).toBe(false);
    expect(asked("This is an automated message. Please do not contact us.")).toBe(false);
    expect(asked("This mailbox is no longer monitored. Unsubscribe")).toBe(false);
    expect(asked("Please stop emailing me", { subject: "Automatic reply: your land" })).toBe(false);
    expect(asked("Please stop emailing me", { subject: "Undeliverable: your land" })).toBe(false);
    expect(asked("stop", { from: "MAILER-DAEMON@mail.example.test" })).toBe(false);
    expect(asked("stop", { from: "no-reply@example.test" })).toBe(false);
  });

  it("reads a very long email quickly", () => {
    const started = performance.now();
    for (const piece of ["stop ", "on ", "a@", "take me off your ", "don't want to "]) asked(piece.repeat(400_000 / piece.length));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  // Without the clean-up in ownHtml each of these took seconds, and the server does nothing else meanwhile.
  it.each([
    ["a tag that never closes, repeated", "<".repeat(50_000)],
    ["a named tag that never closes, repeated", "<p ".repeat(16_600)],
    ["one tag full of spaces", `<${" ".repeat(49_999)}`],
    ["a long run of spaces", `${" ".repeat(49_999)}x`],
    ["the same, with a closed tag after it", `${"<".repeat(25_000)}${" ".repeat(24_000)}<p>x</p>`],
  ])("reads HTML quickly: %s", (_shape, html) => {
    const once = () => {
      const started = performance.now();
      htmlToPlainText(ownHtml(html));
      return performance.now() - started;
    };
    expect(Math.min(once(), once(), once())).toBeLessThan(300);
  });

  it("the clean-up keeps the words and the line breaks", () => {
    expect(htmlToPlainText(ownHtml("<body><p>Price  &lt;  $5,000?</p>\n<div>Please   stop\nemailing me.</div>Thanks"))).toBe("Price < $5,000?\n\nPlease stop emailing me.\nThanks");
  });
});
