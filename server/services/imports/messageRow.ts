/**
 * One row of an uploaded message history, read or refused.
 *
 * It decides two things nobody can see afterwards: whose words these are, and
 * when they were said. A row that called the customer's own text "Sent" was
 * stored as the seller's, and a row whose date sat under "Date" was stored as
 * said today. So a direction or a date this can't read refuses the row, with
 * the reason, and nothing is assumed.
 */
import { dayStartsAt } from "@shared/dates/periods";
import { hourIn } from "../../utils/quietHours";

export interface MessageRow {
  email: string;
  channel: string;
  body: string;
  direction: "inbound" | "outbound";
  sentAt: Date;
}

/** A row that can't be kept. Its message is ours, written for the customer. */
export class MessageRowError extends Error {}

const COLUMNS = {
  email: ["leademail", "email", "emailaddress", "contactemail"],
  channel: ["channel"],
  body: ["body", "content", "message", "text", "messagebody"],
  direction: ["direction"],
  sentAt: ["sentat", "timestamp", "createdat", "date", "datetime", "datesent", "sentdate"],
} as const;

const RECEIVED = new Set(["inbound", "incoming", "received", "receive", "in"]);
const SENT = new Set(["outbound", "outgoing", "sent", "send", "out"]);
const TEXTS = new Set(["sms", "text", "texts", "textmessage", "mms", "imessage", "txt"]);
const EMAILS = new Set(["email", "emails", "mail"]);

const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const EARLIEST_YEAR = 1990;
const DAY_MS = 86_400_000;

function cell(row: Record<string, string>, names: readonly string[]): string {
  const values = new Map<string, string>();
  for (const [header, value] of Object.entries(row)) {
    const key = plain(header);
    if (!values.get(key)) values.set(key, (value ?? "").trim());
  }
  for (const name of names) {
    const value = values.get(name);
    if (value) return value;
  }
  return "";
}

/** A time written without a zone is the time on the customer's own clock. */
function readTime(raw: string, timeZone: string): Date | null {
  // Phone backups write milliseconds or seconds since 1970. No other bare number is a date: 45000 is a spreadsheet's.
  if (/^\d{13}$/.test(raw)) return new Date(Number(raw));
  if (/^\d{10}$/.test(raw)) return new Date(Number(raw) * 1000);
  if (/^[\d.,]+$/.test(raw)) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  if (/(?:\dz|gmt|utc|\b[ecmp][sd]t|:\d{2}(?:\.\d+)?\s?[+-]\d{2}:?\d{2})\)?$/i.test(raw)) return parsed;
  // A bare ISO day is read as UTC and everything else as this machine's clock.
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const two = (n: number) => String(n).padStart(2, "0");
  const day = dayOnly ? raw : `${parsed.getFullYear()}-${two(parsed.getMonth() + 1)}-${two(parsed.getDate())}`;
  if (dayOnly) return dayStartsAt(day, timeZone);
  const hour = parsed.getHours();
  const at = dayStartsAt(day, timeZone).getTime() + ((hour * 60 + parsed.getMinutes()) * 60 + parsed.getSeconds()) * 1000;
  // The two days a year the clocks change.
  const off = ((hour - hourIn(timeZone, new Date(at)) + 36) % 24) - 12;
  return new Date(at + off * 3_600_000);
}

export function readMessageRow(row: Record<string, string>, opts: { timeZone: string; now: Date }): MessageRow {
  const email = cell(row, COLUMNS.email).toLowerCase();
  if (!email) throw new MessageRowError("No email address, so there is no lead to file it under");
  const body = cell(row, COLUMNS.body);
  if (!body) throw new MessageRowError("The message is empty");

  const way = cell(row, COLUMNS.direction);
  if (!way) throw new MessageRowError('The direction is empty. Say "received" for their message or "sent" for yours');
  const direction = RECEIVED.has(plain(way)) ? "inbound" : SENT.has(plain(way)) ? "outbound" : null;
  if (!direction) throw new MessageRowError(`The direction "${way.slice(0, 40)}" isn't one we know. Say "received" for their message or "sent" for yours`);

  const by = cell(row, COLUMNS.channel);
  if (!by) throw new MessageRowError('The channel is empty. Say "email" or "sms"');
  const channel = TEXTS.has(plain(by)) ? "sms" : EMAILS.has(plain(by)) ? "email" : by.toLowerCase().slice(0, 40);

  const when = cell(row, COLUMNS.sentAt);
  if (!when) throw new MessageRowError("The date is empty. Put when it was sent in a sentAt column");
  const sentAt = readTime(when, opts.timeZone);
  if (!sentAt || sentAt.getUTCFullYear() < EARLIEST_YEAR) {
    throw new MessageRowError(`The date "${when.slice(0, 40)}" can't be read. Write it like 2025-03-14 16:05`);
  }
  if (sentAt.getTime() > opts.now.getTime() + DAY_MS) throw new MessageRowError(`The date "${when.slice(0, 40)}" is in the future`);

  return { email, channel, body, direction, sentAt };
}
