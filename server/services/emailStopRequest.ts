/**
 * Did the person who wrote this email ask us to stop emailing them?
 *
 * Read only from their own first lines: our message is usually quoted below,
 * with an unsubscribe line in it. An automatic reply is never a request.
 *
 * Stricter than the rule for a text (tcpaCompliance.detectOptKeyword), because
 * an email is prose, and nobody at the organization can undo this. It counts
 * wording about EMAIL or about all contact. "Stop calling me", "take me off
 * your calling list" and "stop mailing me letters" are about other channels.
 */
import { hasStopClause } from "./tcpaCompliance";

/** Enough for anyone's own words, and a bound on what the patterns below read. */
const MAX_CHARS = 20_000;
const FIRST_LINES = 10;
/** A line this long that is followed by another was wrapped by the mail program. */
const WRAPPED_AT = 60;

const AUTOMATIC_SENDER = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)(?=[@+._-])/i;
const AUTOMATIC_SUBJECT =
  /\b(auto(matic|mated)?[ -]?(reply|response)|out of (the )?office|undeliver(able|ed)|delivery (status|failure|has failed)|mail delivery|returned mail|failure notice)\b/i;
const AUTOMATIC_WORDS =
  /\b(this is an auto(matic|mated)|auto(matic|mated)?[ -]?(reply|response)|out of (the )?office|(mailbox|inbox|address|account) is (not|no longer) (being )?(monitored|in use|active))\b/i;

/** Where the person's own words end: a quoted message, or their signature. */
const OWN_WORDS_END = [
  /^\s*>/,
  /\bwrote:\s*$/i,
  // The same line in another language: "Le 21 déc. 2026, Acme <a@b.com> a écrit :"
  /\S@\S.{0,300}:\s*$/,
  /^\s*-{2,}\s*(original|forwarded) message/i,
  /^\s*begin forwarded message/i,
  /^\s*_{10,}\s*$/,
  /^\s*\*?from:/i,
  /^\s*--\s*$/,
  /^\s*(sent from (my|yahoo|mail|outlook)|get outlook for)\b/i,
  // Our own footer, from a mail program that quotes without marking it.
  /^\s*(you are receiving this email because|unsubscribe\b.*\bfrom marketing emails)/i,
];

function untilTheirWordsEnd(lines: string[]): string[] {
  const end = lines.findIndex((line, i) => {
    if (OWN_WORDS_END.some((re) => re.test(line))) return true;
    // "On Mon, Dec 21, 2026, Acme Land <a@b.com>" with "wrote:" on the next line.
    return /^\s*on\b/i.test(line) && /\bwrote:\s*$/i.test(lines[i + 1] ?? "");
  });
  return end === -1 ? lines : lines.slice(0, end);
}

function ownFirstLines(text: string): string[] {
  const lines = text.slice(0, MAX_CHARS).split(/\r?\n/);
  let own = untilTheirWordsEnd(lines);
  if (!own.some((line) => line.trim())) {
    // Nothing above the quoted message: they answered underneath it.
    const lastQuoted = lines.findLastIndex((line) => /^\s*>/.test(line));
    own = lastQuoted === -1 ? [] : untilTheirWordsEnd(lines.slice(lastQuoted + 1));
  }
  const joined: string[] = [];
  let open = false;
  for (const raw of own) {
    const line = raw.trim();
    if (open && line) joined[joined.length - 1] += ` ${line}`;
    else if (line) joined.push(line);
    open = line.length >= WRAPPED_AT;
  }
  // A line with a web address is our own footer that lost its quote marks.
  return joined.slice(0, FIRST_LINES).filter((line) => !/https?:|www\./i.test(line));
}

const MAIL = "(?:e-?mails?|messages?|spam|junk|solicitations?|correspondence|newsletters?)";
const LIST = `(?:\\s+(?:from|off|of|your|the|this|that|these|any|all|e-?mail|mailing|contact|marketing|distribution|future|further)){0,6}\\s+(?:lists?|mailings?|database|${MAIL})\\b`;
const MINE = "(?:me|us|this (?:e-?mail|address|e-?mail address)|my (?:name|e-?mail|address|e-?mail address|info|information|contact info|contact information|property|land))";
/** What may follow "do not email me": the end, or a word that does not turn it into something narrower ("the contract"). */
const DONE = "\\s*(?:$|,|\\b(?:please|pls|again|any ?more|any longer|ever|further|now|immediately|asap|about|and|or|thanks?|thank you|forever|going forward|in the future|at this address)\\b)";

const REQUESTS = [
  `\\b(?:stop|quit|cease)\\s+(?:(?:calling|texting)(?: me)?(?: ,)?\\s+(?:and|or)\\s+)?(?:e-?mailing|messaging|contacting|spamming|soliciting|bothering|harassing|pestering|bugging)(?:\\s+(?:me|us|this address)\\b|${DONE})`,
  `\\b(?:stop|quit|cease)\\s+(?:sending|receiving|getting)(?:\\s+(?:me|us|out|any|all|these|those|this|your|more|further|unsolicited|unwanted|marketing|the)){0,4}\\s+(?:${MAIL}|offers?|stuff)\\b`,
  `\\b(?:stop|quit|cease)\\s+sending(?:\\s+(?:me|us))?\\s+(?:these|this|them)${DONE}`,
  `\\b(?:stop|cease)(?:\\s+(?:all|any|these|the|your|with|further|future)){0,3}\\s+(?:${MAIL}|contact|communications?)\\b`,
  `\\b(?:remove|delete|drop|take|get)\\s+${MINE}${LIST}`,
  `\\b(?:remove|take)\\s+(?:me|us)(?:\\s+off)?\\s*(?:$|,|\\b(?:please|pls|now|immediately|asap|thanks?|thank you)\\b)`,
  `^(?:please\\s+)?remove(?:\\s+please)?$`,
  `\\bun-?subscribe\\b`,
  `\\bopt\\s+(?:me|us)\\s+out\\b`,
  `\\bopt(?:ing)?[ -]?out\\b(?:$|\\s*,|\\s+(?:please|of\\s+(?:(?:your|these|this|all|any|the|future|further|receiving)\\s+){1,3}(?:lists?|mailings?|${MAIL}|contact|communications?)))`,
  `\\b(?:do not|don't|dont|never)\\s+(?:ever\\s+)?(?:contact|e-?mail|message|write|bother)\\s+(?:to\\s+)?(?:me|us|this address)${DONE}`,
  `\\b(?:do not|don't|dont|no longer)\\s+(?:want|wish|care)\\s+(?:to\\s+(?:receive|get)\\s+)?(?:(?:more|any|further|your|these|this|such|future|marketing)\\s+){0,3}${MAIL}\\b`,
  `\\b(?:do not|don't|dont|no longer)\\s+(?:want|wish|care)\\s+(?:you\\s+)?to\\s+(?:be\\s+(?:contacted|e-?mailed)|(?:contact|e-?mail)\\s+(?:me|us))${DONE}`,
  `^(?:please\\s+)?no\\s+(?:more|further)\\s+(?:${MAIL}|contact)\\b`,
  `\\b(?:put|add)\\s+(?:me|us|my (?:name|e-?mail))\\s+(?:on|to)\\s+(?:your|the)\\s+(?:do[ -]not|no)[ -](?:contact|e-?mail)\\b`,
  `\\bleave\\s+(?:me|us)\\s+alone\\b`,
].map((source) => new RegExp(source));

/** The same words saying something else. */
const NOT_A_REQUEST = [
  // "Please don't take me off your list". "You didn't take me off your list" is a request.
  /(?<!\byou (?:still |just )?)\b(?:do not|don't|dont|did not|didn't|not|never)\s+(?:(?:want|wish|mean|need|going|trying|asking)\s+)?(?:for\s+)?(?:you\s+)?(?:to\s+)?(?:be\s+)?(?:stop|quit|cease|remove|delete|drop|take|un-?subscribe|opt)\b/,
  // "I'll stop emailing", "we should take my name off the list".
  /\b(?:i|we|he|she|they)(?:'ll| will| would| should| can| could| might| must)\s+(?:\w+\s+)?(?:stop|quit|cease|remove|delete|drop|take|un-?subscribe|opt)\b/,
  /\b(?:by accident|by mistake|accidentally)\b/,
];

/** After the request, a limit or a condition leaves the door open: a person has to read it. */
const LIMITED = /\b(?:until|till|before|unless|at (?:my )?(?:work|office))\b/;

const plain = (sentence: string) =>
  sentence
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/[,:()\u2013\u2014]/g, " , ")
    .replace(/[^a-z0-9',\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function asksToStop(sentence: string, isWholeMessage: boolean): boolean {
  // "Cancel", "end" and "quit" are requests on their own, not inside a letter.
  if (hasStopClause(sentence) && ((isWholeMessage && sentence.split(/\s+/).length <= 3) || !/\b(cancel|end|quit)\b/i.test(sentence))) return true;
  const words = plain(sentence);
  if (NOT_A_REQUEST.some((re) => re.test(words))) return false;
  return REQUESTS.some((re) => {
    const at = words.search(re);
    return at !== -1 && !LIMITED.test(words.slice(at));
  });
}

/** The part of an HTML email above the message it quotes, without its style sheet. */
export function ownHtml(html: string): string {
  const body = html.slice(Math.max(0, html.search(/<body\b/i)));
  const quoted = body.search(/<blockquote\b|class="?(?:gmail_quote|yahoo_quoted|moz-cite-prefix)|id="?(?:appendonsend|divRplyFwdMsg|mail-editor-reference-message-container)/i);
  const own = (quoted === -1 ? body : body.slice(0, body.lastIndexOf("<", quoted))).slice(0, 50_000);
  // Anyone can write this, and the tag patterns in htmlToPlainText take seconds
  // on a long run of spaces or on "<" that is never closed. Leave them neither.
  const lastClose = own.lastIndexOf(">") + 1;
  return (own.slice(0, lastClose) + own.slice(lastClose).replace(/</g, " ")).replace(/\s+/g, " ").replace(/<(?![a-z/!])/gi, " ");
}

/** The sentence in which they asked us to stop, or null when they did not. */
export function emailStopRequest(email: { from: string; subject?: string; text: string }): string | null {
  const subject = email.subject?.trim() ?? "";
  if (AUTOMATIC_SENDER.test(email.from.trim()) || AUTOMATIC_SUBJECT.test(subject)) return null;
  const lines = ownFirstLines(email.text);
  if (AUTOMATIC_WORDS.test(lines.join(" "))) return null;

  const sentences = lines.flatMap((line) => line.split(/[.!?;]+/)).map((s) => s.trim()).filter(Boolean);
  const asked = sentences.find((s) => asksToStop(s, sentences.length === 1));
  if (asked) return asked;
  // An empty email whose subject they typed themselves. "Re: ..." is ours.
  return sentences.length === 0 && !/^(re|fwd?|aw|sv)\s*:/i.test(subject) && asksToStop(subject, true) ? subject : null;
}
