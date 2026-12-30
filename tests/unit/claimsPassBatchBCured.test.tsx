// @vitest-environment jsdom
/**
 * Bar (g) "Claims" pass — batch B copy cures (founder rulings 2026-12-08,
 * approving the calls surfaced in PR #1234), pinned on the surfaces a
 * visitor actually gets: the RENDERED landing sections (Agents, Features,
 * Quotes), the SERVED JSON assets, and the source of the surfaces that
 * render from module data (meta description, onboarding wizard choices).
 *
 *   B-3 hero — "or run on ours" / "Or keep running on ours" reworded to
 *       the true scope: counterparty SMS requires the org's own identity
 *       (server/services/smsService.ts requireByoIdentity) and
 *       counterparty email never fronts the platform identity (the
 *       emailService lane contract). "Run on ours" holds only for Lob
 *       house mail and platform property data.
 *   B-4 meta — fix-and-flip and subdivision named in client/index.html
 *       (meta + JSON-LD) and the landing PAGE_DESCRIPTION, plus "track
 *       rehabs". Both verticals are registry_only under FD1 and are not
 *       in the launch five.
 *   B-5 samples — the Agents sample panels carried no label and read as
 *       real activity ("$14,820 / 37 of 37", "Confidence High · 87%").
 *       They now carry an "Illustrative example" label, the DayInLife
 *       idiom.
 *   B-6 landing wording — "A/B tested" (campaign variants are CRUD only;
 *       nothing writes variant stats), "voicemail" in the inbox (no
 *       inbound voice/voicemail webhook), "hand off to title"
 *       (/api/title-orders has no client caller), the "overnight comp
 *       run" (the nightly job matches imported tax-sale lists to the
 *       buy box and pulls no comps — server/jobs/overnightJobs.ts), and
 *       the Agents bullets "Pulls 10–20 comparables for any APN" (the
 *       comps tool needs a saved property with coordinates and defaults
 *       to 10 — server/ai/tools.ts), "offer band with confidence" (the
 *       blind-offer calculator has no confidence field), "Books calls"
 *       and "Tone-matches each seller" (no such code).
 *   B-7 e-sign — the changelog's "Native e-signing … without … paying a
 *       third-party signing vendor" marketed the ceremony as ours,
 *       against the standing ruling that the signing ceremony belongs to
 *       a customer-controlled specialist rail
 *       (shared/governance/constitution.ts rails.esign-ceremony-is-external).
 *   B-8a tax checklist — T-5 "every certificate becomes a trackable lead"
 *       (the delinquent-roll import creates owner/parcel leads, not
 *       certificates) and T-6 "Move a certificate into Deals — the
 *       redemption clock and foreclosure timeline follow" (certificates
 *       link only to a property, never a deal; no foreclosure timeline
 *       exists; the redemption clock lives on the certificate).
 *   B-8b servicing-for-others — the onboarding role choice ("Collect &
 *       service notes for others") and the data-step override promising
 *       "set your fee & escrow handling … escrow tracking" are pulled
 *       until the feature and its (f) pass exist: the servicer fee is
 *       hard-coded 0 (server/services/servicerRemittance.ts) and escrow
 *       analysis has no UI caller.
 *
 * If a capability is later built, change the pin in the same change as
 * the capability — the pin is what stops the copy running ahead of the
 * code.
 */
import { afterEach, describe, expect, it } from "vitest"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import fs from "node:fs"
import path from "node:path"
import { LANDING_COPY } from "../../client/src/pages/landing/copy"
import { Features } from "../../client/src/pages/landing/Features"
import { Agents } from "../../client/src/pages/landing/Agents"
import { Quotes } from "../../client/src/pages/landing/Quotes"
import { ONBOARDING_CHECKLIST_DATA } from "../../client/src/data/onboarding-checklist-data"
import { CUSTOMER_CHANGELOG } from "../../client/src/data/customer-changelog"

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

function readClientFile(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "../../client", rel), "utf8")
}

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "../..", rel), "utf8")
}

/** Text of every Agents tab panel, clicking through each tab. */
function allAgentsPanelsText(): string {
  const c = render(<Agents copy={LANDING_COPY.agents} />)
  const tabs = Array.from(c.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  // Vacuity floor: a renamed tab role would otherwise read as "clean".
  expect(tabs.length).toBeGreaterThanOrEqual(3)
  let text = ""
  for (const t of tabs) {
    act(() => t.click())
    text += "\n" + (c.querySelector('[role="tabpanel"]')?.textContent ?? "")
  }
  return text
}

describe("B-3: 'run on ours' is scoped to what the platform identity actually carries", () => {
  it("hero proof (module + served asset) scopes it to Lob house mail and platform property data", () => {
    const served = JSON.parse(readClientFile("public/landing-copy.json")) as {
      hero: { proof: string }
    }
    for (const proof of [LANDING_COPY.hero.proof, served.hero.proof]) {
      expect(proof).toContain("Connect your own Twilio, Amazon SES, Lob") // non-vacuous; 2026-12-30: email goes out through Amazon SES, never SendGrid
      expect(proof).not.toMatch(/or run on ours/i)
      expect(proof).toMatch(/only Lob house mail and platform property data run on ours/i)
    }
  })

  it("onboarding connect-services nudge (module + served asset) drops 'keep running on ours'", () => {
    const served = JSON.parse(readClientFile("public/onboarding-checklist.json")) as {
      connectServices: { description: string }
    }
    for (const d of [ONBOARDING_CHECKLIST_DATA.connectServices.description, served.connectServices.description]) {
      expect(d).toContain("your keys, your invoices") // non-vacuous
      expect(d).not.toMatch(/keep running on ours/i)
      expect(d).toMatch(/only Lob house mail and platform property data run on ours/i)
    }
  })
})

describe("B-4: registry-only verticals are not named in the public meta", () => {
  it("index.html meta + JSON-LD name neither fix-and-flip nor subdivision, and promise no rehab tracking", () => {
    const html = readClientFile("index.html")
    expect(html).toContain("land flippers, note investors") // non-vacuous
    expect(html).not.toMatch(/fix-and-flip/i)
    expect(html).not.toMatch(/subdivid/i)
    expect(html).not.toMatch(/track rehabs/i)
  })

  it("the landing PAGE_DESCRIPTION names neither vertical", () => {
    const src = readClientFile("src/pages/landing.tsx")
    expect(src).toContain("land flippers, note investors") // non-vacuous
    expect(src).not.toMatch(/fix-and-flippers/i)
    expect(src).not.toMatch(/subdividers/i)
  })
})

describe("B-5 + B-6: Agents panels are labelled illustrative and claim only shipped capabilities", () => {
  it("every tab's sample panel carries the illustrative label", () => {
    const text = allAgentsPanelsText()
    expect(text).toContain("Payments collected") // non-vacuous: servicing sample read
    const labels = text.match(/Illustrative example/g) ?? []
    expect(labels.length).toBeGreaterThanOrEqual(3)
  })

  it("analysis claims comps for a saved parcel and an offer band without confidence", () => {
    const text = allAgentsPanelsText()
    expect(text).toContain("Pulls comparables for a saved parcel")
    expect(text).not.toMatch(/10–20 comparables/i)
    expect(text).not.toMatch(/for any APN/i)
    expect(text).toContain("Suggests an offer band")
    expect(text).not.toMatch(/offer band with confidence/i)
  })

  it("communication claims no call booking and no tone-matching", () => {
    const text = allAgentsPanelsText()
    expect(text).toContain("Drafts replies. Handles objections.") // non-vacuous
    expect(text).not.toMatch(/Books calls/i)
    expect(text).not.toMatch(/Tone-matches/i)
  })
})

describe("B-6: Features and Quotes wording matches the code", () => {
  it("Features: no A/B testing claim, no voicemail in the inbox, no title hand-off", () => {
    const text = render(<Features copy={LANDING_COPY.features} />).textContent ?? ""
    expect(text).toContain("Mail platform") // non-vacuous
    expect(text).not.toMatch(/A\/B tested/i)
    expect(text).toContain("SMS and email in one thread")
    expect(text).not.toMatch(/voicemail/i)
    // non-vacuous: the signing card is present. Its wording moved from "track
    // signatures" to "track each one's status" when ToS §17 was conformed
    // (founder ruling 2026-12-17C G2-1); the title hand-off ban below is the
    // property this pins.
    expect(text).toContain("Prepare contracts for signature")
    expect(text).not.toMatch(/hand off to title/i)
  })

  it("Quotes: the overnight run matches imported tax-sale lists to the buy-box; it pulls no comps", () => {
    const text = render(<Quotes copy={LANDING_COPY.quotes} />).textContent ?? ""
    expect(text).toContain("Overnight buy-box match") // non-vacuous
    expect(text).toMatch(/imported tax-sale lists are matched against your buy-box overnight/i)
    expect(text).not.toMatch(/Comps pulled/i)
    expect(text).not.toMatch(/Overnight comp run/i)
  })
})

describe("B-7: the changelog no longer markets the signing ceremony as ours", () => {
  it("module + served asset carry the orchestrated-signing entry, not the native selling point", () => {
    const served = JSON.parse(readClientFile("public/customer-changelog.json")) as {
      entries?: unknown
      releases?: unknown
    }
    const moduleText = JSON.stringify(CUSTOMER_CHANGELOG)
    const servedText = JSON.stringify(served)
    for (const t of [moduleText, servedText]) {
      expect(t).toContain("Document signing") // non-vacuous
      expect(t).not.toMatch(/Native e-signing/i)
      expect(t).not.toMatch(/third-party signing vendor/i)
      expect(t).toMatch(/customer-controlled specialist e-sign rail/i)
    }
  })
})

describe("B-8a: the tax checklist steps name what the product does", () => {
  it("module + served asset: the roll import makes leads of parcels, and the clock lives on the certificate", () => {
    const served = JSON.parse(readClientFile("public/onboarding-checklist.json")) as {
      checklists: { tax_lien_deed: { title: string; description: string }[] }
    }
    const moduleSteps = ONBOARDING_CHECKLIST_DATA.checklists.tax_lien_deed
    for (const steps of [moduleSteps, served.checklists.tax_lien_deed]) {
      const text = steps.map((s) => `${s.title} — ${s.description}`).join("\n")
      expect(text).toContain("every parcel becomes a trackable lead") // non-vacuous
      expect(text).not.toMatch(/every certificate becomes a trackable lead/i)
      expect(text).not.toMatch(/Move a certificate into Deals/i)
      expect(text).not.toMatch(/foreclosure timeline/i)
      expect(text).toMatch(/redemption clock — time remaining and the current redemption amount/i)
    }
  })
})

describe("B-8b: servicing-for-others copy is pulled from onboarding", () => {
  it("the served onboarding asset registers no service override and no servicing-for-others promise", () => {
    const served = JSON.parse(readClientFile("public/onboarding-verticals.json")) as {
      noteRoleOverrides: Record<string, { dataSub: string }>
    }
    expect(served.noteRoleOverrides.invest).toBeDefined() // non-vacuous
    expect(served.noteRoleOverrides.service).toBeUndefined()
    const subs = Object.values(served.noteRoleOverrides).map((o) => o.dataSub).join("\n")
    expect(subs).not.toMatch(/servicing notes for others/i)
    expect(subs).not.toMatch(/fee & escrow/i)
  })

  it("the wizard offers no servicing-for-others role choice", () => {
    const src = readClientFile("src/pages/onboarding-v2.tsx")
    expect(src).toContain("I buy notes") // non-vacuous
    expect(src).not.toMatch(/I service notes/i)
    expect(src).not.toMatch(/Collect & service notes for others/i)
  })
})

describe("B-3 (register): the claims audit's BYOK source paragraph is no longer 'any channel'", () => {
  it("audit-public-claims.ts scopes 'run on ours' the same way", () => {
    const src = readRepoFile("scripts/audit-public-claims.ts")
    expect(src).toContain("RangeMeridian BYOK vault + connectors hub") // non-vacuous
    expect(src).not.toMatch(/Connect your own accounts for any\s+channel, or run on ours/)
    expect(src).not.toMatch(/accounts, or run on ours\."/)
    expect(src).toMatch(/only for Lob house mail/i)
  })
})
