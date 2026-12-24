/**
 * Help-centre copy — the feature guides and FAQ items for /help.
 *
 * This module is the SOURCE OF TRUTH for the copy, but it is not part of
 * the client bundle: the HelpContent component loads the same data as a
 * static asset (/help-content.json, generated verbatim from these arrays)
 * so the strings ship as data, not JS (the BD-6 / legal-docs pattern).
 * tests/unit/staticDataServedAsData.test.ts pins the served asset
 * deep-equal to these arrays — edit here, regenerate the asset, and the
 * pin keeps the two from drifting.
 *
 * Two kinds of value stay OUT of the data on purpose:
 *  - Icons are lucide component NAMES; the component maps each name back
 *    to the component it imported before this extraction.
 *  - Strings that interpolate the Pax glossary's single-source constants
 *    carry {{TOKEN}} placeholders instead of baked values; the component
 *    substitutes them at render time from @shared/pax-glossary-core, so
 *    the one-edit Pax copy flip still propagates (same discipline as the
 *    legal-doc assets).
 */

export interface HelpFeatureGuide {
  /** Lucide icon component name, e.g. "Users". */
  icon: string;
  title: string;
  description: string;
  details: string[];
}

export interface HelpFaqItem {
  question: string;
  answer: string;
}

export const HELP_FEATURE_GUIDES: HelpFeatureGuide[] = [
  {
    icon: "Users",
    title: "Leads & CRM",
    description: "Manage your seller and buyer leads with a full-featured CRM system.",
    details: [
      "Import leads from various sources or add them manually",
      "Move each lead through RangeMeridian's lead stages, from new to closed",
      "Store contact information, notes, and communication history",
      "Add dated follow-up tasks, and switch on sequences that send from your own connected email or number",
      "Search leads by name, contact or address, and filter by stage or owner"
    ]
  },
  {
    icon: "Map",
    title: "Properties & Inventory",
    description: "Track all properties in your pipeline from acquisition to sale.",
    details: [
      "Add properties with parcel data, acreage, and location details",
      "Work a due-diligence checklist and generate documents for a property",
      "Track property status (prospect, due diligence, offer sent, under contract, owned, listed, sold)",
      "View properties on an interactive map",
      "Pull comparable sales for a property"
    ]
  },
  {
    icon: "GitBranch",
    title: "Deals Pipeline",
    description: "Visualize and manage deals from initial offer to closing.",
    details: [
      "Kanban deal board with set stages, named for your kind of business",
      "Track offer amounts, counter-offers, and negotiations",
      "Set a closing date and add dated tasks to a deal",
      "Associate deals with leads and properties",
      "Calculate profit margins and ROI projections"
    ]
  },
  {
    icon: "Mail",
    title: "Campaigns (Email, SMS, Direct Mail)",
    description: "Run multi-channel marketing campaigns to reach motivated sellers.",
    details: [
      "Create email campaigns with templates and personalization",
      "Text leads from your own connected Twilio or Telnyx number, with consent and opt-out handling",
      "Send letters and postcards through your own Lob or PostGrid key, or through RangeMeridian house mail paid for with purchased credits",
      "Set a planned send date as a reminder, then send when you're ready (campaigns are not sent automatically)",
      "Track responses and the deals they lead to (opens and clicks are not tracked)"
    ]
  },
  {
    icon: "Banknote",
    title: "Finance & Notes",
    description: "Manage seller financing and track note performance.",
    details: [
      "Create and track seller finance notes",
      "Set up payment schedules and amortization",
      "Monitor payment status; RangeMeridian prepares borrower reminders for you to approve before they go out",
      "Give borrowers a portal; online payments run on your own connected Stripe account",
      "Track portfolio performance and cash flow"
    ]
  },
  {
    icon: "Bot",
    title: "Pax",
    description: "{{PAX_STANDING_LINE}}",
    details: [
      "Ask about your leads, properties, deals or notes — Pax answers from your own records",
      "Ask it to update a record — a lead's status, a task, a deal — and it does, leaving a receipt",
      "Ask for a draft — an email, a text, an offer letter — and it writes one for you to read",
      "Turn on rules that run by themselves: workflows, campaign sequences, scheduled prompts, lead scoring",
      "One button under {{PAX_CONTROLS_LABEL}} pauses everything that runs on its own"
    ]
  },
  {
    icon: "Phone",
    title: "Texts & calls on your own Twilio account",
    description: "RangeMeridian sends your texts and places your calls through your own Twilio account. The account, its identity checks and its phone number are yours, and Twilio bills you directly. These are the steps in the order a new Twilio account meets them.",
    details: [
      "Create a Twilio account at twilio.com and secure its sign-in — Twilio asks for a second step, such as a code by text",
      "Complete Twilio's Trust Hub customer profile. Twilio checks your identity first, then asks for your business details, including your business registration number",
      "Wait for Twilio to approve the profile. Twilio will not sell you a phone number until it does, and approval is not instant",
      "Buy a US local phone number in the Twilio console. Twilio charges a monthly fee for the number, billed to you",
      "To text owners, register your brand and campaign for A2P 10DLC with Twilio. Settings → Pax & connections shows the fields Twilio asks for and your registration status; texts to owners stay blocked until the registration is confirmed",
      "Connect the account under Settings → Your provider keys: enter your Account SID, Auth Token and the number as accountSid:authToken:phoneNumber. RangeMeridian asks Twilio whether the credentials work when you save them",
      "RangeMeridian never texts or calls from its own account for you, and never verifies or registers with Twilio on your behalf — Twilio's terms, identity checks and messaging rules apply to your account"
    ]
  }
];

export const HELP_FAQ_ITEMS: HelpFaqItem[] = [
  {
    question: "How do I get started with RangeMeridian?",
    answer: "After signing up, complete the onboarding wizard to configure your organization. Start by importing or adding your first leads, then explore the different modules like Properties, Deals, and Campaigns. Today shows what needs your attention first."
  },
  {
    question: "What's the difference between Platform and Custom credentials?",
    answer: "Email, texts and calls to a seller, buyer or borrower always go out from your own identity: an email domain or AWS SES account you connect, and your own Twilio or Telnyx number, under Settings → Your provider keys. RangeMeridian never sends them from a shared address or a shared number. Letters and postcards can go through your own Lob or PostGrid key, or through RangeMeridian house mail, which is paid for with purchased credits and still goes out under your verified sender name. RangeMeridian's own address is used only for mail to you, like receipts and trial notices."
  },
  {
    question: "How does the credit system work?",
    answer: "Some actions use credits: skip traces, email sent through RangeMeridian's sending service, and RangeMeridian house mail. Texts, and anything sent on your own provider keys, use no credits. House mail can only be paid for with purchased credits, never with your plan's monthly credits. You can see your balance and buy credits in Settings."
  },
  {
    question: "Can I import existing leads?",
    answer: "Yes! RangeMeridian supports bulk lead import via CSV files. Navigate to the Leads page and use the Import feature. You can map your CSV columns to RangeMeridian fields and even deduplicate leads during import."
  },
  {
    question: "How does Pax work?",
    answer:
      "{{PAX_MENTAL_MODEL}} The chat and the queue are behind the Pax door in the sidebar. The switches, the receipts and the pause button are under {{PAX_CONTROLS_LABEL}}. Most plans include a set number of Pax messages each month; connect your own AI key under Settings \u2192 Your provider keys to chat past it."
  },
  {
    question: "Can Pax email or text someone without me?",
    answer:
      "No. {{PAX_FIXED_RULE}} Pax writes the message and puts it in \"{{PAX_QUEUE}}\" on the Pax page, with what it wrote and why. You approve it, edit it, or reject it \u2014 nothing leaves until you do. Drips and campaign sequences you switched on are the exception: those go out on the schedule you set, and each one has its own switch."
  },
  {
    question: "How do I stop Pax?",
    answer:
      "Open {{PAX_CONTROLS_LABEL}} and tap Pause, then choose how long. That stops the things that run without you \u2014 workflows, campaign sequences, scheduled prompts, lead scoring, borrower reminder prep. {{PAX_PAUSE_STILL_WORKS}} The same page lists each of them separately, so you can switch off one thing instead of all of it."
  },
  {
    question: "Is my data secure?",
    answer: "Connections to RangeMeridian are HTTPS-only, specific sensitive fields are encrypted one by one, and your data is kept separate by organization. The Security page lists exactly what is encrypted. You can also connect your own provider keys, so messages go out on your accounts."
  },
  {
    question: "How do I track deal profitability?",
    answer: "Use the Deals Pipeline to track acquisition costs, selling price, and associated expenses. The deal calculator helps you analyze potential profit margins before making offers. Finance module tracks ongoing returns from seller-financed notes."
  },
  {
    question: "Can multiple team members use RangeMeridian?",
    answer: "Yes, RangeMeridian supports team collaboration. Organization members can access shared leads, properties, and deals. Your plan includes a set number of seats, and an admin can invite team members under Settings → Organization."
  }
];
