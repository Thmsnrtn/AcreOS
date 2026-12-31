/**
 * Typed words to HTML, for every message a customer writes.
 *
 * Campaigns, sequences and buyer emails are written in a plain text box, then
 * sent as HTML. Each sender wrapped the whole message in one <p>, or sent it
 * raw, so the line breaks disappeared and "Tom & Ann <the owners>" lost words.
 *
 * Some of those boxes also accept HTML: a customer may paste their own, and
 * the deal packet writes HTML into the buyer email box. So a sender whose box
 * takes both calls `customerCopyToHtml`; a sender whose message is always
 * typed words (a one-to-one message, a separate `text` field) calls
 * `plainTextToHtml` and never looks.
 *
 * What counts as HTML is a real tag from the list below, never "there is a <
 * somewhere": "under <40 acres>" and "<John Smith>" are words.
 *
 * Browser-safe and pure.
 */

const HTML_TAGS =
  "html|head|body|title|meta|link|style|div|span|p|br|hr|a|img|b|strong|i|em|u|s|small|big|sub|sup|font|center|" +
  "h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|blockquote|pre|code|section|" +
  "article|header|footer|main|figure|figcaption|button|svg";

/** An opening, closing or self-closing tag from the list, with any attributes written as name=value. */
const HTML_TAG = new RegExp(`<(?:/(?:${HTML_TAGS})\\s*|(?:${HTML_TAGS})(?:\\s+[a-z-]+\\s*=[^<>]*)?\\s*/?)>|<!doctype\\s+html`, "i");

/** True when the text was written as HTML. */
export function isHtmlCopy(text: string): boolean {
  return HTML_TAG.test(text);
}

/** Typed words made safe to put inside HTML. */
export function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Typed words as HTML: a blank line starts a new paragraph, a single line break stays a line break. */
export function plainTextToHtml(text: string): string {
  return escapeHtmlText(text.replace(/\r\n?/g, "\n"))
    .split(/\n(?:[ \t]*\n)+/)
    .map((paragraph) => paragraph.replace(/^\n+|\n+$/g, "").trimEnd())
    .filter((paragraph) => paragraph.trim().length > 0)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

/** What a customer wrote in a box that takes words or HTML. HTML comes out exactly as it went in. */
export function customerCopyToHtml(text: string): string {
  return isHtmlCopy(text) ? text : plainTextToHtml(text);
}

/**
 * Typed words laid out as a letter: one inch clear on every side of every page
 * (`clone` repeats the padding at each page break), and two more at the top of
 * the first page, where the recipient's address is printed.
 */
export function letterPageHtml(paragraphs: string): string {
  return (
    '<div style="font-family: Georgia, serif; font-size: 12pt; line-height: 1.5; padding: 1in; ' +
    '-webkit-box-decoration-break: clone; box-decoration-break: clone;">' +
    `<div style="height: 2in;"></div>${paragraphs}</div>`
  );
}

/** A letter a customer wrote. Typed words get the letter's layout; HTML brings its own. */
export function customerLetterToHtml(text: string): string {
  return isHtmlCopy(text) ? text : letterPageHtml(plainTextToHtml(text));
}
