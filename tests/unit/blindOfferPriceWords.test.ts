/**
 * A blind-offer letter states its price in words and in figures. They must be
 * the same price, to the dollar.
 *
 * Until 2026-12-21 the words rounded to a tenth of a million at $1M and above:
 * a $1,250,000 offer read "1.3 MILLION DOLLARS ($1.25M)".
 */
import { describe, expect, it } from "vitest";
import { dollarsInWords } from "../../shared/blindOfferWords";

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

/** Reads the words back independently, the way a seller would. Unknown words throw. */
function readBack(words: string): number {
  const tokens = words.replace(/ dollars?$/, "").split(/[ -]/);
  let total = 0;
  let group = 0;
  for (const t of tokens) {
    if (t === "hundred") group *= 100;
    else if (t === "thousand" || t === "million" || t === "billion") {
      total += group * { thousand: 1e3, million: 1e6, billion: 1e9 }[t];
      group = 0;
    } else if (t in UNITS) group += UNITS[t];
    else throw new Error(`"${t}" is not a number word (${words})`);
  }
  return total + group;
}

describe("dollarsInWords", () => {
  it.each([
    [0, "zero dollars"],
    [1, "one dollar"],
    [15, "fifteen dollars"],
    [40, "forty dollars"],
    [100, "one hundred dollars"],
    [999, "nine hundred ninety-nine dollars"],
    [1_000, "one thousand dollars"],
    [1_001, "one thousand one dollars"],
    [3_125, "three thousand one hundred twenty-five dollars"],
    [12_480, "twelve thousand four hundred eighty dollars"],
    [100_000, "one hundred thousand dollars"],
    [1_000_000, "one million dollars"],
    [1_000_007, "one million seven dollars"],
    [1_250_000, "one million two hundred fifty thousand dollars"],
    [99_999_999, "ninety-nine million nine hundred ninety-nine thousand nine hundred ninety-nine dollars"],
  ])("$%d", (amount, words) => {
    expect(dollarsInWords(amount)).toBe(words);
  });

  it("reads back to the same dollar for every amount to $20,000 and a spread to $99,999,999", () => {
    const wrong: number[] = [];
    let checked = 0;
    const check = (n: number) => { checked++; if (readBack(dollarsInWords(n)) !== n) wrong.push(n); };
    for (let n = 0; n <= 20_000; n++) check(n);
    // 9,973 is prime, so the stride walks every last-three-digit ending.
    for (let n = 20_000; n <= 99_999_999; n += 9_973) check(n);
    for (const edge of [999_999, 1_000_000, 9_999_999, 10_000_000, 99_999_998, 99_999_999]) check(edge);
    expect(checked).toBeGreaterThan(30_000);
    expect(wrong).toEqual([]);
  });

  it("rounds to the whole dollar the figure shows, and refuses what it cannot word", () => {
    expect(dollarsInWords(3_125.5)).toBe("three thousand one hundred twenty-six dollars");
    for (const bad of [-1, NaN, Infinity, 1e12]) expect(() => dollarsInWords(bad)).toThrow(RangeError);
  });
});
