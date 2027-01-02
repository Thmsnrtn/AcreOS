/**
 * Bar (g) "Claims" pass — batch D copy cures: the rows of the
 * 2026-12-08 launch-five claims records
 * (docs/evidence/2026-12-08/claims-pass-*.md) that were still live on
 * main after batches A–C. Every cure is REMOVAL or REWRITE-TO-TRUE
 * (the #1234 pattern): no new claim is introduced, and each remaining
 * sentence traces to code.
 *
 *   N-10  "amortization schedules render automatically" on note
 *         onboarding (checklist + Today empty state). True only for
 *         ORIGINATED notes; an acquired note with no imported history
 *         renders "No schedule on file" (client/src/pages/
 *         note-detail.tsx). Rewritten to the originated subset.
 *   W-3   Changelog: the maximum-allowable-offer calculation "sits
 *         alongside it on wholesale deals". It is its own wholesale
 *         underwriting page keyed on a property, not on a deal.
 *         Rewritten, with a dated correction note (changelog style).
 *   W-4   "buyer blasts and assignment tracking light up" when a
 *         contract moves into Deals — nothing is switched on by the
 *         move. Removed (removal-only).
 *   W-5   Pax prompt "Which of my deals clear my buy box?" — the triage
 *         tool takes ONE deal_id (get_wholesale_triage); there is no
 *         across-the-book sweep. Rewritten to a single-deal question.
 *   W-7 / B-8  notes.empty.subtitle for wholesaler and landlord reused
 *         the note-servicing sentence about Pax preparing borrower
 *         payment reminders (wrong-vertical copy). The reminder clause
 *         is dropped for those two personas only; the note personas
 *         keep it (founder decision 2026-09-02, row 3: prepare-only).
 *   B-2   Rent roll "with maintenance and renewals tracked alongside" —
 *         those are sibling pages, not on /rent-roll. Rewritten.
 *   L-10  Land-flipper (and agent-investor) finish blurb: "get a
 *         recommended blind offer … out the door in minutes". The Map
 *         composer posts no comps, so the blind-offer calculator
 *         refuses at zero comps. Rewritten to what the Map + Pax loop
 *         does: free public data for the parcel, then an offer letter
 *         at the price the operator sets (generate_offer_letter takes
 *         offer_amount).
 *   L-11  "soils, flood, wetlands & elevation light up from free public
 *         data" — the walk saw wetlands/slope come back lookup_failed /
 *         no_data. Rewritten to "looked up … where it covers the
 *         parcel".
 *   L-12  Pricing / compare / prerendered meta "automated due
 *         diligence" — diligence runs on request
 *         (server/routes-due-diligence.ts). Rewritten to "on-demand".
 *
 * Surfaces are read where the product reads them: the data modules
 * AND their served JSON mirrors, the canonical vocabulary consumer
 * getTerm(), and — for page/meta literals — a TypeScript AST walk of
 * string and JSX-text nodes, so a comment recording a removed phrase
 * can never satisfy or trip a pin.
 *
 * If a capability is later built (e.g. a book-wide buy-box sweep, or
 * comps posted from the Map composer), change the pin in the same
 * change as the capability.
 */
import { describe, expect, it } from "vitest"
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { ONBOARDING_CHECKLIST_DATA } from "../../client/src/data/onboarding-checklist-data"
import { VERTICAL_ONBOARDING, NOTE_ROLE_DATA_OVERRIDES } from "../../client/src/data/onboarding-verticals-data"
import { CUSTOMER_CHANGELOG } from "../../client/src/data/customer-changelog"
import { getTerm, _PERSONA_VOCABULARY } from "../../client/src/lib/personaVocabulary"

const ROOT = path.join(__dirname, "../..")
const readJson = (rel: string): unknown => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"))

/** Every string value reachable in a JSON-ish value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v)
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out))
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out))
  return out
}

/** String-literal, template and JSX-text content of a source file — never comments. */
function sourceTexts(rel: string): string[] {
  const file = path.join(ROOT, rel)
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, rel.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const out: string[] = []
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) out.push(n.text)
    else if (ts.isJsxText(n)) out.push(n.text)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** A data module and its served mirror, as two populations of strings. */
const CHECKLIST = {
  module: strings(ONBOARDING_CHECKLIST_DATA),
  served: strings(readJson("client/public/onboarding-checklist.json")),
}
const VERTICALS = {
  module: strings({ verticals: VERTICAL_ONBOARDING, noteRoleOverrides: NOTE_ROLE_DATA_OVERRIDES }),
  served: strings(readJson("client/public/onboarding-verticals.json")),
}
const CHANGELOG = {
  module: strings(CUSTOMER_CHANGELOG),
  served: strings(readJson("client/public/customer-changelog.json")),
}

const count = (pop: string[], re: RegExp) => pop.filter((s) => re.test(s)).length

describe("population floors (a parser that stops matching reads as clean)", () => {
  it("each module and its served mirror yield a non-trivial string population", () => {
    for (const p of [CHECKLIST, VERTICALS, CHANGELOG]) {
      expect(p.module.length).toBeGreaterThan(20)
      expect(p.served.length).toBeGreaterThan(20)
    }
    expect(sourceTexts("client/src/pages/today.tsx").length).toBeGreaterThan(50)
  })
})

describe("N-10: automatic amortization schedules are scoped to originated notes", () => {
  it("checklist (module + served) and the Today empty state carry the originated subset", () => {
    const today = sourceTexts("client/src/pages/today.tsx")
    for (const pop of [CHECKLIST.module, CHECKLIST.served, today]) {
      expect(count(pop, /amortization schedules render automatically/i)).toBe(0)
      expect(count(pop, /originated notes get their amortization schedule automatically/)).toBeGreaterThanOrEqual(1)
    }
  })
})

describe("W-3: the MAO calculation is a property-keyed underwriting page, not on deals", () => {
  it("changelog (module + served) no longer places it on wholesale deals, and records the correction", () => {
    for (const pop of [CHANGELOG.module, CHANGELOG.served]) {
      expect(count(pop, /sits alongside it on wholesale deals/i)).toBe(0)
      expect(count(pop, /maximum-allowable-offer calculation is on the wholesale underwriting page, keyed on a property/)).toBe(1)
      expect(count(pop, /Correction, 2026-12-16/)).toBe(1)
    }
  })
})

describe("W-4: moving a contract into Deals switches nothing on", () => {
  it("checklist (module + served) promises no buyer blasts or assignment tracking lighting up", () => {
    for (const pop of [CHECKLIST.module, CHECKLIST.served]) {
      expect(count(pop, /buyer blasts and assignment tracking/i)).toBe(0)
      // 2027-01-02: the line now also says how, and nothing else.
      expect(count(pop, /^Move a signed contract into Deals: open its lead and choose Make this a deal$/)).toBe(1)
    }
  })
})

describe("W-5 + W-7/B-8: wholesaler and landlord vocabulary", () => {
  it("the wholesaler's Pax prompt asks about ONE deal (triage takes a single deal_id)", () => {
    const t = getTerm("pax.prompt.action", "wholesaler")
    expect(t).toBe("Does my newest deal clear my buy box?")
    expect(t).not.toMatch(/which of my deals/i)
  })

  it("wholesaler and landlord note subtitles drop the borrower-reminder clause; note personas keep it", () => {
    for (const p of ["wholesaler", "landlord"] as const) {
      const t = getTerm("notes.empty.subtitle", p)
      expect(t).toMatch(/^Originate or import a note — RangeMeridian keeps the amortization schedule/)
      expect(t).not.toMatch(/payment reminder/i)
    }
    // The prepare-only reminder is real for the note personas (founder decision 2026-09-02).
    expect(getTerm("notes.empty.subtitle", "note_servicer")).toMatch(/Pax prepares each borrower payment reminder for your tap/)
  })

  it("the served vocabulary carries the same cures", () => {
    const served = readJson("client/src/lib/persona-vocabulary-data.json") as {
      vocabulary: Record<string, Record<string, string>>
    }
    expect(served.vocabulary["pax.prompt.action"].wholesaler).toBe(_PERSONA_VOCABULARY["pax.prompt.action"].wholesaler)
    for (const p of ["wholesaler", "landlord"]) {
      expect(served.vocabulary["notes.empty.subtitle"][p]).not.toMatch(/payment reminder/i)
    }
  })
})

describe("B-2: maintenance and renewals are sibling pages of the rent roll", () => {
  it("verticals (module + served) say so, not 'tracked alongside'", () => {
    for (const pop of [VERTICALS.module, VERTICALS.served]) {
      expect(count(pop, /renewals tracked alongside/i)).toBe(0)
      expect(count(pop, /maintenance and renewals on their own pages alongside/)).toBe(1)
    }
  })
})

describe("L-10: no recommended blind offer from the Map", () => {
  it("land-flipper and agent-investor finish blurbs (module + served) name the real loop", () => {
    for (const pop of [VERTICALS.module, VERTICALS.served]) {
      expect(count(pop, /recommended blind offer/i)).toBe(0)
      expect(count(pop, /out the door in minutes/i)).toBe(0)
      expect(count(pop, /hand it to Pax to draft your offer letter at the price you set/)).toBe(2)
    }
    for (const v of ["land_flipper", "agent_investor"] as const) {
      expect(VERTICAL_ONBOARDING[v].finish.blurb).toMatch(/offer letter at the price you set/)
    }
  })
})

describe("L-11: parcel facts are looked up where public data covers the parcel", () => {
  it("checklist (module + served) no longer says the layers 'light up'", () => {
    for (const pop of [CHECKLIST.module, CHECKLIST.served]) {
      expect(count(pop, /light up from free public data/i)).toBe(0)
    }
    expect(count(CHECKLIST.served, /are looked up from free public data where it covers the parcel/)).toBe(4)
  })
})

describe("L-12: due diligence is on demand, on every public meta surface", () => {
  const SURFACES = [
    "client/src/pages/pricing.tsx",
    "client/src/pages/compare/acreos-vs-propstream.tsx",
    "client/src/pages/compare/acreos-vs-dealmachine.tsx",
    "script/prerender.ts",
  ]
  it.each(SURFACES)("%s claims no automated due diligence", (rel) => {
    const texts = sourceTexts(rel)
    expect(texts.length).toBeGreaterThan(3)
    expect(count(texts, /automated due diligence/i)).toBe(0)
    expect(count(texts, /on-demand due diligence/)).toBeGreaterThanOrEqual(1)
  })
})
