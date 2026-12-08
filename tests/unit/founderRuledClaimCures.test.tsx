// @vitest-environment jsdom
/**
 * Founder-ruled claim cures (2026-12-08, items 19–26 of the bar (g) claims
 * pass; principle: public copy claims only what's proven). Each cure is pinned
 * on the surface a visitor gets — rendered landing sections, the SERVED JSON
 * assets, the served index.html (parsed with DOMParser), and the /learn pages
 * through the product-claim register (audit-learn-pages Pass 3). Where a
 * surface is a module constant (page meta) or a wizard choice list, a
 * TypeScript-parser string walk reads it — the parser never visits a comment,
 * so the records of what was removed cannot trip these pins.
 *
 * Evidence: docs/evidence/2026-12-08/claims-pass-*.md. If a capability is
 * built later, change its pin in the same change as the capability.
 */
import { afterEach, describe, expect, it } from "vitest"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { Features } from "../../client/src/pages/landing/Features"
import { Agents } from "../../client/src/pages/landing/Agents"
import { Quotes } from "../../client/src/pages/landing/Quotes"
import { Hero } from "../../client/src/pages/landing/Hero"
import { auditProductClaims } from "../../scripts/audit-learn-pages"

const ROOT = path.join(__dirname, "../..")
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8")
const served = (p: string) => JSON.parse(read(`client/public/${p}`))
const LANDING = served("landing-copy.json")

let root: Root | null = null
let container: HTMLDivElement
function render(el: React.ReactElement): HTMLDivElement {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}
afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
})

/** Every string literal / JSX text in a source file, comments never read. */
function sourceStrings(file: string): string {
  const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const out: string[] = []
  ;(function visit(n: ts.Node) {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isJsxText(n)) out.push(n.text)
    ts.forEachChild(n, visit)
  })(sf)
  return out.join("\n")
}

function learnPages(): unknown[] {
  const out: unknown[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.name.endsWith(".json")) out.push(JSON.parse(fs.readFileSync(full, "utf8")))
    }
  }
  walk(path.join(ROOT, "content/learn"))
  return out
}

describe("item 19 — /learn product claims are registered with code proof", () => {
  const pages = learnPages()
  const corpus = JSON.stringify(pages)

  it("every product sentence on every served /learn page passes the register (Pass 3)", () => {
    expect(pages.length).toBeGreaterThanOrEqual(13)
    const { failures, sentencesSeen } = auditProductClaims(pages)
    expect(sentencesSeen).toBeGreaterThanOrEqual(40)
    expect(failures).toEqual([])
  })

  it.each([
    ["NM 33-county pre-load", /pre-loads the New Mexico county assessor data/i],
    ["NM BLM master-title check", /surfaces the BLM master-title plat lookup/i],
    ["NM Pax water-rights watch", /Pax watches the OSE water-rights flag/i],
    ["NM per-county recording fees", /per-county schedules are baked into/i],
    ["TX transfer-tax default", /Texas transfer-tax defaults/i],
    ["TX contract for deed generated", /contract-for-deed documents are generated/i],
    ["TX normalized probate/code-violation record", /single normalized parcel record/i],
    ["AR/FL live-verified statewide layer", /live-verified statewide parcel layer/i],
    ["LCS recomputed nightly", /Land Credit Score recomputed nightly|nightly-recomputed Land Credit Score/i],
    ["usury before any note", /before a note can be created|before a note exists/i],
    ["TX ATR hard-block on creation", /creation is hard-blocked/i],
    ["RESPA escrow analysis (no screen)", /RESPA escrow analysis on originated notes/i],
  ])("the served /learn corpus no longer claims: %s", (_label, re) => {
    expect(corpus).not.toMatch(re)
  })
})

describe("item 20 — changelog announcements of things that never existed are corrected, and marked", () => {
  const log = served("customer-changelog.json") as Array<{ changes: Array<{ title: string; body: string }> }>
  const changes = log.flatMap((e) => e.changes)
  const text = JSON.stringify(changes)
  const corrected = (title: RegExp) => changes.find((c) => title.test(c.title) || title.test(c.body))

  it.each([
    ["Radar continuous scan", /continuous scan|the moment they appear/i],
    ["free statewide cadastral lookups", /can now use free statewide cadastral/i],
    ["quiet title on deals", /surfaced on tax-delinquent deals/i],
    ["buy-box criteria per deal", /what criteria a deal was measured against|sits alongside it on wholesale deals/i],
    ["e-sign vendor-cost selling point", /third-party signing vendor/i],
  ])("no longer claims: %s", (_l, re) => expect(text).not.toMatch(re))

  it.each([
    [/Acquisition Radar/],
    [/Statewide parcel sources/],
    [/quiet-title step/],
    [/wholesale buy-box/],
    [/Native e-signing/],
  ])("the corrected entry %s stays in history and is marked Corrected 2026-12-08", (re) => {
    const c = corrected(re)
    expect(c, String(re)).toBeDefined()
    expect(c!.body).toMatch(/Corrected 2026-12-08/)
  })
})

describe("item 21 — 'run on ours' is scoped to mail and property data", () => {
  it("rendered hero (served copy) never offers to run texts or email on AcreOS's accounts", () => {
    const text = render(<Hero copy={LANDING.hero} />).textContent ?? ""
    expect(text).toContain("Texts and email always send from your own accounts") // non-vacuous
    expect(text).not.toMatch(/accounts\s*—\s*or run on ours/i)
  })
  it("served onboarding checklist carries the same scope", () => {
    const text = JSON.stringify(served("onboarding-checklist.json"))
    expect(text).not.toMatch(/Or keep running on ours/i)
    expect(text).toMatch(/Texts and email always send from your own accounts/)
  })
})

describe("item 22 — registry_only verticals are not advertised in page metadata", () => {
  const FORBIDDEN = /fix-and-flip|subdivider|rehab/i
  it("served index.html: meta description and JSON-LD name only launch verticals", () => {
    const doc = new DOMParser().parseFromString(read("client/index.html"), "text/html")
    const meta = doc.querySelector('meta[name="description"]')?.getAttribute("content") ?? ""
    const ld = Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent ?? "").join("\n")
    expect(meta).toMatch(/note investors/) // non-vacuous
    expect(ld).toMatch(/note investors/)
    expect(meta).not.toMatch(FORBIDDEN)
    expect(ld).not.toMatch(FORBIDDEN)
  })
  it("landing and sign-in page meta (string walk) and the rendered Quotes name no rehab/flip/subdivider", () => {
    expect(sourceStrings("client/src/pages/landing.tsx")).not.toMatch(FORBIDDEN)
    expect(sourceStrings("client/src/pages/auth-page.tsx")).not.toMatch(FORBIDDEN)
    expect(render(<Quotes copy={LANDING.quotes} />).textContent ?? "").not.toMatch(FORBIDDEN)
  })
})

describe("items 23–24 — Agents sample panels are labelled; capability list says only what exists", () => {
  function panels(): string[] {
    const c = render(<Agents copy={LANDING.agents} />)
    const tabs = Array.from(c.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    expect(tabs.length).toBeGreaterThanOrEqual(3) // vacuity floor
    return tabs.map((t) => {
      act(() => t.click())
      return c.querySelector('[role="tabpanel"]')?.textContent ?? ""
    })
  }
  it("every sample panel carries an Illustrative label", () => {
    for (const p of panels()) expect(p).toContain("Illustrative")
  })
  it("no capability the code lacks", () => {
    const text = panels().join("\n")
    expect(text).toMatch(/offer band/i) // non-vacuous
    for (const re of [/Books calls/i, /Tone-matches/i, /with confidence/i, /Confidence/, /10–20/, /any APN/i]) {
      expect(text).not.toMatch(re)
    }
  })
  it("Features and Quotes: no A/B testing, voicemail inbox, title hand-off or overnight comp run", () => {
    const features = render(<Features copy={LANDING.features} />).textContent ?? ""
    expect(features).toContain("Mail platform") // non-vacuous
    for (const re of [/A\/B tested/i, /voicemail/i, /hand off to title/i, /escrow/i]) expect(features).not.toMatch(re)
    act(() => root?.unmount())
    container.remove()
    const quotes = render(<Quotes copy={LANDING.quotes} />).textContent ?? ""
    expect(quotes).toContain("buy-box") // non-vacuous
    expect(quotes).not.toMatch(/overnight comp run|ranked overnight/i)
  })
})

describe("item 26 — tax checklist rewritten; servicing-for-others copy pulled", () => {
  it("served tax checklist claims neither certificate leads nor a foreclosure timeline", () => {
    const steps = served("onboarding-checklist.json").checklists.tax_lien_deed
    expect(Array.isArray(steps) && steps.length).toBeGreaterThanOrEqual(3) // vacuity floor
    const tax = JSON.stringify(steps)
    expect(tax).toMatch(/delinquent roll/i) // non-vacuous
    expect(tax).not.toMatch(/every certificate becomes/i)
    expect(tax).not.toMatch(/foreclosure timeline/i)
  })
  it("no servicing-for-others copy is served or offered in the wizard", () => {
    const verticals = JSON.stringify(served("onboarding-verticals.json"))
    expect(verticals).toMatch(/note portfolio/i) // non-vacuous
    expect(verticals).not.toMatch(/for others|fee & escrow|escrow tracking/i)
    const wizard = sourceStrings("client/src/pages/onboarding-v2.tsx")
    expect(wizard).toMatch(/I buy notes/) // non-vacuous
    expect(wizard).not.toMatch(/I service notes|for others|servicers set/i)
  })
})
