import { useState, useEffect, useCallback, useRef, lazy, Suspense } from "react";
import { useParams } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { usd, formatDate } from "@/lib/format";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DollarSign, Calendar, CreditCard, CheckCircle, AlertTriangle, Building, Shield, Loader2, FileText, Download, MapPin, RefreshCw, Calculator, ChevronDown, MessageSquare, Send } from "lucide-react";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { motion } from "@/lib/motion-features";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { Verbs } from "@/lib/labels";
import { format } from "date-fns";
import { calendarDaysUntil, formatCalendarDate, formatCalendarDateLong } from "@/lib/calendar-date";
// Statement PDFs are rendered on the server (BD-1): the portal asks
// /api/borrower/statements/generate?format=pdf and downloads the result.
// jsPDF no longer ships to the browser at all.
import { AMOUNT_DUE_CHANGED, BORROWER_LINK_HEADER, PAYMENT_UNCONFIRMED, type BorrowerPortalLoan, type BorrowerPortalMessage, type BorrowerPortalPaying } from "@shared/notes/borrowerPortalView";
import { LegalDocReadAloud } from "@/components/LegalDocReadAloud";
import { StatementsPanel } from "@/components/borrower/StatementsPanel";
// The S-1 borrower letter (P2-6 S2) loads only when its tab is opened: a
// borrower paying a bill never downloads it. Its skeleton lives here so the
// portal chunk does not statically pull the letter module in.
const DataRetentionLetter = lazy(() => import("@/components/borrower/DataRetentionLetter"));

/**
 * What the server will actually do about autopay — the whole point of this
 * shape. Before Wave C the Switch wrote one boolean and the page promised the
 * payment would be collected automatically; nothing debited. The toggle now
 * renders from THIS, so it can only promise collection when `mandate.armed` is
 * true (a stored NACHA authorization with a confirmed bank instrument), and it
 * is disabled with the server's own reason when ACH isn't available.
 */
type AutopayStatus = {
  autopayEnabled: boolean;
  nextPaymentDate: string | null;
  mandate: {
    armed: boolean;
    accountDisconnected: boolean;
    status: "none" | "pending" | "active" | "revoked" | "invalid" | "superseded";
    bankName: string | null;
    accountLast4: string | null;
    maxAmountCents: number | null;
    scheduleDescription: string | null;
    agreedAt: string | null;
    authorizationTextVersion: string | null;
  };
  achAvailable: boolean;
  achUnavailableReason: string | null;
  achUnavailableMessage: string | null;
  /** The VERBATIM authorization to render. Null when setup isn't offered. */
  authorization: {
    authorizationText: string;
    authorizationTextVersion: string;
    maxAmountCents: number;
    scheduleDescription: string;
    scheduledDebitCents: number;
    /**
     * Server-issued, single-use, short-lived proof that the server rendered
     * THIS text version to THIS session for THIS loan. The mandate POST is
     * refused without it, so the authorization gate no longer rests on a
     * boolean this client supplies (CodeQL HIGH, PR #259). Opaque — this page
     * only carries it back, never inspects or stores it.
     */
    challengeToken: string;
    challengeExpiresAt: string;
    challengeTtlSeconds: number;
  } | null;
  scheduledDebitCents: number;
  /** The payment has grown past what the borrower authorized, so autopay won't take it. */
  overAuthorization?: boolean;
  statusMessage: string;
};

// The recorded quote the server issued — integer cents on the wire, good
// THROUGH `goodThroughDate` (== the payoff date the engine accrued to). There
// is no validity window: interest after that date is the published per-diem.
type PayoffQuote = {
  quoteId: string;
  quoteDate: string;
  payoffDate: string;
  goodThroughDate: string;
  accrualStartDate: string;
  daysAccrued: number;
  principalBalanceCents: number;
  accruedInterestCents: number;
  perDiemInterestCents: number;
  payoffFeeCents: number;
  totalPayoffCents: number;
  /** Late fees assessed under the note and unpaid today — included in the total. */
  lateFeesOutstandingCents: number;
  lateFeesOutstandingNote: string;
  pdfUrl: string;
};

export default function BorrowerPortal() {
  const { accessToken } = useParams<{ accessToken: string }>();
  const [email, setEmail] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  const [isVerified, setIsVerified] = useState(false);
  const [loanData, setLoanData] = useState<BorrowerPortalLoan | null>(null);
  const [error, setError] = useState("");
  // Connection-level failures get a distinct, retryable treatment — a
  // borrower on a weak cell connection must never end up staring at a
  // dead form with no path forward.
  const [networkError, setNetworkError] = useState<Error | null>(null);

  useDocumentTitle("Borrower portal");

  // Back from the lender's payment page or from bank verification. The result
  // is read from the address after sign-in, so it must survive the restore.
  const [returnLeg, setReturnLeg] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("payment") ? "payment" : params.get("ach_setup") ? "bank" : null;
  });
  const [isRestoring, setIsRestoring] = useState(returnLeg !== null);
  const [sessionReadError, setSessionReadError] = useState<Error | null>(null);
  const [sessionReadAttempt, setSessionReadAttempt] = useState(0);
  const [isRereading, setIsRereading] = useState(false);
  const signInStartedRef = useRef(false);

  /**
   * The loan this browser is already signed in to, for THIS link. Null means
   * the server said "not signed in". A read that failed throws instead: it says
   * nothing about whether they are signed in.
   */
  const readSession = useCallback(async (): Promise<BorrowerPortalLoan | null> => {
    const res = await fetch("/api/borrower/session", {
      credentials: "include",
      headers: { [BORROWER_LINK_HEADER]: accessToken ?? "" },
    });
    if (res.status === 401) return null;
    if (!res.ok) throw new Error(`The portal session could not be read (${res.status}).`);
    return res.json();
  }, [accessToken]);

  // A borrower who is still signed in is not asked to sign in again. The form
  // stays usable while this is asked, so a slow answer never blocks anyone.
  useEffect(() => {
    if (!accessToken) return;
    let cancelled = false;
    readSession()
      .then((loan) => {
        if (cancelled || !loan || signInStartedRef.current) return;
        setLoanData(loan);
        setIsVerified(true);
      })
      .catch((err: unknown) => {
        if (cancelled || signInStartedRef.current) return;
        setSessionReadError(err instanceof Error ? err : new Error("Failed to fetch"));
      })
      .finally(() => {
        if (cancelled) return;
        setIsRestoring(false);
        setIsRereading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, readSession, sessionReadAttempt]);

  const retrySessionRead = () => {
    setIsRereading(true);
    setSessionReadError(null);
    setSessionReadAttempt((n) => n + 1);
  };

  /** Read the loan again after a payment. False when it could not be read. */
  const refreshLoan = useCallback(async (): Promise<boolean> => {
    const loan = await readSession().catch(() => null);
    if (loan) setLoanData(loan);
    return loan !== null;
  }, [readSession]);

  const handleSignOut = useCallback(async () => {
    const res = await fetch("/api/borrower/logout", { method: "POST", credentials: "include" }).catch(() => null);
    // Not signed out is not hidden: the page stays, and says so.
    if (!res?.ok) return false;
    setIsVerified(false);
    setLoanData(null);
    setEmail("");
    setReturnLeg(null);
    signInStartedRef.current = false;
    return true;
  }, []);

  const handleVerify = async () => {
    const trimmed = email.trim();
    if (!trimmed || !trimmed.includes("@")) {
      setError("Enter the email address your lender has on file for you.");
      return;
    }
    signInStartedRef.current = true;
    setSessionReadError(null);
    setIsVerifying(true);
    setError("");
    setNetworkError(null);

    try {
      const res = await fetch(`/api/borrower/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken, email: trimmed }),
      }).catch(() => null);

      if (!res) {
        // fetch itself failed — offline or unreachable, not a wrong email.
        setNetworkError(new Error("Failed to fetch"));
        return;
      }

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.message || "We couldn't match that email to this loan. Check the address from your payment reminder email and try again.");
      }

      const data = await res.json();
      setLoanData(data);
      setIsVerified(true);
    } catch (err: any) {
      setError(err.message || "We couldn't verify your access right now. Check your connection and try again.");
    } finally {
      setIsVerifying(false);
    }
  };

  if (!accessToken) {
    return <BorrowerLandingPage />;
  }

  if (isRestoring) {
    return <PortalLoadingSkeleton />;
  }

  if (!isVerified) {
    return (
      <div className="min-h-[100dvh] bg-gradient-to-br from-acr-portal-from to-acr-portal-to flex items-center justify-center p-4">
        <h1 className="sr-only">Borrower portal sign-in</h1>
        <Card className="w-full max-w-md floating-window">
          <CardHeader className="text-center">
            <div className="mx-auto mb-4 p-4 rounded-full bg-primary/10">
              <Shield className="w-8 h-8 text-primary" aria-hidden="true" />
            </div>
            <CardTitle>Borrower portal</CardTitle>
            <CardDescription>
              {returnLeg === "payment"
                ? "Sign in again to see the result of your payment. Enter the email address your lender has on file."
                : "Enter the email address your lender has on file to view your loan."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (!isVerifying && email.trim()) {
                  void handleVerify();
                }
              }}
            >
              <div className="space-y-2">
                <Label htmlFor="borrower-email">Email address</Label>
                <Input
                  id="borrower-email"
                  type="email"
                  autoComplete="email"
                  inputMode="email"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? "borrower-email-error" : undefined}
                  data-testid="input-borrower-email"
                />
              </div>

              {error && (
                <div
                  id="borrower-email-error"
                  role="alert"
                  className="p-3 rounded-card bg-acr-neg-soft dark:bg-acr-neg-soft/30 text-acr-neg-soft-ink dark:text-acr-neg-soft-ink text-sm"
                >
                  {error}
                </div>
              )}

              {sessionReadError && (
                <QueryErrorState
                  compact
                  error={sessionReadError}
                  onRetry={retrySessionRead}
                  isRetrying={isRereading}
                  description="We couldn't check whether you are still signed in. Try again, or sign in with your email address."
                  testId="borrower-session-read-error"
                />
              )}

              {networkError && (
                <QueryErrorState
                  compact
                  error={networkError}
                  onRetry={() => void handleVerify()}
                  isRetrying={isVerifying}
                  description="We couldn't reach the portal. Check your connection and try again — nothing was lost."
                  testId="borrower-verify-network-error"
                />
              )}

              <Button
                type="submit"
                className="w-full min-h-11"
                disabled={isVerifying || !email.trim()}
                data-testid="button-verify-email"
              >
                {isVerifying ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                    Verifying…
                  </>
                ) : (
                  "Access my loan"
                )}
              </Button>
            </form>

            <p className="text-xs text-center text-muted-foreground">
              Your information is encrypted in transit and at rest.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!loanData) {
    return <PortalLoadingSkeleton />;
  }

  return (
    <BorrowerDashboard data={loanData} linkToken={accessToken} refreshLoan={refreshLoan} onSignOut={handleSignOut} />
  );
}

/** Content-shaped fallback while the lazy letter chunk loads: heading, then letter lines. */
function LetterLoadingSkeleton() {
  return (
    <Card aria-busy="true" data-testid="borrower-data-letter-loading">
      <CardHeader className="pb-3">
        <Skeleton className="h-5 w-64" announce announceText="Loading the letter" />
        <Skeleton className="h-4 w-80" announce={false} />
      </CardHeader>
      <CardContent className="space-y-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className={`h-4 ${i % 3 === 2 ? "w-3/5" : "w-full"}`} announce={false} />
        ))}
      </CardContent>
    </Card>
  );
}

/**
 * Content-shaped loading state mirroring the dashboard layout — payment
 * card, quick actions, stat cards, and ledger rows — so the page doesn't
 * jump when the real data lands. The first Skeleton announces for screen
 * readers; the rest stay quiet to avoid duplicate announcements.
 */
function PortalLoadingSkeleton() {
  return (
    <div className="min-h-[100dvh] bg-gradient-to-br from-acr-portal-from to-acr-portal-to">
      <header className="border-b bg-surface-veil backdrop-blur sticky top-0 z-floating">
        <div className="max-w-5xl mx-auto px-4 py-3 sm:py-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 sm:gap-3">
            <Building className="w-5 h-5 sm:w-6 sm:h-6 text-primary" aria-hidden="true" />
            <span className="font-bold text-base sm:text-lg">RangeMeridian portal</span>
          </div>
          <Skeleton className="h-6 w-20 rounded-full" announce announceText="Loading your loan" />
        </div>
      </header>
      <main className="max-w-5xl mx-auto px-4 py-6 sm:py-8 space-y-4 sm:space-y-6" aria-busy="true">
        {/* Amount-due card */}
        <Card className="glass-panel border-2 border-primary/20">
          <CardContent className="p-4 sm:p-6">
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="space-y-2 text-center sm:text-left">
                <Skeleton className="h-4 w-24 mx-auto sm:mx-0" announce={false} />
                <Skeleton className="h-12 w-48" announce={false} />
                <Skeleton className="h-4 w-36 mx-auto sm:mx-0" announce={false} />
              </div>
              <Skeleton className="h-14 w-full sm:w-40 rounded-md" announce={false} />
            </div>
          </CardContent>
        </Card>
        {/* Quick actions */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-16 rounded-md" announce={false} />
          ))}
        </div>
        {/* Stat cards */}
        <div className="grid sm:grid-cols-3 gap-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <Card key={i} className="glass-panel">
              <CardContent className="p-4 sm:p-6">
                <div className="flex items-center gap-3">
                  <Skeleton className="h-10 w-10 rounded-xl" announce={false} />
                  <div className="space-y-2">
                    <Skeleton className="h-3 w-16" announce={false} />
                    <Skeleton className="h-6 w-24" announce={false} />
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
        {/* Ledger rows */}
        <Card className="floating-window">
          <CardContent className="p-4 sm:p-6 space-y-3">
            <Skeleton className="h-5 w-32" announce={false} />
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="flex items-center justify-between gap-3 py-1">
                <Skeleton className="h-4 w-28" announce={false} />
                <Skeleton className="h-4 w-20" announce={false} />
                <Skeleton className="h-5 w-16 rounded-full hidden sm:block" announce={false} />
              </div>
            ))}
          </CardContent>
        </Card>
      </main>
    </div>
  );
}

// No "portal is being upgraded / new URL coming soon" banner (removed 2026-11-06,
// nav honesty): it promised a successor address and an email announcing it, but
// there is no successor portal to announce. This page IS the current borrower
// portal. The retired token endpoints answer 410 with a pointer to /portal
// (server/routes-borrower.ts), which is a real page.

function LenderServicingNotice({
  servicing,
  lenderName,
}: {
  servicing: BorrowerPortalLoan["servicing"];
  lenderName: string;
}) {
  if (!servicing || servicing.phase === "full") return null;
  // A calendar date, not an instant: built from its parts in local time so
  // "2026-11-30" never renders as Nov 29 west of UTC.
  const [y, m, d] = servicing.paymentsThroughPortalUntil.split("-").map(Number);
  const until = formatDate(new Date(y, m - 1, d));
  const ended = servicing.phase === "ended";
  return (
    <div className="max-w-5xl mx-auto px-4 pt-4">
      <Alert
        className="border-acr-warn/40 bg-acr-warn-soft/60 dark:bg-acr-warn-soft/20"
        role="status"
        data-testid={ended ? "banner-servicing-ended" : "banner-servicing-wind-down"}
      >
        <AlertTriangle className="h-4 w-4 text-acr-warn" aria-hidden="true" />
        <AlertTitle className="text-acr-warn dark:text-acr-warn">
          {ended ? `Pay ${lenderName} directly` : `Payments here end ${until}`}
        </AlertTitle>
        <AlertDescription className="text-acr-warn/80 dark:text-acr-warn/80">
          {ended
            ? `${lenderName} no longer services this loan through RangeMeridian, so payments can't be made here. Contact ${lenderName} to arrange how to pay them. Your loan terms, balance and payment history are unchanged.`
            : `${lenderName} is moving servicing of this loan away from RangeMeridian. You can keep paying here, and autopay keeps running, until ${until}. After that, contact ${lenderName} to arrange how to pay them directly.`}
        </AlertDescription>
      </Alert>
    </div>
  );
}

function BorrowerLandingPage() {
  useDocumentTitle("Borrower portal — RangeMeridian");
  return (
    <div className="min-h-[100dvh] bg-gradient-to-br from-acr-portal-from to-acr-portal-to flex items-center justify-center p-4">
      <h1 className="sr-only">RangeMeridian borrower portal</h1>
      <Card className="w-full max-w-lg floating-window text-center">
        <CardHeader>
          <div className="mx-auto mb-4 p-4 rounded-full bg-primary/10">
            <Building className="w-10 h-10 text-primary" aria-hidden="true" />
          </div>
          <CardTitle className="text-2xl">RangeMeridian borrower portal</CardTitle>
          <CardDescription className="text-base">
            Access your loan information and make payments securely.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <ul className="grid gap-4 text-left">
            <li className="flex items-start gap-3">
              <div className="p-2 rounded-card bg-acr-pos-soft dark:bg-acr-pos-soft/30 shrink-0">
                <FileText className="w-4 h-4 text-acr-pos" aria-hidden="true" />
              </div>
              <div>
                <p className="font-medium">View loan details</p>
                <p className="text-sm text-muted-foreground">See your balance, payment schedule, and loan terms.</p>
              </div>
            </li>
            <li className="flex items-start gap-3">
              <div className="p-2 rounded-card bg-acr-accent/10 dark:bg-acr-accent/30 shrink-0">
                <CreditCard className="w-4 h-4 text-acr-accent" aria-hidden="true" />
              </div>
              <div>
                <p className="font-medium">Make payments</p>
                <p className="text-sm text-muted-foreground">Pay online with ACH or credit card.</p>
              </div>
            </li>
            <li className="flex items-start gap-3">
              <div className="p-2 rounded-card bg-acr-warn-soft dark:bg-acr-warn-soft/30 shrink-0">
                <Download className="w-4 h-4 text-acr-warn" aria-hidden="true" />
              </div>
              <div>
                <p className="font-medium">Download documents</p>
                <p className="text-sm text-muted-foreground">Access your contract and payment history.</p>
              </div>
            </li>
          </ul>

          <div className="p-4 rounded-card bg-muted/50 text-sm text-muted-foreground">
            To open your portal, use the link in your payment reminder email — or contact your lender.
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function BorrowerDashboard({
  data,
  linkToken,
  refreshLoan,
  onSignOut,
}: {
  data: BorrowerPortalLoan;
  linkToken: string;
  refreshLoan: () => Promise<boolean>;
  onSignOut: () => Promise<boolean>;
}) {
  const { note, payments, borrower } = data;
  // Never fabricated: when the org has no name on file this stays generic
  // rather than naming a lender that isn't in the record.
  const collectorName = data.lenderName?.trim() || "your lender";
  // After the wind-down the server refuses new payments; the buttons say so
  // up front instead of failing on click (ruling #3).
  const paymentsClosed = data.servicing?.phase === "ended";
  const lateFeesOwedCents = data.lateFeesOwedCents;
  // Both amounts are the server's: they need the ledger (what part payments
  // already covered) and the lender's calendar day.
  const { alreadyPaidCents, catchUp } = data.amountDue;
  const amountDueDollars = data.amountDue.paymentCents / 100;
  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [paymentStatusState, setPaymentStatusMessage] = useState<{ type: 'success' | 'error' | null; message: string }>({ type: null, message: '' });
  const [isVerifyingPayment, setIsVerifyingPayment] = useState(false);
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const portalDocRef = useRef<HTMLElement>(null);
  
  const [autopayEnabled, setAutopayEnabled] = useState(note.autoPayEnabled);
  const [isTogglingAutopay, setIsTogglingAutopay] = useState(false);
  // ACH autopay (Wave C). Until this loads we know the flag but not whether a
  // debit could actually be created, so the switch stays disabled rather than
  // offering something we can't yet promise.
  const [autopayStatus, setAutopayStatus] = useState<AutopayStatus | null>(null);
  const [isLoadingAutopayStatus, setIsLoadingAutopayStatus] = useState(true);
  const [showAuthorizationDialog, setShowAuthorizationDialog] = useState(false);
  const [authorizationAccepted, setAuthorizationAccepted] = useState(false);
  const [isStartingBankSetup, setIsStartingBankSetup] = useState(false);

  const autopayArmed = autopayStatus?.mandate.armed === true;
  const overAuthorization = autopayArmed && autopayStatus?.overAuthorization === true;
  const autopayCollects = autopayEnabled && autopayArmed && !overAuthorization;

  const [showPayoffQuote, setShowPayoffQuote] = useState(false);
  const [payoffQuote, setPayoffQuote] = useState<PayoffQuote | null>(null);
  const [isLoadingPayoff, setIsLoadingPayoff] = useState(false);
  const [payoffError, setPayoffError] = useState<Error | null>(null);

  // Controlled tabs — quick actions and the mobile bar switch tabs through
  // state instead of synthetic DOM clicks on the tab triggers.
  // The statement email links here with `?statement=`: open on Statements.
  const [activeTab, setActiveTab] = useState(() =>
    new URLSearchParams(window.location.search).has("statement") ? "statements" : "history",
  );
  
  const [showStatementDialog, setShowStatementDialog] = useState(false);
  const [statementType, setStatementType] = useState<'statement' | '1098'>('statement');
  const [statementYear, setStatementYear] = useState(data.form1098Years[0] ?? 0);
  const [isGeneratingStatement, setIsGeneratingStatement] = useState(false);
  
  const [visiblePayments, setVisiblePayments] = useState(10);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const paymentListRef = useRef<HTMLDivElement>(null);

  // Messaging state
  const [messages, setMessages] = useState<BorrowerPortalMessage[]>([]);
  const [messagesLoaded, setMessagesLoaded] = useState(false);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [messagesError, setMessagesError] = useState<Error | null>(null);
  const [sendMessageError, setSendMessageError] = useState<string | null>(null);
  const [newMessage, setNewMessage] = useState("");
  const [isSendingMessage, setIsSendingMessage] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const loadMessages = useCallback(async () => {
    setMessagesError(null);
    setIsLoadingMessages(true);
    try {
      const res = await fetch("/api/borrower/messages", { credentials: "include", headers: { [BORROWER_LINK_HEADER]: linkToken } });
      if (!res.ok) {
        throw new Error("Couldn't load messages. Please try again.");
      }
      const data = await res.json();
      setMessages(data);
      setUnreadCount(0); // Messages are marked read on fetch
    } catch (err: any) {
      setMessagesError(err instanceof Error ? err : new Error("Couldn't load messages. Check your connection and try again."));
    } finally {
      setIsLoadingMessages(false);
      setMessagesLoaded(true);
    }
  }, []);

  const openMessagesTab = useCallback(() => {
    setActiveTab("messages");
    if (!messagesLoaded) void loadMessages();
  }, [messagesLoaded, loadMessages]);

  const handleSendMessage = async () => {
    if (!newMessage.trim() || isSendingMessage) return;
    setIsSendingMessage(true);
    setSendMessageError(null);
    try {
      const res = await fetch("/api/borrower/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", [BORROWER_LINK_HEADER]: linkToken },
        credentials: "include",
        body: JSON.stringify({ content: newMessage.trim() }),
      });
      if (!res.ok) {
        throw new Error("Your message didn't send. Please try again in a moment.");
      }
      const msg = await res.json();
      setMessages(prev => [...prev, msg]);
      setNewMessage("");
      setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
    } catch (err: any) {
      setSendMessageError(err?.message || "Your message didn't send. Check your connection and try again.");
    } finally {
      setIsSendingMessage(false);
    }
  };
  
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const paymentResult = urlParams.get('payment');
    const sessionId = urlParams.get('session_id');
    
    if (paymentResult === 'success' && sessionId) {
      setIsVerifyingPayment(true);
      verifyPayment(sessionId);
      window.history.replaceState({}, '', window.location.pathname);
    } else if (paymentResult === 'cancelled') {
      setPaymentStatusMessage({ type: 'error', message: 'Payment was cancelled — no charge was made.' });
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  const verifyPayment = async (sessionId: string) => {
    try {
      // Session-based. /api/borrower/verify established the cookie;
      // no need to put the access token in every URL.
      const res = await fetch(`/api/borrower/verify-payment`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', [BORROWER_LINK_HEADER]: linkToken },
        body: JSON.stringify({ sessionId }),
      });
      
      if (res.ok) {
        // Read the loan again before saying so, so the balance and the amount
        // due beside the message are the ones after this payment.
        const refreshed = await refreshLoan();
        setPaymentStatusMessage({
          type: 'success',
          message: refreshed
            ? 'Payment successful! Your payment has been recorded.'
            : "Payment successful! Your payment has been recorded. The amounts below are from before it and don't include it yet — you don't need to pay again.",
        });
      } else {
        const data = await res.json();
        setPaymentStatusMessage({
          type: 'error',
          message: data.error === PAYMENT_UNCONFIRMED ? data.message : (data.message || "We couldn't verify your payment yet.") + " If you were charged, your lender will reconcile it within 24 hours — you don't need to pay again.",
        });
      }
    } catch (err) {
      setPaymentStatusMessage({
        type: 'error',
        message: "We couldn't verify your payment right now. If you were charged, your lender will reconcile it within 24 hours — you don't need to pay again.",
      });
    } finally {
      setIsVerifyingPayment(false);
    }
  };
  
  const handleMakePayment = async (dollars: number, paying: BorrowerPortalPaying) => {
    // Nothing owed is nothing to charge. The server reads an amount of 0 as
    // "not given" and would charge the full monthly payment.
    if (dollars <= 0) return;
    setIsProcessingPayment(true);
    try {
      const res = await fetch(`/api/borrower/payment`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', [BORROWER_LINK_HEADER]: linkToken },
        body: JSON.stringify({ amount: dollars, paying }),
      });
      
      if (res.ok) {
        const data = await res.json();
        if (data.url) {
          window.location.href = data.url;
        }
      } else {
        const data = await res.json();
        if (data.error === AMOUNT_DUE_CHANGED) {
          // Show the new amount before anything is charged; paying it is the
          // borrower's next click, never ours.
          const refreshed = await refreshLoan();
          setPaymentStatusMessage({
            type: 'error',
            message: refreshed
              ? "The amount due changed while this page was open, so no card was charged. The new amount is shown below. Check it, then choose Pay again."
              : "The amount due changed while this page was open, so no card was charged. Reload this page to see the new amount.",
          });
          return;
        }
        setPaymentStatusMessage({
          type: 'error',
          message: (data.message || "We couldn't start your payment right now.") + " No card was charged — please try again.",
        });
      }
    } catch (err) {
      setPaymentStatusMessage({
        type: 'error',
        message: "We couldn't start your payment right now. Check your connection and try again — no card was charged.",
      });
    } finally {
      setIsProcessingPayment(false);
    }
  };
  
  /**
   * Read the truth about autopay. Returns the payload as well as storing it,
   * because the authorization step needs the FRESHLY issued challenge in hand
   * (React state isn't readable until the next render), and because a challenge
   * minted on mount would have expired by the time a borrower who left the tab
   * open finally clicks.
   */
  const loadAutopayStatus = useCallback(async (): Promise<AutopayStatus | null> => {
    setIsLoadingAutopayStatus(true);
    try {
      const res = await fetch('/api/borrower/autopay', { credentials: 'include', headers: { [BORROWER_LINK_HEADER]: linkToken } });
      if (!res.ok) {
        // Leave autopayStatus null — the switch stays disabled and says so
        // rather than guessing that autopay is armed.
        setAutopayStatus(null);
        return null;
      }
      const data: AutopayStatus = await res.json();
      setAutopayStatus(data);
      setAutopayEnabled(data.autopayEnabled);
      return data;
    } catch {
      setAutopayStatus(null);
      return null;
    } finally {
      setIsLoadingAutopayStatus(false);
    }
  }, []);

  useEffect(() => {
    void loadAutopayStatus();
  }, [loadAutopayStatus]);

  /** Persist the flag. Only ever called for a transition the server allows. */
  const submitAutopayToggle = useCallback(async (enabled: boolean) => {
    setIsTogglingAutopay(true);
    try {
      const res = await fetch(`/api/borrower/autopay`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', [BORROWER_LINK_HEADER]: linkToken },
        body: JSON.stringify({ enabled }),
      });

      if (res.ok) {
        const data = await res.json();
        setAutopayEnabled(data.autopayEnabled);
        setPaymentStatusMessage({
          type: 'success',
          message: data.statusMessage || (data.autopayEnabled
            ? 'Autopay is on.'
            : 'Autopay is off. Your bank authorization has been withdrawn.'),
        });
        await loadAutopayStatus();
      } else {
        const data = await res.json().catch(() => ({}));
        setPaymentStatusMessage({
          type: 'error',
          message: (data.message || "We couldn't update autopay.") + " Your current autopay setting hasn't changed.",
        });
      }
    } catch (err) {
      setPaymentStatusMessage({
        type: 'error',
        message: "We couldn't update autopay right now. Your current autopay setting hasn't changed.",
      });
    } finally {
      setIsTogglingAutopay(false);
    }
  }, [loadAutopayStatus]);

  const handleToggleAutopay = async () => {
    // Turning it ON without a stored bank authorization can't collect anything,
    // so we open the authorization step instead of writing a flag that lies.
    if (!autopayEnabled && !autopayArmed) {
      // Re-read before showing the terms. This is the same GET this page
      // already makes on mount — no NEW round-trip in the borrower's flow — but
      // doing it here means the authorization they are about to read, and the
      // server challenge that authorizes storing their agreement to it, are
      // both minted at the moment the dialog opens rather than whenever the tab
      // was loaded.
      const fresh = await loadAutopayStatus();
      if (fresh?.achAvailable && fresh.authorization) {
        setAuthorizationAccepted(false);
        setShowAuthorizationDialog(true);
      } else {
        setPaymentStatusMessage({
          type: 'error',
          message: fresh?.achUnavailableMessage
            || "Bank autopay isn't available on this loan yet. Nothing was changed and nothing is debited.",
        });
      }
      return;
    }
    await submitAutopayToggle(!autopayEnabled);
  };

  /**
   * Record the agreement and hand off to hosted bank verification. Three things
   * go up, and the server requires all three (see routes-borrower.ts): the
   * accepted flag (the affirmative act), the exact text rendered above (so the
   * server refuses if the terms moved while this page was open), and the
   * single-use challenge the server issued when it served that text (so consent
   * can't be asserted by a client that was never shown anything).
   */
  const handleAuthorizeBankAutopay = async () => {
    const authorization = autopayStatus?.authorization;
    if (!authorization || !authorizationAccepted) return;
    setIsStartingBankSetup(true);
    try {
      const res = await fetch('/api/borrower/autopay/mandate', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', [BORROWER_LINK_HEADER]: linkToken },
        body: JSON.stringify({
          authorizationAccepted: true,
          displayedAuthorizationText: authorization.authorizationText,
          authorizationChallenge: authorization.challengeToken,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.setupUrl) {
        window.location.href = data.setupUrl;
        return;
      }
      setShowAuthorizationDialog(false);
      // The server's own message already explains what to do. Re-read status so
      // a refusal that was about a stale/spent challenge leaves the page holding
      // a usable one for the next attempt.
      void loadAutopayStatus();
      setPaymentStatusMessage({
        type: 'error',
        message: (data.message || "We couldn't start bank verification.")
          + " Autopay is unchanged and nothing was debited.",
      });
    } catch {
      setShowAuthorizationDialog(false);
      setPaymentStatusMessage({
        type: 'error',
        message: "We couldn't reach the server to start bank verification. Autopay is unchanged and nothing was debited.",
      });
    } finally {
      setIsStartingBankSetup(false);
    }
  };

  const confirmBankSetup = useCallback(async (setupReference: string) => {
    try {
      const res = await fetch('/api/borrower/autopay/mandate/confirm', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', [BORROWER_LINK_HEADER]: linkToken },
        body: JSON.stringify({ setupReference }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setPaymentStatusMessage({
          type: 'success',
          message: data.autopayEnabled
            ? 'Bank account authorized — autopay is on. We\'ll debit each payment on its due date.'
            : 'Your bank account was saved. Autopay stays off until verification finishes.',
        });
      } else {
        setPaymentStatusMessage({
          type: 'error',
          message: (data.message || "We couldn't confirm your bank setup.") + ' Autopay stays off and nothing was debited.',
        });
      }
    } catch {
      setPaymentStatusMessage({
        type: 'error',
        message: "We couldn't confirm your bank setup right now. Autopay stays off and nothing was debited.",
      });
    } finally {
      await loadAutopayStatus();
    }
  }, [loadAutopayStatus]);

  // Return leg of hosted bank verification (see services/achMandateSetup.ts).
  // Separate from the card-payment effect above so each owns exactly one
  // redirect contract. The ref guard keeps a re-render from confirming twice —
  // the confirm endpoint is idempotent anyway, and no debit is created here.
  const achReturnHandledRef = useRef(false);
  useEffect(() => {
    if (achReturnHandledRef.current) return;
    const urlParams = new URLSearchParams(window.location.search);
    const achSetup = urlParams.get('ach_setup');
    const setupRef = urlParams.get('setup_ref');
    if (achSetup === 'success' && setupRef) {
      achReturnHandledRef.current = true;
      void confirmBankSetup(setupRef);
      window.history.replaceState({}, '', window.location.pathname);
    } else if (achSetup === 'cancelled') {
      achReturnHandledRef.current = true;
      setPaymentStatusMessage({
        type: 'error',
        message: 'Bank setup was cancelled — no bank details were saved, autopay stays off, and nothing was debited.',
      });
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [confirmBankSetup]);


  const handleRequestPayoffQuote = async () => {
    setIsLoadingPayoff(true);
    setShowPayoffQuote(true);
    setPayoffError(null);
    try {
      // Auth comes from the borrower_session cookie set during
      // /api/borrower/verify — never the note token or email in the URL.
      const res = await fetch('/api/borrower/payoff-quote', { credentials: 'include', headers: { [BORROWER_LINK_HEADER]: linkToken } });

      if (res.ok) {
        const data = await res.json();
        setPayoffQuote(data);
      } else {
        const data = await res.json().catch(() => ({}));
        // Keep the dialog open with a retry path instead of bouncing the
        // borrower back out with a banner.
        setPayoffError(new Error(data.message || "We couldn't prepare your payoff quote."));
      }
    } catch (err) {
      setPayoffError(new Error("We couldn't reach the server to prepare your quote. Check your connection and try again."));
    } finally {
      setIsLoadingPayoff(false);
    }
  };
  
  const handleGenerateStatement = async () => {
    setIsGeneratingStatement(true);
    try {
      // F3.4 fix — credentials no longer in URL. Auth comes from the
      // borrower_session cookie set during /api/borrower/verify, which
      // already ran before this dashboard rendered.
      // BD-1 — the server renders the PDF (same jsPDF layout, moved
      // server-side); the portal just downloads it.
      const params = new URLSearchParams({ type: statementType, format: 'pdf' });

      if (statementType === '1098') {
        params.set('year', statementYear.toString());
      }

      const res = await fetch(`/api/borrower/statements/generate?${params}`, {
        credentials: 'include',
      });

      if (res.ok) {
        const blob = await res.blob();
        const disposition = res.headers.get('Content-Disposition') || '';
        const fromServer = /filename="([^"]+)"/.exec(disposition)?.[1];
        const fallback = statementType === '1098'
          ? `1098_${statementYear}.pdf`
          : `statement_${format(new Date(), 'yyyy-MM-dd')}.pdf`;
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fromServer || fallback;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        setShowStatementDialog(false);
      } else {
        const errData = await res.json();
        setPaymentStatusMessage({ type: 'error', message: errData.message || 'Failed to generate statement' });
      }
    } catch (err) {
      setPaymentStatusMessage({ type: 'error', message: 'Failed to generate statement' });
    } finally {
      setIsGeneratingStatement(false);
    }
  };
  
  const handleLoadMorePayments = useCallback(() => {
    if (isLoadingMore || visiblePayments >= payments.length) return;
    setIsLoadingMore(true);
    setTimeout(() => {
      setVisiblePayments(prev => Math.min(prev + 10, payments.length));
      setIsLoadingMore(false);
    }, 300);
  }, [isLoadingMore, visiblePayments, payments.length]);
  
  useEffect(() => {
    const handleScroll = () => {
      if (!paymentListRef.current) return;
      const { scrollTop, scrollHeight, clientHeight } = paymentListRef.current;
      if (scrollHeight - scrollTop - clientHeight < 100) {
        handleLoadMorePayments();
      }
    };
    
    const container = paymentListRef.current;
    if (container) {
      container.addEventListener('scroll', handleScroll);
      return () => container.removeEventListener('scroll', handleScroll);
    }
  }, [handleLoadMorePayments]);
  
  const schedule = note.amortizationSchedule;
  const paidPayments = schedule.filter(s => s.status === 'paid').length;
  const totalPayments = schedule.length;
  const progress = totalPayments > 0 ? (paidPayments / totalPayments) * 100 : 0;
  
  const totalPaid = payments
    .filter(p => p.status === 'completed')
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);

  const getPaymentStatusBadge = () => {
    // Calendar days: due today is not late, and "past due" starts tomorrow.
    const daysUntilDue = calendarDaysUntil(note.nextPaymentDate);
    if (daysUntilDue === null) return { status: 'current', label: 'Current', color: 'bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft/30 dark:text-acr-pos-soft-ink' };
    if (daysUntilDue < 0) return { status: 'late', label: `${-daysUntilDue} ${daysUntilDue === -1 ? 'day' : 'days'} past due`, color: 'bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft/30 dark:text-acr-neg-soft-ink' };
    if (daysUntilDue <= 5) return { status: 'due', label: daysUntilDue === 0 ? 'Due today' : `Due in ${daysUntilDue} ${daysUntilDue === 1 ? 'day' : 'days'}`, color: 'bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink' };
    return { status: 'current', label: 'Current', color: 'bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft/30 dark:text-acr-pos-soft-ink' };
  };

  const paymentStatusBadge = getPaymentStatusBadge();
  const borrowerName = borrower ? `${borrower.firstName} ${borrower.lastName}` : 'Borrower';

  return (
    <div className="min-h-[100dvh] bg-gradient-to-br from-acr-portal-from to-acr-portal-to">
      <header className="border-b bg-surface-veil backdrop-blur sticky top-0 z-floating">
        <div className="max-w-5xl mx-auto px-4 py-3 sm:py-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 sm:gap-3">
            <Building className="w-5 h-5 sm:w-6 sm:h-6 text-primary" aria-hidden="true" />
            <div>
              <span className="font-bold text-base sm:text-lg">RangeMeridian portal</span>
              <p className="text-xs sm:text-sm text-muted-foreground hidden sm:block">
                Welcome, <span className="font-medium text-foreground">{borrowerName}</span>
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <LegalDocReadAloud
              docRef={portalDocRef}
              startLabel="Read this portal aloud"
              stopLabel="Stop reading portal"
              data-testid="borrower-portal-read-aloud"
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={async () => {
                if (!(await onSignOut())) {
                  setPaymentStatusMessage({
                    type: 'error',
                    message: "We couldn't sign you out. Check your connection and try again — you are still signed in on this device.",
                  });
                }
              }}
              data-testid="button-sign-out"
            >
              Sign out
            </Button>
            <Badge className={paymentStatusBadge.color} data-testid="badge-payment-status" aria-label={`Payment status: ${paymentStatusBadge.label}`}>
              <span className="tabular-nums">{paymentStatusBadge.label}</span>
            </Badge>
          </div>
        </div>
      </header>

      <LenderServicingNotice servicing={data.servicing} lenderName={collectorName} />

      {/* Standing legend, addressed to the borrower (N-G7): the lender keeps
          this account, RangeMeridian is the software it uses and holds no payment,
          and a figure that looks wrong is a question for the lender. The
          operator-side "worksheet" legend told a borrower the figures came
          from "data you provided". */}
      <div className="max-w-5xl mx-auto px-4 pt-4">
        <RequiredDisclaimer type="borrower" lenderName={data.lenderName} />
      </div>

      {isVerifyingPayment && (
        <div className="max-w-5xl mx-auto px-4 py-4">
          <div
            role="status"
            aria-live="polite"
            className="p-4 rounded-card bg-acr-accent/15 dark:bg-acr-accent/30 text-acr-accent dark:text-acr-accent flex items-center gap-2"
          >
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            Verifying your payment…
          </div>
        </div>
      )}

      {paymentStatusState.type && (
        <div className="max-w-5xl mx-auto px-4 py-4">
          <div
            role={paymentStatusState.type === "success" ? "status" : "alert"}
            aria-live={paymentStatusState.type === "success" ? "polite" : "assertive"}
            className={`p-4 rounded-card flex items-center gap-2 ${
              paymentStatusState.type === 'success'
                ? 'bg-acr-pos-soft dark:bg-acr-pos-soft/30 text-acr-pos-soft-ink dark:text-acr-pos-soft-ink'
                : 'bg-acr-neg-soft dark:bg-acr-neg-soft/30 text-acr-neg-soft-ink dark:text-acr-neg-soft-ink'
            }`}
          >
            {paymentStatusState.type === 'success' ? (
              <CheckCircle className="w-4 h-4" aria-hidden="true" />
            ) : (
              <AlertTriangle className="w-4 h-4" aria-hidden="true" />
            )}
            {paymentStatusState.message}
          </div>
        </div>
      )}

      <motion.main
        ref={portalDocRef}
        className="max-w-5xl mx-auto px-4 py-6 sm:py-8 space-y-4 sm:space-y-6"
        variants={staggerContainer}
        initial="hidden"
        animate="visible"
      >
        <motion.div variants={staggerItem}>
        <Card className={`glass-panel border-2 ${paymentStatusBadge.status === 'late' ? 'border-acr-neg/60' : 'border-primary/20'}`} data-testid="card-payment-due">
          <CardContent className="p-4 sm:p-6">
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="text-center sm:text-left">
                <p className="text-sm text-muted-foreground font-medium uppercase tracking-wide">{catchUp ? "One payment" : "Amount due"}</p>
                <p className="text-4xl sm:text-5xl font-bold tabular-nums text-primary" data-testid="text-payment-amount">
                  ${amountDueDollars.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </p>
                {lateFeesOwedCents > 0 && (
                  <p className="text-xs text-muted-foreground mt-1 tabular-nums" data-testid="text-late-fees-owed">
                    Includes ${(lateFeesOwedCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} in late fees owed
                  </p>
                )}
                {alreadyPaidCents > 0 && (
                  <p className="text-xs text-muted-foreground mt-1 tabular-nums" data-testid="text-already-paid">
                    ${(alreadyPaidCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} already paid toward it
                  </p>
                )}
                {note.nextPaymentDate && (
                  <p className={`text-sm mt-1 tabular-nums ${paymentStatusBadge.status === 'late' ? 'text-acr-neg dark:text-acr-neg font-semibold' : 'text-muted-foreground'}`}>
                    Due {formatCalendarDateLong(note.nextPaymentDate)}
                  </p>
                )}
                {catchUp && (
                  <p className="text-sm mt-1 tabular-nums" data-testid="text-catch-up">
                    {catchUp.installments} payments are due: ${(catchUp.amountCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} brings this loan up to date.
                  </p>
                )}
                {/* Only claim automatic collection when a debit could really
                    be created: autopay on AND a stored, confirmed bank
                    authorization. Anything less says what's still missing. */}
                {autopayCollects && !paymentsClosed && (
                  <p className="text-xs text-acr-pos dark:text-acr-pos mt-1 flex items-center gap-1 justify-center sm:justify-start">
                    <CheckCircle className="w-3 h-3" aria-hidden="true" /> Autopay is on — we'll debit your
                    {autopayStatus?.mandate.accountLast4 ? ` account ending ${autopayStatus.mandate.accountLast4}` : ' authorized bank account'} on this due date.
                  </p>
                )}
                {overAuthorization && !paymentsClosed && (
                  <p className="text-xs text-acr-warn dark:text-acr-warn mt-1 flex items-center gap-1 justify-center sm:justify-start" data-testid="text-autopay-over-authorization">
                    <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" /> Autopay won't take this payment: it is more than
                    you authorized. Please pay it yourself.
                  </p>
                )}
                {autopayEnabled && !autopayArmed && !isLoadingAutopayStatus && !paymentsClosed && (
                  <p className="text-xs text-acr-warn dark:text-acr-warn mt-1 flex items-center gap-1 justify-center sm:justify-start">
                    <AlertTriangle className="w-3 h-3" aria-hidden="true" /> Autopay is on but no bank account is
                    authorized yet, so this payment will not be collected automatically.
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-2 w-full sm:w-auto">
                <Button
                  size="lg"
                  className="w-full sm:w-auto text-lg px-8 py-6"
                  onClick={() => handleMakePayment(amountDueDollars, "payment")}
                  disabled={isProcessingPayment || paymentsClosed || amountDueDollars <= 0}
                  data-testid="button-make-payment"
                  variant={autopayCollects ? "outline" : "default"}
                >
                  {isProcessingPayment ? (
                    <Loader2 className="w-5 h-5 mr-2 animate-spin" aria-hidden="true" />
                  ) : (
                    <CreditCard className="w-5 h-5 mr-2" aria-hidden="true" />
                  )}
                  {autopayCollects ? "Pay early" : "Pay now"}
                </Button>
                {catchUp && (
                  <Button
                    size="lg"
                    variant="outline"
                    className="w-full sm:w-auto tabular-nums"
                    onClick={() => handleMakePayment(catchUp.amountCents / 100, "catch_up")}
                    disabled={isProcessingPayment || paymentsClosed}
                    data-testid="button-pay-catch-up"
                  >
                    Pay all {catchUp.installments}: ${(catchUp.amountCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </Button>
                )}
                {/* Only invite the borrower to enable autopay when enabling it
                    would actually collect. */}
                {!autopayEnabled && autopayStatus?.achAvailable === true && (
                  <p className="text-xs text-center text-muted-foreground">
                    Authorize bank autopay below to have each payment collected automatically.
                  </p>
                )}
                {/* WHO IS COLLECTING. The portal carries RangeMeridian branding, but
                    the charge is a direct charge on the lender's own payment
                    account — RangeMeridian never holds this money and takes no cut of
                    it. Saying so at the pay button, not buried in a footer. */}
                <p className="text-xs text-center text-muted-foreground max-w-xs">
                  Payments are collected by {collectorName}. RangeMeridian is the software your lender uses
                  &mdash; it doesn&rsquo;t hold your payment or take a share of it.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
        </motion.div>

        <motion.div variants={staggerItem} className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-4" role="group" aria-label="Quick actions">
          <Button
            variant="outline"
            className="flex flex-col items-center gap-1 h-auto py-4 min-h-16"
            onClick={() => setActiveTab("schedule")}
            data-testid="button-view-schedule"
          >
            <Calendar className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs sm:text-sm">Schedule</span>
          </Button>
          <Button
            variant="outline"
            className="flex flex-col items-center gap-1 h-auto py-4 min-h-16"
            onClick={() => setShowStatementDialog(true)}
            data-testid="button-download-statement"
          >
            <Download className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs sm:text-sm">Statements</span>
          </Button>
          <Button
            variant="outline"
            className="flex flex-col items-center gap-1 h-auto py-4 min-h-16"
            onClick={handleRequestPayoffQuote}
            data-testid="button-payoff-quote"
          >
            <Calculator className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs sm:text-sm">Payoff quote</span>
          </Button>
          <Button
            variant="outline"
            className="flex flex-col items-center gap-1 h-auto py-4 min-h-16 relative"
            onClick={() => {
              openMessagesTab();
              window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
            }}
            data-testid="button-contact"
            aria-label={unreadCount > 0 ? `Messages (${unreadCount} unread)` : "Messages"}
          >
            <MessageSquare className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs sm:text-sm">Message</span>
            {unreadCount > 0 && (
              <span
                aria-hidden="true"
                className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 bg-primary text-primary-foreground text-xs rounded-full flex items-center justify-center tabular-nums"
              >
                {unreadCount}
              </span>
            )}
          </Button>
        </motion.div>

        <motion.div variants={staggerItem} className="grid sm:grid-cols-3 gap-4">
          <Card className="glass-panel">
            <CardContent className="p-4 sm:p-6">
              <div className="flex items-center gap-3">
                <div className="p-2 sm:p-3 rounded-xl bg-primary/10">
                  <DollarSign className="w-4 h-4 sm:w-5 sm:h-5 text-primary" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-xs sm:text-sm text-muted-foreground">Balance</p>
                  <p className="text-lg sm:text-2xl font-bold tabular-nums" data-testid="text-balance">
                    ${Number(note.currentBalance || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card className="glass-panel">
            <CardContent className="p-4 sm:p-6">
              <div className="flex items-center gap-3">
                <div className="p-2 sm:p-3 rounded-xl bg-acr-pos/10">
                  <CheckCircle className="w-4 h-4 sm:w-5 sm:h-5 text-acr-pos" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-xs sm:text-sm text-muted-foreground">Total paid</p>
                  <p className="text-lg sm:text-2xl font-bold tabular-nums" data-testid="text-total-paid">
                    ${totalPaid.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card className="glass-panel">
            <CardContent className="p-4 sm:p-6">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="p-2 sm:p-3 rounded-xl bg-acr-accent/10">
                    <RefreshCw className="w-4 h-4 sm:w-5 sm:h-5 text-acr-accent" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-xs sm:text-sm text-muted-foreground" id="autopay-label">Autopay</p>
                    {isLoadingAutopayStatus ? (
                      <Skeleton className="h-5 w-24 mt-1" />
                    ) : (
                      <p className="text-sm font-medium" data-testid="text-autopay-status">
                        {autopayStatus?.mandate.accountDisconnected
                          ? 'Stopped'
                          : overAuthorization
                          ? 'Not taking this payment'
                          : autopayCollects
                          ? 'Enabled'
                          : autopayEnabled
                            ? 'On — not yet collecting'
                            : autopayStatus?.mandate.status === 'pending'
                              ? 'Bank verification pending'
                              : 'Disabled'}
                      </p>
                    )}
                  </div>
                </div>
                <Switch
                  checked={autopayEnabled}
                  onCheckedChange={handleToggleAutopay}
                  // Disabled — never merely non-functional — whenever turning it
                  // on could not result in a real debit. The copy below always
                  // says what is missing.
                  disabled={
                    isTogglingAutopay
                    || isLoadingAutopayStatus
                    || (!autopayEnabled && !autopayArmed && autopayStatus?.achAvailable !== true)
                    // After the wind-down it can only be switched OFF.
                    || (paymentsClosed && !autopayEnabled)
                  }
                  aria-labelledby="autopay-label"
                  aria-describedby="autopay-help"
                  aria-label={`Autopay ${autopayEnabled ? 'enabled' : 'disabled'}. Toggle to ${autopayEnabled ? 'disable' : 'enable'}.`}
                  data-testid="switch-autopay"
                />
              </div>
              {!isLoadingAutopayStatus && (
                <p
                  id="autopay-help"
                  className="text-xs text-muted-foreground mt-3"
                  data-testid="text-autopay-help"
                >
                  {autopayStatus
                    ? autopayStatus.statusMessage
                    : "We couldn't check your autopay setup, so the switch is disabled. Nothing is debited automatically."}
                  {autopayArmed && autopayStatus?.mandate.accountLast4 && (
                    <>
                      {' '}
                      {autopayStatus.mandate.bankName ?? 'Bank account'} ending{' '}
                      <span className="tabular-nums">{autopayStatus.mandate.accountLast4}</span>
                      {autopayStatus.mandate.maxAmountCents != null && (
                        <> · authorized up to {usd(autopayStatus.mandate.maxAmountCents / 100)} per payment</>
                      )}
                    </>
                  )}
                </p>
              )}
              {autopayStatus?.mandate.accountDisconnected && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2 px-0"
                  onClick={() => submitAutopayToggle(false)}
                  disabled={isTogglingAutopay}
                  data-testid="button-withdraw-autopay"
                >
                  Withdraw my old bank authorization
                </Button>
              )}
            </CardContent>
          </Card>
        </motion.div>

        <Card className="floating-window">
          <CardContent className="p-4 sm:p-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="font-semibold">Loan progress</h3>
                <p className="text-xs sm:text-sm text-muted-foreground">
                  <span className="tabular-nums">{paidPayments}</span> of{" "}
                  <span className="tabular-nums">{totalPayments}</span> payments completed
                </p>
              </div>
              <span className="text-base sm:text-lg font-bold tabular-nums">{progress.toFixed(0)}%</span>
            </div>
            <Progress
              value={progress}
              className="h-2 sm:h-3"
              aria-label={`Loan progress: ${progress.toFixed(0)} percent complete, ${paidPayments} of ${totalPayments} payments made`}
            />
          </CardContent>
        </Card>

        <Card className="floating-window">
          <CardHeader className="pb-2">
            <CardTitle className="text-base sm:text-lg">Loan details</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid sm:grid-cols-2 gap-4 sm:gap-6">
              <div className="space-y-3">
                <div className="flex justify-between py-2 border-b">
                  <dt className="text-sm text-muted-foreground">Original amount</dt>
                  <dd className="font-medium tabular-nums">
                    ${Number(note.originalPrincipal || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </dd>
                </div>
                <div className="flex justify-between py-2 border-b">
                  <dt className="text-sm text-muted-foreground">Interest rate</dt>
                  <dd className="font-medium tabular-nums">{note.interestRate}% APR</dd>
                </div>
                <div className="flex justify-between py-2 border-b">
                  <dt className="text-sm text-muted-foreground">Term length</dt>
                  <dd className="font-medium tabular-nums">{note.termMonths} months</dd>
                </div>
              </div>
              <div className="space-y-3">
                <div className="flex justify-between py-2 border-b">
                  <dt className="text-sm text-muted-foreground">Start date</dt>
                  <dd className="font-medium tabular-nums">{formatCalendarDate(note.startDate)}</dd>
                </div>
                {note.maturityDate && (
                  <div className="flex justify-between py-2 border-b">
                    <dt className="text-sm text-muted-foreground">Maturity date</dt>
                    <dd className="font-medium tabular-nums">{formatCalendarDate(note.maturityDate)}</dd>
                  </div>
                )}
                <div className="flex justify-between py-2 border-b">
                  <dt className="text-sm text-muted-foreground">Grace period</dt>
                  <dd className="font-medium tabular-nums">{note.gracePeriodDays} days</dd>
                </div>
              </div>
            </dl>
          </CardContent>
        </Card>

        {note.property && (
          <Card className="glass-panel">
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-base sm:text-lg">
                <MapPin className="w-4 h-4 sm:w-5 sm:h-5" aria-hidden="true" /> Property information
              </CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid sm:grid-cols-2 gap-4">
                <div>
                  <dt className="text-xs sm:text-sm text-muted-foreground">Location</dt>
                  <dd className="font-medium">{note.property.county}, {note.property.state}</dd>
                </div>
                <div>
                  <dt className="text-xs sm:text-sm text-muted-foreground">APN</dt>
                  <dd className="text-sm tabular-nums">{note.property.apn}</dd>
                </div>
                <div>
                  <dt className="text-xs sm:text-sm text-muted-foreground">Size</dt>
                  <dd className="font-medium tabular-nums">{note.property.sizeAcres} acres</dd>
                </div>
              </dl>
            </CardContent>
          </Card>
        )}

        <Tabs
          value={activeTab}
          onValueChange={(value) => {
            setActiveTab(value);
            if (value === "messages" && !messagesLoaded && !isLoadingMessages) void loadMessages();
          }}
        >
          <TabsList className="grid w-full grid-cols-2 sm:grid-cols-5">
            <TabsTrigger value="history" data-testid="tab-history">Payment history</TabsTrigger>
            <TabsTrigger value="schedule" id="schedule-tab" data-testid="tab-schedule">Payment schedule</TabsTrigger>
            <TabsTrigger value="statements" data-testid="tab-statements">Statements</TabsTrigger>
            <TabsTrigger value="your-data" data-testid="tab-your-data">Your data</TabsTrigger>
            <TabsTrigger
              value="messages"
              data-testid="tab-messages"
              className="relative col-span-2 sm:col-span-1"
              aria-label={unreadCount > 0 ? `Messages (${unreadCount} unread)` : "Messages"}
            >
              Messages
              {unreadCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 bg-primary text-primary-foreground text-xs rounded-full flex items-center justify-center tabular-nums"
                >
                  {unreadCount}
                </span>
              )}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="your-data">
            {/* The S-1 borrower letter, rendered from context this page already
                holds after sign-in — no server read (P2-6 S2 census ruling). */}
            <Suspense fallback={<LetterLoadingSkeleton />}>
              <DataRetentionLetter
                borrowerFirstName={borrower?.firstName ?? null}
                lenderName={data.lenderName ?? null}
                loanNumber={note.id}
                emailOnFile={data.signedInEmail}
              />
            </Suspense>
          </TabsContent>

          <TabsContent value="history">
            <Card>
              <CardContent className="p-0">
                {payments.length === 0 ? (
                  <div className="p-6">
                    <EmptyState
                      icon={CreditCard}
                      headline="No payments yet"
                      subtitle="Once your first payment goes through, it shows up here with exactly how it was applied — principal, interest, and your new balance."
                      cta={{
                        label: "Make my first payment",
                        onClick: () => handleMakePayment(amountDueDollars, "payment"),
                        "data-testid": "empty-payments-pay",
                      }}
                      actionIcon={null}
                      testId="empty-payment-history"
                    />
                  </div>
                ) : (
                <div
                  ref={paymentListRef}
                  className="max-h-96 overflow-y-auto"
                  data-testid="payment-history-list"
                  tabIndex={0}
                  role="region"
                  aria-label="Payment history"
                >
                  <Table>
                    <TableHeader className="sticky top-0 bg-card z-docked">
                      <TableRow>
                        <TableHead className="text-xs sm:text-sm">Date</TableHead>
                        <TableHead className="text-right text-xs sm:text-sm">Amount</TableHead>
                        <TableHead className="text-right hidden sm:table-cell">Principal</TableHead>
                        <TableHead className="text-right hidden sm:table-cell">Interest</TableHead>
                        <TableHead className="hidden md:table-cell">Method</TableHead>
                        <TableHead>Status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                          {payments.slice(0, visiblePayments).map((payment) => (
                            <TableRow key={payment.id} data-testid={`payment-row-${payment.id}`}>
                              <TableCell className="text-xs sm:text-sm tabular-nums">{payment.paymentDate ? format(new Date(payment.paymentDate), 'MMM d, yyyy') : '—'}</TableCell>
                              <TableCell className="text-right font-medium text-xs sm:text-sm tabular-nums">
                                ${Number(payment.amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </TableCell>
                              <TableCell className="text-right text-muted-foreground hidden sm:table-cell tabular-nums">
                                ${Number(payment.principalAmount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </TableCell>
                              <TableCell className="text-right text-muted-foreground hidden sm:table-cell tabular-nums">
                                ${Number(payment.interestAmount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </TableCell>
                              <TableCell className="capitalize hidden md:table-cell">{payment.paymentMethod || '—'}</TableCell>
                              <TableCell>
                                <Badge variant={payment.status === 'completed' ? 'default' : 'secondary'} className="text-xs capitalize">
                                  {payment.status}
                                </Badge>
                              </TableCell>
                            </TableRow>
                          ))}
                          {visiblePayments < payments.length && (
                            <TableRow>
                              <TableCell colSpan={6} className="text-center py-4">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="min-h-11"
                                  onClick={handleLoadMorePayments}
                                  disabled={isLoadingMore}
                                  data-testid="button-load-more"
                                >
                                  {isLoadingMore ? (
                                    <Loader2 className="w-4 h-4 animate-spin mr-2" aria-hidden="true" />
                                  ) : (
                                    <ChevronDown className="w-4 h-4 mr-2" aria-hidden="true" />
                                  )}
                                  Load more (<span className="tabular-nums">{payments.length - visiblePayments}</span> remaining)
                                </Button>
                              </TableCell>
                            </TableRow>
                          )}
                    </TableBody>
                  </Table>
                </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="messages">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base sm:text-lg">
                  <MessageSquare className="w-4 h-4 sm:w-5 sm:h-5" aria-hidden="true" /> Messages
                </CardTitle>
                <CardDescription>
                  Have a question or need to discuss your payment? Send us a message.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-4 space-y-4">
                {isLoadingMessages ? (
                  /* Bubble-shaped skeletons mirroring the conversation layout. */
                  <div className="space-y-3 py-2" aria-busy="true">
                    <div className="flex justify-start">
                      <Skeleton className="h-14 w-3/5 rounded-card" announce announceText="Loading your messages" />
                    </div>
                    <div className="flex justify-end">
                      <Skeleton className="h-10 w-2/5 rounded-card" announce={false} />
                    </div>
                    <div className="flex justify-start">
                      <Skeleton className="h-10 w-1/2 rounded-card" announce={false} />
                    </div>
                  </div>
                ) : !messagesLoaded ? (
                  <div className="flex items-center justify-center py-8">
                    <Button variant="outline" className="min-h-11" onClick={() => void loadMessages()} data-testid="button-load-messages">
                      <MessageSquare className="w-4 h-4 mr-2" aria-hidden="true" />
                      Load messages
                    </Button>
                  </div>
                ) : (
                  <>
                    {messagesError && (
                      <QueryErrorState
                        compact
                        error={messagesError}
                        onRetry={() => void loadMessages()}
                        isRetrying={isLoadingMessages}
                        description="We couldn't load your conversation. Check your connection and try again."
                        testId="alert-messages-error"
                      />
                    )}
                    <div
                      className="space-y-3 max-h-80 overflow-y-auto"
                      data-testid="message-thread"
                      role="log"
                      aria-live="polite"
                      aria-label="Conversation with your lender"
                      tabIndex={0}
                    >
                      {messages.length === 0 && !messagesError ? (
                        <div className="text-center py-8 text-muted-foreground">
                          <MessageSquare className="w-10 h-10 mx-auto mb-3 opacity-40" aria-hidden="true" />
                          <p className="text-sm">No messages yet. Send your lender a message below.</p>
                        </div>
                      ) : (
                        messages.map((msg) => {
                          const isBorrower = msg.senderType === "borrower";
                          return (
                            <div
                              key={msg.id}
                              className={`flex ${isBorrower ? "justify-end" : "justify-start"}`}
                              data-testid={`message-${msg.id}`}
                            >
                              <div className={`max-w-[80%] rounded-card px-4 py-2 text-sm ${
                                isBorrower
                                  ? "bg-primary text-primary-foreground"
                                  : "bg-muted text-foreground"
                              }`}>
                                <p className="whitespace-pre-wrap">{msg.content}</p>
                                <p className={`text-xs mt-1 opacity-70 tabular-nums ${isBorrower ? "text-right" : ""}`}>
                                  <span className="sr-only">{isBorrower ? "Sent" : "Received"} — </span>
                                  {isBorrower ? "You" : "Your lender"}{msg.createdAt ? ` · ${format(new Date(msg.createdAt), "MMM d, h:mm a")}` : ""}
                                </p>
                              </div>
                            </div>
                          );
                        })
                      )}
                      <div ref={messagesEndRef} />
                    </div>
                    {sendMessageError && (
                      <div
                        role="alert"
                        className="p-3 rounded-md border border-destructive/50 bg-destructive/5 text-sm flex items-start gap-2"
                        data-testid="alert-send-message-error"
                      >
                        <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
                        <p className="text-foreground">{sendMessageError}</p>
                      </div>
                    )}
                    <div className="flex gap-2 pt-2 border-t">
                      <Label htmlFor="borrower-new-message" className="sr-only">Message to your lender</Label>
                      <Textarea
                        id="borrower-new-message"
                        placeholder="Type your message here…"
                        value={newMessage}
                        onChange={(e) => setNewMessage(e.target.value)}
                        rows={2}
                        className="resize-none"
                        data-testid="input-message"
                        aria-describedby={sendMessageError ? "alert-send-message-error" : undefined}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            handleSendMessage();
                          }
                        }}
                      />
                      <Button
                        onClick={handleSendMessage}
                        disabled={!newMessage.trim() || isSendingMessage}
                        className="self-end min-h-11 min-w-11"
                        data-testid="button-send-message"
                        aria-label={isSendingMessage ? "Sending message" : "Send message"}
                      >
                        {isSendingMessage ? (
                          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        ) : (
                          <Send className="w-4 h-4" aria-hidden="true" />
                        )}
                      </Button>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="statements">
            {/* §1026.41 periodic statements. Sits under the borrower's
                Finance door per CLAUDE.md five-doors rule — never a new
                top-level nav entry. */}
            <StatementsPanel />
          </TabsContent>

          <TabsContent value="schedule">
            <Card>
              <CardContent className="p-0">
                {schedule.length === 0 ? (
                  <div className="p-6">
                    <EmptyState
                      icon={Calendar}
                      headline="Your schedule isn't posted yet"
                      subtitle="Your lender hasn't published the payment schedule for this loan. Send them a quick message and they can post it for you."
                      cta={{
                        label: "Message my lender",
                        onClick: openMessagesTab,
                        "data-testid": "empty-schedule-message",
                      }}
                      actionIcon={null}
                      testId="empty-payment-schedule"
                    />
                  </div>
                ) : (
                <div
                  className="max-h-96 overflow-y-auto"
                  tabIndex={0}
                  role="region"
                  aria-label="Payment schedule"
                >
                  <Table>
                    <TableHeader className="sticky top-0 bg-card z-docked">
                      <TableRow>
                        <TableHead scope="col" className="text-xs sm:text-sm">#</TableHead>
                        <TableHead scope="col" className="text-xs sm:text-sm">Due date</TableHead>
                        <TableHead scope="col" className="text-right text-xs sm:text-sm">Payment</TableHead>
                        <TableHead scope="col" className="text-right hidden sm:table-cell">Principal</TableHead>
                        <TableHead scope="col" className="text-right hidden sm:table-cell">Interest</TableHead>
                        <TableHead scope="col" className="text-right hidden md:table-cell">Balance</TableHead>
                        <TableHead scope="col">Status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {schedule.map((row) => (
                          <TableRow key={row.paymentNumber} data-testid={`schedule-row-${row.paymentNumber}`}>
                            <TableCell className="font-medium text-xs sm:text-sm tabular-nums">{row.paymentNumber}</TableCell>
                            <TableCell className="text-xs sm:text-sm tabular-nums">
                              <time dateTime={new Date(row.dueDate).toISOString()}>{formatCalendarDate(row.dueDate)}</time>
                            </TableCell>
                            <TableCell className="text-right text-xs sm:text-sm tabular-nums">${row.payment.toFixed(2)}</TableCell>
                            <TableCell className="text-right text-muted-foreground hidden sm:table-cell tabular-nums">
                              ${row.principal.toFixed(2)}
                            </TableCell>
                            <TableCell className="text-right text-muted-foreground hidden sm:table-cell tabular-nums">
                              ${row.interest.toFixed(2)}
                            </TableCell>
                            <TableCell className="text-right hidden md:table-cell tabular-nums">${row.balance.toFixed(2)}</TableCell>
                            <TableCell>
                              <Badge
                                variant={row.status === 'paid' ? 'default' : row.status === 'late' ? 'destructive' : 'secondary'}
                                className="text-xs capitalize"
                                aria-label={`Payment status: ${row.status}`}
                              >
                                {row.status}
                              </Badge>
                            </TableCell>
                          </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </motion.main>

      <Dialog open={showPayoffQuote} onOpenChange={setShowPayoffQuote}>
        <DialogContent className="sm:max-w-md" data-testid="dialog-payoff-quote">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Calculator className="w-5 h-5" aria-hidden="true" />
              Payoff quote
            </DialogTitle>
            <DialogDescription>
              The amount needed to pay your loan in full on the quote date below.
            </DialogDescription>
          </DialogHeader>
          {isLoadingPayoff ? (
            /* Quote-line-shaped skeletons matching the rendered dl below. */
            <div className="space-y-2 py-2" aria-busy="true">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="flex justify-between py-2 border-b">
                  <Skeleton
                    className="h-4 w-32"
                    announce={i === 0}
                    announceText="Calculating your payoff quote"
                  />
                  <Skeleton className="h-4 w-24" announce={false} />
                </div>
              ))}
              <Skeleton className="h-12 w-full rounded-card mt-4" announce={false} />
              <Skeleton className="h-4 w-48 mx-auto mt-2" announce={false} />
            </div>
          ) : payoffError ? (
            <QueryErrorState
              compact
              error={payoffError}
              onRetry={() => void handleRequestPayoffQuote()}
              isRetrying={isLoadingPayoff}
              title="Quote not ready"
              description={payoffError.message}
              testId="payoff-quote-error"
            />
          ) : payoffQuote ? (
            <div className="space-y-4">
              <dl className="space-y-2">
                <div className="flex justify-between py-2 border-b">
                  <dt className="text-muted-foreground">Principal balance</dt>
                  <dd className="font-medium tabular-nums">
                    ${(payoffQuote.principalBalanceCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </dd>
                </div>
                <div className="flex justify-between py-2 border-b">
                  <dt className="text-muted-foreground">
                    Accrued interest
                    <span className="block text-xs tabular-nums">
                      {payoffQuote.daysAccrued} {payoffQuote.daysAccrued === 1 ? 'day' : 'days'} since {format(new Date(`${payoffQuote.accrualStartDate}T00:00:00`), 'MMM d, yyyy')}
                    </span>
                  </dt>
                  <dd className="font-medium tabular-nums">
                    ${(payoffQuote.accruedInterestCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </dd>
                </div>
                {payoffQuote.lateFeesOutstandingCents > 0 && (
                  <div className="flex justify-between py-2 border-b" data-testid="row-payoff-late-fees">
                    <dt className="text-muted-foreground">Late fees owed</dt>
                    <dd className="font-medium tabular-nums">
                      ${(payoffQuote.lateFeesOutstandingCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </dd>
                  </div>
                )}
                {payoffQuote.payoffFeeCents > 0 && (
                  <div className="flex justify-between py-2 border-b">
                    <dt className="text-muted-foreground">Payoff fee</dt>
                    <dd className="font-medium tabular-nums">
                      ${(payoffQuote.payoffFeeCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between py-3 bg-primary/10 rounded-card px-3 mt-4">
                  <dt className="font-semibold">Total payoff amount</dt>
                  <dd className="font-bold text-lg text-primary tabular-nums" data-testid="text-payoff-total">
                    ${(payoffQuote.totalPayoffCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </dd>
                </div>
              </dl>
              <div className="text-sm text-muted-foreground text-center">
                <p className="tabular-nums" data-testid="text-payoff-good-through">
                  Good through {format(new Date(`${payoffQuote.goodThroughDate}T00:00:00`), 'MMMM d, yyyy')}
                </p>
                <p className="text-xs mt-1 tabular-nums">
                  Interest accrues at ${(payoffQuote.perDiemInterestCents / 100).toFixed(2)} per day after this date — request a new quote if you will pay later.
                </p>
                <p className="text-xs mt-1">{payoffQuote.lateFeesOutstandingNote}</p>
                <a
                  href={payoffQuote.pdfUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block mt-2 text-xs underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                  data-testid="link-payoff-pdf"
                >
                  Download this quote as PDF
                </a>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" className="min-h-11" onClick={() => setShowPayoffQuote(false)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showStatementDialog} onOpenChange={setShowStatementDialog}>
        <DialogContent className="sm:max-w-md" data-testid="dialog-statement">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText className="w-5 h-5" aria-hidden="true" />
              Download statement
            </DialogTitle>
            <DialogDescription>
              Generate and download your loan documents as a PDF.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="select-statement-type">Statement type</Label>
              <Select value={statementType} onValueChange={(v) => setStatementType(v as 'statement' | '1098')}>
                <SelectTrigger id="select-statement-type" data-testid="select-statement-type">
                  <SelectValue placeholder="Select type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="statement">Account statement</SelectItem>
                  {/* Offered once the lender has issued one, never before. */}
                  {data.form1098Years.length > 0 && (
                    <SelectItem value="1098">Form 1098 (mortgage interest — tax)</SelectItem>
                  )}
                </SelectContent>
              </Select>
              {data.form1098Years.length === 0 && (
                <p className="text-xs text-muted-foreground" data-testid="text-no-1098-issued">
                  {collectorName === "your lender" ? "Your lender" : collectorName} hasn't issued a Form 1098 for this loan. If they do, you can download it here.
                </p>
              )}
            </div>

            {statementType === '1098' && (
              <div className="space-y-2">
                <Label htmlFor="select-tax-year">Tax year</Label>
                <Select value={statementYear.toString()} onValueChange={(v) => setStatementYear(Number(v))}>
                  <SelectTrigger id="select-tax-year" data-testid="select-tax-year">
                    <SelectValue placeholder="Select year" />
                  </SelectTrigger>
                  <SelectContent>
                    {data.form1098Years.map((year) => (
                      <SelectItem key={year} value={year.toString()}>{year}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" className="min-h-11" onClick={() => setShowStatementDialog(false)}>{Verbs.CANCEL}</Button>
            <Button className="min-h-11" onClick={handleGenerateStatement} disabled={isGeneratingStatement} data-testid="button-generate-pdf">
              {isGeneratingStatement ? (
                <Loader2 className="w-4 h-4 animate-spin mr-2" aria-hidden="true" />
              ) : (
                <Download className="w-4 h-4 mr-2" aria-hidden="true" />
              )}
              Download PDF
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ACH autopay authorization. The text below is the VERBATIM disclosure
          the server stores on the mandate (NACHA §2.3 requires we retain what
          the borrower agreed to), rendered from the server response rather than
          restated here so the two can never diverge. */}
      <Dialog open={showAuthorizationDialog} onOpenChange={setShowAuthorizationDialog}>
        <DialogContent className="sm:max-w-lg" data-testid="dialog-ach-authorization">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Building className="w-5 h-5" aria-hidden="true" />
              Authorize bank autopay
            </DialogTitle>
            <DialogDescription>
              Read and agree to this authorization, then verify your bank account. Nothing is
              debited until your bank confirms the account.
            </DialogDescription>
          </DialogHeader>

          {autopayStatus?.authorization ? (
            <div className="space-y-4 py-2">
              <div className="rounded-card bg-muted/50 p-4 text-sm whitespace-pre-line max-h-64 overflow-y-auto">
                {autopayStatus.authorization.authorizationText}
              </div>
              <p className="text-xs text-muted-foreground">
                Today's scheduled payment is {usd(autopayStatus.authorization.scheduledDebitCents / 100)}.
                You are authorizing up to {usd(autopayStatus.authorization.maxAmountCents / 100)} per
                payment ({autopayStatus.authorization.scheduleDescription}). Version{' '}
                {autopayStatus.authorization.authorizationTextVersion}.
              </p>
              <div className="flex items-start gap-3">
                <Checkbox
                  id="ach-authorization-accept"
                  checked={authorizationAccepted}
                  onCheckedChange={(checked) => setAuthorizationAccepted(checked === true)}
                  data-testid="checkbox-ach-authorization"
                />
                <Label htmlFor="ach-authorization-accept" className="text-sm leading-snug font-normal">
                  I have read and agree to this ACH debit authorization.
                </Label>
              </div>
            </div>
          ) : (
            <p className="py-4 text-sm text-muted-foreground">
              {autopayStatus?.achUnavailableMessage
                ?? "Bank autopay isn't available on this loan right now. Nothing was changed."}
            </p>
          )}

          <DialogFooter>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setShowAuthorizationDialog(false)}
            >
              {Verbs.CANCEL}
            </Button>
            <Button
              className="min-h-11"
              onClick={handleAuthorizeBankAutopay}
              disabled={!authorizationAccepted || isStartingBankSetup || !autopayStatus?.authorization}
              data-testid="button-authorize-ach"
            >
              {isStartingBankSetup ? (
                <Loader2 className="w-4 h-4 animate-spin mr-2" aria-hidden="true" />
              ) : (
                <Building className="w-4 h-4 mr-2" aria-hidden="true" />
              )}
              Agree and add bank account
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <nav
        className="fixed bottom-0 left-0 right-0 sm:hidden border-t bg-surface-chrome backdrop-blur"
        aria-label="Primary actions"
      >
        <div className="grid grid-cols-3 gap-1 p-2">
          <Button
            variant="ghost"
            className="flex flex-col items-center gap-1 h-auto py-2 min-h-14"
            onClick={() => handleMakePayment(amountDueDollars, "payment")}
            disabled={isProcessingPayment || paymentsClosed || amountDueDollars <= 0}
            data-testid="mobile-button-pay"
          >
            <CreditCard className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs">{autopayCollects ? "Pay early" : "Pay now"}</span>
          </Button>
          <Button
            variant="ghost"
            className="flex flex-col items-center gap-1 h-auto py-2 min-h-14"
            onClick={() => {
              setActiveTab("schedule");
              window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
            }}
            data-testid="mobile-button-schedule"
          >
            <Calendar className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs">Schedule</span>
          </Button>
          <Button
            variant="ghost"
            className="flex flex-col items-center gap-1 h-auto py-2 min-h-14 relative"
            onClick={() => {
              openMessagesTab();
              window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
            }}
            data-testid="mobile-button-contact"
            aria-label={unreadCount > 0 ? `Messages (${unreadCount} unread)` : "Messages"}
          >
            <MessageSquare className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs">Message</span>
            {unreadCount > 0 && (
              <span
                aria-hidden="true"
                className="absolute top-0 right-1 min-w-[16px] h-4 px-1 bg-primary text-primary-foreground text-xs rounded-full flex items-center justify-center tabular-nums"
              >
                {unreadCount}
              </span>
            )}
          </Button>
        </div>
      </nav>

      <div className="h-16 sm:hidden" />
    </div>
  );
}
