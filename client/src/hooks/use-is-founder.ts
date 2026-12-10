/**
 * useIsFounder() — server-checked founder identity.
 *
 * Wraps the GET /api/auth/is-founder endpoint added in Phase 1.4. Returns
 * `true` only after the server confirms the current user matches
 * FOUNDER_EMAIL/FOUNDER_EMAILS or FOUNDER_USER_IDS. Returns `false` while
 * loading, on 404 (server says "no"), and while a failed check is unknown —
 * but a failure is a query error, not a cached "no".
 *
 * The endpoint deliberately returns 404 — not 403 — to non-founders so
 * non-founders cannot distinguish missing from forbidden. This hook treats
 * 404 the same as "not a founder."
 *
 * Founder routes registered with this hook MUST also be guarded server-side
 * by `requireFounder`. The client check is for UX (hide founder UI from
 * non-founders); the server check is the authorization boundary.
 */
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { nullOn404 } from "@/lib/fetch-honesty";

export function useIsFounder(): boolean {
  const { isAuthenticated } = useAuth();

  const { data } = useQuery<boolean>({
    queryKey: ["auth", "is-founder"],
    queryFn: async () => {
      const res = await fetch("/api/auth/is-founder", {
        credentials: "include",
        cache: "no-store",
      });
      // 404 is the server's real "no" (see above). Any other failure is NOT an
      // answer: it throws, so the query is in error rather than caching a
      // `false` it never read for the rest of the session (staleTime is
      // Infinity) — DEFECT-0281's adjudication. The hook still returns false
      // while it is unknown: founder UI stays hidden (fail-closed), and the
      // server's `requireFounder` remains the boundary either way.
      const json = await nullOn404<{ isFounder?: boolean }>(res);
      return json?.isFounder === true;
    },
    enabled: isAuthenticated,
    staleTime: Infinity,
    retry: false,
    // A background identity check: log a failure, never toast it.
    meta: { backgroundRead: true },
  });

  return data === true;
}
