/**
 * Bar (g) batch F (2026-12-18) — the help centre and the glossary say only
 * what the shipped code does.
 *
 * The 2026-12-08 claims pass walked /help-content.json and /glossary.json but
 * only spot-triaged them (docs/evidence/2026-12-08/claims-pass-population.md,
 * "NOT read"). Reading them against the code found the help centre telling a
 * customer that RangeMeridian texts sellers "from shared phone numbers" and sends
 * their email "from RangeMeridian domain" (both refused by the BYO send rails), that
 * campaigns track open rates (nothing records an open), that data is encrypted
 * "at rest" (the Security page deliberately claims field-level only), that
 * pipelines are customizable (the stage lists are fixed code), that adding a
 * team member means contacting support (admins invite in Settings), and that
 * Pax can create calendar events (the calendar connector cannot connect). The
 * public glossary defined "RVO", a term nothing in RangeMeridian uses, and "Pulse" as
 * a metric it is not.
 *
 * Each rule below pairs the forbidden MEANING with the code fact that makes it
 * false, and the code fact is read here too: when the code changes so that a
 * claim becomes true (open tracking is built, a calendar connector ships), the
 * fact check fails first and says the claim may now be made — the rule is
 * rewritten to the new truth, not deleted.
 *
 * POPULATION: every string, template and JSX text node of the surfaces that
 * render the help centre and the glossary, read through the TypeScript parser
 * (comments are never visited), with a per-member vacuity floor. A new help
 * surface must join HELP_SURFACES.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.join(__dirname, "../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");

/** Every file whose text a customer reads on /help (the FAQ and guides) or /glossary. */
const HELP_SURFACES: Record<string, number> = {
  // file → floor on the number of copy strings it yields
  "client/src/data/help-content-data.ts": 40,
  "client/src/components/help-content.tsx": 15,
  // 2027-01-01: 50 → 45. Five terms about running a software business (MRR,
  // ARR, NRR, churn risk, dunning) left the land glossary.
  "client/src/lib/glossary.ts": 45,
};

/** The served mirrors, read as JSON (pinned deep-equal to the modules elsewhere). */
const SERVED = ["client/public/help-content.json", "client/public/glossary.json"];

function copyOf(file: string): string[] {
  const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) out.push(n.head.text + n.templateSpans.map((s) => " " + s.literal.text).join(""));
    else if (ts.isJsxText(n) && n.text.trim()) out.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function servedStrings(file: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") out.push(v.replace(/\s+/g, " ").trim());
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(JSON.parse(read(file)));
  return out;
}

const population = (): Array<{ file: string; text: string }> => [
  ...Object.keys(HELP_SURFACES).flatMap((file) => copyOf(file).map((text) => ({ file, text }))),
  ...SERVED.flatMap((file) => servedStrings(file).map((text) => ({ file, text }))),
];

/**
 * A forbidden meaning, matched sentence by sentence over the copy. A sentence
 * that DENIES the thing ("RangeMeridian never sends them from a shared number") is
 * the cure, not the claim, so a sentence carrying a negation is not a hit.
 */
const NEGATION = /\b(?:never|not|no|cannot|can't|isn't|aren't|doesn't|don't|won't)\b/i;
const sentences = (t: string) => t.split(/(?<=[.!?])\s+/);
const hits = (re: RegExp) =>
  population()
    .flatMap((p) => sentences(p.text).map((s) => ({ file: p.file, s })))
    .filter(({ s }) => re.test(s) && !NEGATION.test(s))
    .map(({ file, s }) => `${file}: ${s}`);

describe("population — the help centre and glossary are read", () => {
  it("every member yields its floor of copy strings", () => {
    for (const [file, floor] of Object.entries(HELP_SURFACES)) {
      expect(copyOf(file).length, file).toBeGreaterThan(floor);
    }
    for (const file of SERVED) expect(servedStrings(file).length, file).toBeGreaterThan(30);
  });

  it("the /help page renders HelpContent and the communications card lives in it", () => {
    expect(stripComments(read("client/src/pages/help.tsx"))).toMatch(/<HelpContent\b/);
    expect(copyOf("client/src/components/help-content.tsx").join("\n")).toMatch(/How Communications Work/);
  });

  it("the truth-engine population names both source modules", () => {
    const engine = stripComments(read("scripts/audit-public-claims.ts"));
    expect(engine).toContain('"client/src/data/help-content-data.ts"');
    expect(engine).toContain('"client/src/lib/glossary.ts"');
  });
});

describe("messages to people go out on the customer's own accounts", () => {
  it("fact: an org SMS requires the org's own identity, and the comms router honours it", () => {
    const sms = stripComments(read("server/services/smsService.ts"));
    expect(sms).toMatch(/requireByoIdentity:\s*true/);
    expect(stripComments(read("server/services/comms/providers/twilio.ts"))).toMatch(/opts\.requireByoIdentity/);
  });

  it("no help copy offers RangeMeridian-owned numbers, a shared sender, or 'platform credentials' for messages", () => {
    expect(hits(/shared (?:phone )?numbers?|shared sending|platform (?:credentials|sms|texting)|sms (?:and [\w-]+ )?rails?/i)).toEqual([]);
    expect(hits(/(?:emails?|messages?) (?:are |is )?sent from (?:the )?RangeMeridian(?:'s)? (?:domain|address)/i)).toEqual([]);
  });

  it("the copy that replaced it says texts come from the customer's own number", () => {
    // 2026-12-28: the copy also offered Telnyx, which nothing sends through.
    expect(hits(/your own Twilio number/).length).toBeGreaterThan(0);
    expect(hits(/telnyx/i)).toEqual([]);
  });
});

describe("credits pay only for what credits pay for", () => {
  it("fact: house mail is funded by purchased credits only", () => {
    expect(read("server/services/mail/mailLane.ts")).toMatch(/PURCHASED/);
  });

  it("no help copy says texts cost credits, or that monthly credits pay for mail", () => {
    expect(hits(/credits? (?:are )?deducted per message/i)).toEqual([]);
    // Any affirmative sentence tying texts to credits says texts cost credits.
    expect(hits(/\b(?:SMS|texts?)\b[^.]*\bcredits?\b|\bcredits?\b[^.]*\b(?:SMS|texts?)\b/i)).toEqual([]);
    expect(hits(/monthly credits?[^.]*(?:pay|cover)s? (?:for )?(?:house )?mail/i)).toEqual([]);
  });
});

describe("campaign tracking claims what is recorded", () => {
  it("fact: the SES event feed records no opens", () => {
    const ses = stripComments(read("server/routes-ses-events.ts"));
    expect(ses).not.toMatch(/case\s+["']Open["']/);
  });

  it("no help copy claims open-rate tracking", () => {
    expect(hits(/open[- ]rates?|tracks? opens|email opens/i)).toEqual([]);
  });
});

describe("security claims match the Security page", () => {
  it("fact: the Security page claims field-level encryption and disclaims the rest", () => {
    const page = read("client/src/pages/security.tsx");
    expect(page).toMatch(/Field-level encryption/);
    expect(page).toMatch(/We do not claim every field is encrypted/);
  });

  it("no help copy claims data is encrypted at rest wholesale", () => {
    expect(hits(/at rest/i)).toEqual([]);
  });
});

describe("pipelines, statuses and team seats are described as built", () => {
  it("fact: lead stages are a fixed code list", () => {
    expect(stripComments(read("shared/lifecycle/lead-statuses.ts"))).toMatch(/LEAD_STATUSES\s*=\s*\[[^\]]*\]\s*as const/);
  });

  it("no help copy calls the pipelines or stages customizable", () => {
    expect(hits(/customi[sz]able (?:pipelines?|stages)/i)).toEqual([]);
  });

  it("the property statuses the help names are the schema's property statuses, in order", () => {
    const schema = read("shared/schema.ts");
    const m = schema.match(/default\("prospect"\),\s*\n\s*\/\/\s*([a-z_, ]+)\n/);
    expect(m, "the properties.status vocabulary line moved").not.toBeNull();
    const vocab = m![1].split(",").map((s) => s.trim().replace(/_/g, " "));
    const guide = hits(/^Track property status \(/);
    expect(guide).toHaveLength(2); // the module and its served mirror
    const named = guide[0].replace(/^.*?\(/, "").replace(/\).*$/, "").split(",").map((s) => s.trim());
    expect(named).toEqual(vocab);
  });

  it("fact: admins invite team members themselves", () => {
    expect(stripComments(read("server/routes-organization.ts"))).toMatch(/api\.post\("\/api\/organization\/invitations",[^)]*requireAdminOrAbove\(\)/);
  });

  it("no help copy sends a customer to support to add a team member", () => {
    expect(hits(/contact support to add/i)).toEqual([]);
  });
});

describe("Pax claims stop at what Pax can do", () => {
  it("fact: the calendar connector cannot be connected", () => {
    const reg = stripComments(read("server/services/connectors/registry.ts"));
    expect(reg).toMatch(/id:\s*"google_calendar"[\s\S]{0,400}?availability:\s*"planned"/);
  });

  it("no help copy says Pax updates calendar events", () => {
    expect(hits(/calendar event/i)).toEqual([]);
  });
});

describe("the public glossary defines real RangeMeridian terms truthfully", () => {
  it("defines no term nothing in RangeMeridian uses, and no Pulse metric", () => {
    expect(hits(/Reasonable Verified Owner|\bRVO\b/)).toEqual([]);
    expect(hits(/heartbeat metric/i)).toEqual([]);
  });

  it("the decision-queue entry names the sources Today's queue actually reads", () => {
    const sources = read("client/src/components/today/DecisionQueue.tsx");
    for (const s of ["pax-priority", "pax-suggests", "pax-ask", "ai-queue", "portfolio-alert"]) expect(sources).toContain(`"${s}"`);
    expect(hits(/surfaces from leads, inbox/i)).toEqual([]);
  });
});
