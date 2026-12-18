/**
 * F-D10 self-heal: should a lazy-chunk load failure hard-reload the page —
 * and when? (Decision + controller; installed by main.tsx / founder-main.tsx
 * via installChunkFailureHeal, and shared with the error boundary's F-D17
 * render-time path.)
 *
 * Reload when the message is a chunk-load failure, at most once per 10s per
 * window — EXCEPT while the page is being left, and never on the failure's
 * first instant. Two guards, because a reload is a navigation to the CURRENT
 * document's URL and hijacks any navigation still in flight:
 *
 * 1. The pre-commit window (Item-18, flake diagnosis §4.4 hole (i), §4.5
 *    verdict): `unloading` is set by pagehide/beforeunload, which fire only
 *    when a pending navigation COMMITS. While a goto is still pre-commit the
 *    old document is fully alive with `unloading === false`, and WebKit
 *    reports the import the navigation aborts as "Importing a module script
 *    failed." — reloading then reloads the page the user is LEAVING and
 *    interrupts their navigation ("goto /deals interrupted by another
 *    navigation to /maps", reproduced deterministically by
 *    tests/item18-repro: the heal's own sessionStorage marker was present in
 *    37/37 interruptions and 0/43 clean runs). An abort during a pending
 *    navigation is not a stale bundle, so it never reloads. The heal
 *    therefore DEFERS: a failure schedules a reload RELOAD_DEFER_MS out and
 *    re-validates at fire time. A navigation that commits destroys this
 *    document — timer and all — so a deferred heal can never interrupt it;
 *    a navigation still pending at fire time (or one initiated in-page
 *    meanwhile) suppresses the reload outright.
 *
 * 2. In-page navigation initiation: a click/submit that will navigate this
 *    document (unmodified primary-button anchor click or form submit that
 *    no handler preventDefaulted) marks a navigation pending for
 *    NAV_PENDING_WINDOW_MS, covering slow commits the deferral alone would
 *    outlive. Router (SPA) clicks are preventDefaulted by the router and
 *    never mark — an SPA route's own stale chunk must still heal, and the
 *    fire-time URL check below cancels a deferred heal if an SPA navigation
 *    moved the page meanwhile.
 *
 * Residual, named: a browser-initiated navigation (typed URL, back/forward)
 * gives the document no signal before beforeunload; if it stays pre-commit
 * longer than the deferral AND a stale chunk fails in that exact window,
 * the deferred heal can still fire first. The intersection is the rare case
 * the guards cannot see, not the incident class cured here.
 */
// "Unable to preload CSS for <asset>" is Vite's own preload-helper error when
// a lazy route's CSS asset fails to load (a deploy swapped the hashed file).
// It is the same stale-bundle incident as the JS signatures beside it, and it
// is half of the /today boundary trips (desk diagnosis 2026-12-17): without it
// the heal never fired for those and the user sat on the error page.
const CHUNK_FAILURE = /Failed to fetch dynamically imported module|Loading (?:CSS )?chunk|Importing a module script failed|Unable to preload CSS for |MIME type of "text\/html"/i;
const RELOAD_COOLDOWN_MS = 10_000;
const UNLOADING_EXPIRY_MS = 5_000;
const NAV_PENDING_WINDOW_MS = 10_000;
const RELOAD_DEFER_MS = 5_000;
/** How many times a service-worker takeover reload is put off while a
 * navigation is in flight before it is dropped (the next document load
 * comes from the new worker anyway). */
const CONTROLLER_RELOAD_MAX_DEFERRALS = 6;

export function isChunkFailureMessage(message: string): boolean {
  return CHUNK_FAILURE.test(message);
}

/**
 * The heal's verdict on one incident, for observers that need to know
 * whether the deferred reload actually engaged (the error boundary's trip
 * ledger: a healed chunk failure is a deploy-straddle non-event, an
 * unhealed one leaves the user on the error page and counts like any
 * genuine failure). "healed" fires inside fire() immediately BEFORE
 * reload() engages; "unhealed" fires when scheduling is refused
 * (unloading / navigation pending / not a chunk failure) or when fire()
 * suppresses (URL moved, guards, cooldown — the reload-loop guard).
 */
export type ChunkHealOutcome = "healed" | "unhealed";

export function shouldReloadForChunkFailure(input: {
  message: string;
  /** True once the page has started unloading (pagehide / beforeunload). */
  unloading: boolean;
  /** True while a navigation away is initiated/pending (pre-commit window). */
  navigationPending?: boolean;
  /** When this window last self-healed (ms), or 0. */
  lastReloadAt: number;
  now: number;
}): boolean {
  if (input.unloading) return false;
  if (input.navigationPending) return false;
  if (!isChunkFailureMessage(input.message)) return false;
  return input.now - input.lastReloadAt >= RELOAD_COOLDOWN_MS;
}

export interface ChunkFailureHealDeps {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  reload: () => void;
  getLastReloadAt: () => number;
  setLastReloadAt: (t: number) => void;
  getHref: () => string;
}

/**
 * The heal controller: owns the unloading / navigation-pending state and
 * the deferred reload. One instance per document (module singleton via
 * installChunkFailureHeal / getChunkFailureHeal).
 */
export class ChunkFailureHeal {
  private unloading = false;
  private unloadingTimer: unknown;
  private navigationPendingUntil = 0;
  private pendingTimer: unknown;
  private pendingMessage = "";
  private pendingHref = "";
  private pendingOutcomeCallbacks: Array<(outcome: ChunkHealOutcome) => void> = [];
  private controllerReloadRequested = false;

  constructor(private deps: ChunkFailureHealDeps) {}

  /** pagehide / beforeunload: the document is being left. The mark expires
   * (a cancelled navigation must not disable the heal for the page's life —
   * the pre-existing F-D10 semantics). */
  markUnloading(): void {
    this.unloading = true;
    this.deps.clearTimeout(this.unloadingTimer);
    this.unloadingTimer = this.deps.setTimeout(() => {
      this.unloading = false;
    }, UNLOADING_EXPIRY_MS);
  }

  /** pageshow (incl. bfcache restore): the document is current again. */
  markSettled(): void {
    this.unloading = false;
    this.navigationPendingUntil = 0;
    this.deps.clearTimeout(this.unloadingTimer);
  }

  /** An in-page action initiated a document navigation away. */
  noteNavigationInitiated(): void {
    this.navigationPendingUntil = this.deps.now() + NAV_PENDING_WINDOW_MS;
  }

  isNavigationPending(): boolean {
    return this.deps.now() < this.navigationPendingUntil;
  }

  /** A chunk-load failure was observed. Schedules the deferred heal; the
   * reload itself is decided at fire time by shouldReloadForChunkFailure
   * against the then-current state. Repeated failures during one incident
   * share the first failure's timer.
   *
   * `onOutcome`, when given, resolves exactly once with the incident's
   * verdict (see ChunkHealOutcome): synchronously when scheduling is
   * refused, at fire time otherwise. Callers sharing a pending incident
   * attach to it and resolve with its outcome; an incident replaced by a
   * new-route failure flushes its callbacks as "unhealed". No-callback
   * callers (the global handlers) are unchanged. */
  handleFailure(message: string, onOutcome?: (outcome: ChunkHealOutcome) => void): void {
    if (!isChunkFailureMessage(message)) {
      onOutcome?.("unhealed");
      return;
    }
    if (this.unloading || this.isNavigationPending()) {
      onOutcome?.("unhealed");
      return;
    }
    if (this.pendingTimer !== undefined) {
      // Repeated failures during one incident share the first timer — but
      // a failure from a NEW route (the page SPA-navigated meanwhile)
      // replaces the incident: the old route's deferred heal would be
      // cancelled by the fire-time URL check, and the new route's failure
      // must not be swallowed with it.
      if (this.deps.getHref() === this.pendingHref) {
        if (onOutcome) this.pendingOutcomeCallbacks.push(onOutcome);
        return;
      }
      this.deps.clearTimeout(this.pendingTimer);
      this.pendingTimer = undefined;
      this.resolveOutcomeCallbacks("unhealed");
    }
    this.pendingMessage = message;
    this.pendingHref = this.deps.getHref();
    if (onOutcome) this.pendingOutcomeCallbacks.push(onOutcome);
    this.pendingTimer = this.deps.setTimeout(() => this.fire(), RELOAD_DEFER_MS);
  }

  private resolveOutcomeCallbacks(outcome: ChunkHealOutcome): void {
    const callbacks = this.pendingOutcomeCallbacks;
    this.pendingOutcomeCallbacks = [];
    for (const cb of callbacks) {
      try {
        cb(outcome);
      } catch {
        /* an observer must never fault the heal it observes */
      }
    }
  }

  /**
   * An UPDATED service worker took control of this page (flake diagnosis
   * §4.4 hole (iii), §4.5). The page should reload onto the new build — but
   * a reload is a navigation to the current URL, so firing it while the
   * user's own navigation is still in flight reloads the page they are
   * leaving. Same guards as the chunk heal: defer, re-validate at fire
   * time, and wait out a pending or committing navigation. A navigation
   * that commits destroys this document and the timer with it, and the new
   * document is already served by the new worker. Reloads at most once per
   * document; no cooldown and no URL check, because an update is not tied
   * to the route it arrived on.
   */
  handleControllerChange(): void {
    if (this.controllerReloadRequested) return;
    this.controllerReloadRequested = true;
    this.scheduleControllerReload(0);
  }

  private scheduleControllerReload(deferrals: number): void {
    this.deps.setTimeout(() => {
      if (this.unloading || this.isNavigationPending()) {
        if (deferrals + 1 < CONTROLLER_RELOAD_MAX_DEFERRALS) this.scheduleControllerReload(deferrals + 1);
        return;
      }
      this.deps.reload();
    }, RELOAD_DEFER_MS);
  }

  private fire(): void {
    this.pendingTimer = undefined;
    // The page navigated (SPA) while the heal was deferred: the failure
    // belonged to the previous route; its own failures, if any, start a
    // fresh cycle. A document navigation needs no check — it destroyed
    // this document and the timer with it.
    if (this.deps.getHref() !== this.pendingHref) {
      this.resolveOutcomeCallbacks("unhealed");
      return;
    }
    const now = this.deps.now();
    const lastReloadAt = this.deps.getLastReloadAt();
    if (
      !shouldReloadForChunkFailure({
        message: this.pendingMessage,
        unloading: this.unloading,
        navigationPending: this.isNavigationPending(),
        lastReloadAt,
        now,
      })
    ) {
      this.resolveOutcomeCallbacks("unhealed");
      return;
    }
    this.deps.setLastReloadAt(now);
    // "healed" resolves BEFORE reload() engages: observers post with
    // keepalive, which survives the reload the verdict announces.
    this.resolveOutcomeCallbacks("healed");
    this.deps.reload();
  }
}

const RELOAD_KEY = "acreos:chunk-reloaded-at";

function defaultDeps(win: Window): ChunkFailureHealDeps {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (h) => win.clearTimeout(h as number),
    reload: () => win.location.reload(),
    getLastReloadAt: () => {
      try {
        return Number(win.sessionStorage.getItem(RELOAD_KEY) || 0);
      } catch {
        /* sessionStorage unavailable — treat as never reloaded */
        return 0;
      }
    },
    setLastReloadAt: (t) => {
      try {
        win.sessionStorage.setItem(RELOAD_KEY, String(t));
      } catch {
        /* sessionStorage unavailable — the reload still happens */
      }
    },
    getHref: () => win.location.href,
  };
}

let sharedHeal: ChunkFailureHeal | undefined;

/** True when activating this anchor would navigate THIS document: an
 * http(s) href to a different document, current-browsing-context target,
 * no download, unmodified primary-button click. Same-document fragment
 * jumps never unload and never abort imports. */
function anchorNavigatesDocument(anchor: HTMLAnchorElement, win: Window, e: MouseEvent): boolean {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return false;
  if (anchor.hasAttribute("download")) return false;
  const target = anchor.getAttribute("target");
  if (target && target !== "_self") return false;
  const href = anchor.getAttribute("href");
  if (!href) return false;
  let url: URL;
  try {
    url = new URL(href, win.location.href);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const current = new URL(win.location.href);
  if (url.pathname === current.pathname && url.search === current.search) return false;
  return true;
}

function formNavigatesDocument(form: HTMLFormElement): boolean {
  if ((form.getAttribute("method") || "get").toLowerCase() === "dialog") return false;
  const target = form.getAttribute("target");
  if (target && target !== "_self") return false;
  return true;
}

/**
 * Gate for the service-worker `controllerchange` event. Returns a function
 * that answers "should THIS takeover reload the page?". When the page had no
 * controller at load (first install), the first takeover is just the worker
 * claiming a document that is already the newest build: no reload, and the
 * gate arms itself so a real update later in the page's life still reloads.
 */
export function createTakeoverReloadGate(hadControllerAtLoad: boolean): () => boolean {
  let hadController = hadControllerAtLoad;
  return () => {
    if (!hadController) {
      hadController = true;
      return false;
    }
    return true;
  };
}

/**
 * Install the chunk-failure self-heal on a window: global error handlers,
 * unload marking, and in-page navigation-initiation tracking. Idempotent —
 * one controller per document, shared with the error boundary's path.
 */
export function installChunkFailureHeal(win: Window = window): ChunkFailureHeal {
  if (sharedHeal) return sharedHeal;
  const heal = new ChunkFailureHeal(defaultDeps(win));
  sharedHeal = heal;

  win.addEventListener("pagehide", () => heal.markUnloading());
  win.addEventListener("beforeunload", () => heal.markUnloading());
  win.addEventListener("pageshow", () => heal.markSettled());

  // A click/submit that no handler preventDefaulted and that targets a
  // document navigation starts the pre-commit window. The candidate is
  // determined during dispatch; the mark is applied on the next tick, when
  // defaultPrevented reflects the router's final claim on the event.
  const noteAfterDispatch = (e: Event, candidate: boolean) => {
    if (!candidate) return;
    win.setTimeout(() => {
      if (!e.defaultPrevented) heal.noteNavigationInitiated();
    }, 0);
  };
  win.document.addEventListener("click", (e) => {
    const target = e.target as Element | null;
    const anchor = target?.closest?.("a");
    noteAfterDispatch(e, anchor ? anchorNavigatesDocument(anchor, win, e) : false);
  });
  win.document.addEventListener("submit", (e) => {
    noteAfterDispatch(e, formNavigatesDocument(e.target as HTMLFormElement));
  });

  win.addEventListener("error", (e) => heal.handleFailure(String(e.message || "")));
  win.addEventListener("unhandledrejection", (e) =>
    heal.handleFailure(String((e as PromiseRejectionEvent).reason || "")),
  );
  return heal;
}

/** The document's shared heal controller (installing it if needed) — the
 * error boundary's render-time path routes through the same guards and the
 * same deferred reload as the global handlers. */
export function getChunkFailureHeal(win: Window = window): ChunkFailureHeal {
  return installChunkFailureHeal(win);
}
