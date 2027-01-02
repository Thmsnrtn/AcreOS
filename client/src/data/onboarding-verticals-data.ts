/**
 * Per-vertical onboarding config DATA — founder ruling #12(b).
 *
 * Source of truth for the 15-entry onboarding map + the note-role
 * data-step overrides. This module is NOT bundled by the client: the
 * wizard (client/src/pages/onboarding-v2.tsx) loads the same data as
 * the served asset /onboarding-verticals.json through the shared
 * static-data loader, and the pure selectors in
 * client/src/lib/onboarding-verticals.ts run over the fetched data
 * (the BD-6 / diet pattern; tests/unit/staticDataServedAsData.test.ts
 * pins the asset deep-equal to this module, so the two cannot drift).
 * Tests import this module synchronously; client code must not
 * value-import it (type-only imports are erased and fine).
 *
 * Regenerate the asset after editing:
 *   npx tsx -e 'import {VERTICAL_ONBOARDING, NOTE_ROLE_DATA_OVERRIDES} from "./client/src/data/onboarding-verticals-data"; import fs from "node:fs"; fs.writeFileSync("client/public/onboarding-verticals.json", JSON.stringify({verticals: VERTICAL_ONBOARDING, noteRoleOverrides: NOTE_ROLE_DATA_OVERRIDES}, null, 2)+"\n")'
 */
import type { BusinessType, NoteRole } from "@shared/models/persona-mapping";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export interface VerticalFinish {
  /** Destination route — must be a real registered route in App.tsx. */
  path: string;
  /** Primary CTA label on the finish screen. */
  cta: string;
  /** Finishing copy, in the vertical's own language. */
  blurb: string;
}

export interface VerticalOnboardingCopy {
  /** What this vertical calls its pipeline items — used in step copy. */
  noun: string;
  /** Data-step heading: [plain half, italic half] (house type treatment). */
  dataTitle: [string, string];
  /** Data-step subcopy in the vertical's language. */
  dataSub: string;
  /** The first file this type brings is a list of seller leads: offer the lead importer. */
  leadImport?: true;
  /** The type's own first record, when it is not a lead: a button that finishes setup there. */
  job?: {
    label: string;
    /** Must be a real registered route that opens the form or importer itself. */
    href: string;
    /** Where the import the copy promises is, when it needs a record first. */
    note?: string;
  };
  finish: VerticalFinish;
}

// ---------------------------------------------------------------------------
// The 15-entry map. Keys are the canonical registry ids.
// Finish destinations verified against App.tsx routes (test-pinned).
// ---------------------------------------------------------------------------

export const VERTICAL_ONBOARDING: Record<BusinessType, VerticalOnboardingCopy> = {
  land_flipper: {
    noun: "seller leads",
    dataTitle: ["Fill your", "seller pipeline."],
    dataSub:
      "Your job is raw land bought below market and resold at a profit. Pax can load a small set of realistic sample leads right now so you can see the loop work — parcel on the Map, blind offer, deal, resale — or import your own list. Wipe the samples whenever you're ready.",
    leadImport: true,
    finish: {
      path: "/maps",
      cta: "Make your first offer →",
      blurb:
        "Open a parcel on the Map to see what free public data says about it, then hand it to Pax to draft your offer letter at the price you set.",
    },
  },
  note_investor: {
    noun: "notes",
    dataTitle: ["Bring in", "your portfolio."],
    dataSub:
      "Your job is yield on paper you own. Import the notes you've acquired — payer, balance, rate, and payment — or load sample data first to see the book come alive.",
    finish: {
      path: "/money",
      cta: "Open your note book →",
      blurb:
        "The Finance door's Notes tab is your book: balances, payment schedules, dunning, and portfolio health in one place.",
    },
  },
  hybrid: {
    noun: "leads and notes",
    dataTitle: ["Two books,", "one workspace."],
    dataSub:
      "You run land and paper side by side. Pax can load realistic sample leads so Today shows both books working — land pipeline and note payments together.",
    leadImport: true,
    job: { label: "Import your notes", href: "/notes?action=new" },
    finish: {
      path: "/today",
      cta: "Open Today →",
      blurb:
        "Today is where both books meet each morning — land deals in the queue, note payments on the Cash Strip.",
    },
  },
  residential_wholesaler: {
    noun: "seller leads",
    dataTitle: ["Fill the top of", "your funnel."],
    dataSub:
      "Your job is contracts assigned to cash buyers. Load sample seller leads to see the pipeline work — intake, contract, assignment — or import your own list.",
    leadImport: true,
    finish: {
      path: "/deals",
      cta: "Open your deal pipeline →",
      blurb:
        "The Deals door runs your assignment pipeline — contract to buyer blast to assignment fee, with earnest money and state rules a click away.",
    },
  },
  fix_and_flip: {
    noun: "projects",
    dataTitle: ["Set up your", "flip pipeline."],
    dataSub:
      "Load sample data to see the deal pipeline and rehab tracking in motion, or import your own leads. Heads up: residential comps run through your connected ATTOM key.",
    leadImport: true,
    finish: {
      path: "/rehabs",
      cta: "Open your rehab board →",
      blurb:
        "The rehab board tracks each project from acquisition through milestones to listing-ready — budgets, contractors, and draws in one place.",
    },
  },
  buy_and_hold: {
    noun: "rentals",
    dataTitle: ["Set up your", "rental book."],
    dataSub:
      "Your job is doors that pay every month. Load sample data to see the workspace live, then bring in your rent roll — tenants, leases, and charges import together.",
    job: {
      label: "Add your first property",
      href: "/properties?action=new",
      note:
        "Your rent roll comes in one property at a time. Once the property is added, open Leases, then Units, and choose Import rent roll.",
    },
    finish: {
      path: "/rent-roll",
      cta: "Open your rent roll →",
      blurb:
        "The rent roll is home base: every door, every lease, every charge — with maintenance and renewals on their own pages alongside.",
    },
  },
  short_term_rental: {
    noun: "rentals",
    dataTitle: ["Set up your", "property book."],
    dataSub:
      "Load sample data to see the Bookings ledger live — recorded stays, occupancy, ADR, RevPAR and per-stay P&L — then record your own stays or import your channel's CSV export. Honest note: there is no live Airbnb/VRBO sync; every figure comes from amounts you record.",
    job: {
      label: "Add your first rental",
      href: "/properties?action=new",
      note:
        "Your stays come in one rental at a time. Once the rental is added, open Leases, then Bookings, and choose Import a CSV.",
    },
    finish: {
      path: "/leases?tab=bookings",
      cta: "Open your bookings →",
      blurb:
        "The Bookings tab records your nightly stays and shows occupancy, ADR, RevPAR and per-stay P&L from your own recorded amounts — there is no live channel sync, and RangeMeridian never suggests a market rate.",
    },
  },
  multifamily: {
    noun: "units",
    dataTitle: ["Set up your", "unit book."],
    dataSub:
      "Your job is occupied units and on-time rent. Load sample data to see the workspace live, then bring in your rent roll — leases carry per-unit labels and renewal countdowns.",
    job: {
      label: "Add your first building",
      href: "/properties?action=new",
      note:
        "Your rent roll comes in one building at a time. Once the building is added, open Leases, then Units, and choose Import rent roll.",
    },
    finish: {
      path: "/rent-roll",
      cta: "Open your rent roll →",
      blurb:
        "The rent roll tracks every unit's lease, rent, and renewal — with maintenance triage and unit-turn checklists built in.",
    },
  },
  mobile_home: {
    noun: "lot leases",
    dataTitle: ["Set up your", "park book."],
    dataSub:
      "Your job is lot rent, every month, every pad. Load sample data to see the workspace live, then bring in your lot leases — rent ledger, renewals, and park maintenance together.",
    job: {
      label: "Add your first park",
      href: "/properties?action=new",
      note:
        "Your lot leases come in one park at a time. Once the park is added, open Leases, then Units, and choose Import rent roll.",
    },
    finish: {
      path: "/rent-roll",
      cta: "Open your rent roll →",
      blurb:
        "The rent roll runs your lot leases — rent receipts, renewal countdowns, and maintenance dispatch for park infrastructure.",
    },
  },
  commercial: {
    noun: "leases",
    dataTitle: ["Set up your", "lease book."],
    dataSub:
      "Your job is signed leases and collected base rent. Load sample data to see the workspace live, then bring in your leases. CAM reconciliation, rent steps and $/sqft live on the Leases → Commercial tab; percentage rent isn't modeled yet.",
    job: {
      label: "Add your first property",
      href: "/properties?action=new",
      note:
        "Your leases come in one property at a time. Once the property is added, open Leases, then Units, and choose Import rent roll.",
    },
    finish: {
      path: "/leases",
      cta: "Open your leases →",
      blurb:
        "The lease book tracks terms, base-rent charges, expirations, and maintenance — the core commercial loop — plus CAM reconciliation, rent steps and $/sqft on its Commercial tab.",
    },
  },
  creative_finance: {
    noun: "deals",
    dataTitle: ["Set up your", "carry pipeline."],
    dataSub:
      "Your job is deals that become paper — subject-to, wraps, lease-options. Load sample data to see a seller-financed deal flow from close to carried note, or import your own leads.",
    leadImport: true,
    finish: {
      path: "/money",
      cta: "Open your carried-note book →",
      blurb:
        "Close & Carry turns a closed seller-finance sale into a serviced note — your carried book lives behind the Finance door, with the Dodd-Frank checker alongside.",
    },
  },
  developer: {
    noun: "projects",
    dataTitle: ["Set up your", "project pipeline."],
    dataSub:
      "Your job is entitled dirt. Load sample data to see the workspace live, then track permits, county timelines, and lot pricing per project.",
    leadImport: true,
    finish: {
      path: "/permits",
      cta: "Open permits & timelines →",
      blurb:
        "Permits and county timelines are your critical path — track each submission, milestone, and recording date per project.",
    },
  },
  subdivider: {
    noun: "parcels",
    dataTitle: ["Find your", "parent parcel."],
    dataSub:
      "Your job is acreage split into lots that sell. Load sample data to see the workspace live — then the real work starts on the Map: find the parent parcel worth splitting.",
    leadImport: true,
    finish: {
      path: "/maps",
      cta: "Find a parent parcel →",
      blurb:
        "Start on the Map: find acreage worth splitting, then run the split from the parcel's Subdivision tab — plats, phases, and lot pricing follow.",
    },
  },
  tax_lien_deed: {
    noun: "certificates",
    dataTitle: ["Set up your", "certificate book."],
    dataSub:
      "Your job is certificates bought right and redemptions tracked to the day. Load sample data to see the workspace live, then bring in your certificates — every redemption window on one clock.",
    job: {
      label: "Import your certificates",
      href: "/redemption-clock?import=1",
    },
    finish: {
      path: "/redemption-clock",
      cta: "Open the redemption clock →",
      blurb:
        "The redemption clock tracks every certificate's window — auction worksheets, state rules, and quiet-title next steps are one click away.",
    },
  },
  agent_investor: {
    noun: "leads",
    dataTitle: ["One loop,", "clients and you."],
    dataSub:
      "You run the same sourcing loop for clients and your own book — map to owner to offer. Pax can load a small set of realistic sample leads so Today is live from the start.",
    leadImport: true,
    finish: {
      path: "/maps",
      cta: "Make your first offer →",
      blurb:
        "Open a parcel on the Map to see what free public data says about it, then hand it to Pax to draft your offer letter at the price you set — the same loop works for client deals and your own.",
    },
  },
};

// ---------------------------------------------------------------------------
// Note-role data-step overrides — the note jobs each have a real first
// job that isn't "load 50 leads". Applied ON TOP of the note_investor entry
// when businessType === "note_investor".
//
// Founder ruling 2026-12-08 (claims pass, PR #1234 call 8): there is NO
// "service" override. The servicing-for-others copy is pulled until the
// feature and its (f) liability pass exist (the servicer fee was
// hard-coded 0 and escrow handling had no UI). A stored "service" role
// resolves through the selector's fallback to the invest override.
// ---------------------------------------------------------------------------

export interface NoteRoleDataOverride {
  dataTitle: [string, string];
  dataSub: string;
  jobLabel: string;
  jobHref: string;
}

export const NOTE_ROLE_DATA_OVERRIDES: Partial<Record<NoteRole, NoteRoleDataOverride>> = {
  invest: {
    dataTitle: ["Bring in", "your portfolio."],
    dataSub:
      "Your job is yield on paper you own. Import the notes you've acquired — payer, balance, rate, and payment — or load sample data first to see the book come alive.",
    jobLabel: "Import your note portfolio",
    jobHref: "/notes?action=new",
  },
  originate: {
    dataTitle: ["Set up", "origination."],
    dataSub:
      "Your job is creating paper. Write a seller-financed note with its own rate and term — or load sample data first to see the pipeline.",
    // The new-note form. There is no default rate or term to set anywhere.
    jobLabel: "Create your first note",
    jobHref: "/finance?action=new",
  },
};

/** The served asset's shape: both registries in one fetch. */
export interface OnboardingVerticalsData {
  verticals: Record<BusinessType, VerticalOnboardingCopy>;
  noteRoleOverrides: Partial<Record<NoteRole, NoteRoleDataOverride>>;
}
