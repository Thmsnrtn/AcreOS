/**
 * A dollar amount written out in words, for a blind-offer letter.
 *
 * The letter states its price twice: once in words, once in figures. When the
 * two disagree, the words are commonly read as the price, so they must agree to
 * the dollar at every amount. The old version rounded to a tenth of a million
 * at $1M and above ("1.3 million dollars" for $1,250,000) and mixed digits into
 * the words below it.
 */

const ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES = ["", "thousand", "million", "billion"];

/** 1–999 in words. */
function groupInWords(n: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (hundreds > 0) parts.push(`${ONES[hundreds]} hundred`);
  if (rest > 0 && rest < 20) parts.push(ONES[rest]);
  else if (rest >= 20) parts.push(rest % 10 === 0 ? TENS[rest / 10] : `${TENS[Math.floor(rest / 10)]}-${ONES[rest % 10]}`);
  return parts.join(" ");
}

/**
 * "twelve thousand four hundred eighty dollars" for 12480. Rounds to the whole
 * dollar, the same way the letter's figure does. Throws on an amount that has
 * no wording here rather than printing an approximate one.
 */
export function dollarsInWords(amount: number): string {
  const whole = Math.round(amount);
  if (!Number.isFinite(whole) || whole < 0 || whole >= 1_000 ** SCALES.length) {
    throw new RangeError(`No wording for a dollar amount of ${amount}`);
  }
  if (whole === 0) return "zero dollars";
  const groups: string[] = [];
  for (let rest = whole, scale = 0; rest > 0; rest = Math.floor(rest / 1000), scale++) {
    const group = rest % 1000;
    if (group > 0) groups.unshift([groupInWords(group), SCALES[scale]].filter(Boolean).join(" "));
  }
  return `${groups.join(" ")} ${whole === 1 ? "dollar" : "dollars"}`;
}
