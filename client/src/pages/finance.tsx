import { PageShell } from "@/components/page-shell";
import { CustomerOutcomeCard } from "@/components/finance/CustomerOutcomeCard";
import { useNotes, useCreateNote, useDeleteNote } from "@/hooks/use-notes";
import { CollateralWatchPanel } from "@/components/finance/CollateralWatchPanel";
import { usePayments, useRecordPayment, useReversePayment } from "@/hooks/use-payments";
import { useLeadsByIds } from "@/hooks/use-leads";
import { LeadCombobox } from "@/components/record-pickers";
import { useUserPermissions } from "@/hooks/use-organization";
import { usePropertiesByIds } from "@/hooks/use-properties";
import { PropertyCombobox } from "@/components/property-combobox";
import { useState, useEffect } from "react";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { Label } from "@/components/ui/label";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { noteRowHealth, describeExcluded, describeNoteBookScope } from "@shared/notes/noteBook";
import { useFinanceBookFigures } from "@/hooks/use-finance-book-figures";
import { SampleExcludedNote } from "@/components/finance/SampleExcludedNote";
import { NoteBorrowerSettings } from "@/components/finance/NoteBorrowerSettings";
import { noteCreateFormSchema, type NoteCreateFormValues } from "@shared/forms/note";
import { buildNoteCreatePayload, previewMonthlyPayment } from "@/lib/note-create-form";
import type { Note, Lead, Payment, Property } from "@shared/schema";
import { paymentCounts } from "@shared/notes/countedPayment";
import { z } from "zod";
import { useQuery } from "@tanstack/react-query";
import { DoorHeading, doorDataState } from "@/components/door-heading";
import { useToast } from "@/hooks/use-toast";
import { Link, useLocation, useSearch } from "wouter";
import { clientLogger } from "@/lib/clientLogger";
import { PAX_LABELS } from "@shared/pax-glossary-core";

// Client-side form schema that omits organizationId (added by server)
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Progress } from "@/components/ui/progress";
import { Plus, DollarSign, Calendar, TrendingUp, AlertTriangle, CheckCircle, Clock, User, MapPin, FileText, CreditCard, X, Eye, Receipt, Calculator, Trash2, Loader2, Download, RefreshCw, Send, ArrowUpRight, Phone, Mail, Link2, Copy, ExternalLink, Settings } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { CartesianChart } from "@/components/ui/chart";
import { EmptyState } from "@/components/empty-state";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { format } from "date-fns";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { usd } from "@/lib/format";
import { calendarDateToInput, formatCalendarDate, formatCalendarMonth, viewerCalendarDay } from "@/lib/calendar-date";
import { NOTE_STATUSES_TAKING_PAYMENT } from "@shared/forms/entity-forms";
import { RecordPaymentModal } from "@/components/record-payment-modal";
import { PaymentStatusCell, ReversePaymentDialog } from "@/components/reverse-payment";
import "./today.css";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { DisclaimerBanner } from "@/components/disclaimer-banner";
import { QueryErrorState } from "@/components/query-error-state";
import { okOrThrow } from "@/lib/fetch-honesty";
import { PersonaFinanceHero } from "@/components/finance/PersonaFinanceHero";
import { FinanceBook } from "@/components/finance/FinanceBook";
import { usePersona, useTerm, useVocabulary } from "@/hooks/use-persona";
import { financeShowsNoteLedger } from "@/lib/personaFit";
import { AtrGate } from "@/components/AtrGate";
import { OriginationFactsPanel } from "@/components/OriginationFactsPanel";
import { useAuth } from "@/hooks/use-auth";
import { Verbs } from "@/lib/labels";

interface StripeConnectStatus {
  isConnected: boolean;
  accountId?: string;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}

type NoteWithDetails = Note & {
  borrower?: Lead;
  property?: Property;
  /** Set by GET /api/notes: the note hangs off a "Try with sample data" parcel. */
  isSample?: boolean;
};

/**
 * The row label for a "Try with sample data" note (founder ruling 2026-12-20,
 * item 6): sample notes stay in this list, labelled, while the tiles above
 * count the real book only. The server decides `isSample` by the same rule the
 * tiles use to leave the note out (sampleFilters.ts `onSampleParcel`).
 */
function SampleNoteBadge({ noteId }: { noteId: number }) {
  return (
    <Badge
      variant="outline"
      className="shrink-0 text-[11px] font-normal text-muted-foreground"
      title="Demonstration data — not counted in the figures above"
      data-testid={`badge-note-sample-${noteId}`}
    >
      Sample
    </Badge>
  );
}

/**
 * Borrower payment follow-up — the customer's name for the escalating
 * sequence of reminders on a note. "Late-payment" would be wrong: the first
 * rung of the ladder goes out three days BEFORE the payment is due
 * (server/services/financeAgent.ts BORROWER_LADDER: -3, 0, +5, +15, +30).
 *
 * The stage/status values below are stored servicing vocabulary. They are
 * mapped to words HERE, at the render site — the stored values are untouched.
 */
const FOLLOW_UP_STAGE_LABEL: Record<string, string> = {
  current: "Current",
  friendly_reminder: "Friendly reminder",
  formal_notice: "Formal notice",
  final_warning: "Final warning",
  default_notice: "Default notice",
};

const FOLLOW_UP_TYPE_LABEL: Record<string, string> = {
  upcoming: "Upcoming payment",
  due: "Payment due",
  late: "Late payment",
  final_warning: "Final warning",
  demand_letter: "Demand letter",
  contact_logged: "Contact logged",
};

/**
 * Reminder status → what actually happened. Only `sent` means a rail accepted
 * the message (financeAgent.ts REMINDER_STATUS): a rung Pax prepared waits for
 * a tap, a letter is generated but never mailed, and queued / blocked /
 * unavailable all mean nothing went out. Printing the raw value let "queued"
 * read as "sent".
 */
const FOLLOW_UP_STATUS_LABEL: Record<string, string> = {
  scheduled: "Scheduled",
  queued: "Waiting to go out",
  awaiting_approval: PAX_LABELS.queue,
  blocked: "Not sent — blocked",
  unavailable: "Not sent — no contact on file",
  document_ready: "Letter ready — not mailed",
  sent: "Sent",
  failed: "Not sent — failed",
  cancelled: "Cancelled",
  completed: "Logged",
};

/**
 * What the "Send reminder" / "Escalate" buttons may claim afterwards, read
 * from the reminder row's real status. Nothing here says "sent" unless the
 * row says a rail accepted it.
 */
const FOLLOW_UP_OUTCOME_TOAST: Record<string, { title: string; description: string }> = {
  sent: { title: "Reminder sent", description: "Your borrower has been notified." },
  awaiting_approval: {
    title: PAX_LABELS.queue,
    description: "Pax prepared this reminder. Nothing goes out until you approve it.",
  },
  queued: {
    title: "Nothing sent yet",
    description: "The reminder is waiting on a send channel — the follow-up history shows where it stands.",
  },
  document_ready: {
    title: "Letter ready",
    description: "The letter is written. RangeMeridian does not mail it — send it yourself.",
  },
  blocked: {
    title: "Not sent",
    description: "Consent or contact rules stopped this one. See the follow-up history.",
  },
  unavailable: {
    title: "Not sent",
    description: "There is no email or phone on file for this borrower.",
  },
  failed: {
    title: "Not sent",
    description: "The send failed. See the follow-up history.",
  },
  cancelled: { title: "Not sent", description: "This reminder was cancelled." },
};

/** Anything the maps above do not know is humanised, never printed raw. */
const humanizeStoredValue = (value: string) =>
  value.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

// `embedded` — mounted inside the /money door's Notes tab (money.tsx),
// which already renders the app shell. See PageShellProps.embedded (T0-9).
export default function FinancePage({ embedded = false }: { embedded?: boolean }) {
  useDocumentTitle("Finance");
  // Parent page (money.tsx) owns the H1 when embedded.
  const HeadingTag = embedded ? ("h2" as const) : ("h1" as const);
  // Persona controls hero variant + which chart shows. The default
  // land_investor view keeps the existing 12-month area chart (now
  // de-chartjunked); note-investor and project personas get a
  // persona-shaped hero in front and the area chart suppressed in
  // favor of the small-multiple or P&L tile, which speaks to them.
  const persona = usePersona();
  // Persona vocabulary for the rows below: a note investor's "property" is
  // collateral, and the deal a note came from is a note acquisition.
  const term = useVocabulary();
  const propertyTerm = term("entity.property");
  const dealLabel = term("entity.deal");
  const isLandInvestorPersona = persona === "land_investor" || persona === "tax_delinquent";
  const { data: notes, isLoading, error: notesError, refetch: refetchNotes } = useNotes();
  // The note-ledger controls belong to the personas whose book is notes (and
  // to land investors); anyone else sees them only once a note exists.
  const showNoteLedger = financeShowsNoteLedger(persona, notes?.length ?? 0);
  const headingLead = useTerm("finance.heading");
  const headingSoft = useTerm("finance.heading.soft");
  // FAILED IS NOT EMPTY: when the notes could not be read at all, the figures
  // below are unknown — not zero — and the portfolio is not "empty".
  const notesUnreadable = !!notesError && notes === undefined;
  // Each note's borrower, read by the notes' own borrower ids (DEFECT-0169).
  // This joined against useLeads(), which stops at its ceiling, so a note
  // whose borrower was past it listed as "Borrower #N".
  const { byId: borrowersById } = useLeadsByIds((notes || []).map((n) => n.borrowerId));
  // Each note's property, fetched by the notes' own ids (DEFECT-0168). This
  // joined against the newest-100 property page, so a note on an older
  // parcel listed as "Property #N" and its detail said "No property linked."
  const { data: propertiesById } = usePropertiesByIds((notes || []).map((n) => n.propertyId));
  // /finance?action=new opens the new-note dialog — wires the global FAB /
  // new-item-menu's "New Note" entry to a real action.
  const financeSearch = useSearch();
  const financeAction = new URLSearchParams(financeSearch).get("action");
  const [isCreateOpen, setIsCreateOpen] = useState(financeAction === "new");
  useEffect(() => {
    if (financeAction === "new") {
      const params = new URLSearchParams(financeSearch);
      params.delete("action");
      const next = params.toString();
      window.history.replaceState(null, "", next ? `/finance?${next}` : "/finance");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [selectedNote, setSelectedNote] = useState<NoteWithDetails | null>(null);
  // /finance?note=12 opens that note: where a notice about one lands.
  const [, navigate] = useLocation();
  const linkedNoteId = new URLSearchParams(financeSearch).get("note");
  const linkedNote = linkedNoteId ? notes?.find((n) => String(n.id) === linkedNoteId) : undefined;
  useEffect(() => {
    if (!linkedNote) return;
    setSelectedNote(linkedNote);
    navigate("/finance", { replace: true });
  }, [linkedNote, navigate]);
  const [deletingNote, setDeletingNote] = useState<NoteWithDetails | null>(null);
  // Recording a borrower payment from the Notes list itself. It used to need
  // three taps the persona walks never found (open a note → scroll → Record
  // payment), on phone AND desktop; now it is one button on the door's page.
  const [isPickPaymentOpen, setIsPickPaymentOpen] = useState(false);
  const [paymentNote, setPaymentNote] = useState<NoteWithDetails | null>(null);
  const { data: financePermissions } = useUserPermissions();
  // Same rule as the note drawer and the server: owner or admin only.
  const mayRecordPayments = financePermissions?.role === "owner" || financePermissions?.role === "admin";
  const recordPaymentFromList = useRecordPayment();
  const [isExporting, setIsExporting] = useState(false);
  const { mutate: deleteNote, isPending: isDeleting } = useDeleteNote();
  const { toast } = useToast();
  const { data: portfolioSummary, isLoading: summaryLoading } = useQuery<{
    totalNotes: number;
    activeNotes: number;
    totalPortfolioValue: number;
    totalMonthlyPayment: number;
    monthlyCashFlow: { month: string; amount: number }[];
    byBook?: {
      acquired?: {
        book: string;
        totalNotes: number;
        activeNotes: number;
        totalPortfolioValue: number;
        totalMonthlyPayment: number;
        delinquentCount: number;
      };
    };
  }>({ queryKey: ["/api/finance/portfolio-summary"] });

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const response = await fetch('/api/notes/export', { credentials: 'include' });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const filename = response.headers.get('Content-Disposition')?.split('filename=')[1]?.replace(/"/g, '') || 'notes.csv';
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (error: any) {
      clientLogger.error('Export error:', error);
      // Invisible export failures were the #1 user complaint pre-audit.
      // Surface a destructive toast so the user knows the file wasn't
      // downloaded and can retry.
      toast({
        title: "Couldn't export notes",
        description: error?.message || "Check your connection and try again — no file was downloaded.",
        variant: "destructive",
      });
    } finally {
      setIsExporting(false);
    }
  };


  const enrichedNotes: NoteWithDetails[] = (notes || []).map(note => ({
    ...note,
    borrower: note.borrowerId != null ? borrowersById.get(note.borrowerId) : undefined,
    property: note.propertyId != null ? propertiesById?.get(note.propertyId) : undefined,
  }));

  // ONE rule (shared/notes/noteBook.ts) for the tiles, the table's health
  // label and the hero: a note is open (active or delinquent), and of the open
  // ones "performing" means a due date on file and zero days past due.
  // The tiles are that rule summed over the WHOLE book by the server: the
  // list above is capped at 5,000 newest notes, and a sum over it silently
  // dropped the oldest ones (DEFECT-0171). They count the REAL book only: the
  // "Try with sample data" notes stay in the list below and the server reports
  // how many it left out of the tiles (founder ruling 2026-12-20, item 6).
  // Today as a calendar day: a payment due today is not late this evening.
  const asOf = viewerCalendarDay();
  const { data: figures, error: figuresError, refetch: refetchFigures } = useFinanceBookFigures();
  const book = figures?.book;
  // Failed is not empty: no figures means the tiles say "—", never 0.
  const figuresUnknown = !figures;
  // The notes POST /api/payments will take a payment against — a late,
  // delinquent or defaulted note is the one a customer most needs to post to.
  const payableNotes = enrichedNotes.filter(n => NOTE_STATUSES_TAKING_PAYMENT.has(String(n.status)));
  const totalPortfolio = book?.openBalance ?? 0;
  // H-DEF-4 — the acquired book on this shared surface, labelled as its own
  // book and never merged into the figures of the loans the lender wrote.
  const acquired = portfolioSummary?.byBook?.acquired;
  // Every note here was bought and none written: the figures below would all
  // read zero over a book that is not empty, so the acquired book leads.
  const onlyAcquired = notes !== undefined && notes.length === 0 && (acquired?.totalNotes ?? 0) > 0;
  const acquiredBookCard = acquired && acquired.totalNotes > 0 && (
    <Card className="mb-6" data-testid="acquired-book-summary">
      <CardHeader className="pb-2">
        <CardTitle className="acr-section-h2 text-section-h2">Acquired book</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">
          {acquired.activeNotes} active of {acquired.totalNotes} acquired notes ·{" "}
          {usd(acquired.totalPortfolioValue)} outstanding ·{" "}
          {usd(acquired.totalMonthlyPayment)}/mo scheduled
          {acquired.delinquentCount > 0
            ? ` · ${acquired.delinquentCount} past due`
            : ""}
        </p>
        <Button asChild size="sm" variant="outline" className="mt-3">
          <Link href="/notes" data-testid="link-acquired-book">Open your acquired notes</Link>
        </Button>
      </CardContent>
    </Card>
  );
  const monthlyIncome = book?.performingMonthly ?? 0;
  const totalPrincipal = figures?.totalPrincipal ?? 0;

  // Status / loan-health → semantic --acr-* tone (Tier 1 pattern).
  const getStatusColor = (status: string) => {
    switch (status) {
      case 'active': return 'bg-acr-pos-soft text-acr-pos-soft-ink border-transparent';
      case 'paid_off': return 'bg-acr-brand-soft text-acr-brand-soft-ink border-transparent';
      case 'defaulted': return 'bg-acr-neg-soft text-acr-neg-soft-ink border-transparent';
      case 'pending': return 'bg-acr-warn-soft text-acr-warn-soft-ink border-transparent';
      default: return 'bg-acr-surface-2 text-acr-ink-3 border-transparent';
    }
  };

  const getLoanHealth = (note: NoteWithDetails) => {
    const h = noteRowHealth(note, asOf);
    const color = { neg: 'text-acr-neg', warn: 'text-acr-warn', pos: 'text-acr-pos', muted: 'text-muted-foreground' }[h.tone];
    return { status: h.standing, label: h.label, color };
  };

  const handleDelete = () => {
    if (deletingNote) {
      deleteNote(deletingNote.id, {
        onSuccess: () => {
          setDeletingNote(null);
          setSelectedNote(null);
        },
      });
    }
  };

  // Tufte de-chartjunk: when the existing area chart renders, use it
  // to mark the prior-year mean as a horizontal reference line so the
  // chart actually answers "is this month above or below the run-rate"
  // instead of inviting eyeball-integration of an opaque gradient.
  const cashFlowPriorYearMean =
    portfolioSummary?.monthlyCashFlow && portfolioSummary.monthlyCashFlow.length > 0
      ? portfolioSummary.monthlyCashFlow.reduce((s, m) => s + Number(m.amount || 0), 0) /
        portfolioSummary.monthlyCashFlow.length
      : 0;

  return (
    <PageShell label="Finance" embedded={embedded}>
          {/* The page's own heading leads (Fieldstone redesign): it used to
              render BELOW the persona hero and the outcome card, so on a
              phone Finance opened on a card with no page title above it. */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <DoorHeading
              className="acr-cc-hero"
              as={HeadingTag}
              titleTestId="text-page-title"
              title="Finance"
              omitTitle={embedded}
              state={doorDataState({ isLoading, isError: !!notesError, count: notes?.length })}
              intro={`${headingLead} ${headingSoft}`}
            />
            {showNoteLedger && (
            <div className="flex flex-wrap items-center gap-2">
              {/* r8 James: the borrower portal at /portal was advertised
                  in the product model but had no discoverable nav
                  entry. Surface a direct link from /finance. */}
              <Button
                variant="outline"
                asChild
                data-testid="button-open-borrower-portal"
                title="Preview the borrower-facing portal where borrowers view balances and make payments"
              >
                <a href="/portal" target="_blank" rel="noopener noreferrer" aria-label="Open borrower portal (opens in new tab)">
                  Borrower Portal
                </a>
              </Button>
              <Button
                variant="outline"
                onClick={handleExport}
                disabled={isExporting}
                data-testid="button-export-notes"
              >
                {isExporting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" /> : <Download className="w-4 h-4 mr-2" aria-hidden="true" />}
                Export CSV
              </Button>
              <Button variant="outline" asChild data-testid="link-form-1098">
                <Link href="/notes/tax-readiness">Form 1098s</Link>
              </Button>
              {/* "Sync to QuickBooks" removed 2026-10-20: no route can obtain a
                  QuickBooks access token (no OAuth code exchange exists), so the
                  button could never succeed for any customer. The honest path is
                  the ledger export at GET /api/accounting/qbo-export (IIF/JSON). */}
              {mayRecordPayments && (
                <Button
                  variant="outline"
                  onClick={() => setIsPickPaymentOpen(true)}
                  data-testid="button-record-payment-from-list"
                >
                  <Receipt className="w-4 h-4 mr-2" aria-hidden="true" /> Record payment
                </Button>
              )}
              <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
                <DialogTrigger asChild>
                  {/* The one primary action leads the row on a phone. */}
                  <Button data-testid="button-create-note" className="order-first md:order-last">
                    <Plus className="w-4 h-4 mr-2" aria-hidden="true" /> Create Note
                  </Button>
                </DialogTrigger>
                <DialogContent className="sm:max-w-[600px] floating-window">
                  <DialogHeader>
                    <DialogTitle>Create Promissory Note</DialogTitle>
                    <DialogDescription>
                      Enter the details for a new promissory note including borrower, {propertyTerm.toLowerCase()}, and payment terms.
                    </DialogDescription>
                  </DialogHeader>
                  <NoteForm onSuccess={() => setIsCreateOpen(false)} />
                </DialogContent>
              </Dialog>
            </div>
            )}
          </div>

          {/* Persona-shaped hero — renders nothing for default
              land_investor persona, so the existing chart below stays
              the entry point. For note_investor / wholesaler / flipper
              the hero is the entry point and the area chart is
              suppressed in favor of the persona-shaped representation. */}
          {onlyAcquired && acquiredBookCard}
          {!(onlyAcquired && persona === "note_investor") && <PersonaFinanceHero />}

          {!onlyAcquired && acquiredBookCard}

          {/* W5b — deals closed and realised profit, from closed-deal records
              only; refuses the profit figure when a cost basis is missing. */}
          <CustomerOutcomeCard />

          {/* Portfolio Cash Flow Chart — kept for the default
              land_investor persona only. Note-investor sees the
              twelve small-multiple panels in the hero above, which
              is the Tufte-recommended substitute for an area chart
              when you want per-month decomposition. */}
          {isLandInvestorPersona && portfolioSummary?.monthlyCashFlow && portfolioSummary.monthlyCashFlow.some(m => m.amount > 0) && (
            <Card className="mb-6">
              <CardHeader className="pb-2">
                {/* §1.3: section-level head — dual class + utility. */}
                <CardTitle className="acr-section-h2 text-section-h2 flex items-center gap-2">
                  <TrendingUp className="w-5 h-5 text-primary" aria-hidden="true" />
                  Monthly Cash Flow (Last 12 Months)
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div
                  className="h-48"
                  role="img"
                  aria-label={`Monthly cash flow over ${portfolioSummary.monthlyCashFlow.length} months: ${portfolioSummary.monthlyCashFlow.map(m => `${m.month} ${usd(m.amount, { noCents: true })}`).join(", ")}`}
                >
                  {/*
                    Tufte de-chartjunk (Beautiful Evidence, ch.4): the
                    original gradient fading-to-zero shaded a region
                    whose visual weight varied inversely with the
                    quantity it depicted. Replaced with a 1px solid
                    brand stroke + zero-axis tick + prior-year-mean
                    reference line so the chart answers a question
                    ("above run-rate?") rather than illustrating one.
                    Rendered by the BD-7 chart kit (components/ui/chart)
                    since the recharts retirement; same data, series,
                    formatters and reference line as before.
                  */}
                  <CartesianChart
                    data={portfolioSummary.monthlyCashFlow}
                    xKey="month"
                    fontSize={10}
                    yTickFormatter={(v: number) => usd(v, { noCents: true })}
                    series={[
                      {
                        key: "amount",
                        label: "Cash flow",
                        kind: "area",
                        color: "var(--acr-brand)",
                        fill: "transparent",
                        strokeWidth: 1,
                        dot: { r: 2, fill: "var(--acr-brand)", strokeWidth: 0 },
                        valueFormatter: (v: number) => usd(v),
                      },
                    ]}
                    referenceLines={
                      cashFlowPriorYearMean > 0
                        ? [
                            {
                              y: cashFlowPriorYearMean,
                              stroke: "currentColor",
                              strokeDasharray: "3 3",
                              strokeOpacity: 0.3,
                              label: `Mean ${usd(cashFlowPriorYearMean, { noCents: true })}`,
                              labelPosition: "right",
                              labelFontSize: 10,
                              labelOpacity: 0.6,
                            },
                          ]
                        : []
                    }
                  />
                </div>
              </CardContent>
            </Card>
          )}

          <DisclaimerBanner type="finance" />

          {!onlyAcquired && (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <Card className="glass-panel">
              <CardContent className="p-6">
                <div className="flex items-center gap-3">
                  <div className="p-3 rounded-xl bg-primary/10">
                    <FileText className="w-5 h-5 text-primary" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Active Notes</p>
                    <p className="text-2xl font-bold tabular-nums" data-testid="text-active-notes">{figuresUnknown ? "—" : book!.openCount}</p>
                    <p className="text-xs text-muted-foreground" data-testid="text-active-notes-scope">
                      {book ? describeNoteBookScope(book) : ""}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="glass-panel">
              <CardContent className="p-6">
                <div className="flex items-center gap-3">
                  <div className="p-3 rounded-xl bg-acr-pos/10">
                    <DollarSign className="w-5 h-5 text-acr-pos" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Portfolio value</p>
                    <p className="text-2xl font-bold tabular-nums" data-testid="text-portfolio-value">
                      {figuresUnknown ? "—" : usd(totalPortfolio)}
                    </p>
                    <p className="text-xs text-muted-foreground" data-testid="text-portfolio-value-scope">
                      Open notes{book && book.lateBalance > 0 ? ` · ${usd(book.lateBalance)} of it late` : ''}{book && describeExcluded(book) ? ` · excludes ${describeExcluded(book)}` : ''}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="glass-panel">
              <CardContent className="p-6">
                <div className="flex items-center gap-3">
                  <div className="p-3 rounded-xl bg-acr-accent/10">
                    <TrendingUp className="w-5 h-5 text-acr-accent" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Monthly income</p>
                    <p className="text-2xl font-bold tabular-nums text-acr-pos" data-testid="text-monthly-income">
                      {figuresUnknown ? "—" : usd(monthlyIncome)}
                    </p>
                    <p className="text-xs text-muted-foreground" data-testid="text-monthly-income-scope">
                      Performing notes only{book && book.lateCount > 0 ? ` · ${book.lateCount} late not counted` : ''}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="glass-panel">
              <CardContent className="p-6">
                <div className="flex items-center gap-3">
                  <div className="p-3 rounded-xl bg-accent/10">
                    <Calculator className="w-5 h-5 text-accent-foreground" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Total originated</p>
                    <p className="text-2xl font-bold tabular-nums" data-testid="text-total-principal">
                      {figuresUnknown ? "—" : usd(totalPrincipal)}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
          )}
          {/* Real book only (founder ruling 2026-12-20, item 6): the tiles leave
              the "Try with sample data" notes out and say how many. */}
          <SampleExcludedNote
            sample={{ notes: figures?.sampleNotesExcluded ?? 0 }}
            testId="text-finance-tiles-sample-excluded"
          />

          {notesError && (
            <QueryErrorState
              error={notesError}
              onRetry={() => refetchNotes()}
              title="Failed to load notes"
              compact
            />
          )}

          {figuresError && !figures && (
            <QueryErrorState
              error={figuresError as Error}
              onRetry={() => refetchFigures()}
              title="Couldn't load your note book totals"
              testId="finance-figures-tiles-error"
              compact
            />
          )}

          {/* Finance sub-tabs WITHIN the fixed Finance door. "Portfolio" keeps
              the existing loan list; "Book" is the read-only running register
              (FinanceBook). This is a section within the Finance door — not a
              new top-level nav entry. */}
          {showNoteLedger && (
          <Tabs defaultValue="portfolio" className="mt-2">
            <TabsList className="grid h-12 w-full grid-cols-2 sm:w-auto sm:inline-grid">
              <TabsTrigger value="portfolio" className="min-h-11" data-testid="tab-finance-portfolio">Portfolio</TabsTrigger>
              <TabsTrigger value="book" className="min-h-11" data-testid="tab-finance-book">Book</TabsTrigger>
            </TabsList>

            <TabsContent value="portfolio" className="mt-4">
          <Card className="floating-window overflow-hidden">
            <CardHeader className="pb-4">
              {/* §1.3: section h2 uses dual CSS class + Tailwind utility. */}
              <CardTitle className="acr-section-h2 text-section-h2">Loan Portfolio</CardTitle>
              <CardDescription>Tap a note to view details, payment history, and amortization schedule</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {/* Loading + empty states render outside the scrolling table
                  container so their content doesn't get clipped by the
                  horizontal-overflow behavior used for the desktop table. */}
              {isLoading || (notes?.length === 0 && summaryLoading) ? (
                <div className="space-y-2 p-4" aria-busy="true" aria-label="Loading notes">
                  {Array.from({ length: 3 }).map((_, i) => (
                    <div key={i} className="flex items-center gap-3">
                      <Skeleton className="h-10 w-10 rounded-full" announce={i === 0} announceText="Loading your notes" />
                      <div className="flex-1 space-y-2">
                        <Skeleton className="h-4 w-40" announce={false} />
                        <Skeleton className="h-3 w-24" announce={false} />
                      </div>
                      <Skeleton className="h-5 w-20" announce={false} />
                    </div>
                  ))}
                </div>
              ) : notesUnreadable ? (
                <p className="p-6 text-sm text-muted-foreground" role="status" data-testid="text-notes-unavailable">
                  Your notes are unavailable until they load. Use Try again above — nothing was lost.
                </p>
              ) : onlyAcquired ? (
                <EmptyState
                  icon={FileText}
                  headline="No loans of your own yet"
                  subtitle={`This list holds the loans you write yourself. The ${acquired?.totalNotes === 1 ? "note" : `${acquired?.totalNotes} notes`} you acquired ${acquired?.totalNotes === 1 ? "is" : "are"} on the Acquired notes page.`}
                  cta={{ label: "Open your acquired notes", onClick: () => navigate("/notes"), "data-testid": "finance-open-acquired" }}
                  actionIcon={null}
                />
              ) : !enrichedNotes || enrichedNotes.length === 0 ? (
                <EmptyState
                  icon={FileText}
                  headline={term("notes.empty.headline")}
                  subtitle="Originate or import a note — Pax generates the amortization schedule the moment you wire the terms, then pings on day 11 and keeps each borrower's year-end interest totals."
                  cta={{
                    label: "Create Your First Note",
                    onClick: () => setIsCreateOpen(true),
                    "data-testid": "finance-create-note",
                  }}
                  actionIcon={null}
                />
              ) : (
                <>
                  {/* Mobile: card list. The 8-column table is unreadable in a
                      375px viewport; a stacked card per note keeps every value
                      visible without horizontal scrolling. md+ uses the full
                      table below. */}
                  <ul className="md:hidden divide-y divide-border" data-testid="list-notes-mobile">
                    {enrichedNotes.map((note) => {
                      const health = getLoanHealth(note);
                      const borrowerLabel = note.borrower
                        ? `${note.borrower.firstName} ${note.borrower.lastName}`
                        : note.borrowerId
                          ? `Borrower #${note.borrowerId}`
                          : "Unassigned borrower";
                      const propertyLabel = note.property
                        ? `${note.property.county}, ${note.property.state}`
                        : note.propertyId
                          ? `${propertyTerm} #${note.propertyId}`
                          : `Unassigned ${propertyTerm.toLowerCase()}`;
                      return (
                        <li key={note.id}>
                          <button
                            type="button"
                            onClick={() => setSelectedNote(note)}
                            className="w-full text-left px-4 py-3 hover-elevate active:bg-muted/30"
                            data-testid={`card-note-${note.id}`}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2">
                                  <User className="w-4 h-4 text-muted-foreground shrink-0" aria-hidden="true" />
                                  <span className="font-medium truncate">{borrowerLabel}</span>
                                  {note.isSample === true && <SampleNoteBadge noteId={note.id} />}
                                </div>
                                <div className="flex items-center gap-2 mt-1 text-sm text-muted-foreground">
                                  <MapPin className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                  <span className="truncate">{propertyLabel}</span>
                                </div>
                                {note.originatingDealId != null && (
                                  // Note→deal lineage. The card is a <button>, so
                                  // we can't nest an anchor here — render a
                                  // non-interactive lineage chip; the linked
                                  // version lives on the desktop table row.
                                  <div className="mt-1">
                                    <Badge
                                      variant="outline"
                                      className="gap-1 text-[11px] font-normal"
                                      data-testid={`chip-note-deal-${note.id}`}
                                    >
                                      <Link2 className="w-3 h-3" aria-hidden="true" />
                                      from {dealLabel} #{note.originatingDealId}
                                    </Badge>
                                  </div>
                                )}
                              </div>
                              <div className="text-right shrink-0">
                                <div className="font-semibold tabular-nums">{usd(note.currentBalance)}</div>
                                <div className="text-sm text-acr-pos tabular-nums">
                                  {usd(note.monthlyPayment)}<span className="text-muted-foreground">/mo</span>
                                </div>
                              </div>
                            </div>
                            <div className="flex items-center justify-between mt-2 text-xs">
                              <div className="flex items-center gap-2">
                                <Badge className={getStatusColor(note.status)}>{note.status}</Badge>
                                <span className={`font-medium ${health.color}`}>{health.label}</span>
                              </div>
                              <span className="text-muted-foreground">
                                {note.nextPaymentDate
                                  ? `Next ${formatCalendarDate(note.nextPaymentDate)}`
                                  : 'No next due'}
                              </span>
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>

                  {/* Desktop: full 8-column table. Hidden on mobile. */}
                  <div className="hidden md:block overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-muted/30">
                          <TableHead className="min-w-[140px]">Borrower</TableHead>
                          <TableHead className="min-w-[140px]">{propertyTerm}</TableHead>
                          <TableHead className="text-right min-w-[90px]">Balance</TableHead>
                          <TableHead className="text-right min-w-[80px]">Monthly</TableHead>
                          <TableHead className="min-w-[100px]">Next Due</TableHead>
                          <TableHead className="min-w-[80px]">Health</TableHead>
                          <TableHead className="min-w-[80px]">Status</TableHead>
                          <TableHead className="min-w-[50px]"></TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {enrichedNotes.map((note) => {
                          const health = getLoanHealth(note);
                          return (
                            <TableRow
                              key={note.id}
                              className="cursor-pointer hover-elevate"
                              onClick={() => setSelectedNote(note)}
                              data-testid={`row-note-${note.id}`}
                            >
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  <User className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                                  <span className="font-medium">
                                    {note.borrower ? `${note.borrower.firstName} ${note.borrower.lastName}` : (note.borrowerId ? `Borrower #${note.borrowerId}` : "Unassigned borrower")}
                                  </span>
                                  {note.isSample === true && <SampleNoteBadge noteId={note.id} />}
                                </div>
                              </TableCell>
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  <MapPin className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                                  <span className="text-sm">
                                    {note.property ? `${note.property.county}, ${note.property.state}` : (note.propertyId ? `${propertyTerm} #${note.propertyId}` : `Unassigned ${propertyTerm.toLowerCase()}`)}
                                  </span>
                                </div>
                                {note.originatingDealId != null && (
                                  // Note→deal lineage chip — links back to the
                                  // originating deal. stopPropagation so the
                                  // chip navigates without also opening the
                                  // note drawer (the row's onClick).
                                  <Link href={`/deals/${note.originatingDealId}`}>
                                    <Badge
                                      variant="outline"
                                      className="mt-1 ml-6 gap-1 cursor-pointer hover-elevate text-[11px] font-normal"
                                      onClick={(e) => e.stopPropagation()}
                                      data-testid={`chip-note-deal-${note.id}`}
                                    >
                                      <Link2 className="w-3 h-3" aria-hidden="true" />
                                      from {dealLabel} #{note.originatingDealId}
                                    </Badge>
                                  </Link>
                                )}
                              </TableCell>
                              <TableCell className="text-right font-medium tabular-nums">
                                {usd(note.currentBalance)}
                              </TableCell>
                              <TableCell className="text-right font-bold tabular-nums text-acr-pos">
                                {usd(note.monthlyPayment)}
                              </TableCell>
                              <TableCell className="text-muted-foreground">
                                {note.nextPaymentDate ? formatCalendarDate(note.nextPaymentDate) : '-'}
                              </TableCell>
                              <TableCell>
                                <span className={`text-sm font-medium ${health.color}`}>
                                  {health.label}
                                </span>
                              </TableCell>
                              <TableCell>
                                <Badge className={getStatusColor(note.status)}>
                                  {note.status}
                                </Badge>
                              </TableCell>
                              <TableCell>
                                <Button size="icon" variant="ghost" aria-label="View note details" data-testid={`button-view-note-${note.id}`}>
                                  <Eye className="w-4 h-4" />
                                </Button>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </>
              )}
            </CardContent>
          </Card>
          {/* W5a — what is (and is not) watched on each note's collateral. */}
          <CollateralWatchPanel />
            </TabsContent>

            <TabsContent value="book" className="mt-4">
              <FinanceBook notes={enrichedNotes} />
            </TabsContent>
          </Tabs>
          )}

      <PickNoteForPaymentDialog
        open={isPickPaymentOpen}
        onOpenChange={setIsPickPaymentOpen}
        notes={payableNotes}
        loading={isLoading}
        onPick={(note) => {
          setIsPickPaymentOpen(false);
          setPaymentNote(note);
        }}
        onCreateNote={() => {
          setIsPickPaymentOpen(false);
          setIsCreateOpen(true);
        }}
      />
      {paymentNote && (
        <RecordPaymentModal
          note={paymentNote}
          recordPayment={recordPaymentFromList}
          onClose={() => setPaymentNote(null)}
        />
      )}

      {selectedNote && (
        <NoteDetailDrawer
          // The note as it reads now, not as it did when it was opened: a
          // payment recorded or reversed here changes it.
          note={enrichedNotes.find((n) => n.id === selectedNote.id) ?? selectedNote}
          onClose={() => setSelectedNote(null)}
          onDelete={() => setDeletingNote(selectedNote)}
        />
      )}

      <ConfirmDialog
        open={!!deletingNote}
        onOpenChange={(open) => !open && setDeletingNote(null)}
        title="Delete Note"
        description={`Are you sure you want to delete this promissory note for ${deletingNote?.borrower ? `${deletingNote.borrower.firstName} ${deletingNote.borrower.lastName}` : (deletingNote?.borrowerId ? `Borrower #${deletingNote.borrowerId}` : "Unassigned borrower")}? This action cannot be undone and will permanently remove the note and its payment history.`}
        confirmLabel="Delete Note"
        onConfirm={handleDelete}
        isLoading={isDeleting}
        variant="destructive"
      />
    </PageShell>
  );
}

function NoteDetailDrawer({ note, onClose, onDelete }: {
  note: NoteWithDetails;
  onClose: () => void;
  onDelete: () => void;
}) {
  const { user: authedUser } = useAuth();
  const drawerTerm = useVocabulary();
  const drawerDealLabel = drawerTerm("entity.deal");
  const drawerPropertyLabel = drawerTerm("entity.property");
  // Build the attestor payload for the ATR gate (Reg-Z §1026.43). Only the
  // current authenticated user can attest — we drop a render of AtrGate
  // entirely if useAuth hasn't resolved.
  const atrAttestor =
    authedUser && (authedUser as { id?: string }).id
      ? {
          id: String((authedUser as { id: string }).id),
          name: [
            (authedUser as { firstName?: string }).firstName,
            (authedUser as { lastName?: string }).lastName,
          ]
            .filter(Boolean)
            .join(" ")
            .trim() ||
            (authedUser as { email?: string }).email ||
            "Authorized signer",
        }
      : null;
  const { data: payments, isLoading: paymentsLoading } = usePayments(note.id);
  const [showRecordPayment, setShowRecordPayment] = useState(false);
  // Held here, not in the modal: closing and reopening the modal to retry a
  // timed-out payment must keep the same Idempotency-Key.
  const recordPayment = useRecordPayment();
  const [reversingPayment, setReversingPayment] = useState<Payment | null>(null);
  const reversePayment = useReversePayment();
  const { data: permissions } = useUserPermissions();
  const mayRecordPayment = permissions?.role === "owner" || permissions?.role === "admin";
  const [isDownloading, setIsDownloading] = useState(false);
  const [isDownloadingSchedule, setIsDownloadingSchedule] = useState(false);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [dunningData, setDunningData] = useState<any>(null);
  const [isDunningLoading, setIsDunningLoading] = useState(false);
  const [isSendingReminder, setIsSendingReminder] = useState(false);
  const [isGeneratingLink, setIsGeneratingLink] = useState(false);
  const [paymentLink, setPaymentLink] = useState<string | null>(null);
  const { toast } = useToast();

  const { data: stripeConnectStatus, isLoading: isStripeStatusLoading } = useQuery<StripeConnectStatus>({
    queryKey: ['/api/stripe/connect/status'],
    staleTime: 1000 * 60 * 5,
  });

  const handleGeneratePaymentLink = async () => {
    setIsGeneratingLink(true);
    try {
      const res = await fetch(`/api/stripe/connect/payment-link/${note.id}`, { credentials: 'include' });
      if (!res.ok) {
        // The server refuses with a NAMED reason when no processor is
        // connected — surface that reason rather than a bare status code.
        // RangeMeridian never falls back to collecting on its own account.
        const body = await res.json().catch(() => ({} as { message?: string }));
        throw new Error(body.message || `Server returned ${res.status}`);
      }
      const data = await res.json();
      setPaymentLink(data.paymentLink);
      toast({
        title: "Payment link created",
        description: "Stripe hosts it on your own account — the payment settles to you, and RangeMeridian takes no cut.",
      });
    } catch (err: any) {
      toast({
        title: "Couldn't generate payment link",
        description: err?.message || "Check your connection and try again — no link was created or charged.",
        variant: "destructive",
      });
    } finally {
      setIsGeneratingLink(false);
    }
  };

  const handleCopyPaymentLink = async () => {
    if (!paymentLink) return;
    try {
      await navigator.clipboard.writeText(paymentLink);
      toast({ title: "Payment link copied to clipboard" });
    } catch (err: any) {
      // Clipboard API can reject in non-secure contexts or when the
      // permission is blocked — surface this so the user knows to
      // copy manually instead of silently doing nothing.
      toast({
        title: "Couldn't copy link",
        description: "Select the link and copy it manually.",
        variant: "destructive",
      });
    }
  };

  const fetchDunningData = async (): Promise<any | null> => {
    setIsDunningLoading(true);
    try {
      const res = await fetch(`/api/notes/${note.id}/dunning`, { credentials: 'include' });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const data = await res.json();
      setDunningData(data);
      return data;
    } catch (err: any) {
      toast({
        title: "Couldn't load follow-up details",
        description: err?.message || "Check your connection and try again.",
        variant: "destructive",
      });
      return null;
    } finally {
      setIsDunningLoading(false);
    }
  };

  const handleRegenerateSchedule = async () => {
    setIsRegenerating(true);
    try {
      const res = await fetch(`/api/notes/${note.id}/schedule/generate`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      window.location.reload();
    } catch (err: any) {
      toast({
        title: "Couldn't regenerate schedule",
        description: err?.message || "Check your connection and try again — the existing schedule is unchanged.",
        variant: "destructive",
      });
    } finally {
      setIsRegenerating(false);
    }
  };

  const handleSendReminder = async (type: string) => {
    setIsSendingReminder(true);
    try {
      const res = await fetch(`/api/notes/${note.id}/dunning`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ action: 'send_reminder', stage: type }),
      });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      // The route reports that a reminder ROW exists, not that a rail accepted
      // it — a rung Pax prepared waits for a tap and a letter is never mailed.
      // Read the row's real status back before claiming anything happened.
      const body = await res.json().catch(() => ({} as { reminderId?: number }));
      const refreshed = await fetchDunningData();
      const row = refreshed?.history?.find((h: any) => h.id === body.reminderId);
      const outcome = row?.status ? FOLLOW_UP_OUTCOME_TOAST[row.status] : undefined;
      toast(
        outcome ?? {
          title: "Reminder recorded",
          description: "Its status is in the follow-up history below.",
        },
      );
    } catch (err: any) {
      toast({
        title: "Couldn't send reminder",
        description: err?.message || "Check your connection and try again — no reminder was sent.",
        variant: "destructive",
      });
    } finally {
      setIsSendingReminder(false);
    }
  };

  // Amortization schedule PDF download (separate from the note doc PDF).
  // Endpoint exists at /api/notes/:id/schedule/pdf — the button was
  // unwired pre-audit (no onClick handler).
  const handleDownloadSchedulePdf = async () => {
    setIsDownloadingSchedule(true);
    try {
      const response = await fetch(`/api/notes/${note.id}/schedule/pdf`, { credentials: 'include' });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `amortization-schedule-${note.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (error: any) {
      toast({
        title: "Couldn't export schedule PDF",
        description: error?.message || "Check your connection and try again — no file was downloaded.",
        variant: "destructive",
      });
    } finally {
      setIsDownloadingSchedule(false);
    }
  };

  const handleDownloadPdf = async () => {
    setIsDownloading(true);
    try {
      const response = await fetch(`/api/notes/${note.id}/document`, {
        credentials: 'include',
      });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `promissory-note-${note.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (error: any) {
      toast({
        title: "Couldn't download note PDF",
        description: error?.message || "Check your connection and try again.",
        variant: "destructive",
      });
    } finally {
      setIsDownloading(false);
    }
  };

  const schedule = note.amortizationSchedule || [];
  const paidPayments = schedule.filter(s => s.status === 'paid').length;
  const totalPayments = schedule.length;
  const progress = totalPayments > 0 ? (paidPayments / totalPayments) * 100 : 0;

  const totalPaid = (payments || [])
    .filter(paymentCounts)
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);

  const drawerTitleId = "note-detail-title";
  const borrowerName = note.borrower
    ? `${note.borrower.firstName} ${note.borrower.lastName}`
    : (note.borrowerId ? `Borrower #${note.borrowerId}` : "Unassigned borrower");

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // A dialog open on top of the drawer has already taken this Escape.
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      // Bold Tahoe re-skin (§4 depth): tokenized modal scrim — `bg-surface-scrim`
      // (the .40 backdrop role) instead of a raw `bg-black/50`, layered at the
      // semantic `z-modal` instead of `z-floating`. Behavior (onClick close, a11y)
      // unchanged.
      className="fixed inset-0 z-modal bg-surface-scrim backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby={drawerTitleId}
    >
      <div
        // §2.1 L3 over-backdrop panel: a slide-over floating above the scrim is an
        // over-content surface — give it the glass material + Track-1
        // `shadow-level-3` (mode-independent) instead of an opaque `bg-background`
        // + raw `shadow-2xl`. Layout/sizing unchanged.
        // modal-surface, not glass-panel: this slide-over floats above a
        // backdrop-blurred scrim — stacking a second backdrop-filter is the
        // WebKit combination that fails to paint on iOS Safari.
        className="fixed right-0 top-0 h-full w-full max-w-2xl modal-surface shadow-level-3 overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        {/* §1.2 nested sticky chrome: this header sits inside the slide-over —
            the secondary-plane glass role (veil) under the panel's own edge,
            softened `border-border/50` hairline, `z-docked`. */}
        <div className="sticky top-0 z-docked bg-surface-veil backdrop-blur-lg border-b border-border/50 p-6">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <h2 id={drawerTitleId} className="text-xl font-bold" data-testid="text-note-title">
                Note #<span className="tabular-nums">{note.id}</span>
              </h2>
              <p className="text-muted-foreground truncate">
                {borrowerName}
              </p>
              {note.originatingDealId != null && (
                // This note was carried from a closed seller-financed deal.
                // Surface the lineage inline + link back across the Deals door.
                <Link href={`/deals/${note.originatingDealId}`}>
                  <Badge
                    variant="outline"
                    className="mt-1.5 gap-1 cursor-pointer hover-elevate text-[11px] font-normal"
                    data-testid="chip-drawer-originating-deal"
                  >
                    <Link2 className="w-3 h-3" aria-hidden="true" />
                    from {drawerDealLabel} #{note.originatingDealId}
                  </Badge>
                </Link>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <div className="flex flex-col items-center gap-0.5">
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-11 w-11 pointer-fine:sm:h-9 pointer-fine:sm:w-9"
                  onClick={handleDownloadPdf}
                  disabled={isDownloading}
                  aria-label={`Download note PDF for ${borrowerName}`}
                  data-testid="button-download-note-pdf"
                >
                  {isDownloading ? (
                    <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="w-5 h-5" aria-hidden="true" />
                  )}
                </Button>
                <span className="text-micro text-muted-foreground tabular-nums" data-testid="text-cost-pdf">$0.05</span>
              </div>
              <Button
                size="icon"
                variant="ghost"
                className="h-11 w-11 pointer-fine:sm:h-9 pointer-fine:sm:w-9"
                onClick={onDelete}
                aria-label={`Delete note for ${borrowerName}`}
                data-testid="button-delete-note"
              >
                <Trash2 className="w-5 h-5 text-destructive" aria-hidden="true" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="h-11 w-11 pointer-fine:sm:h-9 pointer-fine:sm:w-9"
                onClick={onClose}
                aria-label="Close note details"
                data-testid="button-close-drawer"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </Button>
            </div>
          </div>
        </div>

        <div className="p-6 space-y-6">
          {/* Reg-Z §1026.43 origination gate (Workstream A). Renders only
              when the note hasn't been originated yet — operator must either
              record an ATR determination or claim a statutory exemption
              before the note transitions to 'active'. */}
          {note.status === "pending" && atrAttestor ? (
            <AtrGate
              noteId={note.id}
              attestor={atrAttestor}
              onActivated={onClose}
            />
          ) : null}
          {/* Notes V2 Leg 3: the seller-finance counter, origination
              facts and RMLO engagement records behind the gate. Same
              owner/admin rule as the server routes and mayRecordPayment. */}
          {mayRecordPayment ? <OriginationFactsPanel noteId={note.id} /> : null}
          <div className="grid grid-cols-2 gap-4">
            <Card className="glass-panel">
              <CardContent className="p-4">
                <p className="text-sm text-muted-foreground">Current balance</p>
                <p className="text-2xl font-bold tabular-nums" data-testid="text-current-balance">
                  {usd(note.currentBalance)}
                </p>
              </CardContent>
            </Card>
            <Card className="glass-panel">
              <CardContent className="p-4">
                <p className="text-sm text-muted-foreground">Monthly payment</p>
                <p className="text-2xl font-bold tabular-nums text-acr-pos" data-testid="text-monthly-payment">
                  {usd(note.monthlyPayment)}
                </p>
              </CardContent>
            </Card>
            <Card className="glass-panel">
              <CardContent className="p-4">
                <p className="text-sm text-muted-foreground">Interest rate</p>
                <p className="text-2xl font-bold tabular-nums">{note.interestRate}%</p>
              </CardContent>
            </Card>
            <Card className="glass-panel">
              <CardContent className="p-4">
                <p className="text-sm text-muted-foreground">Term</p>
                <p className="text-2xl font-bold tabular-nums">{note.termMonths} months</p>
              </CardContent>
            </Card>
          </div>

          <Card className="glass-panel">
            <CardContent className="p-4">
              <div className="flex items-center justify-between mb-2">
                <p className="text-sm text-muted-foreground">Loan progress</p>
                <p className="text-sm font-medium">
                  <span className="tabular-nums">{paidPayments}</span> of{" "}
                  <span className="tabular-nums">{totalPayments}</span> payments
                </p>
              </div>
              <Progress
                value={progress}
                className="h-2"
                aria-label={`Loan progress: ${progress.toFixed(0)} percent complete, ${paidPayments} of ${totalPayments} payments made`}
              />
              <div className="flex justify-between mt-2 text-xs text-muted-foreground">
                <span>Total paid: <span className="tabular-nums">{usd(totalPaid)}</span></span>
                <span>Remaining: <span className="tabular-nums">{usd(note.currentBalance)}</span></span>
              </div>
            </CardContent>
          </Card>

          <Card className="glass-panel">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <CreditCard className="w-4 h-4" aria-hidden="true" />
                Payment collection
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {isStripeStatusLoading ? (
                <div className="space-y-3 py-1" data-testid="stripe-status-skeleton">
                  <Skeleton className="h-4 w-48" announce announceText="Checking payment connection" />
                  <Skeleton className="h-9 w-full rounded-md" announce={false} />
                </div>
              ) : !stripeConnectStatus?.isConnected || !stripeConnectStatus?.chargesEnabled ? (
                <div className="text-center py-4">
                  <div className="p-3 rounded-full bg-muted/50 w-fit mx-auto mb-3">
                    <Settings className="w-6 h-6 text-muted-foreground" aria-hidden="true" />
                  </div>
                  {/* Honest about WHY, and no fallback offered: RangeMeridian will
                      not collect your borrower's payment onto its own account
                      (founder ruling 2026-07-29). The link uses the HASH form
                      — settings.tsx reads only the hash, so `?tab=payments`
                      (what this was) silently landed on the Account tab. */}
                  <p className="text-sm text-muted-foreground mb-3">
                    Connect your own Stripe account to accept card payments here. Until you do, there&rsquo;s
                    nowhere for a borrower payment to land &mdash; RangeMeridian won&rsquo;t collect it for you.
                  </p>
                  <Button asChild variant="outline" size="sm">
                    <Link href="/settings#billing">
                      <ExternalLink className="w-4 h-4 mr-2" aria-hidden="true" />
                      Settings &rsaquo; Billing
                    </Link>
                  </Button>
                </div>
              ) : (
                <>
                  <div className="bg-muted/50 rounded-card p-3">
                    <div className="flex justify-between items-center">
                      <span className="text-sm text-muted-foreground">Monthly payment</span>
                      <span className="font-bold tabular-nums text-acr-pos">
                        {usd(note.monthlyPayment)}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button
                      onClick={handleGeneratePaymentLink}
                      disabled={isGeneratingLink}
                      className="flex-1 min-h-11 pointer-fine:sm:min-h-9"
                      data-testid="button-generate-payment-link"
                    >
                      {isGeneratingLink ? (
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                      ) : (
                        <Link2 className="w-4 h-4 mr-2" aria-hidden="true" />
                      )}
                      Generate payment link
                    </Button>
                  </div>

                  {paymentLink && (
                    <div className="space-y-2">
                      <Label htmlFor="text-payment-link" className="text-sm font-medium">Payment link</Label>
                      <div className="flex gap-2">
                        <Input
                          id="text-payment-link"
                          value={paymentLink}
                          readOnly
                          className="font-mono text-xs"
                          onFocus={(e) => e.currentTarget.select()}
                          data-testid="text-payment-link"
                        />
                        <Button
                          size="icon"
                          variant="outline"
                          className="h-11 w-11 pointer-fine:sm:h-9 pointer-fine:sm:w-9 shrink-0"
                          onClick={handleCopyPaymentLink}
                          aria-label="Copy payment link to clipboard"
                          data-testid="button-copy-payment-link"
                        >
                          <Copy className="w-4 h-4" aria-hidden="true" />
                        </Button>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Share this link with the borrower. The payment is charged on your own Stripe
                        account and pays out to you &mdash; RangeMeridian doesn&rsquo;t hold it or take a share.
                      </p>
                    </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>

          <div className="flex flex-col sm:flex-row gap-2">
            {mayRecordPayment ? (
              <Button onClick={() => setShowRecordPayment(true)} className="flex-1 min-h-11 pointer-fine:sm:min-h-9" data-testid="button-record-payment">
                <Receipt className="w-4 h-4 mr-2" aria-hidden="true" /> Record payment
              </Button>
            ) : (
              // Recording a payment moves a borrower's balance: owner or admin
              // only, as the server enforces (audit of 7cc7345 — members saw a
              // button that answered 403).
              <p className="flex-1 text-sm text-muted-foreground" data-testid="text-record-payment-role">
                Only an owner or admin can record a payment.
              </p>
            )}
            {/* "Send payment link" removed 2026-07-07 (WS1): it was a
                permanently-disabled "Coming soon" button — Generate payment
                link above covers the job. Restore when a send channel ships. */}
          </div>

          <Tabs defaultValue="payments" onValueChange={(v) => v === 'dunning' && !dunningData && fetchDunningData()}>
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="payments" data-testid="tab-payments">Payments</TabsTrigger>
              <TabsTrigger value="schedule" data-testid="tab-schedule">Schedule</TabsTrigger>
              <TabsTrigger value="dunning" data-testid="tab-dunning">Follow-up</TabsTrigger>
            </TabsList>

            <TabsContent value="payments" className="mt-4">
              <Card>
                <CardContent className="p-0">
                  {/* Mobile: stacked payment cards — the 5-column table forces a
                      side-scroll at phone widths. md+ renders the full table below. */}
                  <div className="md:hidden" data-testid="list-payments-mobile">
                    {paymentsLoading ? (
                      <div className="p-4 space-y-3" aria-busy="true" aria-label="Loading payments">
                        {Array.from({ length: 4 }).map((_, i) => (
                          <div key={`payment-skeleton-card-${i}`} className="flex items-center justify-between gap-3" data-testid="payments-skeleton-card">
                            <div className="space-y-2">
                              <Skeleton className="h-4 w-24" announce={i === 0} announceText="Loading payments" />
                              <Skeleton className="h-3 w-32" announce={false} />
                            </div>
                            <Skeleton className="h-5 w-16 rounded-full" announce={false} />
                          </div>
                        ))}
                      </div>
                    ) : payments?.length === 0 ? (
                      <p className="text-center text-sm text-muted-foreground py-6">No payments recorded yet.</p>
                    ) : (
                      <ul className="divide-y divide-border">
                        {payments?.map((payment) => (
                          <li key={payment.id} className="px-4 py-3" data-testid={`card-payment-${payment.id}`}>
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-sm tabular-nums">
                                {format(new Date(payment.paymentDate), 'MMM d, yyyy')}
                              </span>
                              <span className="font-medium tabular-nums">{usd(payment.amount)}</span>
                            </div>
                            <div className="flex items-center justify-between gap-3 mt-1.5">
                              <PaymentStatusCell
                                payment={payment}
                                onReverse={mayRecordPayment ? () => setReversingPayment(payment) : undefined}
                              />
                              <span className="text-xs text-muted-foreground tabular-nums">
                                P {usd(payment.principalAmount)} · I {usd(payment.interestAmount)}
                              </span>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="hidden md:block overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="min-w-[90px]">Date</TableHead>
                          <TableHead className="text-right min-w-[80px]">Amount</TableHead>
                          <TableHead className="text-right min-w-[80px]">Principal</TableHead>
                          <TableHead className="text-right min-w-[70px]">Interest</TableHead>
                          <TableHead className="min-w-[70px]">Status</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {paymentsLoading ? (
                        Array.from({ length: 4 }).map((_, i) => (
                          <TableRow key={`payment-skeleton-${i}`} data-testid="payments-skeleton-row">
                            <TableCell><Skeleton className="h-4 w-20" announce={i === 0} announceText="Loading payments" /></TableCell>
                            <TableCell className="text-right"><Skeleton className="h-4 w-16 ml-auto" announce={false} /></TableCell>
                            <TableCell className="text-right"><Skeleton className="h-4 w-16 ml-auto" announce={false} /></TableCell>
                            <TableCell className="text-right"><Skeleton className="h-4 w-14 ml-auto" announce={false} /></TableCell>
                            <TableCell><Skeleton className="h-5 w-16 rounded-full" announce={false} /></TableCell>
                          </TableRow>
                        ))
                      ) : payments?.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={5} className="text-center h-16 text-muted-foreground">
                            No payments recorded yet.
                          </TableCell>
                        </TableRow>
                      ) : (
                        payments?.map((payment) => (
                          <TableRow key={payment.id} data-testid={`row-payment-${payment.id}`}>
                            <TableCell className="tabular-nums">
                              {format(new Date(payment.paymentDate), 'MMM d, yyyy')}
                            </TableCell>
                            <TableCell className="text-right font-medium tabular-nums">
                              {usd(payment.amount)}
                            </TableCell>
                            <TableCell className="text-right text-muted-foreground tabular-nums">
                              {usd(payment.principalAmount)}
                            </TableCell>
                            <TableCell className="text-right text-muted-foreground tabular-nums">
                              {usd(payment.interestAmount)}
                            </TableCell>
                            <TableCell>
                              <PaymentStatusCell
                                payment={payment}
                                onReverse={mayRecordPayment ? () => setReversingPayment(payment) : undefined}
                              />
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                      </TableBody>
                    </Table>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="schedule" className="mt-4 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-muted/50 rounded-card p-3 text-center">
                  <p className="text-xs text-muted-foreground">Total interest</p>
                  <p className="font-bold tabular-nums text-acr-warn" data-testid="text-total-interest">
                    {usd(schedule.reduce((sum, s) => sum + (s.interest || 0), 0))}
                  </p>
                </div>
                <div className="bg-muted/50 rounded-card p-3 text-center">
                  <p className="text-xs text-muted-foreground">Payoff date</p>
                  <p className="font-bold tabular-nums" data-testid="text-payoff-date">
                    {formatCalendarMonth(schedule[schedule.length - 1]?.dueDate)}
                  </p>
                </div>
                <div className="bg-muted/50 rounded-card p-3 text-center">
                  <p className="text-xs text-muted-foreground">Remaining</p>
                  <p className="font-bold" data-testid="text-remaining-payments">
                    <span className="tabular-nums">{schedule.filter(s => s.status !== 'paid').length}</span> payments
                  </p>
                </div>
              </div>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-11 pointer-fine:sm:min-h-9"
                  onClick={handleRegenerateSchedule}
                  disabled={isRegenerating}
                  data-testid="button-regenerate-schedule"
                >
                  {isRegenerating ? <Loader2 className="w-4 h-4 mr-1 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-4 h-4 mr-1" aria-hidden="true" />}
                  Regenerate
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-11 pointer-fine:sm:min-h-9"
                  onClick={handleDownloadSchedulePdf}
                  disabled={isDownloadingSchedule || schedule.length === 0}
                  data-testid="button-export-schedule"
                >
                  {isDownloadingSchedule ? (
                    <Loader2 className="w-4 h-4 mr-1 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="w-4 h-4 mr-1" aria-hidden="true" />
                  )}
                  Export PDF
                </Button>
              </div>
              <Card>
                <CardContent className="p-0">
                  {/* Mobile: stacked schedule cards — the 7-column amortization
                      table is unreadable at phone widths. md+ keeps the table. */}
                  <div
                    className="md:hidden max-h-64 overflow-y-auto"
                    tabIndex={0}
                    role="region"
                    aria-label="Amortization schedule"
                    data-testid="list-amort-mobile"
                  >
                    {schedule.length === 0 ? (
                      <p className="text-center text-sm text-muted-foreground py-6">No amortization schedule available.</p>
                    ) : (
                      <ul className="divide-y divide-border">
                        {schedule.map((row) => {
                          const statusLabel =
                            row.status === 'paid' ? 'Paid' :
                            row.status === 'late' ? 'Late' :
                            'Pending';
                          return (
                            <li key={row.paymentNumber} className="px-4 py-3" data-testid={`card-amort-${row.paymentNumber}`}>
                              <div className="flex items-center justify-between gap-3">
                                <span className="text-sm tabular-nums">
                                  <span className="text-muted-foreground font-medium mr-2">#{row.paymentNumber}</span>
                                  {formatCalendarDate(row.dueDate)}
                                </span>
                                <span className="font-medium tabular-nums">{usd(row.payment)}</span>
                              </div>
                              <div className="flex items-center justify-between gap-3 mt-1.5">
                                <span className="flex items-center gap-1.5 text-xs">
                                  {row.status === 'paid' ? (
                                    <CheckCircle className="w-4 h-4 text-acr-pos" aria-hidden="true" />
                                  ) : row.status === 'late' ? (
                                    <AlertTriangle className="w-4 h-4 text-acr-neg" aria-hidden="true" />
                                  ) : (
                                    <Clock className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                                  )}
                                  {statusLabel}
                                </span>
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  P {usd(row.principal)} · I {usd(row.interest)} · Bal {usd(row.balance)}
                                </span>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>

                  <div
                    className="hidden md:block max-h-64 overflow-y-auto overflow-x-auto"
                    tabIndex={0}
                    role="region"
                    aria-label="Amortization schedule"
                  >
                    <Table>
                      {/* §1.2 nested sticky chrome: the scrolling amortization
                          header is a secondary plane — veil glass + blur +
                          softened hairline + z-docked so it reads as a distinct
                          layer floating over the dense rows beneath. Rows stay
                          dense (recipe: keep dense rows dense). */}
                      <TableHeader className="sticky top-0 z-docked bg-surface-veil backdrop-blur-lg border-b border-border/50">
                        <TableRow>
                          <TableHead className="min-w-[30px]">#</TableHead>
                          <TableHead className="min-w-[90px]">Due date</TableHead>
                          <TableHead className="text-right min-w-[70px]">Payment</TableHead>
                          <TableHead className="text-right min-w-[70px]">Principal</TableHead>
                          <TableHead className="text-right min-w-[70px]">Interest</TableHead>
                          <TableHead className="text-right min-w-[70px]">Balance</TableHead>
                          <TableHead className="min-w-[50px]">Status</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {schedule.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={7} className="text-center h-16 text-muted-foreground">
                            No amortization schedule available.
                          </TableCell>
                        </TableRow>
                      ) : (
                        schedule.map((row) => {
                          const statusLabel =
                            row.status === 'paid' ? 'Paid' :
                            row.status === 'late' ? 'Late' :
                            'Pending';
                          return (
                            <TableRow key={row.paymentNumber} data-testid={`row-amort-${row.paymentNumber}`}>
                              <TableCell className="font-medium tabular-nums">{row.paymentNumber}</TableCell>
                              <TableCell className="tabular-nums">{formatCalendarDate(row.dueDate)}</TableCell>
                              <TableCell className="text-right tabular-nums">{usd(row.payment)}</TableCell>
                              <TableCell className="text-right tabular-nums text-muted-foreground">
                                {usd(row.principal)}
                              </TableCell>
                              <TableCell className="text-right tabular-nums text-muted-foreground">
                                {usd(row.interest)}
                              </TableCell>
                              <TableCell className="text-right tabular-nums">{usd(row.balance)}</TableCell>
                              <TableCell>
                                {row.status === 'paid' ? (
                                  <CheckCircle className="w-4 h-4 text-acr-pos" aria-label="Paid" role="img" />
                                ) : row.status === 'late' ? (
                                  <AlertTriangle className="w-4 h-4 text-acr-neg" aria-label="Late" role="img" />
                                ) : (
                                  <Clock className="w-4 h-4 text-muted-foreground" aria-label="Pending" role="img" />
                                )}
                                <span className="sr-only">{statusLabel}</span>
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                      </TableBody>
                    </Table>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="dunning" className="mt-4 space-y-4">
              {isDunningLoading ? (
                <div className="grid grid-cols-2 gap-3" data-testid="dunning-skeleton">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <Card key={`dunning-skeleton-${i}`} className="glass-panel">
                      <CardContent className="p-4 space-y-2">
                        <Skeleton className="h-3 w-24" announce={i === 0} announceText="Loading payment follow-up" />
                        <Skeleton className="h-6 w-32" announce={false} />
                      </CardContent>
                    </Card>
                  ))}
                </div>
              ) : dunningData ? (
                <>
                  <dl className="grid grid-cols-2 gap-3">
                    <Card className="glass-panel">
                      <CardContent className="p-4">
                        <dt className="text-xs text-muted-foreground mb-1">Delinquency status</dt>
                        <dd className="flex items-center gap-2">
                          {dunningData.daysDelinquent > 0 ? (
                            <AlertTriangle className="w-5 h-5 text-acr-neg" aria-hidden="true" />
                          ) : (
                            <CheckCircle className="w-5 h-5 text-acr-pos" aria-hidden="true" />
                          )}
                          <span className="font-bold tabular-nums" data-testid="text-dunning-status">
                            {dunningData.daysDelinquent > 0 ? `${dunningData.daysDelinquent} days past due` : 'Current'}
                          </span>
                        </dd>
                      </CardContent>
                    </Card>
                    <Card className="glass-panel">
                      <CardContent className="p-4">
                        <dt className="text-xs text-muted-foreground mb-1">Follow-up stage</dt>
                        <dd>
                          <Badge
                            className={
                              dunningData.dunningStage === 'current' ? 'bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink' :
                              dunningData.dunningStage === 'friendly_reminder' ? 'bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink' :
                              dunningData.dunningStage === 'formal_notice' ? 'bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink' :
                              dunningData.dunningStage === 'final_warning' ? 'bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft dark:text-acr-neg-soft-ink' :
                              'bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft/50 dark:text-acr-neg-soft-ink'
                            }
                            data-testid="badge-dunning-stage"
                          >
                            {dunningData.dunningStage
                              ? FOLLOW_UP_STAGE_LABEL[dunningData.dunningStage] ?? humanizeStoredValue(dunningData.dunningStage)
                              : 'Unknown'}
                          </Badge>
                        </dd>
                      </CardContent>
                    </Card>
                    <Card className="glass-panel">
                      <CardContent className="p-4">
                        <dt className="text-xs text-muted-foreground mb-1">Past due amount</dt>
                        <dd className="font-bold tabular-nums text-acr-neg" data-testid="text-past-due-amount">
                          {usd(dunningData.pastDueAmount ?? 0)}
                        </dd>
                      </CardContent>
                    </Card>
                    <Card className="glass-panel">
                      <CardContent className="p-4">
                        <dt className="text-xs text-muted-foreground mb-1">Missed payments</dt>
                        <dd className="font-bold tabular-nums" data-testid="text-missed-payments">
                          {dunningData.missedPayments || 0}
                        </dd>
                      </CardContent>
                    </Card>
                  </dl>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      className="min-h-11 pointer-fine:sm:min-h-9"
                      onClick={() => handleSendReminder('due')}
                      disabled={isSendingReminder}
                      data-testid="button-send-reminder"
                    >
                      {isSendingReminder ? <Loader2 className="w-4 h-4 mr-1 animate-spin" aria-hidden="true" /> : <Send className="w-4 h-4 mr-1" aria-hidden="true" />}
                      Send reminder
                    </Button>
                    <Button size="sm" variant="outline" className="min-h-11 pointer-fine:sm:min-h-9" onClick={() => handleSendReminder('final_warning')} disabled={isSendingReminder} data-testid="button-escalate">
                      <ArrowUpRight className="w-4 h-4 mr-1" aria-hidden="true" /> Escalate
                    </Button>
                    {/* "Log call" removed 2026-07-07 (WS1): the backend
                        endpoint never shipped, so this was a permanently
                        disabled "Coming soon" button. Restore with the
                        endpoint. */}
                  </div>

                  <Card>
                    <CardHeader className="py-3 px-4">
                      <CardTitle className="text-sm">Follow-up history</CardTitle>
                    </CardHeader>
                    <CardContent className="p-0">
                      <div
                        className="max-h-48 overflow-y-auto"
                        tabIndex={0}
                        role="region"
                        aria-label="Payment follow-up history"
                      >
                        {dunningData.history?.length > 0 ? (
                          <ul className="divide-y">
                            {dunningData.history.map((h: any, idx: number) => (
                              <li key={h.id || idx} className="px-4 py-3 flex items-start gap-3" data-testid={`row-dunning-${h.id || idx}`}>
                                <div className="p-1.5 rounded-full bg-muted">
                                  {h.channel === 'email' ? <Mail className="w-3 h-3" aria-hidden="true" /> :
                                   h.channel === 'sms' ? <Phone className="w-3 h-3" aria-hidden="true" /> :
                                   <Send className="w-3 h-3" aria-hidden="true" />}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="text-sm font-medium">
                                    {h.type ? FOLLOW_UP_TYPE_LABEL[h.type] ?? humanizeStoredValue(h.type) : 'Action'}
                                  </p>
                                  <p className="text-xs text-muted-foreground tabular-nums">
                                    {h.date ? format(new Date(h.date), 'MMM d, yyyy h:mm a') : 'Unknown date'}
                                  </p>
                                </div>
                                <Badge variant="outline" className="text-xs">
                                  {h.status ? FOLLOW_UP_STATUS_LABEL[h.status] ?? humanizeStoredValue(h.status) : 'Unknown'}
                                </Badge>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="p-4 text-sm text-muted-foreground text-center">No follow-ups yet.</p>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                </>
              ) : (
                <div className="text-center py-8 text-muted-foreground">
                  <p>See where this borrower's payment follow-up stands.</p>
                  <Button variant="outline" size="sm" className="mt-2 min-h-11 pointer-fine:sm:min-h-9" onClick={fetchDunningData}>
                    Load follow-up
                  </Button>
                </div>
              )}
            </TabsContent>
          </Tabs>

          <Card className="glass-panel">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">{drawerPropertyLabel} details</CardTitle>
            </CardHeader>
            <CardContent>
              {note.property ? (
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <dt className="text-muted-foreground inline">Location:</dt>
                    <dd className="ml-2 font-medium inline">{note.property.county}, {note.property.state}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground inline">APN:</dt>
                    <dd className="ml-2 tabular-nums inline">{note.property.apn}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground inline">Size:</dt>
                    <dd className="ml-2 inline tabular-nums">{note.property.sizeAcres} acres</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground inline">Status:</dt>
                    <dd className="ml-2 inline capitalize">{note.property.status}</dd>
                  </div>
                </dl>
              ) : note.propertyId ? (
                <p className="text-muted-foreground">{drawerPropertyLabel} #{note.propertyId} — details couldn't be loaded.</p>
              ) : (
                <p className="text-muted-foreground">No {drawerPropertyLabel.toLowerCase()} linked.</p>
              )}
            </CardContent>
          </Card>

          <Card className="glass-panel">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Borrower details</CardTitle>
            </CardHeader>
            <CardContent>
              {note.borrower ? (
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <dt className="text-muted-foreground inline">Name:</dt>
                    <dd className="ml-2 font-medium inline">{note.borrower.firstName} {note.borrower.lastName}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground inline">Email:</dt>
                    <dd className="ml-2 inline">
                      {note.borrower.email ? (
                        <a href={`mailto:${note.borrower.email}`} className="hover:underline">{note.borrower.email}</a>
                      ) : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground inline">Phone:</dt>
                    <dd className="ml-2 inline tabular-nums">
                      {note.borrower.phone ? (
                        <a href={`tel:${note.borrower.phone}`} className="hover:underline">{note.borrower.phone}</a>
                      ) : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground inline">Status:</dt>
                    <dd className="ml-2 inline capitalize">{note.borrower.status}</dd>
                  </div>
                </dl>
              ) : (
                <p className="text-muted-foreground">
                  {note.borrowerId ? "The borrower's details couldn't be loaded." : "No borrower linked. This note can't send payment reminders or open the borrower portal until it has one."}
                </p>
              )}
              <NoteBorrowerSettings note={note} canEdit={permissions?.permissions.canEditNotes === true} />
            </CardContent>
          </Card>
        </div>

        {showRecordPayment && (
          <RecordPaymentModal
            note={note}
            recordPayment={recordPayment}
            onClose={() => setShowRecordPayment(false)}
          />
        )}
        {reversingPayment && (
          <ReversePaymentDialog
            payment={reversingPayment}
            reversePayment={reversePayment}
            onClose={() => setReversingPayment(null)}
          />
        )}

      </div>
    </div>
  );
}

/**
 * Step one of recording a payment from the Notes list: which note. With no
 * active note there is nothing to record against, and the dialog says so and
 * offers the way forward (create one) instead of a dead button.
 */
function PickNoteForPaymentDialog({
  open,
  onOpenChange,
  notes,
  loading,
  onPick,
  onCreateNote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  notes: NoteWithDetails[];
  loading: boolean;
  onPick: (note: NoteWithDetails) => void;
  onCreateNote: () => void;
}) {
  const [noteId, setNoteId] = useState<string>("");
  useEffect(() => {
    if (!open) setNoteId("");
  }, [open]);
  const labelOf = (n: NoteWithDetails) =>
    `${n.borrower ? `${n.borrower.firstName} ${n.borrower.lastName}` : n.borrowerId ? `Borrower #${n.borrowerId}` : "Unassigned borrower"} · Note #${n.id} · ${usd(Number(n.currentBalance || 0))} owed`;
  const chosen = notes.find((n) => String(n.id) === noteId) ?? null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]" data-testid="dialog-pick-note-for-payment">
        <DialogHeader>
          <DialogTitle>Record payment</DialogTitle>
          <DialogDescription>
            {notes.length > 0
              ? "Pick the note the borrower paid on. You enter the amount next."
              : "A payment is recorded against a note that is being serviced, and there is none yet."}
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <Skeleton className="h-11 w-full" announceText="Loading your notes" />
        ) : notes.length > 0 ? (
          <div className="space-y-2">
            <Label htmlFor="select-payment-note">Note</Label>
            <Select value={noteId} onValueChange={setNoteId}>
              <SelectTrigger id="select-payment-note" className="min-h-11" data-testid="select-payment-note">
                <SelectValue placeholder="Choose a note" />
              </SelectTrigger>
              <SelectContent>
                {notes.map((n) => (
                  <SelectItem key={n.id} value={String(n.id)}>
                    {labelOf(n)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Create the note (or import your notes) first; its payments are recorded here from then on.
          </p>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
            {Verbs.CANCEL}
          </Button>
          {notes.length > 0 ? (
            <Button
              className="min-h-11"
              disabled={!chosen}
              onClick={() => chosen && onPick(chosen)}
              data-testid="button-continue-record-payment"
            >
              Continue
            </Button>
          ) : (
            <Button className="min-h-11" onClick={onCreateNote} data-testid="button-create-note-for-payment">
              <Plus className="w-4 h-4 mr-2" aria-hidden="true" /> Create a note
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NoteForm({ onSuccess }: { onSuccess: () => void }) {
  const { mutate, isPending } = useCreateNote();
  const formPropertyLabel = useTerm("entity.property");
  const { toast } = useToast();

  // Tax-identity lazy prompt (2026-05-11). The IRS requires a legal entity
  // name + EIN/SSN/ITIN before we can issue 1099-INTs to a borrower. Rather
  // than block signup with this (the old onboarding step 4 behavior), we
  // surface it the moment it becomes load-bearing: the first seller-financed
  // note. If the user skips, we still create the note but with status
  // "pending" so they can't accept payments — and the dashboard checklist
  // surfaces the unresolved tax-identity gap.
  const { data: taxIdentity, isError: taxIdentityUnknown } = useQuery<{ captured: boolean; skipped: boolean }>({
    queryKey: ["/api/organization/tax-identity"],
    // A failed read is UNKNOWN, not "not captured" (roadmap W10.1). It used to
    // read as not-captured and tell the user to add a tax identity they had.
    queryFn: async () => (await okOrThrow(await fetch("/api/organization/tax-identity", { credentials: "include" }))).json(),
  });
  // Tax-identity flow: previously gated on a mid-save modal that
  // interrupted the user (2026-05-26 refactor removed it). The note
  // form now always saves; missing tax info downgrades the save to
  // status="pending" and the toast in onSubmit nudges the user to
  // /settings → Tax Identity. The pendingFormData / taxPromptOpen
  // state vars are no longer needed.

  // The form validates the fields it RENDERS (noteCreateFormSchema). It used
  // to validate against the note ROW schema, which requires currentBalance,
  // monthlyPayment and firstPaymentDate — fields with no input here, derived
  // only after validation — so no submit ever got through.
  const form = useForm<NoteCreateFormValues>({
    resolver: zodResolver(noteCreateFormSchema),
    defaultValues: {
      status: "active",
      // Today where the lender is, stored the way a picked date is.
      startDate: viewerCalendarDay(),
      gracePeriodDays: 10,
      serviceFee: "0",
      // No late fee unless the lender types one: the daily job bills this
      // amount to the borrower once grace passes.
      lateFee: "",
    }
  });

  const principal = form.watch("originalPrincipal");
  const rate = form.watch("interestRate");
  const term = form.watch("termMonths");

  const suggestedPayment = previewMonthlyPayment(principal, rate, term);

  // Submit the note, then say what happened — never before. `pendingNotice`
  // is the sentence for a note that had to be saved as pending.
  const submitNote = (
    data: NoteCreateFormValues,
    opts: { saveAsPending?: boolean; pendingNotice?: string } = {},
  ) => {
    mutate(buildNoteCreatePayload(data, { saveAsPending: opts.saveAsPending }), {
      onSuccess: () => {
        if (opts.pendingNotice) toast({ title: "Saved as pending", description: opts.pendingNotice });
        onSuccess();
      },
      // A refusal (a usury limit, a plan limit, a failed save) is the server's
      // answer to the user's own action: show its words, keep the form open.
      onError: (err) => {
        toast({
          variant: "destructive",
          title: "This note was not saved",
          description: err instanceof Error && err.message ? err.message : "Nothing was created. Try again in a moment.",
        });
      },
    });
  };

  const onSubmit = (data: NoteCreateFormValues) => {
    // 2026-05-26 UX fix: the previous flow popped a tax-identity modal
    // mid-save, interrupting the user. Now the note always saves; if
    // tax identity hasn't been captured the note saves as "pending"
    // and a toast nudges the user to Settings. The TaxBannerCard
    // rendered at the top of /finance + /money keeps the reminder
    // visible so it can be resolved at the user's pace.
    const taxMissing = !!(taxIdentity && !taxIdentity.captured);
    if (taxIdentityUnknown) {
      // Conservative: unconfirmed tax identity still saves as pending — but
      // says it could not check, rather than that the identity is missing.
      submitNote(data, {
        saveAsPending: true,
        pendingNotice: "We couldn't confirm your tax identity just now, so this note was saved as pending. Reload and publish it once it can be checked.",
      });
      return;
    }
    if (taxMissing) {
      submitNote(data, {
        saveAsPending: true,
        pendingNotice: "Add your tax identity in Settings to publish this note — year-end tax forms need it.",
      });
      return;
    }
    submitNote(data);
  };

  return (
    <>
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} noValidate className="space-y-4 pt-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField
            control={form.control}
            name="borrowerId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  Borrower <span className="text-destructive" aria-label="required">*</span>
                </FormLabel>
                <FormControl>
                  {/* Searched on the server (DEFECT-0169). This was a select
                      over useLeads(), which stops at its ceiling, so a
                      borrower past it could not be chosen. */}
                  <LeadCombobox
                    value={field.value || null}
                    onChange={(id) => field.onChange(id)}
                    aria-label="Borrower"
                    data-testid="select-borrower"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="propertyId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  {formPropertyLabel} <span className="text-destructive" aria-label="required">*</span>
                </FormLabel>
                <FormControl>
                  {/* Unsold land, searched on the server (DEFECT-0168). This
                      filtered the newest-100 page in the browser, so older
                      land could not be chosen and "No unsold properties yet"
                      was said whenever that page happened to be all sold. */}
                  <PropertyCombobox
                    value={field.value ?? null}
                    onChange={(id) => field.onChange(id)}
                    excludeStatus="sold"
                    aria-label={formPropertyLabel}
                    data-testid="select-property"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <FormField
            control={form.control}
            name="originalPrincipal"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  Principal <span className="text-destructive" aria-label="required">*</span>
                </FormLabel>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm pointer-events-none">$</span>
                  <FormControl>
                    <Input
                      {...field}
                      type="number"
                      min="0"
                      step="any"
                      inputMode="decimal"
                      placeholder="10000"
                      className="pl-7 text-right tabular-nums"
                      data-testid="input-principal"
                    />
                  </FormControl>
                </div>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="interestRate"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  Interest rate <span className="text-destructive" aria-label="required">*</span>
                </FormLabel>
                <div className="relative">
                  <FormControl>
                    <Input
                      {...field}
                      type="number"
                      min="0"
                      step="any"
                      inputMode="decimal"
                      placeholder="9"
                      className="pr-7 text-right tabular-nums"
                      data-testid="input-interest-rate"
                    />
                  </FormControl>
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm pointer-events-none">%</span>
                </div>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="termMonths"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  Term (months) <span className="text-destructive" aria-label="required">*</span>
                </FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    type="number"
                    min="1"
                    inputMode="numeric"
                    placeholder="60"
                    className="text-right tabular-nums"
                    data-testid="input-term"
                    onChange={(e) => field.onChange(parseInt(e.target.value))}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        {suggestedPayment > 0 && (
          <div
            className="bg-muted/50 rounded-card p-4"
            role="status"
            aria-live="polite"
          >
            <div className="flex justify-between items-center">
              <span className="text-sm text-muted-foreground">Calculated monthly payment</span>
              <span className="text-lg font-bold tabular-nums text-acr-pos">
                {usd(suggestedPayment)}
              </span>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField
            control={form.control}
            name="downPayment"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Down payment</FormLabel>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm pointer-events-none">$</span>
                  <FormControl>
                    <Input
                      {...field}
                      value={field.value ?? ""}
                      type="number"
                      min="0"
                      step="any"
                      inputMode="decimal"
                      placeholder="1000"
                      className="pl-7 text-right tabular-nums"
                      data-testid="input-down-payment"
                    />
                  </FormControl>
                </div>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="startDate"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  Start date <span className="text-destructive" aria-label="required">*</span>
                </FormLabel>
                <FormControl>
                  <Input
                    type="date"
                    onChange={(e) => field.onChange(new Date(e.target.value))}
                    defaultValue={calendarDateToInput(viewerCalendarDay())}
                    className="tabular-nums"
                    data-testid="input-start-date"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField
            control={form.control}
            name="lateFee"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Late fee</FormLabel>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm pointer-events-none">$</span>
                  <FormControl>
                    <Input
                      {...field}
                      value={field.value ?? ""}
                      type="number"
                      min="0"
                      step="any"
                      inputMode="decimal"
                      placeholder="None"
                      className="pl-7 text-right tabular-nums"
                      data-testid="input-late-fee"
                    />
                  </FormControl>
                </div>
                <FormDescription>
                  Leave blank if the note has no late-fee clause. RangeMeridian charges this amount as entered once the grace period passes. It does not check your state&apos;s limit on late fees.
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="gracePeriodDays"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Grace period (days)</FormLabel>
                <FormControl>
                  <Input
                    name={field.name}
                    ref={field.ref}
                    onBlur={field.onBlur}
                    value={field.value ?? ""}
                    onChange={(e) => field.onChange(e.target.value === "" ? null : Number(e.target.value))}
                    type="number"
                    min="0"
                    step="1"
                    inputMode="numeric"
                    placeholder="None"
                    className="text-right tabular-nums"
                    data-testid="input-grace-period"
                  />
                </FormControl>
                <FormDescription>
                  Days after the due date before a late fee applies. Left blank, no late fee is charged.
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <div className="pt-2">
          <Button type="submit" className="w-full min-h-11" disabled={isPending} data-testid="button-submit-note">
            {isPending ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                Creating note…
              </>
            ) : (
              "Create note"
            )}
          </Button>
        </div>
      </form>
    </Form>
    </>
  );
}
