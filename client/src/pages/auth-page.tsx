import { SignIn, SignUp, useClerk, useUser } from "@clerk/react";
import { OWN_DOMAINS, BRAND_EMAIL } from "@shared/brand";
import { Link, Redirect } from "wouter";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useBrandName } from "@/hooks/use-white-label";
import { ArrowLeft } from "lucide-react";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { usePageMeta } from "@/hooks/use-document-title";
import { hasAnyClerkCookie } from "@/lib/clerk-session-detect";
import { markSignupIntent } from "@/lib/acquisition-utm";
import { trackCanonicalEvent } from "@/lib/analytics";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { BrandLogo } from "@/components/brand-logo";
import { useSignOut } from "@/components/sign-out";
import { setPageCompany } from "@/lib/page-company";

/**
 * Provider-aware entry. AuthPage's body calls useClerk()/useUser() at the
 * top, which THROW when no <ClerkProvider> is mounted — and main.tsx
 * deliberately skips the provider in E2E test-auth mode (and would if the
 * publishable key ever went missing). Before this wrapper, that made the
 * sign-in door itself crash to the 500 boundary — the worst possible
 * failure shape for the one page a locked-out user needs. Route to a
 * providerless fallback instead of crashing.
 */
export default function AuthPage() {
  const runtimeEnv =
    (typeof window !== "undefined" && (window as any).__ENV__) || {};
  const clerkAvailable =
    runtimeEnv.E2E_TEST_AUTH !== "1" &&
    Boolean(
      import.meta.env.VITE_CLERK_PUBLISHABLE_KEY ||
        runtimeEnv.VITE_CLERK_PUBLISHABLE_KEY,
    );
  if (!clerkAvailable) return <AuthPageProviderless />;
  return <AuthPageClerk />;
}

/**
 * Rendered when ClerkProvider isn't mounted (E2E test-auth mode, or a
 * missing publishable key). Uses only the API-based useAuth: an existing
 * session redirects onward; otherwise an honest unavailable card — never
 * a crash.
 */
function AuthPageProviderless() {
  usePageMeta(
    "Sign in",
    "Sign in to RangeMeridian — the operating system property investors use to manage leads, properties, deals, notes, and rehabs in one place."
  );
  const { user, isLoading } = useAuth();
  if (user) return <Redirect to="/today" />;
  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-6">
      <div
        className="max-w-sm w-full text-center space-y-4"
        data-testid="auth-clerk-unavailable"
      >
        <h1 className="text-2xl font-bold">Sign-in is briefly unavailable</h1>
        <p className="text-sm text-muted-foreground">
          {isLoading
            ? "Checking your session…"
            : `Our sign-in service didn't load. This is usually momentary — try again, and if it keeps happening, email ${BRAND_EMAIL.support}.`}
        </p>
        <div className="flex justify-center gap-3">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="min-h-11 px-4 rounded-lg border border-border font-medium hover:bg-muted"
            data-testid="auth-unavailable-retry"
          >
            Try again
          </button>
          <Link
            href="/"
            className="min-h-11 px-4 inline-flex items-center rounded-lg font-medium text-muted-foreground hover:text-foreground"
          >
            Back to home
          </Link>
        </div>
      </div>
    </div>
  );
}

function AuthPageClerk() {
  usePageMeta(
    "Sign in",
    "Sign in to RangeMeridian — the operating system property investors use to manage leads, properties, deals, notes, and rehabs in one place."
  );
  const { user, isLoading, authFailCount, logout } = useAuth();
  const clerk = useClerk();
  const { isLoaded: clerkLoaded, isSignedIn: clerkSignedIn } = useUser();

  // Loader stall guard: if useAuth.isLoading stays true longer than 4s
  // (slow network, retried fetch, stuck touchClerkSession, etc.) the page
  // would otherwise wedge on the "Signing you in…" splash with no recovery
  // path. After the timer fires we treat the page as if isLoading is false
  // so the divergence / dead-session guards downstream can run and the user
  // either lands on the form, the resync CTA, or the redirect path —
  // never a blank loader.
  const [loaderStalled, setLoaderStalled] = useState(false);
  useEffect(() => {
    if (!isLoading) {
      setLoaderStalled(false);
      return;
    }
    const t = setTimeout(() => setLoaderStalled(true), 4000);
    return () => clearTimeout(t);
  }, [isLoading]);
  const effectiveIsLoading = isLoading && !loaderStalled;

  // Dead-session guard: a Clerk cookie still in the jar after the server
  // has 401'd /api/auth/user means the JWT can't be refreshed but Clerk-JS
  // still believes the user is signed in. Without intervention the SignIn
  // widget's fallbackRedirectUrl bounces us straight to /today, which then
  // ProtectedRoute-bounces back here, looping forever on the splash. Clear
  // the cookies + hard-reload so Clerk-JS re-initializes with no session.
  const isDeadSession =
    !effectiveIsLoading && !user && authFailCount >= 3 && hasAnyClerkCookie();
  // Divergence guard: Clerk-JS reports signed-in (because of __client_uat /
  // device hint persistence) but the server says 401. In this state the
  // <SignUp>/<SignIn> Clerk components render NOTHING (they hide themselves
  // when a user is already signed in), and AuthPage doesn't redirect to
  // /today either (server user is null). The user sees an empty page with
  // just the logo + "Back to home." Detect the mismatch and force a Clerk
  // signOut so the widget will render the form on the next render.
  //
  // F-D13: do NOT fire the guard if we just landed with a Clerk ticket
  // (?__clerk_ticket=…) in the URL. The legitimate ticket flow goes
  // through a window where Clerk-JS reports signedIn=true a beat before
  // the server's /api/auth/user catches up. Without this carve-out the
  // guard kills the brand-new session we just established, sending the
  // user back to the sign-in form they came from with a ticket attached.
  const hasIncomingTicket =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("__clerk_ticket");
  const isClerkServerDivergent =
    !effectiveIsLoading &&
    !user &&
    clerkLoaded === true &&
    clerkSignedIn === true &&
    !hasIncomingTicket;
  const purgingRef = useRef(false);
  const resyncingRef = useRef(false);
  useEffect(() => {
    if (!isDeadSession || purgingRef.current) return;
    purgingRef.current = true;
    void (async () => {
      try {
        // unchecked-mutation: logout must proceed whatever the server says — see use-auth.ts.
        await fetch("/api/auth/logout", {
          method: "POST",
          credentials: "include",
        });
      } catch {
        /* best effort */
      }
      for (const name of ["__session", "__client_uat", "__client"]) {
        for (const d of OWN_DOMAINS) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=.${d}`;
        document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
      }
      // Hard reload (not wouter navigate) so Clerk-JS reboots from scratch
      // without the stale __client_uat that triggers the false-positive
      // signed-in state.
      window.location.replace("/auth" + window.location.search);
    })();
  }, [isDeadSession]);
  // Once-per-tab cap on the auto-resync. Clerk-JS can re-resurrect a session
  // from device hints stored at Clerk's backend even after a successful
  // signOut + cookie clear, so if we naively keep retrying we end up in a
  // reload loop. After the first attempt, fall through to the manual-resync
  // CTA below.
  const RESYNC_ATTEMPTED_KEY = "acreos:auth-resync-attempted";
  const [resyncBlocked, setResyncBlocked] = useState(false);
  useEffect(() => {
    if (!isClerkServerDivergent) return;
    if (resyncingRef.current) return;
    if (sessionStorage.getItem(RESYNC_ATTEMPTED_KEY)) {
      // Already tried once this tab — render the manual CTA instead of looping.
      setResyncBlocked(true);
      return;
    }
    resyncingRef.current = true;
    sessionStorage.setItem(RESYNC_ATTEMPTED_KEY, "1");
    void (async () => {
      try {
        await clerk.signOut({ redirectUrl: undefined });
      } catch {
        /* best effort — fall through to reload */
      }
      try {
        // unchecked-mutation: logout must proceed whatever the server says — see use-auth.ts.
        await fetch("/api/auth/logout", {
          method: "POST",
          credentials: "include",
        });
      } catch {
        /* best effort */
      }
      // Hard reload so the SignUp/SignIn widget mounts with a fresh Clerk-JS
      // state that matches what the server sees (signed-out). Without the
      // reload, @clerk/react keeps the now-stale "signed in" snapshot in
      // memory and continues to hide the form.
      window.location.replace("/auth" + window.location.search);
    })();
  }, [isClerkServerDivergent, clerk]);

  // Clear the once-per-tab flag only when the server confirms a signed-in
  // user. Earlier we also cleared it when no Clerk cookie was present, but
  // that fires in the brief window between our signOut+reload and Clerk-JS
  // resurrecting the device session — letting the divergence cap reset and
  // the loop continue. Tying the clear to a real server-confirmed sign-in
  // means the cap only resets after a genuine successful auth.
  useEffect(() => {
    if (user) {
      sessionStorage.removeItem(RESYNC_ATTEMPTED_KEY);
    }
  }, [user]);
  const brandName = useBrandName();
  const params = new URLSearchParams(window.location.search);
  const [mode, setMode] = useState<"sign-in" | "sign-up">(
    params.get("mode") === "register" ? "sign-up" : "sign-in"
  );
  // Phase Zero-Three clickwrap (Beatrice audit 2026-06-01). Required,
  // default-unchecked acceptance of ToS + Privacy at signup. The Clerk
  // <SignUp/> widget is not rendered until this is checked — a true form-
  // level gate (there is no form to submit), not a visual disable. The
  // first hydrateUser request after Clerk creates the user writes the
  // acceptance timestamps onto the user row (server clock — defense
  // against client-clock manipulation). Pre-ticked default would be a
  // CFPB + EU AI Act dark pattern, so it MUST start false.
  const [tosAccepted, setTosAccepted] = useState(false);
  // Wave 3 Workstream E — distribution telemetry. When the user enters
  // sign-up mode (via ?mode=register OR by toggling once on the form),
  // plant a sessionStorage flag so App.tsx can distinguish "first
  // authenticated render after sign-up" from "first authenticated render
  // after sign-in." Only the former flushes pending UTM to the server.
  const signupStartedRef = useRef(false);
  useEffect(() => {
    if (mode === "sign-up") {
      markSignupIntent();
      // Phase Zero-Two — canonical funnel event 1 of 5. Fires once per
      // browser session, on first entry to sign-up mode. Subsequent
      // toggles (sign-up → sign-in → sign-up) don't re-fire — the funnel
      // counts intent at the top, not toggles.
      if (!signupStartedRef.current) {
        signupStartedRef.current = true;
        trackCanonicalEvent("signup_started", {
          entry_mode: params.get("mode") === "register" ? "direct_link" : "toggle",
        });
      }
    }
  }, [mode, params]);

  // ── Phase 0 hardening: anti-bot signal capture (2026-06-02) ─────────────
  // We can't intercept the Clerk-hosted <SignUp> widget's submit handler
  // (cross-origin iframe / shadow DOM), so we capture two signals through
  // the surrounding DOM and ship them sideband to POST /api/auth/signup-signals
  // once Clerk completes the signup (detected via the user prop transitioning
  // from null → defined). The server cross-references against the new-user
  // branch in getOrCreateOrg.provisionUser.
  //
  // Signals:
  //   • honeypot — hidden <input name="website">. Humans never see it; bots
  //     fill it. Hidden via off-screen position (the only style that
  //     consistently fools form-autofill bots without screen-readers
  //     advertising it).
  //   • TTF — formRenderedAt set on first mount of the sign-up card,
  //     formSubmittedAt = Date.now() when we fire the POST. Real humans
  //     spend ≥ 2s; bots fire in < 1s.
  const honeypotRef = useRef<HTMLInputElement | null>(null);
  const formRenderedAtRef = useRef<number | null>(null);
  const signupSignalsFiredRef = useRef(false);
  useEffect(() => {
    if (mode === "sign-up" && formRenderedAtRef.current === null) {
      formRenderedAtRef.current = Date.now();
    }
  }, [mode]);
  useEffect(() => {
    // Fire once per page life when Clerk completes signup AND we're in
    // sign-up mode. Skip on the sign-in path (no signal value there).
    if (!user || mode !== "sign-up" || signupSignalsFiredRef.current) return;
    signupSignalsFiredRef.current = true;
    const website = honeypotRef.current?.value ?? "";
    const formRenderedAt = formRenderedAtRef.current ?? null;
    const formSubmittedAt = Date.now();
    const email = (user as { email?: string } | null)?.email ?? "";
    // Fire-and-forget — never block signup completion on this. We don't
    // even await the POST; failure means the signal row will be persisted
    // by the server as signals-not-emitted=false in provisionUser, which
    // is the correct fallback.
    try {
      // unchecked-mutation: signup attribution signal. Nothing in the UI claims it was recorded, and a failed signal must never block a signup.
      void fetch("/api/auth/signup-signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ website, formRenderedAt, formSubmittedAt, email }),
        // keepalive so the POST survives an immediate redirect to /today.
        keepalive: true,
      }).catch(() => {/* fire-and-forget */});
    } catch {
      /* fire-and-forget */
    }
  }, [user, mode]);
  const inviteToken = params.get("invite");
  const { signOut, signOutDialog } = useSignOut(logout, { inviteToken: inviteToken ?? undefined });
  // Clerk leaves this page after a sign-in. With an invitation it must come
  // back here, or the token is lost and the accept below never runs.
  const afterSignIn = inviteToken ? `/auth?invite=${encodeURIComponent(inviteToken)}` : "/today";
  // Set by an explicit sign-out (F-D07 below). Not set on `afterSignIn`, so a
  // person who signed out to use another account is taken as signed in again.
  const loggedOutParam = params.has("_loggedout");
  const inviteAcceptedRef = useRef(false);
  const [inviteState, setInviteState] = useState<"idle" | "accepting" | "failed" | "done">(
    inviteToken ? "accepting" : "idle"
  );
  const [inviteError, setInviteError] = useState<{ reason: string; canRetry: boolean } | null>(null);

  // Don't redirect while Clerk is processing an SSO callback —
  // premature redirect unmounts <SignIn> and kills the OAuth flow
  const isHandlingCallback = window.location.hash.includes("sso-callback") ||
                             window.location.hash.includes("verify");

  // Invite-accept flow: if the user arrived with ?invite=<token> and they're
  // now signed in, attach them to the inviting org BEFORE redirecting to
  // /today. Runs once per page-load. The `inviteState` gate below prevents
  // the Redirect from firing until the accept POST resolves, so the user
  // lands on the correct org without a race.
  const finishInvite = () => {
    // Drop server-side-cached queries so the post-redirect /today
    // page fetches the inviting org, not the shadow org.
    queryClient.removeQueries({ queryKey: ["/api/auth/user"] });
    queryClient.removeQueries({ queryKey: ["/api/organization"] });
    queryClient.removeQueries({ queryKey: ["/api/organization/members"] });
    setInviteState("done");
  };
  const acceptInvite = async () => {
    setInviteState("accepting");
    try {
      const res = await apiRequest("POST", "/api/organization/invitations/accept", {
        token: inviteToken,
      });
      const joined: { organizationId: number } = await res.json();
      setPageCompany(joined.organizationId);
      finishInvite();
    } catch (err) {
      // Hold the redirect. Carrying on put the invitee in a new, empty
      // organization of their own while the team still showed them as pending.
      const refusal = err instanceof ApiError ? err : null;
      setInviteError({
        reason: refusal?.body?.message || "We couldn't reach the server. Check your connection and try again.",
        canRetry: !refusal || refusal.status === 429 || refusal.status >= 500,
      });
      setInviteState("failed");
    }
  };
  useEffect(() => {
    if (!user || !inviteToken || loggedOutParam || inviteAcceptedRef.current) return;
    inviteAcceptedRef.current = true;
    try {
      // They signed back in: the sign-out sentinel must not sign them out again.
      sessionStorage.removeItem("acreos:just-logged-out");
    } catch { /* sessionStorage unavailable */ }
    void acceptInvite();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per page load (inviteAcceptedRef)
  }, [user, inviteToken]);

  if (inviteState === "failed" && inviteError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background px-4">
        <div className="max-w-md w-full text-center space-y-5" role="alert" data-testid="invite-failed">
          <h1 className="text-xl font-semibold tracking-tight">We couldn't use this invitation</h1>
          <p className="text-sm font-medium" data-testid="invite-failed-reason">{inviteError.reason}</p>
          <p className="text-sm text-muted-foreground">
            {user?.email ? `You're signed in as ${user.email}. ` : ""}
            The invitation only works for the email address it was sent to. If it has expired, ask
            for a new one. If you've already joined the team, continue. Otherwise, continuing opens
            your own organization, not the team's.
          </p>
          <div className="flex flex-col items-center gap-3">
            {inviteError.canRetry && (
              <Button className="min-h-11" onClick={() => void acceptInvite()} data-testid="button-invite-retry">
                Try again
              </Button>
            )}
            <Button
              className="min-h-11"
              variant={inviteError.canRetry ? "outline" : "default"}
              onClick={signOut}
              data-testid="button-invite-other-account"
            >
              Use a different account
            </Button>
            <Button className="min-h-11" variant="ghost" onClick={finishInvite} data-testid="button-invite-continue">
              Continue anyway
            </Button>
          </div>
        </div>
        {signOutDialog}
      </div>
    );
  }

  // Hold the redirect while the invite is still being processed.
  if (inviteToken && inviteState !== "done") {
    // If the user isn't signed in yet, let the SignIn component render
    // normally. We only block the redirect once the ticket has landed
    // us a user and the accept POST is mid-flight.
    if (user && !isHandlingCallback && !loggedOutParam) {
      return (
        <div
          className="min-h-screen flex items-center justify-center bg-background"
          role="status"
          aria-live="polite"
        >
          <div className="flex flex-col items-center gap-3">
            <div
              className="animate-spin h-8 w-8 border-2 border-primary border-t-transparent rounded-full"
              aria-hidden="true"
            />
            <p className="text-sm text-muted-foreground">Joining organization…</p>
          </div>
        </div>
      );
    }
  }

  // F-D07: when the user explicitly signed out, the logout flow plants
  // a "just-logged-out" sentinel and hard-navigates here with ?_loggedout=1.
  // Clerk-JS occasionally resurrects the session from its device hint a
  // beat later, which would otherwise re-trip the bounce-to-/today branch
  // below and trap the user back in the app they just left. Honor the
  // sentinel for 30 seconds so the resurrection can't outrun an intentional
  // logout. After 30s the sentinel is treated as stale (user may have
  // wandered off and come back genuinely wanting to sign in).
  let justLoggedOut = false;
  try {
    const ts = Number(sessionStorage.getItem("acreos:just-logged-out") || 0);
    justLoggedOut = ts > 0 && Date.now() - ts < 30_000;
  } catch { /* sessionStorage unavailable */ }
  const suppressBounce = loggedOutParam || justLoggedOut;

  // Option B: server-backed auth is the truth. If /api/auth/user came
  // back with a user, we're signed in — send to dashboard. UNLESS the
  // user just explicitly logged out (see suppressBounce above).
  if (user && !isHandlingCallback && !suppressBounce) {
    return <Redirect to="/today" />;
  }

  // If we're showing the form because of just-logged-out and Clerk-JS has
  // re-resurrected the user, fire another signOut to clear the device hint.
  // (Async; we still render the form below so the user can sign in fresh.)
  if (user && suppressBounce && clerk) {
    try { void clerk.signOut(); } catch { /* best-effort */ }
  }

  // Dead session being purged — show a loader while we hard-reload below.
  if (isDeadSession || (isClerkServerDivergent && !resyncBlocked)) {
    return (
      <div
        className="min-h-screen flex items-center justify-center bg-background"
        role="status"
        aria-live="polite"
      >
        <div
          className="animate-spin h-8 w-8 border-2 border-primary border-t-transparent rounded-full"
          aria-hidden="true"
        />
        <span className="sr-only">Refreshing session…</span>
      </div>
    );
  }

  // Auto-resync exhausted its single attempt and Clerk-JS keeps reviving a
  // session the server won't accept. Show a manual CTA so the user can
  // explicitly sign out (clears Clerk-side state) and try signing in again.
  if (isClerkServerDivergent && resyncBlocked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background px-4">
        <div className="max-w-md w-full text-center space-y-5">
          <h1 className="text-xl font-semibold tracking-tight">
            Your session expired
          </h1>
          <p className="text-sm text-muted-foreground">
            We couldn't refresh your sign-in. Sign out and back in to continue.
          </p>
          <div className="flex flex-col items-center gap-3">
            <button
              type="button"
              onClick={async () => {
                sessionStorage.removeItem(RESYNC_ATTEMPTED_KEY);
                try {
                  await clerk.signOut({ redirectUrl: "/auth" });
                } catch {
                  window.location.replace("/auth");
                }
              }}
              className="inline-flex items-center justify-center min-h-11 px-5 rounded-card bg-primary text-primary-foreground text-sm font-semibold shadow-sm hover:opacity-95 focus:outline-none focus:ring-2 focus:ring-primary/40"
            >
              Sign out and continue
            </button>
            <Link
              href="/"
              className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              Back to home
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Still resolving the server-side auth check after ticket/OAuth — loader.
  // Capped at 4s by the loaderStalled timer above so we never wedge here.
  if (effectiveIsLoading && !isHandlingCallback) {
    return (
      <div
        className="min-h-screen flex items-center justify-center bg-background"
        role="status"
        aria-live="polite"
      >
        <div
          className="animate-spin h-8 w-8 border-2 border-primary border-t-transparent rounded-full"
          aria-hidden="true"
        />
        <span className="sr-only">Signing you in…</span>
      </div>
    );
  }

  return (
    <div className="relative min-h-screen flex items-center justify-center bg-background px-4 py-12 overflow-hidden">
      {/* Subtle aerial backdrop — same asset as landing hero for visual
          continuity when the user clicks "Sign in" from the landing
          page.  Heavy gradient keeps copy readable on both themes. */}
      <div
        className="absolute inset-0 -z-docked bg-cover bg-center opacity-40 dark:opacity-25"
        style={{ backgroundImage: "url(/images/aerial_view_wide_hor_2dcf51b8.jpg)" }}
        aria-hidden="true"
      />
      <div
        className="absolute inset-0 -z-docked bg-gradient-to-b from-background/70 via-background/85 to-background"
        aria-hidden="true"
      />
      <div className="w-full max-w-md flex flex-col items-center gap-6">
        <h1 className="sr-only">
          {mode === "sign-up" ? `Create an ${brandName} account` : `Sign in to ${brandName}`}
        </h1>
        {/* Branding — swaps to white-label tenant name when configured */}
        <div className="flex flex-col items-center gap-3">
          {brandName === "RangeMeridian" ? (
            // The one logo, outlined lettering included (components/brand-logo).
            <BrandLogo size={36} className="text-foreground" aria-hidden="true" />
          ) : (
            // White-label tenants keep their own name; the product logo never shows.
            <span className="font-display text-2xl font-semibold tracking-tight" aria-hidden="true">{brandName}</span>
          )}
          <p className="text-sm text-muted-foreground text-center">
            The operating system for property investors
          </p>
        </div>

        {mode === "sign-in" ? (
          <SignIn
            routing="hash"
            fallbackRedirectUrl={afterSignIn}
          />
        ) : (
          <div className="w-full flex flex-col items-center gap-4">
            {/* Phase 0 hardening honeypot (2026-06-02). Hidden via
                off-screen positioning + aria-hidden + tabIndex=-1 +
                autoComplete=off. Humans never reach it; bots iterating
                form fields fill it. The value is read in the
                signup-signals POST useEffect above. Stays hidden on
                both mobile (390px) and desktop (1920px) because the
                positioning is absolute-offset, not viewport-relative. */}
            <input
              ref={honeypotRef}
              type="text"
              name="website"
              tabIndex={-1}
              autoComplete="off"
              aria-hidden="true"
              defaultValue=""
              data-testid="honeypot-website"
              style={{
                position: "absolute",
                left: "-9999px",
                width: 0,
                height: 0,
                opacity: 0,
                pointerEvents: "none",
              }}
            />
            {/* Phase Zero-Three clickwrap gate — checkbox MUST be checked
                before the Clerk SignUp widget is rendered. There is
                literally no form to submit until tosAccepted === true. */}
            <div className="w-full max-w-sm rounded-card border border-border bg-card p-4">
              <div className="flex items-start gap-3">
                <Checkbox
                  id="tos-accept"
                  checked={tosAccepted}
                  onCheckedChange={(v) => setTosAccepted(v === true)}
                  aria-label="I agree to the Terms of Service and Privacy Policy"
                  data-testid="checkbox-tos-accept"
                  className="mt-0.5"
                />
                <Label
                  htmlFor="tos-accept"
                  className="text-sm leading-relaxed text-foreground cursor-pointer select-none"
                >
                  By creating an account, I agree to the{" "}
                  <Link
                    href="/terms"
                    className="underline underline-offset-2 hover:text-primary focus:outline-none focus:ring-2 focus:ring-primary/40 rounded"
                  >
                    Terms of Service
                  </Link>{" "}
                  and{" "}
                  <Link
                    href="/privacy"
                    className="underline underline-offset-2 hover:text-primary focus:outline-none focus:ring-2 focus:ring-primary/40 rounded"
                  >
                    Privacy Policy
                  </Link>
                  .
                </Label>
              </div>
            </div>
            {tosAccepted ? (
              <SignUp
                routing="hash"
                fallbackRedirectUrl={afterSignIn}
                // The address typed on the landing page, so it is not asked for twice.
                initialValues={{ emailAddress: params.get("email") ?? undefined }}
              />
            ) : (
              <div
                className="w-full max-w-sm rounded-card border border-dashed border-border bg-muted/30 p-6 text-center"
                role="status"
                aria-live="polite"
                data-testid="signup-gate-message"
              >
                <p className="text-sm text-muted-foreground">
                  Check the box above to continue.
                </p>
              </div>
            )}
          </div>
        )}
        {/* One-liner reassurance at the highest-anxiety moment — first
            credential entry. The /security page goes deeper (encryption
            at rest, SOC 2 in flight, audit trail per access). */}
        <p className="text-caption text-muted-foreground text-center max-w-sm">
          Encrypted in transit and at rest. Auth is handled by Clerk; we
          never see your password.{" "}
          <Link
            href="/security"
            className="underline hover:text-foreground"
          >
            How we protect your data
          </Link>
          .
        </p>
        {/* Clerk's widget already renders "Don't have an account? Sign up"
            inside its card, so we don't duplicate it here. The mode
            toggle still exists via route/hash if needed programmatically. */}
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors px-3 py-2 -m-2 rounded-md min-h-11"
        >
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
          Back to home
        </Link>
      </div>
    </div>
  );
}
