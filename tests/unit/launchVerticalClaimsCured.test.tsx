// @vitest-environment jsdom
/**
 * Bar (g) "Claims" pass, launch five (2026-12-08) — the four copy cures, pinned
 * on the surface a visitor actually gets: the RENDERED landing sections
 * (Features, and every tab of Agents) and the SERVED /onboarding-verticals.json.
 *
 * Each cure REMOVED an outward claim the code does not back. Evidence and
 * reasoning: docs/evidence/2026-12-08/claims-pass-*.md.
 *
 *   C-L1 land  — "Ranked by acreage band and recency. Confidence score on every
 *                result." Comps are sorted by distance and carry no per-result
 *                confidence (server/services/comps.ts).
 *   C-L2 land  — "easements" as something parcel intel shows / Pax flags. No
 *                data source detects easements; the product itself says so
 *                (server/services/landlockedCheck.ts LANDLOCKED_CAVEATS).
 *   C-N1 notes — "Watches title" / "Monitors title status across counties".
 *                The only collateral watch is tax status where a county GIS
 *                maps it; liens and probate are watched nowhere
 *                (server/services/trust/collateralWatchService.ts header).
 *   C-W1 wholesale — "Load sample seller leads to see … buyer blast …". The
 *                wholesale sample seeds no buyer_blasts row
 *                (server/services/onboarding/sampleSeeder.ts
 *                buildWholesalerFixtures).
 *
 * If a capability is later built, change the pin in the same change as the
 * capability — the pin is what stops the copy running ahead of the code.
 */
import { afterEach, describe, expect, it } from "vitest"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import fs from "node:fs"
import path from "node:path"
import { LANDING_COPY } from "../../client/src/pages/landing/copy"
import { Features } from "../../client/src/pages/landing/Features"
import { Agents } from "../../client/src/pages/landing/Agents"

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

describe("bar (g) launch-five cures hold on the rendered landing", () => {
  it("Features: comps claim no ranking-by-acreage or per-result confidence; parcel intel claims no easements", () => {
    const text = render(<Features copy={LANDING_COPY.features} />).textContent ?? ""
    // non-vacuous: the two cards are still rendered
    expect(text).toContain("Comp engine")
    expect(text).toContain("Parcel intel")
    expect(text).not.toMatch(/acreage band/i)
    expect(text).not.toMatch(/confidence score/i)
    expect(text).not.toMatch(/easement/i)
  })

  it("Agents (every tab): no easement flagging, no title watching", () => {
    const text = allAgentsPanelsText()
    // non-vacuous: the servicing and analysis panels were both read
    expect(text).toContain("Services notes")
    expect(text).toMatch(/wetlands/i)
    expect(text).not.toMatch(/easement/i)
    expect(text).not.toMatch(/\btitle\b/i)
  })
})

describe("bar (g) launch-five cures hold on the served onboarding asset", () => {
  const served = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../client/public/onboarding-verticals.json"), "utf8"),
  ) as { verticals: Record<string, { dataSub: string }> }

  it("wholesale sample-data copy does not promise a buyer blast the sample never seeds", () => {
    const sub = served.verticals.residential_wholesaler?.dataSub ?? ""
    expect(sub).toMatch(/sample seller leads/i) // non-vacuous
    expect(sub).not.toMatch(/blast/i)
  })
})
