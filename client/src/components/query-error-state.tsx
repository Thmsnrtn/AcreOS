import { AlertCircle, RefreshCw, WifiOff, ServerCrash, Database, Shield, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { motion } from "@/lib/motion-features";
import { classifyError, retryAfterSecondsOf } from "@/lib/error-utils";

type ErrorType = "network" | "server" | "auth" | "forbidden" | "notFound" | "rateLimited" | "planLimit" | "generic";

// Strip a leading "403: " / "401: " status prefix (thrown by apiRequest) so we
// can surface the server's human message verbatim.
function serverMessage(error: Error | null): string | null {
  if (!error?.message) return null;
  const stripped = error.message.replace(/^\d{3}:\s*/, "").trim();
  return stripped.length > 0 ? stripped : null;
}

interface QueryErrorStateProps {
  error: Error | null;
  onRetry?: () => void;
  isRetrying?: boolean;
  title?: string;
  description?: string;
  className?: string;
  compact?: boolean;
  testId?: string;
}

function getErrorType(error: Error | null): ErrorType {
  if (!error) return "generic";

  // ONE classifier (error-utils.classifyError) decides the cases where the
  // server DID answer: a rate limit is not "can't reach our servers", and a
  // plan cap is not a rate limit. The message heuristics below only run for
  // what it does not recognise.
  const kind = classifyError(error);
  if (kind === "rate_limited") return "rateLimited";
  if (kind === "plan_limit") return "planLimit";

  const message = error.message.toLowerCase();
  
  if (message.includes("network") || message.includes("failed to fetch") || message.includes("offline")) {
    return "network";
  }
  // 403 (forbidden / MFA required) is NOT a session problem — telling the user to
  // "sign in again" is misleading and the retry never succeeds. Bucket it apart
  // from 401 (genuine session expiry) so each gets accurate, actionable copy.
  if (message.includes("403") || message.includes("forbidden") || message.includes("mfa") || message.includes("permission")) {
    return "forbidden";
  }
  if (message.includes("401") || message.includes("unauthorized") || message.includes("session")) {
    return "auth";
  }
  if (message.includes("404") || message.includes("not found")) {
    return "notFound";
  }
  if (message.includes("500") || message.includes("502") || message.includes("503") || message.includes("server")) {
    return "server";
  }
  
  return "generic";
}

/** "Too many refreshes — try again in 12 seconds." Never invents a number the server did not send. */
export function rateLimitedCopy(error: Error | null): string {
  const n = retryAfterSecondsOf(error);
  if (n === null) return "Too many refreshes — try again in a moment. Your data is safe.";
  return `Too many refreshes — try again in ${n} second${n === 1 ? "" : "s"}. Your data is safe.`;
}

function getErrorConfig(type: ErrorType, error: Error | null) {
  switch (type) {
    case "rateLimited":
      return {
        icon: AlertCircle,
        title: "Slow down a moment",
        description: rateLimitedCopy(error),
        iconColor: "text-acr-warn",
        bgColor: "from-acr-warn/20 to-acr-warn/5",
      };
    case "planLimit":
      return {
        icon: KeyRound,
        title: "Not available on your plan",
        description: serverMessage(error) || "This is beyond your current plan. See Settings → Billing for plans that include it.",
        iconColor: "text-acr-warn",
        bgColor: "from-acr-warn/20 to-acr-warn/5",
      };
    case "network":
      return {
        icon: WifiOff,
        title: "Offline",
        description: "AcreOS can't reach our servers right now. Check your connection and try again — your data is safe.",
        iconColor: "text-acr-warn",
        bgColor: "from-acr-warn/20 to-acr-warn/5",
      };
    case "server":
      return {
        icon: ServerCrash,
        title: "We're having a moment",
        description: "AcreOS servers hit an issue loading this. Most retries succeed within a few seconds.",
        iconColor: "text-acr-neg",
        bgColor: "from-acr-neg/20 to-acr-neg/5",
      };
    case "auth":
      return {
        icon: Shield,
        title: "Session expired",
        description: "You've been signed out. Sign in again to continue — your data is safe.",
        iconColor: "text-acr-warn",
        bgColor: "from-acr-warn/20 to-acr-warn/5",
      };
    case "forbidden": {
      // Surface the server's guidance verbatim when present (e.g. the MFA
      // instruction). Retrying without the missing factor won't help, so the
      // copy points at the real remedy instead of "sign in again".
      const srv = serverMessage(error);
      const isMfa = (error?.message ?? "").toLowerCase().includes("mfa") ||
        (error?.message ?? "").toLowerCase().includes("verify mfa") ||
        (srv ?? "").toLowerCase().includes("verify");
      return {
        icon: KeyRound,
        title: isMfa ? "Extra verification needed" : "Access restricted",
        description: srv || (isMfa
          ? "This area requires two-factor authentication. Turn it on (or complete it for this session) in your account security settings, then try again."
          : "This isn't available to you — it may not be on your plan, or your role may not include it. Ask the org owner if you need access."),
        iconColor: "text-acr-warn",
        bgColor: "from-acr-warn/20 to-acr-warn/5",
      };
    }
    case "notFound":
      return {
        icon: Database,
        title: "Data not found",
        description: "The requested data couldn't be found. It may have been moved or deleted.",
        iconColor: "text-muted-foreground",
        bgColor: "from-muted/20 to-muted/5",
      };
    default:
      return {
        icon: AlertCircle,
        title: "We hit a snag",
        description: error?.message || "An unexpected issue — your data is safe. Try again, or reload the page if this keeps happening.",
        iconColor: "text-destructive",
        bgColor: "from-destructive/20 to-destructive/5",
      };
  }
}

export function QueryErrorState({
  error,
  onRetry,
  isRetrying = false,
  title,
  description,
  className = "",
  compact = false,
  testId = "query-error-state",
}: QueryErrorStateProps) {
  const errorType = getErrorType(error);
  const config = getErrorConfig(errorType, error);
  const Icon = config.icon;

  if (compact) {
    return (
      <Card className={`border-destructive/30 ${className}`} data-testid={testId} role="alert" aria-live="polite">
        <CardContent className="p-4">
          <div className="flex items-center gap-3">
            <div className={`p-2 rounded-full bg-gradient-to-br ${config.bgColor}`} aria-hidden="true">
              <Icon className={`w-5 h-5 ${config.iconColor}`} />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium" data-testid={`${testId}-title`}>
                {errorType === "rateLimited" ? config.title : title || config.title}
              </p>
              <p className="text-xs text-muted-foreground truncate" data-testid={`${testId}-description`}>
                {errorType === "rateLimited" ? config.description : description || config.description}
              </p>
            </div>
            {onRetry && (
              <Button
                variant="outline"
                size="sm"
                onClick={onRetry}
                disabled={isRetrying}
                className="shrink-0"
                aria-label={isRetrying ? "Retrying" : "Retry"}
                data-testid={`${testId}-retry-button`}
              >
                <RefreshCw className={`w-4 h-4 ${isRetrying ? "animate-spin" : ""}`} aria-hidden="true" />
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className={`flex flex-col items-center justify-center py-12 px-4 ${className}`}
      data-testid={testId}
      role="alert"
      aria-live="polite"
    >
      <motion.div
        initial={{ scale: 0 }}
        animate={{ scale: 1 }}
        transition={{ type: "spring", stiffness: 200, damping: 15, delay: 0.1 }}
        className={`w-20 h-20 rounded-full bg-gradient-to-br ${config.bgColor} flex items-center justify-center mb-6`}
        aria-hidden="true"
      >
        <Icon className={`w-10 h-10 ${config.iconColor}`} />
      </motion.div>

      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.2 }}
        className="text-center max-w-md"
      >
        <h3 className="text-xl font-semibold mb-2" data-testid={`${testId}-title`}>
          {errorType === "rateLimited" ? config.title : title || config.title}
        </h3>
        <p className="text-muted-foreground mb-6" data-testid={`${testId}-description`}>
          {errorType === "rateLimited" ? config.description : description || config.description}
        </p>

        {onRetry && (
          <Button
            onClick={onRetry}
            disabled={isRetrying}
            className="min-h-[44px] pointer-fine:md:min-h-9"
            data-testid={`${testId}-retry-button`}
          >
            <RefreshCw className={`w-4 h-4 mr-2 ${isRetrying ? "animate-spin" : ""}`} aria-hidden="true" />
            {isRetrying ? "Retrying…" : "Try again"}
          </Button>
        )}

        {import.meta.env.DEV && error && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.4 }}
            className="mt-6 p-3 rounded-card bg-muted/50 text-left"
            data-testid={`${testId}-debug`}
          >
            <p className="text-xs font-mono text-muted-foreground break-all">
              <span className="font-semibold text-foreground">Debug:</span> {error.message}
            </p>
          </motion.div>
        )}
      </motion.div>
    </motion.div>
  );
}

/**
 * The page-level error branch for a failed query: the shared state, compact,
 * with the query's own refetch as the retry. Pages pass the query result (or
 * `{ error, refetch, isRefetching }`) and a title, so the ~45 call sites stay
 * small — the customer bundle has a hard ceiling (scripts/bundle-budget.json).
 */
export function QueryErrorFor({
  q,
  what,
}: {
  q: { error: unknown; refetch: () => unknown; isRefetching: boolean };
  /** What failed to load, as a noun phrase: "tenants" -> "Couldn't load tenants". */
  what: string;
}) {
  return <QueryErrorState error={q.error as Error | null} onRetry={() => void q.refetch()} isRetrying={q.isRefetching} title={`Couldn't load ${what}`} compact />;
}
