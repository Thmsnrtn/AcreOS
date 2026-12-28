/**
 * Overnight matches — last night's tax-sale matches, behind the Today door.
 *
 * Once a night the deal machine (server/jobs/autonomousDealMachine.ts) matches
 * the org's OWN imported tax-sale listings against the buy box the org set and
 * keeps its top matches. Until this panel, nothing read that list back. It
 * reads GET /api/today/overnight-matches, which returns only this org's slice
 * of the run (server/services/overnightMatches.ts), in one of four honest
 * states: no run yet, no buy box, a run with nothing new, or the matches.
 *
 * The machine creates no leads. These are matches waiting for the operator;
 * the listing itself lives on the auction worksheet, where the lot list was
 * imported. Scores use measured signals only, and each match names the
 * signals the listing does not carry ("Not known: …").
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { motion } from "@/lib/motion-features";
import { Moon, MapPin } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { formatDateTime, plural } from "@/lib/format";

/** Mirrors server/services/overnightMatches.ts (OrgOvernightMatches + runAt). */
interface OvernightMatch {
  listingId: number;
  apn: string;
  county: string;
  state: string;
  score: number;
  grade: string;
  topSignals: string[];
  unknownSignals: string[];
}

interface OvernightMatchesResponse {
  state: "no_run" | "no_buy_box" | "no_matches" | "matches";
  listingsConsidered: number;
  matches: OvernightMatch[];
  runAt: string | null;
}

/** Where the org's tax-sale lots live (and where a lot list is imported). */
const LISTINGS_HREF = "/auction-worksheet";
/** The one customer surface that sets the buy box the run reads. */
const BUY_BOX_HREF = "/counties";

const STATES: ReadonlyArray<OvernightMatchesResponse["state"]> = ["no_run", "no_buy_box", "no_matches", "matches"];

function isReadable(d: OvernightMatchesResponse | undefined): d is OvernightMatchesResponse {
  return (
    !!d &&
    STATES.includes(d.state) &&
    Array.isArray(d.matches) &&
    typeof d.listingsConsidered === "number" &&
    (d.state !== "matches" || d.matches.length > 0)
  );
}

function RunTime({ runAt }: { runAt: string | null }) {
  if (!runAt) return null;
  return (
    <span className="text-xs font-normal text-muted-foreground" data-testid="overnight-matches-run-at">
      Run {formatDateTime(runAt)}
    </span>
  );
}

export function OvernightMatches() {
  const { data, isLoading, isError, error, refetch } = useQuery<OvernightMatchesResponse>({
    queryKey: ["/api/today/overnight-matches"],
  });

  if (isLoading) {
    return (
      <Card className="rounded-card shadow-acr-1" data-testid="overnight-matches-loading">
        <CardHeader className="pb-4">
          <CardTitle className="text-base">Overnight matches</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-start gap-3">
              <Skeleton className="h-9 w-12 rounded-card shrink-0" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    );
  }

  // A payload that is not one of the four states is a read we cannot
  // interpret: it is shown as a failed read, never drawn as a list or as empty.
  if (isError || !isReadable(data)) {
    return (
      <Card className="rounded-card shadow-acr-1">
        <CardContent className="py-6">
          <QueryErrorState
            error={error ?? null}
            onRetry={() => refetch()}
            {...(isError ? {} : { title: "Couldn't read last night's matches", description: "Try again in a moment." })}
          />
        </CardContent>
      </Card>
    );
  }

  if (data.state === "no_run") {
    return (
      <Card className="rounded-card shadow-acr-1">
        <CardContent className="py-2">
          <EmptyState
            icon={Moon}
            headline="No overnight match yet"
            subtitle="Once a night RangeMeridian matches your imported tax-sale lists against your buy box. No run has recorded matches for your workspace yet; when one does, they wait here."
            tone="default"
            tips={[
              "Import a county lot list on the auction worksheet.",
              "Add target counties so the run knows your buy box.",
            ]}
            cta={{ label: "Open the auction worksheet", href: LISTINGS_HREF }}
            secondaryCta={{ label: "Add target counties", href: BUY_BOX_HREF }}
            testId="overnight-matches-no-run"
          />
        </CardContent>
      </Card>
    );
  }

  if (data.state === "no_buy_box") {
    return (
      <Card className="rounded-card shadow-acr-1">
        <CardContent className="py-2">
          <EmptyState
            icon={Moon}
            headline="Set a buy box to get overnight matches"
            subtitle="The last overnight run found no buy box for your workspace, so it matched nothing. Add target counties and the next run matches your imported tax-sale lists against them."
            tone="default"
            cta={{ label: "Add target counties", href: BUY_BOX_HREF }}
            testId="overnight-matches-no-buy-box"
          />
          <div className="pb-3 text-center">
            <RunTime runAt={data.runAt} />
          </div>
        </CardContent>
      </Card>
    );
  }

  if (data.state === "no_matches") {
    return (
      <Card className="rounded-card shadow-acr-1">
        <CardContent className="py-2">
          <EmptyState
            icon={Moon}
            headline="No new matches last night"
            subtitle={`The last overnight run read ${plural(data.listingsConsidered, "available tax-sale listing")} against your buy box. None matched that isn't already one of your leads.`}
            tone="default"
            cta={{ label: "Open the auction worksheet", href: LISTINGS_HREF }}
            testId="overnight-matches-none"
          />
          <div className="pb-3 text-center">
            <RunTime runAt={data.runAt} />
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="rounded-card shadow-acr-1" data-testid="overnight-matches">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-4">
        <CardTitle className="flex items-center gap-2 text-base">
          <Moon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          Overnight matches
          <Badge variant="secondary" data-testid="overnight-matches-count">
            {data.matches.length}
          </Badge>
        </CardTitle>
        <RunTime runAt={data.runAt} />
      </CardHeader>
      <CardContent>
        <p className="mb-3 text-xs text-muted-foreground">
          Your imported tax-sale listings that matched your buy box, best first. Nothing was added to your
          leads — these wait for you.
        </p>
        <motion.ul className="space-y-2" variants={staggerContainer} initial="hidden" animate="visible">
          {data.matches.map((m) => (
            <motion.li
              key={m.listingId}
              variants={staggerItem}
              className="flex items-start gap-3 rounded-card border border-border bg-card p-3"
              data-testid={`overnight-match-${m.listingId}`}
            >
              <div className="flex h-9 min-w-12 shrink-0 flex-col items-center justify-center rounded-card bg-muted/60 px-2">
                <span className="text-sm font-semibold leading-none">{m.score}</span>
                <span className="text-[10px] text-muted-foreground">{m.grade}</span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1 text-sm font-medium leading-snug">
                  <MapPin className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">
                    APN {m.apn} · {m.county}, {m.state}
                  </span>
                </p>
                {m.topSignals.length > 0 && (
                  <p className="mt-1 text-xs text-muted-foreground">{m.topSignals.join(" · ")}</p>
                )}
                {m.unknownSignals.length > 0 && (
                  <p className="mt-1 text-xs text-muted-foreground" data-testid={`overnight-match-${m.listingId}-unknown`}>
                    Not known: {m.unknownSignals.join(", ")}
                  </p>
                )}
              </div>
            </motion.li>
          ))}
        </motion.ul>
        <Link
          href={LISTINGS_HREF}
          className="mt-3 inline-flex min-h-11 items-center text-xs font-medium text-primary underline-offset-2 hover:underline active:underline focus-visible:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="overnight-matches-open-listings"
        >
          Open the auction worksheet
        </Link>
      </CardContent>
    </Card>
  );
}
