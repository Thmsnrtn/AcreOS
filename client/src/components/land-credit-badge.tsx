import { useQuery } from "@tanstack/react-query";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { nullOn404 } from "@/lib/fetch-honesty";
import { measuredLine, savedScore, type SavedLandScore } from "@/lib/land-score";
import { LAND_SCORE_DIMENSIONS } from "@shared/land-score/parts";

function gradeColor(grade: string): string {
  // The accent's text ink with the page color on it: white does not read on
  // the brass the accent is.
  if (grade.startsWith("A")) return "bg-acr-pos";
  if (grade.startsWith("B")) return "bg-[var(--acr-accent-text)] !text-acr-bg";
  if (grade === "F") return "bg-acr-neg";
  return "bg-acr-warn";
}

function barColor(value: number): string {
  if (value >= 70) return "bg-acr-pos";
  if (value >= 50) return "bg-acr-warn";
  return "bg-acr-neg";
}

/** A property's latest Land Credit Score, with its parts one tap away. Nothing when it has none. */
export function LandCreditBadge({ propertyId }: { propertyId: number }) {
  const { data } = useQuery({
    queryKey: ["land-credit", "property", propertyId],
    queryFn: async () => {
      const res = await fetch(`/api/land-credit/property/${propertyId}`, { credentials: "include" });
      // A 404 means this property has no land-credit score yet — a real answer,
      // and the badge correctly renders nothing. A 500 rendered identically,
      // so a scored property looked unscored whenever the read failed.
      return nullOn404<{ history?: SavedLandScore[] }>(res);
    },
    staleTime: 5 * 60 * 1000,
  });

  const latest = data?.history?.[0];
  const score = savedScore(latest);
  const grade = latest?.grade;
  if (!latest || score === null || !grade) return null;
  const factors = latest.scoreBreakdown?.factors;
  const measured = measuredLine(latest);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          className="focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary rounded-full"
          aria-label={`Land Credit Score: ${score} (${grade})`}
          data-testid={`land-credit-badge-${propertyId}`}
        >
          <span className={`w-10 h-10 rounded-full ${gradeColor(grade)} text-white flex flex-col items-center justify-center`}>
            <span className="text-xs font-bold leading-none">{score}</span>
            <span className="text-[8px] leading-none mt-0.5">{grade}</span>
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto max-w-[280px] p-3" align="end">
        <div className="space-y-2 min-w-[220px]" data-testid="land-credit-badge-detail">
          <p className="text-xs font-semibold border-b pb-2">Land Credit Score: {score} ({grade})</p>
          {LAND_SCORE_DIMENSIONS.map(({ key, name }) => {
            const value = factors?.[key]?.score;
            if (typeof value !== "number") return null;
            return (
              <div key={key} className="space-y-0.5">
                <div className="flex justify-between text-caption">
                  <span className="text-muted-foreground">{name}</span>
                  <span className="font-medium tabular-nums">{value}</span>
                </div>
                <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                  <div className={`h-full rounded-full ${barColor(value)}`} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
                </div>
              </div>
            );
          })}
          {measured && <p className="text-micro text-muted-foreground pt-1">{measured}</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
