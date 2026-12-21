/**
 * /founder/autopilot/story — the glass-box timeline.
 *
 * Every autonomous action, each expandable into its FULL reasoning chain:
 * the senses it read, the options it weighed, its honest forecast, which gate
 * decided, and how it turned out. The proof it works while you sleep — and a
 * pleasure to read rather than a log to audit.
 */

import { useSearch } from "wouter";
import { GrowthGenerationReceipt } from "@/components/founder/GrowthGenerationReceipt";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { motion } from "@/lib/motion-features";
import { ScrollText, ChevronDown, CheckCircle2, AlertCircle, PauseCircle, Send } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FounderAuthError } from "@/components/founder/FounderAuthError";
import { FounderPulseStrip } from "@/components/founder/PulseStrip";
import { GlassEngine } from "@/components/founder/GlassEngine";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { formatRelative } from "@/lib/format";
import { staggerContainer, staggerItem } from "@/lib/animations";

interface TraceSenses {
  mrr: number;
  trials: number;
  supportBacklog: number;
  envelopeStatus: string;
  dispatchBacklog: number;
  openIncidents: number;
  complianceOpenCount: number;
}
interface ReasoningTrace {
  // Only the play/decision traces carry the rich reasoning shape. Governance
  // traces (gate_watch, gate_ripened — see server/services/autopilot/gateWatcher.ts)
  // and partial/legacy rows emit just { narrative, ... } WITHOUT
  // senses/consideredMoves/gate, so every rich field is optional and must be
  // guarded before access.
  consideredMoves?: Array<{ kind: string; priority: number; rationale: string }>;
  chosen?: { kind: string; domain: string; playId?: string | null };
  senses?: TraceSenses;
  forecast?: { successProb: number; n: number; confidence: string } | null;
  gate?: { decision: string; decidedBy?: string };
  outcome?: string;
  narrative?: string;
  memory?: string | null;
}
export interface StoryEntry {
  id: number;
  at: string | null;
  moveKind: string;
  domain: string;
  playId: string | null;
  outcome: string; // acted | escalated | suppressed
  vote: "success" | "failure" | "pending";
  /** What DECIDED the vote — see outcomeBasis in server/services/autopilot/experienceLog.ts. */
  basis: "human" | "support" | "consequence" | "eval" | "mechanical" | "none";
  reasoningTrace: ReasoningTrace | null;
}

function prettyKind(s: string): string {
  return s.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Tiny line-grammar renderer for the board report (repo convention: no
 * markdown dependency — see solene/MessageBubble.tsx). The report emits
 * exactly `# title`, `## section`, `- bullet`, and plain paragraphs; the
 * previous raw <pre> showed the founder literal #/## marks.
 */
function BoardReportText({ markdown }: { markdown: string }) {
  const lines = markdown.split("\n");
  const out: ReactNode[] = [];
  let bullets: string[] = [];
  const flushBullets = (key: string) => {
    if (bullets.length === 0) return;
    out.push(
      <ul key={key} className="list-disc pl-5 space-y-1 text-sm leading-relaxed text-foreground">
        {bullets.map((b, i) => (
          <li key={i}>{b}</li>
        ))}
      </ul>,
    );
    bullets = [];
  };
  lines.forEach((raw, i) => {
    const line = raw.trimEnd();
    if (line.startsWith("- ")) {
      bullets.push(line.slice(2));
      return;
    }
    flushBullets(`ul-${i}`);
    if (line.startsWith("## ")) {
      out.push(
        <h3 key={i} className="text-sm font-semibold text-foreground mt-4 first:mt-0">
          {line.slice(3)}
        </h3>,
      );
    } else if (line.startsWith("# ")) {
      out.push(
        <h2 key={i} className="text-base font-bold text-foreground">
          {line.slice(2)}
        </h2>,
      );
    } else if (line.trim().length > 0) {
      out.push(
        <p key={i} className="text-sm leading-relaxed text-foreground">
          {line}
        </p>,
      );
    }
  });
  flushBullets("ul-end");
  return <div className="space-y-2">{out}</div>;
}

const OUTCOME_META: Record<string, { icon: typeof CheckCircle2; tone: string; label: string }> = {
  acted: { icon: Send, tone: "text-primary", label: "Acted" },
  escalated: { icon: AlertCircle, tone: "text-acr-warn", label: "Asked you" },
  suppressed: { icon: PauseCircle, tone: "text-muted-foreground", label: "Held" },
};

/**
 * What decided the verdict, in the founder's words. Shown as the badge's title
 * so "went well" is never an unattributed claim.
 */
const BASIS_LABEL: Record<StoryEntry["basis"], string> = {
  human: "You said so",
  support: "The customer's issue was resolved",
  consequence: "A real consequence landed (payment recovered, or the send bounced)",
  eval: "The output failed its quality check",
  mechanical: "It never sent",
  none: "No outcome signal yet — it sent, and nothing has come back",
};

function voteBadge(entry: StoryEntry) {
  const title = BASIS_LABEL[entry.basis] ?? BASIS_LABEL.none;
  if (entry.vote === "success") {
    return <Badge variant="outline" title={title} className="border-acr-success/40 text-acr-success text-xs">went well</Badge>;
  }
  if (entry.vote === "failure") {
    return <Badge variant="outline" title={title} className="border-destructive/40 text-destructive text-xs">didn't land</Badge>;
  }
  // "Pending" is the COMMON case, not an edge case: a successful dispatch no
  // longer counts as evidence the action worked, so most entries sit here until
  // a founder verdict, a support resolution or a real consequence arrives.
  // Rendering nothing would read as a missing badge rather than an honest "we
  // don't know yet", which is the whole point of showing it.
  return <Badge variant="outline" title={title} className="border-border text-muted-foreground text-xs">too soon to tell</Badge>;
}

/**
 * Exported for `outcomeObservationVote.test.tsx`, which renders this row and
 * reads the DOM. The "too soon to tell" state became the COMMON case when a
 * clean dispatch stopped voting, and a state that common is not proven by a
 * source scan of the component that draws it.
 */
export function StoryRow({ entry }: { entry: StoryEntry }) {
  const [open, setOpen] = useState(false);
  const meta = OUTCOME_META[entry.outcome] ?? OUTCOME_META.suppressed;
  const Icon = meta.icon;
  const t = entry.reasoningTrace;
  return (
    <motion.li variants={staggerItem} className="border-b border-border/60 last:border-0">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-start gap-3 px-2 py-3 text-left min-h-[44px] hover:bg-muted/40 rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        aria-expanded={open}
        data-testid={`story-row-${entry.id}`}
      >
        <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${meta.tone}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-foreground">{prettyKind(entry.moveKind)}</span>
            <Badge variant="secondary" className="text-xs capitalize">{entry.domain}</Badge>
            {voteBadge(entry)}
          </div>
          <p className="mt-1 text-sm text-muted-foreground line-clamp-2">
            {t?.narrative ?? `${meta.label}.`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-xs text-muted-foreground">{entry.at ? formatRelative(entry.at) : ""}</span>
          <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
        </div>
      </button>
      {open && t && (() => {
        // Governance/legacy traces lack the rich reasoning fields. Detect
        // whether ANY rich block is present; if none is, show an honest
        // fallback rather than crashing on t.senses.mrr etc.
        const hasRich = !!(t.senses || t.consideredMoves || t.gate || t.forecast || t.memory);
        return (
          <div className="px-9 pb-4 space-y-1.5 text-sm" data-testid={`story-detail-${entry.id}`}>
            {t.senses && (
              <TraceBlock label="What I saw">
                {`MRR $${t.senses.mrr} · ${t.senses.trials} trials · ${t.senses.supportBacklog} waiting · runway ${t.senses.envelopeStatus}`}
                {t.senses.openIncidents > 0 ? ` · ${t.senses.openIncidents} incident(s)` : ""}
                {t.senses.complianceOpenCount > 0 ? ` · ${t.senses.complianceOpenCount} compliance` : ""}
              </TraceBlock>
            )}
            {t.consideredMoves && (
              <TraceBlock label={`Options I weighed (${t.consideredMoves.length})`}>
                {t.consideredMoves.map((m) => prettyKind(m.kind)).join(" · ")}
              </TraceBlock>
            )}
            {t.memory && <TraceBlock label="What I remembered">{t.memory}</TraceBlock>}
            {t.forecast && (
              <TraceBlock label="My forecast">
                {t.forecast.confidence === "none"
                  ? "No track record yet — couldn't predict honestly."
                  : `~${Math.round(t.forecast.successProb * 100)}% likely to go well, from ${t.forecast.n} past run(s) (${t.forecast.confidence} confidence).`}
              </TraceBlock>
            )}
            {t.gate && (
              <TraceBlock label="The gate">
                {t.gate.decision === "pass" ? "Cleared every gate." : `${t.gate.decision}${t.gate.decidedBy ? ` — ${t.gate.decidedBy.replace(/_/g, " ")}` : ""}.`}
              </TraceBlock>
            )}
            {!hasRich && (
              <p className="text-muted-foreground italic" data-testid={`story-detail-sparse-${entry.id}`}>
                No detailed reasoning captured for this entry.
              </p>
            )}
          </div>
        );
      })()}
    </motion.li>
  );
}

// Compact, scannable trace row: the label sits in a fixed left column on
// desktop (label | value on one line) and stacks above the value on mobile.
// Same information as before, ~40% less vertical sprawl per action.
function TraceBlock({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
      <p className="shrink-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground sm:w-36 sm:pt-px">{label}</p>
      <p className="min-w-0 text-foreground/90">{children}</p>
    </div>
  );
}

export default function FounderAutopilotStoryPage() {
  useDocumentTitle("The Story · Founder");
  const search = useSearch();
  const generationJobId = new URLSearchParams(search).get("generationJobId");
  const { data, isLoading, isError, error, refetch } = useQuery<{ entries: StoryEntry[] }>({
    queryKey: ["/api/founder/autopilot/story"],
    queryFn: async () => {
      const res = await fetch("/api/founder/autopilot/story", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load the story (${res.status})`);
      return res.json();
    },
    staleTime: 60_000,
  });
  const entries = data?.entries ?? [];

  const board = useQuery<{ markdown: string; generatedAt: string }>({
    queryKey: ["/api/founder/autopilot/board-report"],
    queryFn: async () => {
      const res = await fetch("/api/founder/autopilot/board-report", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load board report (${res.status})`);
      return res.json();
    },
    staleTime: 60_000,
  });

  return (
    <PageShell maxWidth="4xl" label="The Story">
      {/* F1 — ambient liveness on every door (experience-legibility.md) */}
      <div className="mb-4"><FounderPulseStrip /></div>
      <div className="space-y-6">
        <header className="space-y-2">
          <div className="flex items-center gap-2">
            <ScrollText className="h-5 w-5 text-primary" aria-hidden="true" />
            <h1 className="font-serif text-3xl md:text-4xl font-semibold tracking-tight text-foreground">The Story</h1>
          </div>
          <p className="text-base text-muted-foreground max-w-2xl">
            Everything the system did — and exactly why. Tap any action to see the full reasoning: what it saw, the
            options it weighed, its honest forecast, which gate decided, and how it turned out.
          </p>
        </header>

        {generationJobId !== null && <GrowthGenerationReceipt jobId={generationJobId} />}

        {/* The board report — the CEO-to-board summary (OKR progress, decision
            quality, what needs you). Wire-for-real: boardReport + okr. */}
        {board.isLoading ? (
          <Skeleton className="h-40 w-full rounded-card" />
        ) : board.data?.markdown ? (
          <Card>
            <CardContent className="p-5" data-testid="board-report">
              <BoardReportText markdown={board.data.markdown} />
            </CardContent>
          </Card>
        ) : null}

        {isLoading ? (
          <div className="space-y-2" aria-busy="true">
            <Skeleton className="h-16 w-full rounded-card" />
            <Skeleton className="h-16 w-full rounded-card" />
            <Skeleton className="h-16 w-full rounded-card" />
          </div>
        ) : isError ? (
          <FounderAuthError
            error={error instanceof Error ? error : new Error("Failed")}
            title="The story isn't available right now"
            onRetry={() => void refetch()}
          />
        ) : (
          <Tabs defaultValue="timeline">
            <TabsList>
              <TabsTrigger value="timeline" data-testid="story-tab-timeline">The timeline</TabsTrigger>
              <TabsTrigger value="engine" data-testid="story-tab-engine">The engine</TabsTrigger>
            </TabsList>
            <TabsContent value="timeline" className="mt-4">
              {entries.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="story-empty">
                  Nothing here yet. Once the autopilot is acting, every move it makes will appear here with its full
                  reasoning.
                </p>
              ) : (
                <Card>
                  <CardContent className="p-2 sm:p-3">
                    <motion.ul variants={staggerContainer} initial="hidden" animate="visible">
                      {entries.map((e) => (
                        <StoryRow key={e.id} entry={e} />
                      ))}
                    </motion.ul>
                  </CardContent>
                </Card>
              )}
            </TabsContent>
            <TabsContent value="engine" className="mt-4">
              {/* The Engine derives from the SAME loaded entries as the
                  timeline — a failed load is caught by the shared error
                  branch above, so it never renders "no moves yet" over a
                  fetch failure. */}
              <GlassEngine entries={entries} />
            </TabsContent>
          </Tabs>
        )}
      </div>
    </PageShell>
  );
}
