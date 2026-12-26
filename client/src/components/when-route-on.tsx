import type { ReactNode } from "react";
import { useFeatureFlags } from "@/hooks/use-feature-flags";

/**
 * The one place a page or a button asks whether a route is switched on for
 * this account. FlaggedRoute uses it for the page itself. Around a button that
 * links to such a page it shows nothing when the page is off, so the button
 * does not lead to "not available".
 *
 * When the flags cannot be read the route counts as on, like everywhere else
 * (see resolveRouteEnabled); a frozen route stays off.
 */
export function WhenRouteOn({ route, children, loading = null, otherwise = null }: {
  route: string;
  children: ReactNode;
  loading?: ReactNode;
  otherwise?: ReactNode;
}) {
  const { isRouteEnabled, isLoading } = useFeatureFlags();
  if (isLoading) return <>{loading}</>;
  return <>{isRouteEnabled(route) ? children : otherwise}</>;
}
