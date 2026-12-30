/**
 * The day-30 activation verdict and the words of its email. Pure: the org's
 * book is read in onboardingAutonomy.ts, and everything said about it on day 30
 * is derived here from that one reading.
 */
import { BRAND_EMAIL } from "@shared/brand";

/** What the org has in its book on day 30. */
export interface Day30Book {
  leadCount: number;
  dealCount: number;
  noteCount: number;
  leaseCount: number;
  propertyCount: number;
}

type Day30Verdict = "active" | "at_risk" | "churned";

export function day30Verdict(book: Day30Book): Day30Verdict {
  if (book.dealCount >= 1 || book.noteCount >= 1 || book.leaseCount >= 1 || book.leadCount >= 5) return "active";
  if (book.leadCount >= 1 || book.propertyCount >= 1) return "at_risk";
  return "churned";
}

/** "3 leads, 1 note" — only what is there, so nobody is told about their zeros. */
export function day30BookLine(book: Day30Book): string {
  const parts: Array<[number, string]> = [
    [book.leadCount, "lead"],
    [book.dealCount, "deal"],
    [book.noteCount, "note"],
    [book.leaseCount, "lease"],
    [book.propertyCount, book.propertyCount === 1 ? "property" : "properties"],
  ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n.toLocaleString("en-US")} ${word}${n === 1 || word.endsWith("ies") ? "" : "s"}`)
    .join(", ");
}

/**
 * The day-30 email. It says only what is true when it is sent: nothing here
 * extends a trial, and the product has no office-hours, extend or referral
 * page, so it offers none of them. A reply is the one next step it names, with
 * the support address beside it for a reader whose reply would not arrive.
 */
export function day30Email(verdict: Day30Verdict, book: Day30Book): { subject: string; body: string } {
  const reach = `Reply to this email or write to ${BRAND_EMAIL.support}`;
  if (verdict === "active") {
    return {
      subject: "30 days in — your RangeMeridian pulse",
      body: `30 days in: ${day30BookLine(book)}. You're using RangeMeridian the way it was meant to be used.\n\n${reach} and tell us what we should fix next.`,
    };
  }
  if (verdict === "at_risk") {
    return {
      subject: "Hey, can we help unblock something?",
      body: `30 days in, you have ${day30BookLine(book)} in RangeMeridian, and we want to know what's blocking you from going further.\n\n${reach} with the one thing that got in the way.`,
    };
  }
  return {
    subject: "Was RangeMeridian the wrong fit? (Open invitation)",
    body: `It's been 30 days and we don't see any activity yet. That's our problem, not yours.\n\n${reach} with one sentence — "wrong tool", "wrong time", "wrong vertical", or "I just got busy" — and we'll respond accordingly.\n\n— the RangeMeridian team`,
  };
}
