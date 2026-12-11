// @vitest-environment jsdom
/**
 * Bar (g) "Claims" pass — batch C (mini) copy cures: the two leftover
 * items the PR #1246 auditor flagged as desk-owed
 * (audit-pr1246-2026-12.md §siblings), pinned on the RENDERED landing
 * sections.
 *
 *   C-1 DayInLife overnight lines — the AFTER column asserted an
 *       overnight comp run ("22 leads comped overnight … with
 *       confidence scores"; "Overnight: comps run, replies drafted,
 *       …"), the mechanism determination L-7 in the claims pass
 *       disproved: the nightly deal machine
 *       (server/jobs/overnightJobs.ts — once per UTC day from 01:00)
 *       matches the org's OWN imported tax-sale listings against the
 *       buy box the org set and scores the matches on measured
 *       signals (server/services/dealMachineFeedstock.ts). It pulls
 *       no comps, creates no leads, and its scores are match scores,
 *       not confidence scores. The section's illustrative note
 *       disclaims the counts, not the capabilities, so the capability
 *       sentences themselves are what is cured here. The drips clause
 *       stays: the sequence processor runs every 60 seconds in the
 *       production scheduler (server/jobs/runScheduledJobs.ts), so
 *       sequences an operator turned on do go out when due,
 *       overnight included.
 *   C-2 Features N-3 — "Note ledger: Auto-pay, receipts, late
 *       notices" was graded OVERCLAIM (partial) in the note_investor
 *       record. The true subset, from the note-servicing code: ACH
 *       auto-pay is real (borrower mandates plus the hourly
 *       submit/reconcile cycle — server/jobs/achAutopayRun.ts, wired
 *       at server/jobs/runScheduledJobs.ts); receipts are emailed
 *       only for processor payments, never for ones the operator
 *       recorded by hand (server/services/borrower/
 *       portalPaymentPosting.ts — sendReceipt is set by the processor
 *       posting paths, and its input contract says hand-recorded
 *       money gets no receipt); late notices are PREPARED by the
 *       delinquency ladder and wait for the lender's tap — dispatch
 *       is never automatic (server/services/financeAgent.ts: "a
 *       reminder was PREPARED — not sent"). The card now names
 *       exactly that subset.
 *
 * If a capability is later built (e.g. ladder notices ever send
 * without a tap), change the pin in the same change as the
 * capability — the pin is what stops the copy running ahead of the
 * code.
 */
import { afterEach, describe, expect, it } from "vitest"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import fs from "node:fs"
import path from "node:path"
import { LANDING_COPY } from "../../client/src/pages/landing/copy"
import { DayInLife } from "../../client/src/pages/landing/DayInLife"
import { Features } from "../../client/src/pages/landing/Features"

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

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "../..", rel), "utf8")
}

describe("C-1: DayInLife's overnight lines name the deal machine's real mechanism", () => {
  it("the AFTER column: buy-box matching of the org's own listings, scored — no comps, no confidence", () => {
    const c = render(<DayInLife copy={LANDING_COPY.day} />)
    const after = c.querySelector(".lp-day-after")?.textContent ?? ""
    expect(after).toContain("22 listings matched your buy box overnight") // non-vacuous
    expect(after).toContain("4 scored at the top")
    expect(after).not.toMatch(/comped/i)
    expect(after).not.toMatch(/comps run/i)
    expect(after).not.toMatch(/confidence/i)
    // The whole section carries no confidence claim either (the BEFORE
    // column's "not comped or deduped" is the operator's manual pain
    // and is not asserted on here).
    expect(c.textContent ?? "").not.toMatch(/confidence/i)
    expect(c.textContent ?? "").toContain("Illustrative example") // non-vacuous: the note still renders
  })

  it("the closing line: tax-sale lists matched to the buy box, and the drips the operator turned on", () => {
    const c = render(<DayInLife copy={LANDING_COPY.day} />)
    const after = c.querySelector(".lp-day-after")?.textContent ?? ""
    expect(after).toContain(
      "Overnight: your tax-sale lists are matched against your buy box, and the drips you turned on go out.",
    )
    expect(after).not.toMatch(/replies drafted/i)
  })
})

describe("C-2: the Features note-ledger card names exactly the true subset (N-3)", () => {
  it("ACH auto-pay, receipts scoped to portal payments, late notices drafted for a tap", () => {
    const text = render(<Features copy={LANDING_COPY.features} />).textContent ?? ""
    expect(text).toContain("Note ledger") // non-vacuous
    expect(text).toContain(
      "ACH auto-pay, receipts on portal payments, late notices drafted for your tap. Seller-finance back office.",
    )
    // The unqualified original line is gone: no bare "late notices."
    // sentence and no unscoped receipts claim.
    expect(text).not.toMatch(/Auto-pay, receipts, late notices\./)
    expect(text).not.toMatch(/late notices\./i)
  })
})

describe("C-1 (register + census): the audits move with the copy", () => {
  it("the claims register exempts the cured count token, not the disproved one", () => {
    const src = readRepoFile("scripts/audit-public-claims.ts")
    expect(src).toContain('"22 listings": "DayInLife illustrative scenario count') // non-vacuous
    expect(src).not.toContain('"22 leads"')
  })

  it("the provenance baseline no longer carries DayInLife (its only signal line was the cured one)", () => {
    const census = JSON.parse(readRepoFile("scripts/inline-provenance-census.json")) as {
      mechanicalBaseline: Record<string, number>
    }
    expect(census.mechanicalBaseline["client/src/pages/landing/Features.tsx"]).toBeUndefined() // #1234 cured Features' only signal line, so its baseline entry is removed too
    expect(census.mechanicalBaseline["client/src/pages/landing/DayInLife.tsx"]).toBeUndefined()
  })
})
