import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { usePersona, useTerm } from "@/hooks/use-persona";
import { usd } from "@/lib/format";
import {
  AlertTriangle,
  Send,
  ExternalLink,
  Navigation,
  Hammer,
  Wallet,
  Search,
  Users,
  TrendingUp,
  FileSignature,
  ClipboardCheck,
  PiggyBank,
  Layers,
} from "lucide-react";
import type { Lead, Property } from "@shared/schema";
import { okOrThrow } from "@/lib/fetch-honesty";
import { Skeleton } from "@/components/ui/skeleton";
import { useNoteBookFigures } from "@/hooks/use-note-book-figures";
import { SampleExcludedNote } from "@/components/finance/SampleExcludedNote";

/**
 * The org's lead count, from the server's `total` — the strips used to count
 * the default 25-row page, so "N owner targets" topped out at 25 for any
 * real book (DEFECT-0158). null while loading or if the read failed.
 */
function useLeadTotal(): number | null {
  const { data } = useQuery<number>({
    queryKey: ["maps", "lead-total"],
    queryFn: async () => {
      const res = await okOrThrow(await fetch("/api/leads?page=1&pageSize=1", { credentials: "include" }));
      const json = await res.json();
      return Number(json?.total ?? 0);
    },
  });
  return data ?? null;
}

interface Props {
  /**
   * Properties already loaded by the maps page — passed in so the
   * strip can render owned/listed counts without re-fetching. The
   * strip otherwise owns its own queries for notes + leads + deals.
   */
  properties: Property[];
  /**
   * Total mappable property count from the page (used in the empty-state
   * decision: "no data" vs "data but persona has no entries yet").
   */
  hasAnyProperties: boolean;
}

/**
 * PersonaMapStrip — a single horizontal strip above the existing map
 * canvas that re-flavors the same map for who's using it.
 *
 * The strip does NOT change the map canvas or remove existing modes
 * (per the customer-nav contract: five fixed doors, persona changes
 * content not chrome). It surfaces persona-relevant quick stats +
 * one prominent CTA so the door feels like "their kind of map" at
 * first glance.
 *
 * The four investor personas each get a genuinely distinct job here —
 * the map is central for land, secondary or de-emphasized for the note
 * roles:
 *
 *   land_investor → Parcel & owner tools: sourcing is the job. Parcel/owner
 *     lookup + comps are front-and-center; the map IS their home page.
 *   note_investor → Portfolio yield: notes don't live on a map. The strip
 *     de-emphasizes geography and surfaces portfolio yield + the notes book.
 *   note_originator → Origination pipeline: their job is CREATING paper.
 *     Surfaces the deals→notes origination entrypoint, not parcel discovery.
 *   note_servicer → Servicing book: they don't own collateral, they service
 *     it. Surfaces the most-delinquent + the servicing book; the map is a
 *     locator, not the workspace.
 *
 *   wholesaler → Curb capture: motivated-seller pin counts + DriveMode.
 *   fix_flipper → Inventory + projects: owned-property counts by status
 *     + top active project, in flip vocabulary.
 *   subdivider → Subdivision progress: parent parcels, lots sold, basis
 *     recovered, stalled permit gates — real /api/subdivider/dashboard
 *     data, not the flipper's inventory framing (wave V2, ruling #11).
 *   landlord → Inventory in landlord-honest vocabulary (same real
 *     status counts; see InventoryStrip for why NOT occupancy words).
 */
export function PersonaMapStrip({ properties, hasAnyProperties }: Props) {
  const persona = usePersona();
  const collateralLabel = useTerm("entity.property");
  const motivatedSellerLabel = useTerm("entity.lead");

  switch (persona) {
    case "land_investor":
      return (
        <ParcelToolsStrip
          properties={properties}
          hasAnyProperties={hasAnyProperties}
        />
      );
    case "note_investor":
      return <PortfolioYieldStrip />;
    case "note_originator":
      return <OriginationStrip />;
    case "note_servicer":
      return <ServicingStrip propertyLabel={collateralLabel} />;
    case "wholesaler":
      return (
        <CurbCaptureStrip
          leadLabel={motivatedSellerLabel}
          hasAnyProperties={hasAnyProperties}
        />
      );
    case "fix_flipper":
      return <InventoryStrip properties={properties} />;
    // Subdividers' unit of work is parent parcel → child lots, not
    // reno/list inventory — they get real subdivision rollups, not the
    // flipper strip with the wrong words (wave V2, ruling #11).
    case "subdivider":
      return <SubdividerStrip hasAnyProperties={hasAnyProperties} />;
    // tax_delinquent buyers research parcels pre-auction — the parcel tools
    // strip is their map workspace (same real data as land investors).
    case "tax_delinquent":
      return (
        <ParcelToolsStrip
          properties={properties}
          hasAnyProperties={hasAnyProperties}
        />
      );
    // Buy-and-hold landlords run an owned-door portfolio — the inventory strip
    // (owned-property counts by status) is the relevant map lead.
    case "landlord":
      return <InventoryStrip properties={properties} />;
    default:
      return null;
  }
}

// ── Shared strip chrome ──────────────────────────────────────────────────────

function StripShell({
  title,
  shortTitle,
  children,
  actions,
}: {
  title: string;
  shortTitle: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 px-4 md:px-6 py-2.5 border-b bg-acr-brand-soft/15">
      <div className="flex items-center gap-2 flex-1 min-w-0">
        <span className="text-section-h2 shrink-0 hidden sm:block">{title}</span>
        <Badge variant="secondary" className="text-micro shrink-0 sm:hidden">
          {shortTitle}
        </Badge>
        {children}
      </div>
      {actions && <div className="flex items-center gap-1.5 shrink-0">{actions}</div>}
    </div>
  );
}

/**
 * The note strips' loading and failure states (DEFECT-0171). The strips used to
 * default a failed read to an empty list, so an outage fell through to "Import
 * your note portfolio" and told someone with a full book to start from nothing.
 * A failure is not an empty book, and loading is not either.
 */
function NoteStripPending({ title, shortTitle }: { title: string; shortTitle: string }) {
  return (
    <StripShell title={title} shortTitle={shortTitle}>
      <Skeleton className="h-4 w-48" data-testid="persona-map-notes-loading" />
    </StripShell>
  );
}

function NoteStripError({
  title,
  shortTitle,
  error,
  onRetry,
  isRetrying,
}: {
  title: string;
  shortTitle: string;
  error: unknown;
  onRetry: () => void;
  isRetrying: boolean;
}) {
  return (
    <StripShell title={title} shortTitle={shortTitle}>
      <QueryErrorState
        error={error instanceof Error ? error : new Error(String(error))}
        onRetry={onRetry}
        isRetrying={isRetrying}
        title="Couldn't load your notes"
        description="Your note book could not be read. This is not the same as holding no notes."
        compact
        testId="persona-map-notes-error"
      />
    </StripShell>
  );
}

// ── Parcel & owner tools (land_investor) ─────────────────────────────────────

/**
 * Land sourcing is the job, and the map IS the home page — so unlike the note
 * roles this strip keeps the map central and puts the parcel/owner tools
 * front-and-center: how many parcels are mapped, how many owner-targets exist,
 * and one-tap into parcel discovery + owner-lead outreach. Honest-empty when
 * there's nothing mapped yet rather than inventing a parcel count.
 */
function ParcelToolsStrip({
  properties,
  hasAnyProperties,
}: {
  properties: Property[];
  hasAnyProperties: boolean;
}) {
  const leadTotal = useLeadTotal();

  const mapped = useMemo(
    () => properties.filter((p) => p.latitude && p.longitude).length,
    [properties],
  );
  // Every lead, counted by the server. (This counted seller leads in one
  // 25-row page; the list has no type filter, so the honest whole-book number
  // is all leads, labelled as such.)
  const ownerTargets = leadTotal ?? 0;

  // A failed or pending count is not "no leads" — the empty state waits for a real 0.
  if (!hasAnyProperties && leadTotal === 0) {
    return (
      <div className="px-4 md:px-6 py-3 border-b bg-acr-brand-soft/30">
        <EmptyState
          icon={Search}
          headline="Start sourcing parcels"
          subtitle="Find raw land by county, pull the owner of record, and comp it — all on this map. Add your first parcels to begin."
          cta={{
            label: "Find parcels",
            href: "/properties",
            "data-testid": "persona-map-find-parcels",
          }}
          secondaryCta={{
            label: "Import a list",
            href: "/properties?action=new",
            "data-testid": "persona-map-import-parcels",
          }}
          actionIcon={Search}
          className="py-6"
        />
      </div>
    );
  }

  return (
    <StripShell
      title="Parcel & owner tools"
      shortTitle="Parcels"
      actions={
        <>
          <Button asChild size="sm" className="h-7 text-xs" aria-label="Find parcels">
            <Link href="/properties">
              <Search className="w-3 h-3 mr-1" aria-hidden="true" />
              <span className="hidden sm:inline">Find parcels</span>
              <span className="sm:hidden">Parcels</span>
            </Link>
          </Button>
          <Button asChild size="sm" variant="outline" className="h-7 text-xs hidden md:inline-flex">
            <Link href="/leads?type=seller">
              <Users className="w-3 h-3 mr-1" aria-hidden="true" />
              Owner targets
            </Link>
          </Button>
        </>
      }
    >
      <span className="text-sm text-muted-foreground hidden md:inline">
        <span className="tabular-nums text-foreground font-medium">{mapped}</span>{" "}
        parcel{mapped === 1 ? "" : "s"} mapped
        {ownerTargets > 0 && (
          <>
            {" · "}
            <span className="tabular-nums text-foreground font-medium">{ownerTargets}</span>{" "}
            lead{ownerTargets === 1 ? "" : "s"}
          </>
        )}
      </span>
      <span className="text-sm text-muted-foreground md:hidden tabular-nums">
        {mapped} mapped
      </span>
    </StripShell>
  );
}

// ── Portfolio yield (note_investor) ──────────────────────────────────────────

/**
 * Notes don't live on a map — a note investor's job is yield on paper they
 * OWN. So this strip de-emphasizes geography: it leads with portfolio yield
 * and the notes book, and points off the map entirely. Honest-empty (no
 * fabricated yield) when there are no notes yet.
 */
function PortfolioYieldStrip() {
  // The whole real book, figured on the server (DEFECT-0171): this strip used
  // to sum the capped, newest-first /api/notes list, so past 5,000 notes the
  // count, the outstanding balance and the weighted yield were all short.
  const book = useNoteBookFigures();
  if (book.isPending) return <NoteStripPending title="Portfolio yield" shortTitle="Yield" />;
  if (book.isError) {
    return (
      <NoteStripError
        title="Portfolio yield" shortTitle="Yield" error={book.error}
        onRetry={() => void book.refetch()} isRetrying={book.isFetching}
      />
    );
  }
  const { activeCount, outstanding: totalOutstanding, weightedRate } = book.data;

  if (activeCount === 0) {
    return (
      <div className="px-4 md:px-6 py-3 border-b bg-acr-brand-soft/30">
        <EmptyState
          icon={TrendingUp}
          headline="Import your note portfolio"
          subtitle="Your job is yield, not geography. Import the notes you've acquired — payer, balance, rate, and payment — and AcreOS tracks the book and its yield. The map stays available, but it isn't where notes live."
          cta={{
            label: "Import notes",
            href: "/notes?action=new",
            "data-testid": "persona-map-import-notes",
          }}
          secondaryCta={{
            label: "Open the book",
            href: "/finance",
            "data-testid": "persona-map-open-book",
          }}
          actionIcon={TrendingUp}
          className="py-6"
        />
        <SampleExcludedNote
          sample={{ notes: book.data.sampleNotesExcluded }}
          testId="persona-map-notes-sample-excluded"
          className="text-xs text-muted-foreground mt-1"
        />
      </div>
    );
  }

  return (
    <StripShell
      title="Portfolio yield"
      shortTitle="Yield"
      actions={
        <Button asChild size="sm" className="h-7 text-xs" aria-label="Open the book">
          <Link href="/finance">
            <ExternalLink className="w-3 h-3 mr-1" aria-hidden="true" />
            <span className="hidden sm:inline">Open the book</span>
            <span className="sm:hidden">Book</span>
          </Link>
        </Button>
      }
    >
      <span className="text-sm text-muted-foreground">
        <span className="tabular-nums">{activeCount}</span> note
        {activeCount === 1 ? "" : "s"}
        {" · outstanding "}
        <span className="tabular-nums text-foreground font-medium">
          {usd(totalOutstanding, { noCents: true })}
        </span>
        {weightedRate !== null ? (
          <span className="hidden md:inline">
            {" · "}
            <span className="tabular-nums text-acr-pos font-medium">
              {weightedRate.toFixed(2)}%
            </span>{" "}
            wtd yield
          </span>
        ) : (
          <span className="hidden md:inline text-micro">
            {" · "}yield not set
          </span>
        )}
      </span>
    </StripShell>
  );
}

// ── Origination pipeline (note_originator) ───────────────────────────────────

/**
 * A note originator CREATES paper — typically seller-financing land or
 * converting tax liens. Their map question isn't "where are my pins" but
 * "which deals are becoming notes." So we point at the origination pipeline
 * (deals → notes), not parcel discovery. Honest-empty with a real
 * entrypoint when nothing's been originated yet.
 */
function OriginationStrip() {
  // For an originator, the meaningful figures are the paper they've created:
  // how many notes are open, and the principal they financed. The deals that
  // feed origination live on /deals — the real pipeline workspace — so we
  // route there rather than invent a funnel here. Both figures are over the
  // whole real book, from the server (DEFECT-0171), not the capped list.
  const book = useNoteBookFigures();
  if (book.isPending) return <NoteStripPending title="Origination pipeline" shortTitle="Originate" />;
  if (book.isError) {
    return (
      <NoteStripError
        title="Origination pipeline" shortTitle="Originate" error={book.error}
        onRetry={() => void book.refetch()} isRetrying={book.isFetching}
      />
    );
  }
  const originated = book.data.activeCount;
  const totalFinanced = book.data.financed;

  if (originated === 0) {
    return (
      <div className="px-4 md:px-6 py-3 border-b bg-acr-brand-soft/30">
        <EmptyState
          icon={FileSignature}
          headline="Originate your first note"
          subtitle="Your job is creating paper, not buying it. Set your default rate and term, then turn a sale into a seller-financed note. The pipeline lives on Deals — the map is just where the collateral sits."
          cta={{
            label: "Start an origination",
            href: "/deals?action=new",
            "data-testid": "persona-map-start-origination",
          }}
          secondaryCta={{
            label: "Set origination terms",
            href: "/settings?tab=tax-compliance",
            "data-testid": "persona-map-origination-terms",
          }}
          actionIcon={FileSignature}
          className="py-6"
        />
        <SampleExcludedNote
          sample={{ notes: book.data.sampleNotesExcluded }}
          testId="persona-map-notes-sample-excluded"
          className="text-xs text-muted-foreground mt-1"
        />
      </div>
    );
  }

  return (
    <StripShell
      title="Origination pipeline"
      shortTitle="Originate"
      actions={
        <>
          <Button asChild size="sm" className="h-7 text-xs" aria-label="New origination">
            <Link href="/deals?action=new">
              <FileSignature className="w-3 h-3 mr-1" aria-hidden="true" />
              <span className="hidden sm:inline">New origination</span>
              <span className="sm:hidden">Originate</span>
            </Link>
          </Button>
          <Button asChild size="sm" variant="outline" className="h-7 text-xs hidden md:inline-flex">
            <Link href="/finance">
              <ExternalLink className="w-3 h-3 mr-1" aria-hidden="true" />
              Book
            </Link>
          </Button>
        </>
      }
    >
      <span className="text-sm text-muted-foreground">
        <span className="tabular-nums text-foreground font-medium">{originated}</span>{" "}
        originated
        {totalFinanced > 0 && (
          <span className="hidden md:inline">
            {" · "}
            <span className="tabular-nums text-foreground font-medium">
              {usd(totalFinanced, { noCents: true })}
            </span>{" "}
            financed
          </span>
        )}
      </span>
    </StripShell>
  );
}

// ── Servicing book (note_servicer) ───────────────────────────────────────────

/**
 * A servicer doesn't OWN the collateral — they service notes for others. The
 * map is a locator, not their workspace, so we de-emphasize it and lead with
 * the operational signal that matters: how many notes are in the serviced
 * book and which is most delinquent. Direct remind / payoff actions on the
 * most-delinquent entry. Honest-empty with a serviced-book import entrypoint.
 */
function ServicingStrip({ propertyLabel }: { propertyLabel: string }) {
  // The serviced count and the most delinquent note, over the whole real book
  // (DEFECT-0171). The worst note used to be picked from the capped,
  // newest-first list — so past 5,000 notes the oldest, and most delinquent,
  // could never be named — by day arithmetic of its own that ignored a
  // stored-"delinquent" status. It is now `mostLateNote`, under `classifyNote`.
  const book = useNoteBookFigures();
  const worstLate = book.data?.mostLate ?? null;
  const borrowerId = worstLate?.borrowerId;
  const hasBorrowerId = typeof borrowerId === "number" && Number.isSafeInteger(borrowerId) && borrowerId > 0;
  const borrowerQuery = useQuery<Lead>({
    queryKey: ["/api/leads", "by-id", borrowerId],
    enabled: hasBorrowerId,
    retry: false,
    queryFn: async () => {
      if (typeof borrowerId !== "number" || !Number.isSafeInteger(borrowerId) || borrowerId <= 0) throw new Error("Borrower identity is unavailable");
      const response = await okOrThrow(await fetch(`/api/leads/${borrowerId}`, { credentials: "include" }));
      const borrower: Lead = await response.json();
      if (!borrower || borrower.id !== borrowerId) throw new Error("Borrower identity could not be verified");
      return borrower;
    },
  });
  const borrowerName = borrowerQuery.isSuccess && borrowerQuery.data?.id === borrowerId ? borrowerQuery.data : undefined;

  if (book.isPending) return <NoteStripPending title="Servicing book" shortTitle="Servicing" />;
  if (book.isError) {
    return (
      <NoteStripError
        title="Servicing book" shortTitle="Servicing" error={book.error}
        onRetry={() => void book.refetch()} isRetrying={book.isFetching}
      />
    );
  }
  const servicedCount = book.data.activeCount;

  if (servicedCount === 0) {
    return (
      <div className="px-4 md:px-6 py-3 border-b bg-acr-brand-soft/30">
        <EmptyState
          icon={ClipboardCheck}
          headline="Import the book you service"
          subtitle="You service notes for others — start by importing the serviced book. The file carries each note's servicing fee, and each note's own page holds its escrow. Collateral appears on the map color-coded by days late, but the book is where you work."
          cta={{
            label: "Import serviced book",
            href: "/notes?action=new",
            "data-testid": "persona-map-import-serviced",
          }}
          secondaryCta={{
            label: "Fees & escrow, by note",
            href: "/notes",
            "data-testid": "persona-map-fee-escrow",
          }}
          actionIcon={ClipboardCheck}
          className="py-6"
        />
        <SampleExcludedNote
          sample={{ notes: book.data.sampleNotesExcluded }}
          testId="persona-map-notes-sample-excluded"
          className="text-xs text-muted-foreground mt-1"
        />
      </div>
    );
  }

  return (
    <StripShell
      title="Servicing book"
      shortTitle="Servicing"
      actions={
        worstLate ? (
          <>
            <Button asChild size="sm" variant="outline" className="h-7 text-xs" aria-label="Send reminder">
              <Link href="/finance">
                <Send className="w-3 h-3 mr-1" aria-hidden="true" />
                <span className="hidden sm:inline">Send reminder</span>
                <span className="sm:hidden">Remind</span>
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline" className="h-7 text-xs" aria-label="Pull payoff">
              <Link href="/finance">
                <Wallet className="w-3 h-3 mr-1" aria-hidden="true" />
                <span className="hidden md:inline">Pull payoff</span>
                <span className="md:hidden">Payoff</span>
              </Link>
            </Button>
          </>
        ) : (
          <Button asChild size="sm" variant="outline" className="h-7 text-xs" aria-label="Open book">
            <Link href="/finance">
              <ExternalLink className="w-3 h-3 mr-1" aria-hidden="true" />
              <span className="hidden sm:inline">Open book</span>
              <span className="sm:hidden">Book</span>
            </Link>
          </Button>
        )
      }
    >
      <span className="text-sm text-muted-foreground hidden md:inline">
        <span className="tabular-nums text-foreground font-medium">{servicedCount}</span>{" "}
        {propertyLabel.toLowerCase()} serviced
      </span>
      {worstLate ? (
        <span className="flex items-center gap-1.5 min-w-0">
          <AlertTriangle
            className="w-3.5 h-3.5 text-acr-neg shrink-0"
            aria-hidden="true"
          />
          <span className="text-sm truncate">
            Most delinquent:{" "}
            <span className="font-medium">
              {borrowerName
                ? `${borrowerName.firstName} ${borrowerName.lastName}`
                : `Note #${worstLate.noteId}`}
            </span>{" "}
            <span className="text-acr-neg tabular-nums">
              {worstLate.daysPastDue !== null ? `${worstLate.daysPastDue}d` : "marked delinquent"}
            </span>
          </span>
        </span>
      ) : book.data.unknownCount > 0 ? (
        // Nothing late, but notes with no due date cannot be called current
        // (classifyNote's "unknown"): say how many, as Today and Finance do.
        <span className="flex items-center gap-1.5 text-sm text-muted-foreground" data-testid="persona-map-servicing-unknown">
          <span className="md:hidden tabular-nums">{servicedCount} serviced ·</span>
          <span className="tabular-nums">{book.data.unknownCount}</span> no due date
        </span>
      ) : (
        <span className="flex items-center gap-1.5 text-sm text-acr-pos">
          <PiggyBank className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="md:hidden tabular-nums">{servicedCount} serviced ·</span>
          All current
        </span>
      )}
      {hasBorrowerId && borrowerQuery.isPending && <span className="text-xs text-muted-foreground" role="status">Loading borrower details…</span>}
      {borrowerQuery.isError && <QueryErrorState
        error={borrowerQuery.error}
        onRetry={() => void borrowerQuery.refetch()}
        isRetrying={borrowerQuery.isFetching}
        title="Borrower details unavailable"
        description="The note remains available. Retry to resolve this borrower's contact."
        compact testId="servicing-borrower-error"
      />}
    </StripShell>
  );
}

// ── Curb capture (wholesaler) ────────────────────────────────────────────────

function CurbCaptureStrip({
  leadLabel,
  hasAnyProperties,
}: {
  leadLabel: string;
  hasAnyProperties: boolean;
}) {
  // Counted by the server, not from a 25-row page (DEFECT-0158).
  const leadTotal = useLeadTotal();
  const motivated = { length: leadTotal ?? 0 };

  if (!hasAnyProperties && leadTotal === 0) {
    return (
      <div className="px-4 md:px-6 py-3 border-b bg-acr-brand-soft/30">
        <EmptyState
          icon={Navigation}
          headline={`No ${leadLabel.toLowerCase()}s captured yet`}
          subtitle={`Curb-capture pins appear here as you drive your route. Launch DriveMode to start tagging.`}
          cta={{
            label: "Launch DriveMode",
            onClick: () => { window.location.href = "/drivemode"; },
            "data-testid": "persona-map-launch-drivemode",
          }}
          actionIcon={Navigation}
          className="py-6"
        />
      </div>
    );
  }

  return (
    <StripShell
      title="Curb capture"
      shortTitle="Curb"
      actions={
        <>
          <Button asChild size="sm" className="h-7 text-xs" aria-label="Launch DriveMode">
            <Link href="/drivemode">
              <Navigation className="w-3 h-3 mr-1" aria-hidden="true" />
              <span className="hidden sm:inline">Launch DriveMode</span>
              <span className="sm:hidden">DriveMode</span>
            </Link>
          </Button>
          <Button asChild size="sm" variant="outline" className="h-7 text-xs hidden md:inline-flex">
            <Link href="/leads?type=seller">
              <ExternalLink className="w-3 h-3 mr-1" aria-hidden="true" />
              {leadLabel}s
            </Link>
          </Button>
        </>
      }
    >
      <span className="text-sm text-muted-foreground">
        <span className="tabular-nums">{motivated.length}</span>{" "}
        {leadLabel.toLowerCase()}{motivated.length === 1 ? "" : "s"}
      </span>
    </StripShell>
  );
}

// ── Inventory + projects (fix_flipper / landlord) ────────────────────────────

/**
 * Status-pip vocabulary, keyed by persona. The counts underneath are the
 * SAME real buckets of properties.status (prospect/due_diligence/offer_sent/
 * under_contract → owned → listed → sold, shared/schema.ts) — only the words
 * change, and only where the words still describe the underlying status:
 *
 * - fix_flipper keeps flip vocabulary: an owned flip is a project in reno.
 * - landlord: `owned` is labeled "Owned", deliberately NOT "Occupied"/
 *   "Vacant" — occupancy lives in the rental_leases domain, not on
 *   properties.status, and this strip only receives properties. Relabeling
 *   an owned-count as an occupancy-count would present a number as a fact
 *   the data behind it does not contain. Likewise the sold pip stays
 *   "Sold" (NOT the registry's pipeline.stage.closed "Leased") because the
 *   count is literally status === "sold".
 */
const INVENTORY_PIP_LABELS: Record<
  "fix_flipper" | "landlord",
  { acquisition: string; owned: string; listed: string; sold: string }
> = {
  fix_flipper: { acquisition: "Acquisition", owned: "Reno", listed: "Listed", sold: "Sold" },
  landlord: { acquisition: "Acquisition", owned: "Owned", listed: "Listed", sold: "Sold" },
};

function InventoryStrip({ properties }: { properties: Property[] }) {
  const persona = usePersona();
  const projectLabel = useTerm("entity.property");
  const projectPluralLabel = useTerm("entity.property.plural");
  const pip =
    INVENTORY_PIP_LABELS[persona === "landlord" ? "landlord" : "fix_flipper"];

  const counts = useMemo(() => {
    const acquisition = properties.filter((p) =>
      ["prospect", "due_diligence", "offer_sent", "under_contract"].includes(
        p.status || "",
      ),
    ).length;
    const reno = properties.filter((p) => p.status === "owned").length;
    const list = properties.filter((p) => p.status === "listed").length;
    const sold = properties.filter((p) => p.status === "sold").length;
    return { acquisition, reno, list, sold };
  }, [properties]);

  const topProject = useMemo((): { p: Property; net: number } | null => {
    // Spread requires BOTH sides to be real. A missing listPrice used to
    // read as a $0 sale and rank a fabricated negative "top" number — only
    // properties carrying both a purchase and a list price qualify.
    const active = properties.filter(
      (p) =>
        p.status !== "sold" &&
        Number(p.purchasePrice || 0) > 0 &&
        Number(p.listPrice || 0) > 0,
    );
    let best: { p: Property; net: number } | null = null;
    active.forEach((p) => {
      const buy = Number(p.purchasePrice || 0);
      const sell = Number(p.listPrice || 0);
      const net = sell - buy;
      if (!best || net > best.net) best = { p, net };
    });
    return best;
  }, [properties]);

  if (properties.length === 0) {
    return (
      <div className="px-4 md:px-6 py-3 border-b bg-acr-brand-soft/30">
        <EmptyState
          icon={Hammer}
          headline={`No ${projectPluralLabel.toLowerCase()} yet`}
          subtitle={
            persona === "landlord"
              ? `Add a ${projectLabel.toLowerCase()} to see acquisitions, owned doors, and listings on the same map.`
              : `Add a ${projectLabel.toLowerCase()} to see acquisitions, renovations, and listings on the same map.`
          }
          cta={{
            label: `Add ${projectLabel.toLowerCase()}`,
            onClick: () => { window.location.href = "/properties?action=new"; },
            "data-testid": "persona-map-add-property",
          }}
          actionIcon={null}
          className="py-6"
        />
      </div>
    );
  }

  return (
    <StripShell
      title={persona === "landlord" ? "Rental inventory" : "Inventory + projects"}
      shortTitle="Inventory"
      actions={
        <Button asChild size="sm" variant="outline" className="h-7 text-xs" aria-label={projectPluralLabel}>
          <Link href="/properties">
            <Hammer className="w-3 h-3 mr-1" aria-hidden="true" />
            <span className="hidden sm:inline">{projectPluralLabel}</span>
            <span className="sm:hidden">List</span>
          </Link>
        </Button>
      }
    >
      <span className="text-sm text-muted-foreground flex items-center gap-1.5">
        <StatusPip label={pip.acquisition} count={counts.acquisition} color="text-acr-warn" />
        <StatusPip label={pip.owned} count={counts.reno} color="text-acr-brand" />
        <StatusPip label={pip.listed} count={counts.list} color="text-acr-accent" />
        <StatusPip label={pip.sold} count={counts.sold} color="text-acr-pos" />
      </span>
      {topProject && (
        <>
          <span className="hidden md:inline text-muted-foreground">·</span>
          <span className="hidden md:inline text-sm">
            Top spread: <span className="font-medium">{topProject.p.county}, {topProject.p.state}</span>{" "}
            <span className={`tabular-nums ${topProject.net < 0 ? "text-acr-neg" : "text-acr-pos"}`}>
              {usd(topProject.net, { noCents: true })}
            </span>
          </span>
        </>
      )}
    </StripShell>
  );
}

// ── Subdivision progress (subdivider) ────────────────────────────────────────

/**
 * A subdivider's map job is one-parent-into-many-children: which parent
 * parcels are split, how many lots have sold, and whether basis is coming
 * back. The flipper's reno/list framing was the wrong words for this work,
 * so this strip reads the REAL rollup the dashboard widget already uses —
 * GET /api/subdivider/dashboard (routes-subdivisions.ts: org-scoped parent/
 * child/sold counts + permit_gates), hasData=false when no parcel has
 * children yet. Nothing here is computed client-side from guesses; on any
 * fetch failure the strip renders nothing rather than invent a number.
 */
interface SubdividerStripData {
  hasData: boolean;
  parentCount?: number;
  totalChildLots?: number;
  soldChildLots?: number;
  soldLotsWithoutPrice?: number;
  totalParentBasisCents?: number;
  totalSoldProceedsCents?: number;
  recoveredPct?: number;
  stalledGates?: number;
}

function SubdividerStrip({ hasAnyProperties }: { hasAnyProperties: boolean }) {
  const parentPluralLabel = useTerm("entity.property.plural"); // "Parent parcels"
  const { data: live, isLoading, isError } = useQuery<SubdividerStripData>({
    queryKey: ["/api/subdivider/dashboard"],
    queryFn: async () => {
      const res = await fetch("/api/subdivider/dashboard", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  // Loading or failed: render nothing. The map stays fully usable; we never
  // show placeholder numbers while (or because) the real ones are missing.
  if (isLoading || isError || !live) return null;

  if (!live.hasData) {
    return (
      <div className="px-4 md:px-6 py-3 border-b bg-acr-brand-soft/30">
        <EmptyState
          icon={Layers}
          headline="Split your first parent parcel"
          subtitle={
            hasAnyProperties
              ? "Pick a parent parcel and cut it into child lots — lot sales, basis recovery, and permit gates roll up here."
              : "Add a parent parcel, then cut it into child lots — lot sales, basis recovery, and permit gates roll up here."
          }
          cta={{
            label: hasAnyProperties ? "Open parent parcels" : "Add parent parcel",
            href: hasAnyProperties ? "/properties" : "/properties?action=new",
            "data-testid": "persona-map-split-parcel",
          }}
          secondaryCta={{
            label: "Permit tracker",
            href: "/permits",
            "data-testid": "persona-map-permit-tracker",
          }}
          actionIcon={Layers}
          className="py-6"
        />
      </div>
    );
  }

  const stalled = live.stalledGates ?? 0;
  return (
    <StripShell
      title="Subdivision progress"
      shortTitle="Lots"
      actions={
        <>
          <Button asChild size="sm" className="h-7 text-xs" aria-label="Lot pricing">
            <Link href="/lot-pricing">
              <Layers className="w-3 h-3 mr-1" aria-hidden="true" />
              <span className="hidden sm:inline">Lot pricing</span>
              <span className="sm:hidden">Lots</span>
            </Link>
          </Button>
          <Button asChild size="sm" variant="outline" className="h-7 text-xs hidden md:inline-flex">
            <Link href="/permits">
              <ExternalLink className="w-3 h-3 mr-1" aria-hidden="true" />
              Permits
            </Link>
          </Button>
        </>
      }
    >
      <span className="text-sm text-muted-foreground">
        <span className="tabular-nums text-foreground font-medium">{live.parentCount ?? 0}</span>{" "}
        {(live.parentCount ?? 0) === 1
          ? parentPluralLabel.toLowerCase().replace(/s$/, "")
          : parentPluralLabel.toLowerCase()}
        {" · "}
        <span className="tabular-nums text-foreground font-medium">
          {live.soldChildLots ?? 0}/{live.totalChildLots ?? 0}
        </span>{" "}
        lots sold
        {/* Basis-recovered only renders when a parent basis is actually
            recorded — 0% against an unrecorded basis would be a fake stat. */}
        {(live.totalParentBasisCents ?? 0) > 0 && (
          <span className="hidden md:inline">
            {" · "}
            <span className="tabular-nums text-acr-pos font-medium">
              {live.recoveredPct ?? 0}%
            </span>{" "}
            basis recovered
            {(live.soldLotsWithoutPrice ?? 0) > 0 &&
              ` (sold price not recorded on ${live.soldLotsWithoutPrice} ${live.soldLotsWithoutPrice === 1 ? "lot" : "lots"})`}
          </span>
        )}
      </span>
      {stalled > 0 && (
        <span className="flex items-center gap-1.5 text-sm">
          <AlertTriangle className="w-3.5 h-3.5 text-acr-warn shrink-0" aria-hidden="true" />
          <span className="text-acr-warn tabular-nums">{stalled}</span>
          <span className="text-muted-foreground hidden sm:inline">
            stalled permit gate{stalled === 1 ? "" : "s"}
          </span>
        </span>
      )}
    </StripShell>
  );
}

function StatusPip({
  label,
  count,
  color,
}: {
  label: string;
  count: number;
  color: string;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={`w-1.5 h-1.5 rounded-full bg-current ${color}`} aria-hidden="true" />
      <span className="tabular-nums">{count}</span>
      <span className="text-muted-foreground hidden md:inline">{label}</span>
    </span>
  );
}
