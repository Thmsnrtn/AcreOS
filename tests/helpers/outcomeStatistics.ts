/**
 * Read the words a person (or a model) is given from a source file, and say
 * whether a sentence states an OUTCOME STATISTIC: how often deals close, how
 * much better one thing sells than another, how many sellers answer. Nothing in
 * this product measures those, so a sentence that states one invented it.
 *
 * Literals are PARSED, never grepped, so a comment recording a removed claim is
 * never read as the claim. An interpolated value becomes `◦` and can never be
 * the number in a claim: `${rate}% response rate` prints the customer's own
 * figure, `3% response rate` prints ours.
 *
 * What is NOT a claim: a rule of thumb or a setting ("offer at 10–30% of market
 * value", "9–12% interest", "20% down"), a tax rate or a statute, the weight of
 * a score's own component.
 */
import ts from "typescript";

export interface LiteralText {
  text: string;
  line: number;
}

function own(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => (own(s.expression) ?? "◦") + s.literal.text).join("");
  }
  if (ts.isParenthesizedExpression(node)) return own(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = own(node.left);
    const r = own(node.right);
    return l === null && r === null ? null : (l ?? "◦") + (r ?? "◦");
  }
  return null;
}

/** The words of one JSX element, across its inline children. */
function jsxWords(node: ts.JsxElement | ts.JsxFragment): string {
  return node.children
    .map((c) => {
      if (ts.isJsxText(c)) return c.text;
      if (ts.isJsxExpression(c)) return c.expression ? (own(c.expression) ?? "◦") : "";
      if (ts.isJsxElement(c) || ts.isJsxFragment(c)) return jsxWords(c);
      return " ";
    })
    .join("");
}

const NOT_COPY_ATTR = new Set(["className", "class", "d", "style", "href", "src", "viewBox"]);

/**
 * Every sentence-bearing literal in a TypeScript source, joined the way it is
 * read: `"a " + "b"` is one text, and so is `<p>80% <b>of deals</b></p>`.
 * Log lines, import paths, classes and types are not read by a customer.
 */
export function readableLiterals(source: string, fileName: string): LiteralText[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    // Doc comments and parent links are never read here; without them a full pass is a fifth cheaper.
    { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
    false,
    fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const out: LiteralText[] = [];
  const add = (node: ts.Node, text: string) => {
    if (/\p{L}\s+\S|\S\s+\p{L}/u.test(text)) {
      out.push({ text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isJsxAttribute(node) && NOT_COPY_ATTR.has(node.name.getText(sf))) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      /^(?:logger|console|log)$/.test(node.expression.expression.getText(sf))
    ) {
      return;
    }
    if (ts.isTaggedTemplateExpression(node) && /\bsql\b/.test(node.tag.getText(sf))) return;
    // Only an element with words of its own joins its children into one sentence;
    // a layout wrapper would re-read the whole page at every level.
    if (
      (ts.isJsxElement(node) || ts.isJsxFragment(node)) &&
      node.children.some(
        (c) => (ts.isJsxText(c) && c.text.trim() !== "") || (ts.isJsxExpression(c) && !!c.expression && own(c.expression) !== null),
      )
    ) {
      add(node, jsxWords(node));
    }
    const text = own(node);
    if (text !== null) {
      if (!ts.isJsxText(node)) add(node, text);
      // The holes may hold literals of their own (a ternary, a call).
      const holes = (n: ts.Node): void => {
        if (ts.isTemplateExpression(n)) n.templateSpans.forEach((s) => (own(s.expression) === null ? visit(s.expression) : holes(s.expression)));
        else if (ts.isParenthesizedExpression(n)) holes(n.expression);
        else if (ts.isBinaryExpression(n)) [n.left, n.right].forEach((c) => (own(c) === null ? visit(c) : holes(c)));
      };
      holes(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Every string value in a JSON document, with no line information worth having. */
export function readableJsonStrings(source: string): LiteralText[] {
  const out: LiteralText[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push({ text: v, line: 0 });
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(JSON.parse(source));
  return out;
}

// ── The claim ────────────────────────────────────────────────────────────────

const WORDS = "two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred";
const N = String.raw`(?:\d[\d.,]*\+?|\b(?:${WORDS})(?:[\s-](?:${WORDS}))?)`;
const RANGE = String.raw`${N}(?:\s*(?:-|–|—|to|or)\s*${N})?`;

/** A literal share, percentage or multiple. */
const SHARE = String.raw`${RANGE}\s*(?:%|percent\b|per cent\b)|${N}\s*(?:out of|in)\s+(?:every\s+)?(?:\d+|${WORDS})\b`;
const MULTIPLE = String.raw`${RANGE}\s*(?:x|×|times|-?fold)(?![\w])|\b(?:twice|thrice|double[sd]?|doubling|triple[sd]?|tripling|quadruple[sd]?|halve[sd]?)\b`;

/** People and things whose behaviour nobody here has counted. */
const PEOPLE = String.raw`(?:sellers?|buyers?|owners?|landowners?|investors?|leads?|deals?|offers?|listings?|letters?|mailers?|mailings?|respondents|replies|responses|sales|closings|flips|campaigns?|borrowers?|counties|problems|transactions|operators)`;

/** An outcome: what happened to a deal, a letter, a listing. */
const OUTCOME = String.raw`(?:(?:clos(?:e|ing)|conversion|response|reply|acceptance|open|win|success|engagement|callback|sell-through|close|answer|yes)[\s-]*(?:rates?|probabilit(?:y|ies)|odds|chances?|likelihood)|response odds|odds|deal flow|clos(?:e|es|ed|ing)\b(?!\s*(?:date|cost|in\b))|convert(?:s|ed|ing)?\b|conversions?\b|respond(?:s|ed)?\b|repl(?:y|ies|ied)\b|responses?\b|answer(?:s|ed)?\b|call(?:s|ed)? back|accept(?:s|ed|ances?)?\b|inquir(?:y|ies)\b|enquir(?:y|ies)\b|sell(?:s|ing)?\b|sold\b|sale price|resale|lead quality|quality leads|callbacks?\b|say yes|come(?:s)? back|open rates?)`;

const BETTER = String.raw`(?:higher|better|faster|sooner|quicker|more likely|less likely|more (?:deals?|leads?|replies|responses?|inquiries|sales|buyers|offers|closings|money|profit)|fewer|premium|as (?:many|much|likely|fast|often|well)|the (?:deals?|leads?|replies|responses?|sales|results?|profit))`;

const re = (s: string) => new RegExp(s, "iu");

const RULES: Array<{ name: string; re: RegExp }> = [
  // "80% of land deals close after…", "four out of five sellers answer…", "prevents 90% of problems"
  { name: "share of people or deals", re: re(String.raw`(?:${SHARE})\s*(?:of\s+)?(?:all\s+|the\s+|your\s+|our\s+|these\s+|such\s+)?(?:[\p{L}-]+\s+){0,2}?${PEOPLE}\b`) },
  // "20% of counties produce 80% of deals", "lose 40% of their close probability"
  { name: "share of an outcome", re: re(String.raw`(?:${SHARE})\s*(?:of\s+)?(?:their\s+|the\s+|your\s+|its\s+)?(?:[\p{L}-]+\s+){0,2}?${OUTCOME}`) },
  // "+20–30% response rate", "40–50% drop in acceptance rate"
  { name: "change in an outcome", re: re(String.raw`(?:${SHARE}|${MULTIPLE})[^.;]{0,40}?\b(?:drop|fall|rise|lift|gain|jump|boost|increase|improvement|reduction)\s+in\b`) },
  // "3x higher close rates", "10–20% higher", "convert 3–5x better", "4–5× the deals"
  { name: "multiple or margin over something", re: re(String.raw`(?:${SHARE}|${MULTIPLE})[\s,]*(?:[\p{L}-]+\s+){0,2}?${BETTER}\b`) },
  // "doubles response odds", "improves lead quality 2–3x", "triple your replies"
  { name: "multiple of an outcome", re: re(String.raw`(?:${MULTIPLE})[^.;]{0,30}?\b${OUTCOME}`) },
  { name: "outcome multiplied", re: re(String.raw`\b${OUTCOME}[^.;:]{0,40}?(?:(?:by|up|down|to|at|is|are|of|about|around|roughly|nearly|over)\s+)?(?:${MULTIPLE}|(?:by|up|down|is|are|of|about|around|roughly|nearly|over)\s+(?:${SHARE}))`) },
  // "response rates: 1–5%", "1–5% on direct mail is excellent"
  { name: "a rate for an outcome", re: re(String.raw`\b(?:response|reply|close|closing|conversion|acceptance|open|win|success|callback)\s+rates?\b[^.;]{0,24}?(?:${SHARE})`) },
  { name: "a verdict on a rate", re: re(String.raw`(?:${SHARE})[^.;]{0,30}\b(?:is|are)\s+(?:excellent|good|great|typical|normal|average|standard|expected)`) },
  // "dramatically increases close rate", "consistently outperform", "significantly improve ROI"
  { name: "unmeasured lift", re: re(String.raw`\b(?:dramatically|significantly|substantially|massively|greatly|consistently|reliably|drastically|sharply)\s+(?:increas|improv|boost|rais|lift|outperform|outsell|beat|higher|better|more)\w*[^.;]{0,60}`) },
  { name: "unmeasured lift", re: re(String.raw`\b(?:drives?|deliver(?:s)?|produces?|generates?)\s+(?:reliable|significant|consistent|predictable|steady|more)\s+(?:[\p{L}-]+\s+){0,2}?(?:deal flow|deals|traffic|leads|responses?)`) },
  // "highest-response format", "highest open rates", "#1 predictor of deal flow"
  { name: "unmeasured best", re: re(String.raw`(?:#1|\bnumber one|\bhighest|\bbest|\bstrongest|\btop)[\s-]+(?:[\p{L}-]+[\s-]+){0,2}?(?:predictor|open rates?|response(?:\s+rates?)?|reply rates?|close rates?|conversion|converting|callback|deliverability|days? to mail|motivation signal|motivat\w+ seller)\b`) },
  { name: "maximum outcome", re: re(String.raw`\bmaxim(?:um|ize|ise)\s+(?:[\p{L}-]+\s+)?(?:response|acceptance|conversion)`) },
  // "historically", "on average" beside an outcome
  { name: "a history nobody recorded", re: re(String.raw`\b(?:historically|on average|statistically|studies show|research shows|data shows)\b[^.;]{0,80}`) },
  // Earnings and results promised to the reader
  { name: "a promised result", re: re(String.raw`\b(?:pure (?:passive income|profit)|passive income (?:that )?never stops|never stops paying|guaranteed (?:returns?|income|profits?|deals?)|wealth[\s-]building|builds? wealth|(?:is|are|=) (?:the|your) passive income|risk[\s-]free (?:returns?|income|profit)|has never (?:gone to zero|lost value)|never lose)`) },
  { name: "a speed claim", re: re(String.raw`\b(?:sells?|closes?|converts?)\s+(?:much\s+|far\s+|\w+\s+(?:days|weeks|months)\s+)?(?:faster|better|quicker|sooner)\s+(?:than|when|with|on)\b`) },
];

/** Rules of thumb, settings and law: a number that is a choice or a statute, not a result. */
const NOT_A_RESULT: RegExp[] = [
  /\bdouble[\s-](?:clos|check|count|print|pay|charge|deduct|book|dip)\w*/giu,
  /\btriple[\s-]net\b/giu,
];

export interface OutcomeClaim {
  rule: string;
  sentence: string;
  match: string;
}

/** The text between tags, in one forward pass, so what is left can't be a tag that joined up. */
function withoutTags(html: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const open = html.indexOf("<", i);
    const close = open === -1 ? -1 : html.indexOf(">", open);
    if (close === -1) return out + html.slice(i);
    out += html.slice(i, open);
    i = close + 1;
  }
}

/** The outcome statistics a text states, one per sentence at most. Pure. */
export function outcomeStatistics(text: string): OutcomeClaim[] {
  const out: OutcomeClaim[] = [];
  const plain = withoutTags(
    text
      .normalize("NFKC")
      .replace(/&(?:nbsp|#160);/g, " ")
      .replace(/&[lr]squo;|’/g, "'"),
  ).replace(/\*\*|__/g, "");
  for (const raw of plain.split(/(?<=[.!?])\s+|\n{2,}|\n\s*(?=[-•*\d])|\s*•\s*|;\s+/)) {
    const sentence = raw.replace(/\s+/g, " ").trim();
    if (!sentence) continue;
    let probe = sentence;
    for (const n of NOT_A_RESULT) probe = probe.replace(n, " ");
    for (const rule of RULES) {
      const m = rule.re.exec(probe);
      if (m) {
        out.push({ rule: rule.name, sentence, match: m[0].trim() });
        break;
      }
    }
  }
  return out;
}
