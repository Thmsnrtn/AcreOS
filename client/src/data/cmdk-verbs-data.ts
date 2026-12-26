/**
 * ⌘K palette verb DATA — the PALETTE_VERBS records.
 *
 * Source of truth for the verb registry, but NOT part of the client
 * bundle: the command palette loads the same data as the served asset
 * /palette-verbs.json (generated verbatim from PALETTE_VERBS below)
 * through the shared static-data loader, so the records ship as data,
 * not JS (the BD-6 / legal-docs / #680 pattern; tests/unit/
 * staticDataServedAsData.test.ts pins the asset deep-equal to this
 * module and byte-identical to the generator's output, so the two
 * cannot drift). The types, the loaded-shape guard and the loading
 * hook stay in client/src/lib/cmdkVerbs.ts. Tests import this module
 * synchronously; client code must not value-import it (type-only
 * imports are erased and fine).
 *
 * Labels still resolve from `@/lib/labels.ts` Verbs canon (Wave 9) at
 * generation time, so the palette stays in lockstep with buttons +
 * toasts elsewhere in the app — the asset carries the resolved canon
 * strings, baked in by the generator.
 *
 * Each verb is a pure data record:
 *   • `id`        stable key (telemetry + recency tracking)
 *   • `label`     user-visible string (must be a `Verbs` value)
 *   • `path`      route the palette navigates to on selection
 *   • `keywords`  extra haystack terms for the matcher (e.g. aliases,
 *                 verb-related synonyms users type instead of the verb)
 *   • `scope`     which scope chip surfaces this verb when active
 *   • `iconKey`   lucide-react icon name (resolved in command-palette.tsx)
 *
 * A verb that opens a dialog uses `path` with a `?action=` query string —
 * the destination page must read it and open the dialog. This
 * keeps the palette stateless.
 *
 * Regenerate the asset after editing:
 *   npx tsx -e 'import {PALETTE_VERBS} from "./client/src/data/cmdk-verbs-data"; import fs from "node:fs"; fs.writeFileSync("client/public/palette-verbs.json", JSON.stringify(PALETTE_VERBS,null,2)+"\n")'
 */

import { Verbs } from "@/lib/labels";
import type { PaletteVerb } from "@/lib/cmdkVerbs";

/**
 * Order doesn't matter — the matcher re-sorts on every keystroke.
 *
 * Every entry must do something on arrival. An action that needs a chosen
 * record (close a deal as won, qualify or archive a lead) has no entry here:
 * it linked to a list that ignored it. Find the record by name instead; its
 * row offers those actions. tests/unit/paletteVerbsArrive.test.tsx checks that
 * each destination reads the parameter its link carries.
 */
export const PALETTE_VERBS: readonly PaletteVerb[] = [
  // ── Lead lifecycle ──────────────────────────────────────────────────
  {
    id: "verb:lead-add",
    label: Verbs.LEAD_CREATE,
    hint: "Capture a new lead",
    path: "/leads?action=new",
    keywords: ["lead", "new", "create", "capture", "prospect"],
    scope: "leads",
    iconKey: "UserPlus",
  },
  {
    id: "verb:lead-edit",
    label: Verbs.LEAD_EDIT,
    path: "/leads",
    keywords: ["update", "modify", "change"],
    scope: "leads",
    iconKey: "ClipboardList",
  },
  {
    id: "verb:skip-trace",
    label: "Skip trace",
    hint: "Look up phone, email, & address",
    path: "/skip-tracing",
    keywords: ["skip", "trace", "lookup", "find", "owner"],
    scope: "leads",
    iconKey: "Search",
  },

  // ── Property lifecycle ──────────────────────────────────────────────
  {
    id: "verb:property-add",
    label: Verbs.PROPERTY_CREATE,
    path: "/properties?action=new",
    keywords: ["parcel", "land", "new"],
    scope: "properties",
    iconKey: "Home",
  },
  {
    id: "verb:property-edit",
    label: Verbs.PROPERTY_EDIT,
    path: "/properties",
    keywords: ["update", "edit"],
    scope: "properties",
    iconKey: "Building2",
  },
  {
    id: "verb:run-avm",
    label: Verbs.PROPERTY_RUN_AVM,
    hint: "Run the valuation model",
    path: "/avm",
    keywords: ["avm", "valuation", "value", "estimate", "appraisal"],
    scope: "properties",
    iconKey: "TrendingUp",
  },

  // ── Deal lifecycle ──────────────────────────────────────────────────
  {
    id: "verb:deal-new",
    label: Verbs.DEAL_CREATE,
    path: "/deals?action=new",
    keywords: ["deal", "transaction", "open"],
    scope: "deals",
    iconKey: "FileText",
  },
  {
    id: "verb:generate-offer",
    label: "Generate offer",
    hint: "Draft an offer letter",
    path: "/offers",
    keywords: ["offer", "draft", "letter", "generate"],
    scope: "deals",
    iconKey: "Sparkles",
  },

  // ── Communication ───────────────────────────────────────────────────
  {
    id: "verb:send-letter",
    label: Verbs.SEND_LETTER,
    path: "/outreach/mail",
    keywords: ["mail", "post", "letter", "direct"],
    scope: "inbox",
    iconKey: "Mail",
  },
  {
    id: "verb:send-text",
    label: Verbs.SEND_SMS,
    hint: "From a campaign",
    path: "/campaigns",
    keywords: ["sms", "text", "message"],
    scope: "inbox",
    iconKey: "MessageSquare",
  },
  {
    id: "verb:send-email",
    label: Verbs.SEND_EMAIL,
    hint: "From a campaign",
    path: "/campaigns",
    keywords: ["email", "compose", "send"],
    scope: "inbox",
    iconKey: "Send",
  },
  {
    id: "verb:make-call",
    label: Verbs.CALL,
    hint: "Place a call from a lead's record",
    path: "/leads",
    keywords: ["call", "dial", "phone"],
    scope: "inbox",
    iconKey: "Phone",
  },
  {
    id: "verb:new-task",
    label: "New task",
    path: "/tasks?action=new",
    keywords: ["task", "todo", "remind"],
    scope: "global",
    iconKey: "ListTodo",
  },

  // ── Generic CRUD ────────────────────────────────────────────────────
  {
    id: "verb:export",
    label: Verbs.EXPORT,
    hint: "Download CSV / Excel",
    path: "/data-export",
    keywords: ["export", "download", "csv", "excel"],
    scope: "global",
    iconKey: "Download",
  },
  {
    id: "verb:import",
    label: Verbs.IMPORT,
    hint: "Upload CSV / mapping",
    path: "/import",
    keywords: ["import", "upload", "csv", "load"],
    scope: "global",
    iconKey: "Upload",
  },

  // ── Org / settings ──────────────────────────────────────────────────
  {
    id: "verb:switch-org",
    label: "Switch organization",
    hint: "Change the active workspace",
    path: "/settings?tab=org",
    keywords: ["org", "organization", "workspace", "switch", "change"],
    scope: "settings",
    iconKey: "Settings",
  },
  {
    id: "verb:invite-teammate",
    label: "Invite teammate",
    path: "/settings?tab=team",
    keywords: ["invite", "team", "user", "add"],
    scope: "settings",
    iconKey: "UserPlus",
  },
  {
    id: "verb:open-billing",
    label: "Open billing",
    path: "/settings?tab=billing",
    keywords: ["billing", "subscription", "plan", "invoice"],
    scope: "settings",
    iconKey: "DollarSign",
  },
];
