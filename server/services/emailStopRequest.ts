/**
 * Did the person who wrote this email ask us to stop emailing them?
 *
 * Read only from their own first lines: our message is usually quoted below,
 * with an unsubscribe line in it. An automatic reply is never a request.
 *
 * Stricter than the rule for a text (tcpaCompliance.detectOptKeyword), because
 * an email is prose, and nobody at the organization can undo this.
 * `emailStopRequest` counts wording about EMAIL or about all contact.
 * `channelStopRequests` reads the same words for "stop calling me", "take me
 * off your calling list" and "stop mailing me letters", which are about calls
 * and texts, or letters.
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
  // "Why did you stop calling?"
  /\b(?:did|have|has|had)\s+(?:you|they|he|she)\s+(?:\w+\s+)?(?:stop|quit|cease)\b/,
];

/**
 * "You never call me back" complains that nobody did: "you" is who did not call. In "I told you do not call me"
 * and "thank you, don't call me" it is who is being asked, so "you" counts only where a clause can begin.
 */
const COMPLAINT =
  /(?:\b(?:they|he|she)|(?:^|, |\b(?:and|but|so|or|because|since|if|when|that|why|do|come|guess|see|(?<!don't |do not )know|think|thought|well|though|although|while|as|yet) )you)(?: (?:guys|people|all|folks|still|just|really|always))? $/;
/** "I told you, you do not call me" repeats the request. "I told you I would sell but you never call me back" complains. */
const REPEATED = /\b(?:(?:told|tell|telling|asked|asking|warned|warning) you|said|saying)\b/;
/** "You do not call me" can be a request or a complaint, so it is recorded. "Because you don't call me", "you still don't call me" and "you don't call me back" cannot. */
const COULD_BE_AN_ORDER = /(?:^|, |\band )you(?: (?:guys|people|all|folks|just))? $/;
/** Words that tell somebody what to do: "you never call me, please", "you never call me or I will sue". */
const AN_ORDER = /\bagain\b|\b(?:me|us)(?: ,)? (?:please|pls|ever|thanks|thank you|or (?:i|i'll|my|any\w*|else))\b/;
/** "If you stop calling me I might sell". "I'd like it if you stop calling" is a request. */
const CONDITION = /^(?:(?:and|but|so|or|ok|okay|well|maybe|perhaps) )?(?:if|once) you $/;
function saysSomethingElse(words: string, at: number): boolean {
  const before = words.slice(0, at);
  const from = words.slice(at);
  if (CONDITION.test(before)) return true;
  if (!/^(?:never|do not|don't|dont)\b/.test(from) || AN_ORDER.test(from) || !COMPLAINT.test(before)) return false;
  if (/\b(?:me|us) back\b(?! off)/.test(from)) return true;
  return !REPEATED.test(before) && (from.startsWith("never") || !COULD_BE_AN_ORDER.test(before));
}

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
    return at !== -1 && !LIMITED.test(words.slice(at)) && !saysSomethingElse(words, at);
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

export interface EmailToRead {
  from: string;
  subject?: string;
  text: string;
}

/** What a person wrote, sentence by sentence. None for an automatic message. */
function theirSentences(email: EmailToRead): string[] {
  const subject = email.subject?.trim() ?? "";
  if (AUTOMATIC_SENDER.test(email.from.trim()) || AUTOMATIC_SUBJECT.test(subject)) return [];
  const lines = ownFirstLines(email.text);
  if (AUTOMATIC_WORDS.test(lines.join(" "))) return [];
  const sentences = lines.flatMap((line) => line.split(/[.!?;]+/)).map((s) => s.trim()).filter(Boolean);
  if (sentences.length > 0) return sentences;
  // An empty email whose subject they typed themselves. "Re: ..." is ours.
  return subject && !/^(re|fwd?|aw|sv)\s*:/i.test(subject) ? [subject] : [];
}

/** The sentence in which they asked us to stop, or null when they did not. */
export function emailStopRequest(email: EmailToRead): string | null {
  const sentences = theirSentences(email);
  return sentences.find((s) => asksToStop(s, sentences.length === 1)) ?? null;
}

// ── Calls, texts and letters (founder decision 2026-12-28) ───────────────────

const CALLING = "(?:calling|phoning|ringing|telephoning|texting)";
const CALL = "(?:call|phone|ring|telephone|text)";
const CALLS = "(?:(?:phone |cold |sales |robo ?)?calls?|text messages?|texts?|sms)";
const LETTERS = "(?:letters|post ?cards|mailers|fl[iy]ers|(?:snail |postal |physical |paper |junk |direct |regular )?mail)";
const OTHER_VERB = "(?:e-?mail|message|contact|write)(?:ing)?";
const ANY_CHANNEL = `(?:${CALLS}|${LETTERS}|${MAIL})`;
const OR = "(?:\\s*,)?(?:\\s+(?:and|or))?\\s+";
/** "calling me and mailing" / "call, text or mail": the verbs of one request. "Don't call me, mail me" is two. */
const verbs = (verb: string) => `((?:${verb}(?:\\s*,\\s+|(?:\\s+(?:me|us))?(?:\\s*,)?\\s+(?:and|or)\\s+)){0,4}${verb})`;
const nouns = `((?:${ANY_CHANNEL}${OR}(?:(?:your|the|any|more)\\s+)?){0,4}${ANY_CHANNEL})`;
const WHOM = "(?:me|us|(?:this|my|our) (?:(?:phone |cell |home |house |mobile )?number|address|phone|cell|mobile|home|house|property))";
const FEW = "(?:\\s+(?:me|us|out|any|all|these|those|this|your|more|further|with|the|future|unsolicited|unwanted|marketing)){0,4}";
/** After the thing to stop: nothing, or words that do not make it narrower ("the letter to my brother"). */
const ENDS = `(?:${DONE}|\\s+(?:from|at|on|back|to\\s+${WHOM})\\b)`;

const STOP = "(?:stop|quit|cease(?:\\s+and\\s+desist)?(?:\\s+from)?)";
/** Nothing after it, or only a word that asks. "No calls , no letters , nothing" says what never came. */
const ONLY = "\\s*(?:$|,?\\s*(?:please|pls|thanks?|thank you|again|any ?more|ever)\\b|\\s*,\\s*(?:just |only )?(?:e-?mail|write)\\b)";

/** The first group of each holds the channels they named. */
const CHANNEL_REQUESTS = [
  `\\b${STOP}\\s+${verbs(`(?:${CALLING}|mailing|${OTHER_VERB})`)}(?:\\s+${WHOM}\\b|${ENDS})`,
  `\\b(?:do not|don't|dont|never)\\s+(?:ever\\s+)?${verbs(`(?:${CALL}|mail|${OTHER_VERB})`)}\\s+${WHOM}${ENDS}`,
  `\\b${STOP}(?:\\s+(?:sending|making|receiving|getting))?${FEW}\\s+${nouns}${ENDS}`,
  `\\b(?:do not|don't|dont|never)\\s+(?:ever\\s+)?send${FEW}\\s+${nouns}${ENDS}`,
  `\\b(?:do not|don't|dont|no longer)\\s+(?:want|wish|care|need)(?:\\s+to\\s+(?:receive|get))?${FEW}\\s+${nouns}${ENDS}`,
  `\\b(?:do not|don't|dont|no longer)\\s+(?:want|wish|care)\\s+(?:you\\s+)?to\\s+(?:be\\s+)?((?:called|phoned|texted|${CALL}\\s+${WHOM}))${ENDS}`,
  `(?:^|, )(?:please\\s+)?no\\s+(?:more|further)\\s+${nouns}${ENDS}`,
  `^(?:please\\s+)?no\\s+((?:${CALLS}${OR}(?:no\\s+)?){0,2}${CALLS})${ONLY}`,
  `^(?:please\\s+)?(?:do not|don't|dont|never)\\s+(?:ever\\s+)?${verbs(CALL)}${ONLY}`,
  `\\b(?:remove|delete|drop|take|get)\\s+(?:me|us|my name|${WHOM})(?:\\s+(?:from|off|of|your|the|this|that|all|any)){0,4}\\s+(call(?:ing)?|phone|text(?:ing)?|sms)\\s+(?:and\\s+\\w+\\s+)?lists?\\b`,
  `\\b(?:remove|delete|lose)\\s+(?:my|this|our)\\s+((?:phone |cell |home |house |mobile )?number)\\b`,
  `\\btake\\s+(?:my|this|our)\\s+((?:phone |cell |home |house |mobile )?number)\\s+(?:off|out of|from)\\b`,
  `\\bon\\s+(?:the|your|a|that)\\s+(?:(?:national|federal|state)\\s+)?do[ -]not[ -](call|text)\\b`,
].map((source) => new RegExp(source));

// A request is set aside only by words that belong to it. "Stop calling me, you
// have called five times today" and "you text and call me all day, stop calling
// me" are plain requests: words elsewhere in the message do not undo them. When
// in doubt it is recorded, since the cost of a miss is a call they asked not to get.

/** Where the reason they give begins: "stop calling me , I am at work". */
const THEIR_REASON = / , (?:(?:and|but|so|because|since) )?(?:you|i|i'm|we|they|it|it's|this|that|my)\b| (?:because|since|or i|before i (?:call|sue|report|file|block|contact)) /;
const PART_OF_DAY = "(?:day|morning|afternoon|evening|night|week|weekend|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
/** Phrases that say when, and nothing else. Whole phrases: from loose words, "I'm sick of this" would pass as "a couple of" and "this week". */
const WHEN =
  "(?: (?:back|later|tomorrow|today|tonight|right now|now|at the moment|instead|please|thanks|thank you" +
  "|(?:(?:until|till|at|after|around|about|by) )?(?:\\d{1,2}(?: \\d\\d)?(?: ?(?:am|pm)| o'clock)?|noon|lunch|dinner|work)" +
  "|in (?:a|an|a few|a couple of|\\d{1,3}) (?:minutes?|hours?|days?|weeks?)" +
  `|(?:(?:until|till|on|this|next|all|in the|for the|for the rest of the) )?${PART_OF_DAY}))*`;
const BUSY_AT =
  "(?:(?:at|in|on) )?(?:(?:the|a|an|my) )?(?:work|home|school|church|class|court|bed|traffic|office|hospital|doctor's?|dentist's?|airport|store|gym|bank|meeting|car|shower|movies?|road|phone|other line|bus|train|plane|call|break|trip|vacation|holiday|way(?: home)?|middle of (?:something|a meeting|dinner|work))";
/** What they are busy with, or when to call instead. Every word is listed, so "I'm sick of you" and "I will call the police" are neither. */
const BUSY =
  `(?:(?:i'm|i am|im|we're|we are) (?:(?:still|just|currently|really|very|a bit) )*(?:driving|busy|working|sleeping|asleep|eating|sick|away|traveling|travelling|out of town|${BUSY_AT})${WHEN}` +
  `|(?:please )?(?:call|try|phone|ring|text)(?: me)?(?: back)?(?= (?:later|tomorrow|tonight|next|after|in|on|at|this)\\b)${WHEN}` +
  `|(?:i'll|i will) call (?:you|back|later|tomorrow|tonight)${WHEN}` +
  `|it's (?:late|early|the middle of the night|not a good time)${WHEN})`;
/** "Don't call me now, I'm at the hospital", but only when that is all it says: "I'm at work and don't call again" is a request. */
const NOT_NOW = new RegExp(`^(?:do not|don't|dont) ${CALL} ${WHOM} now(?:(?: ,)? (?:(?:because|since|as|but|and|while|so) )?${BUSY}){1,3}$`);

const A_NUMBER = "(?:\\d[ ,-]{0,3}){7}";
/** "You call my cell every day" and "call me one more time and I will sue" ask for nothing. */
const OFTEN = "(?!.*\\b(?:again|(?:one|1) more time|once more|another time|every|constantly|all (?:day|night|the time))\\b)";
/** They want a call, and say on which other number. Never read against a request about texts. */
const CALL_ELSEWHERE = new RegExp(
  `\\b(?:new|other|different) (?:(?:phone|cell|home|mobile) )?number(?: , | )(?:is(?: ,)? ?(?:$|${A_NUMBER})|${A_NUMBER})` +
    `|(?:^|, |\\b(?:but|instead|just|please|rather) )(?:just |please )?(?:call|phone|ring) (?:(?:me|us) (?:at|on) (?:(?:, )?${A_NUMBER}|(?:my|the|this) )|my (?:cell|mobile|home|phone|house|new|other)\\b)${OFTEN}`,
);

/** They moved, and say where letters should go instead. */
const NEW_ADDRESS = /\b(?:new address|old address|moved|forward(?:ed|ing)?|p ?o box|send (?:it|them) to)\b/;

export interface ChannelStops {
  /** The words in which they asked for no calls or no texts. */
  phone?: string;
  /** The words in which they asked for no letters. */
  mail?: string;
}

/** Which channels besides email they asked us to stop, in the words they used. */
export function channelStopRequests(email: EmailToRead): ChannelStops {
  const stops: ChannelStops = {};
  const sentences = theirSentences(email);
  const callElsewhere = sentences.some((s) => CALL_ELSEWHERE.test(plain(s)));
  for (const sentence of sentences) {
    const words = plain(sentence);
    if (NOT_A_REQUEST.some((re) => re.test(words))) continue;
    for (const re of CHANNEL_REQUESTS) {
      const found = re.exec(words);
      if (!found || saysSomethingElse(words, found.index)) continue;
      const from = words.slice(found.index);
      if (LIMITED.test(from.split(THEIR_REASON)[0]) || NOT_NOW.test(from)) continue;
      const named = found[1];
      const texts = /\b(?:text|sms)/.test(named);
      if (texts || (/\b(?:call|phon|ring|telephon|number)/.test(named) && !callElsewhere)) stops.phone ??= sentence;
      if (/(?:^|[\s,])(?:mail(?:ing|ers)?|letters|post ?cards|fl[iy]ers)\b/.test(named) && !NEW_ADDRESS.test(words)) stops.mail ??= sentence;
    }
  }
  return stops;
}
