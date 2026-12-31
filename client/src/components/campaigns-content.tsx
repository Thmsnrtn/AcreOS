import { useCampaigns, useCreateCampaign, useUpdateCampaign, useDirectMailStatus, useUpdateMailMode, useSendDirectMail, useMailEstimate, useCampaignOptimizations, useOptimizeCampaign, useMarkOptimizationImplemented, useCampaignResponseTrend, useMailAttribution, useTestSendCampaign } from "@/hooks/use-campaigns";
import { refusalMessage } from "@/lib/error-utils";
import { usd } from "@/lib/format";
import { useLeads } from "@/hooks/use-leads";
import { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { campaignFormSchema } from "@shared/forms/entity-forms";
import { useCampaignTemplates } from "@/lib/outreach-templates";
import { OUTREACH_LANGUAGES, OUTREACH_LANGUAGE_LABELS, isOutreachLanguage, type OutreachLanguage } from "@shared/outreach/outreachLanguage";
import type { Campaign, CampaignOptimization } from "@shared/schema";
import { z } from "zod";
import { CampaignAnalytics } from "@/components/campaign-analytics";
import { AbTestManager } from "@/components/ab-test-manager";
import { CampaignVariantsPanel } from "@/components/campaign-variants-panel";

import { SendCampaignDialog } from "@/components/send-campaign-dialog";
import { useUserPermissions } from "@/hooks/use-organization";
import { MailLaneCard } from "@/components/settings/mail-lane-card";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Plus, Mail, MessageSquare, Send, Calendar, BarChart3, Users, Clock, Play, Pause, CheckCircle, FileText, Target, TrendingUp, Eye, TestTube, Zap, AlertTriangle, DollarSign, Loader2, Lightbulb, ChevronDown, ChevronUp, Sparkles } from "lucide-react";
import { ErrorBoundary } from "@/components/error-boundary";
import { ListSkeleton } from "@/components/list-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { FirstHelloEmpty } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { format } from "date-fns";
import { calendarDateFromInput, calendarDateToInput, formatCalendarDate } from "@/lib/calendar-date";
import { useToast } from "@/hooks/use-toast";
import { Verbs } from "@/lib/labels";
import { fillableMergeTokens, isCampaignChannel } from "@shared/outreach/campaignMergeTokens";
import { campaignEngagementNotTrackedSentence } from "@shared/outreach/campaignEngagement";
import { NO_REPLIES_LOGGED, campaignRepliesCountedSentence, campaignReplyRate } from "@shared/outreach/campaignReplies";

const campaignTypes = [
  { value: 'direct_mail', label: 'Direct Mail', icon: Mail },
  { value: 'email', label: 'Email', icon: Send },
  { value: 'sms', label: 'SMS', icon: MessageSquare },
] as const;

const statusColors: Record<string, string> = {
  draft: 'bg-muted text-muted-foreground',
  scheduled: 'bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/30 dark:text-acr-accent',
  active: 'bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft/30 dark:text-acr-pos-soft-ink',
  paused: 'bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink',
  completed: 'bg-acr-brand-soft text-acr-brand-soft-ink dark:bg-acr-brand-soft/30 dark:text-acr-brand-soft-ink',
};

const pieceTypes = [
  { value: 'postcard_4x6', label: 'Postcard 4x6', cost: 0.75 },
  { value: 'postcard_6x9', label: 'Postcard 6x9', cost: 0.95 },
  { value: 'postcard_6x11', label: 'Postcard 6x11', cost: 1.15 },
  { value: 'letter_1_page', label: 'Letter (1 page)', cost: 1.25 },
] as const;

// Stock templates live in ONE registry (shared/outreach/templates.ts), in
// English and Spanish, so the ethical-outreach test reads the exact copy this
// picker offers. The language is the CUSTOMER's choice for the campaign.
// The picker reads the registry as served data (/outreach-templates.json,
// pinned deep-equal to the module) instead of bundling it — see
// client/src/lib/outreach-templates.ts.

// ─── Sparkline: 7-day response trend ─────────────────────────────────────────

function SparklineTrend({ campaignId }: { campaignId: number }) {
  const { data: trend } = useCampaignResponseTrend(campaignId);

  if (!trend || trend.every((d) => d.count === 0)) return null;

  const max = Math.max(...trend.map((d) => d.count), 1);
  const width = 80;
  const height = 28;
  const gap = width / (trend.length - 1);

  const points = trend
    .map((d, i) => {
      const x = i * gap;
      const y = height - (d.count / max) * height;
      return `${x},${y}`;
    })
    .join(" ");

  const totalThisWeek = trend.reduce((s, d) => s + d.count, 0);

  return (
    <div className="flex items-center gap-2 mt-3">
      <svg
        width={width}
        height={height}
        className="text-acr-pos shrink-0"
        role="img"
        aria-label={`7-day response trend: ${totalThisWeek} responses`}
      >
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={points}
        />
      </svg>
      <span className="text-xs text-muted-foreground whitespace-nowrap tabular-nums">
        {totalThisWeek} responses (7d)
      </span>
    </div>
  );
}

// ─── AI Optimizer Suggestions Panel ──────────────────────────────────────────

const priorityConfig: Record<string, { label: string; className: string }> = {
  high: { label: "High", className: "bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft/30 dark:text-acr-neg-soft-ink" },
  medium: { label: "Medium", className: "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink" },
  low: { label: "Low", className: "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/30 dark:text-acr-accent" },
};

const typeIcons: Record<string, React.ReactNode> = {
  content: <FileText className="w-3.5 h-3.5" aria-hidden="true" />,
  timing: <Clock className="w-3.5 h-3.5" aria-hidden="true" />,
  audience: <Users className="w-3.5 h-3.5" aria-hidden="true" />,
  budget: <DollarSign className="w-3.5 h-3.5" aria-hidden="true" />,
};

function OptimizerSuggestionsPanel({ campaign }: { campaign: Campaign }) {
  const { data: suggestions, isLoading, isLoadingError, error, refetch, isFetching } = useCampaignOptimizations(campaign.id);
  const optimizeMutation = useOptimizeCampaign();
  const implementMutation = useMarkOptimizationImplemented();
  const { toast } = useToast();
  const [expanded, setExpanded] = useState(true);

  const pending = suggestions?.filter((s) => !s.implemented) ?? [];
  const done = suggestions?.filter((s) => s.implemented) ?? [];

  const handleRunOptimizer = async () => {
    try {
      const result = await optimizeMutation.mutateAsync(campaign.id);
      toast(result.source === "no_replies"
        ? {
            title: "Nothing to analyze yet",
            description: `No response is logged for this campaign, so there is no response rate to work from. ${campaignRepliesCountedSentence()}`,
          }
        : result.source === "none"
        ? {
            title: "No issues found",
            description: `This campaign meets every benchmark, so there was nothing to ask the AI. Campaign score: ${result.score}/100.`,
          }
        : result.source === "rules"
        ? {
            title: "AI unavailable — rule-based suggestions",
            description: `The AI couldn't answer, so these ${result.suggestionsGenerated} suggestions come from built-in rules. Campaign score: ${result.score}/100.`,
          }
        : {
            title: "AI analysis complete",
            description: `Generated ${result.suggestionsGenerated} suggestions. Campaign score: ${result.score}/100.`,
          });
    } catch (err: any) {
      toast({ title: "Couldn't run AI analysis", description: `${err.message} — your existing suggestions are unchanged.`, variant: "destructive" });
    }
  };

  const handleImplement = async (suggestion: CampaignOptimization) => {
    try {
      await implementMutation.mutateAsync({ optimizationId: suggestion.id, campaignId: campaign.id });
      toast({ title: "Marked as implemented", description: suggestion.suggestion.slice(0, 80) });
    } catch (err: any) {
      toast({ title: "Couldn't mark as implemented", description: `${err.message} — the suggestion's status is unchanged.`, variant: "destructive" });
    }
  };

  const suggestionsRegionId = `optimizer-suggestions-${campaign.id}`;

  return (
    <Card className="glass-panel">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base flex items-center gap-2">
            <Lightbulb className="w-4 h-4 text-acr-warn" aria-hidden="true" />
            AI optimization suggestions
            {pending.length > 0 && (
              <Badge className="bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink ml-1 tabular-nums">
                {pending.length}
              </Badge>
            )}
          </CardTitle>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={handleRunOptimizer}
              disabled={optimizeMutation.isPending}
              data-testid="button-run-optimizer"
            >
              {optimizeMutation.isPending ? (
                <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
              )}
              {optimizeMutation.isPending ? "Analyzing…" : "Run AI analysis"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setExpanded(!expanded)}
              aria-label={expanded ? "Collapse suggestions" : "Expand suggestions"}
              aria-expanded={expanded}
              aria-controls={suggestionsRegionId}
            >
              {expanded ? <ChevronUp className="w-4 h-4" aria-hidden="true" /> : <ChevronDown className="w-4 h-4" aria-hidden="true" />}
            </Button>
          </div>
        </div>
        {/* A score needs a logged response; older ones were set from a 0% nobody measured. */}
        {campaign.optimizationScore != null && !!campaign.totalResponded && (
          <div className="flex items-center gap-2 mt-1">
            <span className="text-xs text-muted-foreground">Optimization score</span>
            <div className="flex-1 max-w-[120px]">
              <Progress value={campaign.optimizationScore} className="h-1.5" />
            </div>
            <span className="text-xs font-medium tabular-nums">{campaign.optimizationScore}/100</span>
          </div>
        )}
      </CardHeader>

      {expanded && (
        <CardContent id={suggestionsRegionId} className="pt-0 space-y-3">
          {isLoading && (
            <div role="status" aria-busy="true" aria-live="polite" className="space-y-2 py-2">
              <span className="sr-only">Loading suggestions</span>
              <Skeleton announce={false} className="h-4 w-3/4" />
              <Skeleton announce={false} className="h-4 w-1/2" />
            </div>
          )}

          {isLoadingError && (
            <QueryErrorState
              compact
              error={error}
              onRetry={() => void refetch()}
              isRetrying={isFetching}
              title="Couldn't load the suggestions"
              testId="error-state-campaign-suggestions"
            />
          )}

          {!isLoading && !isLoadingError && pending.length === 0 && done.length === 0 && (
            <p className="text-sm text-muted-foreground py-2">
              No suggestions yet. Run AI analysis to generate recommendations.
            </p>
          )}

          {pending.map((s) => {
            const pc = priorityConfig[s.priority] ?? priorityConfig.medium;
            return (
              <div
                key={s.id}
                className="rounded-card border bg-muted/30 p-3 space-y-1.5"
                data-testid={`suggestion-${s.id}`}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-muted-foreground">{typeIcons[s.type] ?? <Lightbulb className="w-3.5 h-3.5" aria-hidden="true" />}</span>
                  <span className="text-xs capitalize font-medium text-muted-foreground">{s.type}</span>
                  <Badge className={`text-xs ${pc.className}`}>{pc.label} priority</Badge>
                </div>
                <p className="text-sm font-medium leading-snug">{s.suggestion}</p>
                <p className="text-xs text-muted-foreground leading-snug">{s.reasoning}</p>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-1 h-7 text-xs"
                  onClick={() => handleImplement(s)}
                  disabled={implementMutation.isPending}
                  data-testid={`button-implement-${s.id}`}
                >
                  <CheckCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                  Mark implemented
                </Button>
              </div>
            );
          })}

          {done.length > 0 && (
            <details className="text-xs text-muted-foreground cursor-pointer">
              <summary className="select-none hover:text-foreground transition-colors">
                {done.length} implemented suggestion{done.length !== 1 ? "s" : ""}
              </summary>
              <div className="mt-2 space-y-2">
                {done.map((s) => (
                  <div key={s.id} className="rounded-card border border-dashed p-2 opacity-60">
                    <div className="flex items-center gap-1.5 mb-1">
                      <CheckCircle className="w-3 h-3 text-acr-pos" aria-hidden="true" />
                      <span className="capitalize">{s.type}</span>
                    </div>
                    <p className="leading-snug">{s.suggestion}</p>
                  </div>
                ))}
              </div>
            </details>
          )}
        </CardContent>
      )}
    </Card>
  );
}

function MailModeIndicator() {
  const { data: mailStatus, isLoading } = useDirectMailStatus();
  const updateModeMutation = useUpdateMailMode();
  const { toast } = useToast();

  if (isLoading || !mailStatus) return null;

  if (!mailStatus.isConfigured) {
    return (
      <Card className="glass-panel border-acr-warn-soft dark:border-acr-warn-soft">
        <CardContent className="p-4">
          <div className="flex items-center gap-3">
            <AlertTriangle className="w-5 h-5 text-acr-warn" aria-hidden="true" />
            <div>
              <p className="font-medium">Direct mail not configured</p>
              <p className="text-sm text-muted-foreground">Add your Lob API key in settings to enable direct mail.</p>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  const isTestMode = mailStatus.currentMode === 'test';
  const canSwitchToLive = mailStatus.hasLiveMode;

  const handleModeChange = async (checked: boolean) => {
    const newMode = checked ? 'live' : 'test';
    try {
      await updateModeMutation.mutateAsync(newMode);
      toast({
        title: newMode === 'live' ? 'Live mode enabled' : 'Test mode enabled',
        description: newMode === 'live'
          ? 'Mail will now be sent and billed.'
          : 'Mail pieces are simulated — no actual mail is sent.',
      });
    } catch (error: any) {
      toast({
        title: 'Failed to switch mode',
        description: error.message,
        variant: 'destructive',
      });
    }
  };

  return (
    <Card className={`glass-panel ${isTestMode ? 'border-acr-accent dark:border-acr-accent' : 'border-acr-pos-soft dark:border-acr-pos-soft'}`}>
      <CardContent className="p-4">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {isTestMode ? (
              <TestTube className="w-5 h-5 text-acr-accent" aria-hidden="true" />
            ) : (
              <Zap className="w-5 h-5 text-acr-pos" aria-hidden="true" />
            )}
            <div>
              <div className="flex items-center gap-2">
                <p className="font-medium">
                  {isTestMode ? 'Test mode' : 'Live mode'}
                </p>
                <Badge className={isTestMode ? 'bg-acr-accent/15 text-acr-accent' : 'bg-acr-pos-soft text-acr-pos-soft-ink'}>
                  {isTestMode ? 'Safe' : 'Active'}
                </Badge>
              </div>
              <p className="text-sm text-muted-foreground">
                {isTestMode
                  ? 'Mail pieces are simulated — no actual mail is sent.'
                  : 'Real mail will be sent and costs will be deducted.'}
              </p>
            </div>
          </div>
          {canSwitchToLive && (
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Test</span>
              <Switch
                checked={!isTestMode}
                onCheckedChange={handleModeChange}
                disabled={updateModeMutation.isPending}
                aria-label={`Switch to ${isTestMode ? 'live' : 'test'} mode`}
                data-testid="switch-mail-mode"
              />
              <span className="text-sm text-muted-foreground">Live</span>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Some of it has reached somebody. Nothing ever ends a campaign (no code writes
 * the status `completed`), so the last tab is what was sent, not what is over.
 */
const wasSent = (c: Campaign) => (c.totalSent ?? 0) > 0 || c.status === 'sent' || c.status === 'completed';

export function CampaignsContent() {
  const { data: campaigns, isLoading, error, refetch } = useCampaigns();
  // The server's count of the whole book (DEFECT-0169): the loaded list
  // stops at useLeads()' ceiling, so its length is not the lead count.
  const { data: leads, total: leadTotal } = useLeads();
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [selectedCampaign, setSelectedCampaign] = useState<Campaign | null>(null);

  const activeCampaigns = campaigns?.filter(c => c.status === 'active') || [];
  const totalSent = campaigns?.reduce((sum, c) => sum + (c.totalSent || 0), 0) || 0;
  const totalResponded = campaigns?.reduce((sum, c) => sum + (c.totalResponded || 0), 0) || 0;
  const responseRate = campaignReplyRate(totalResponded, totalSent);

  if (error) {
    return (
      <QueryErrorState
        error={error as Error}
        onRetry={() => refetch()}
        title="Failed to load campaigns"
        testId="error-state-campaigns"
      />
    );
  }

  return (
    <div className="space-y-8" data-testid="campaigns-content">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold" data-testid="text-campaigns-title">Campaigns</h2>
          <p className="text-muted-foreground">Manage direct mail, email, and SMS campaigns.</p>
        </div>
        <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
          <DialogTrigger asChild>
            <Button data-testid="button-create-campaign">
              <Plus className="w-4 h-4 mr-2" aria-hidden="true" /> New campaign
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[600px] floating-window">
            <DialogHeader>
              <DialogTitle>New campaign</DialogTitle>
              <DialogDescription>Set up a direct mail, email, or SMS campaign for your leads.</DialogDescription>
            </DialogHeader>
            <CampaignForm onSuccess={() => setIsCreateOpen(false)} />
          </DialogContent>
        </Dialog>
      </div>

      <MailModeIndicator />

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <Card className="glass-panel">
          <CardContent className="p-6">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-xl bg-primary/10">
                <Target className="w-5 h-5 text-primary" aria-hidden="true" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Active campaigns</p>
                <p className="text-2xl font-bold tabular-nums" data-testid="text-active-campaigns">{activeCampaigns.length}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="glass-panel">
          <CardContent className="p-6">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-xl bg-acr-accent/10">
                <Send className="w-5 h-5 text-acr-accent" aria-hidden="true" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Total sent</p>
                <p className="text-2xl font-bold tabular-nums" data-testid="text-total-sent">{totalSent.toLocaleString()}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="glass-panel">
          <CardContent className="p-6">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-xl bg-acr-pos/10">
                <TrendingUp className="w-5 h-5 text-acr-pos" aria-hidden="true" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Response rate</p>
                {responseRate === null ? (
                  <p className="text-base font-medium" data-testid="text-response-rate">{NO_REPLIES_LOGGED}</p>
                ) : (
                  <p className="text-2xl font-bold text-acr-pos tabular-nums" data-testid="text-response-rate">{responseRate.toFixed(1)}%</p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="glass-panel">
          <CardContent className="p-6">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-xl bg-acr-brand/10">
                <Users className="w-5 h-5 text-acr-brand" aria-hidden="true" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Available leads</p>
                <p className="text-2xl font-bold tabular-nums" data-testid="text-available-leads">{(leadTotal ?? leads?.length ?? 0).toLocaleString()}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <Tabs defaultValue="all">
        <TabsList>
          <TabsTrigger value="all">All campaigns</TabsTrigger>
          <TabsTrigger value="active">Active</TabsTrigger>
          <TabsTrigger value="scheduled">Planned</TabsTrigger>
          <TabsTrigger value="sent">Sent</TabsTrigger>
        </TabsList>

        <TabsContent value="all" className="mt-4">
          <CampaignList 
            campaigns={campaigns || []} 
            isLoading={isLoading}
            onSelect={setSelectedCampaign}
            onCreateNew={() => setIsCreateOpen(true)}
          />
        </TabsContent>
        <TabsContent value="active" className="mt-4">
          <CampaignList 
            campaigns={campaigns?.filter(c => c.status === 'active') || []} 
            isLoading={isLoading}
            onSelect={setSelectedCampaign}
            onCreateNew={() => setIsCreateOpen(true)}
          />
        </TabsContent>
        {/* Nothing sends a campaign on its planned date, so this tab is
            "Planned", not "Scheduled": campaigns with a planned date that have
            not gone out yet (plus any legacy 'scheduled' status rows). */}
        <TabsContent value="scheduled" className="mt-4">
          <CampaignList 
            campaigns={campaigns?.filter(c =>
              !wasSent(c) && (c.status === 'scheduled' || !!c.scheduledDate)
            ) || []}
            isLoading={isLoading}
            onSelect={setSelectedCampaign}
            onCreateNew={() => setIsCreateOpen(true)}
          />
        </TabsContent>
        <TabsContent value="sent" className="mt-4">
          {campaigns?.length && !campaigns.some(wasSent) ? (
            <p className="p-8 text-center text-sm text-muted-foreground" data-testid="text-no-sent-campaigns">
              Nothing sent yet. A campaign shows here once it has gone out to somebody.
            </p>
          ) : (
          <CampaignList 
            campaigns={campaigns?.filter(wasSent) || []} 
            isLoading={isLoading}
            onSelect={setSelectedCampaign}
            onCreateNew={() => setIsCreateOpen(true)}
          />
          )}
        </TabsContent>
      </Tabs>

      {selectedCampaign && (
        // r4 Wyatt STR-R4-002 safety net: the detail drawer historically
        // threw a TypeError during mount that bubbled to the global error
        // boundary, nuking the whole /campaigns surface. Local boundary
        // isolates the drawer so a bad render becomes "can't open this
        // campaign" instead of "can't use the Campaigns tab."
        <ErrorBoundary
          fallback={
            <Dialog open={true} onOpenChange={() => setSelectedCampaign(null)}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Couldn't open campaign</DialogTitle>
                  <DialogDescription>
                    Couldn't load this campaign's detail view. The campaigns list is still usable — pick a different campaign or try again.
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button onClick={() => setSelectedCampaign(null)}>Close</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          }
        >
          <CampaignDetailDrawer
            campaign={selectedCampaign}
            onClose={() => setSelectedCampaign(null)}
          />
        </ErrorBoundary>
      )}
    </div>
  );
}

function CampaignList({ campaigns, isLoading, onSelect, onCreateNew }: { 
  campaigns: Campaign[]; 
  isLoading: boolean;
  onSelect: (campaign: Campaign) => void;
  onCreateNew: () => void;
}) {
  if (isLoading) {
    return <ListSkeleton count={3} />;
  }

  if (campaigns.length === 0) {
    return (
      <FirstHelloEmpty
        surface="campaigns"
        cta={{
          primary: { label: "Create your first campaign", onClick: onCreateNew },
        }}
      />
    );
  }

  return (
    <div className="grid gap-4">
      {campaigns.map((campaign) => {
        const TypeIcon = campaignTypes.find(t => t.value === campaign.type)?.icon || Mail;

        return (
          <Card 
            key={campaign.id} 
            className="floating-window cursor-pointer hover-elevate"
            onClick={() => onSelect(campaign)}
            data-testid={`card-campaign-${campaign.id}`}
          >
            <CardContent className="p-6">
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-start gap-4">
                  <div className="p-3 rounded-xl bg-muted">
                    <TypeIcon className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <div>
                    <h3 className="font-semibold text-lg">{campaign.name}</h3>
                    <p className="text-sm text-muted-foreground capitalize">{campaign.type?.replace(/_/g, ' ')}</p>
                  </div>
                </div>
                <Badge className={`capitalize ${statusColors[campaign.status] || statusColors.draft}`}>
                  {campaign.status}
                </Badge>
              </div>

              {/* Sent and Responded only: delivered, opened and clicked have
                  no writer (shared/outreach/campaignEngagement.ts), so a tile
                  for them would show a 0 nothing measured. */}
              <div className="mt-4 grid grid-cols-2 gap-4">
                <div>
                  <p className="text-xs text-muted-foreground">Sent</p>
                  <p className="font-medium tabular-nums">{campaign.totalSent || 0}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Responded</p>
                  <p className={campaign.totalResponded ? "font-medium text-acr-pos tabular-nums" : "font-medium text-muted-foreground"}>
                    {campaign.totalResponded || NO_REPLIES_LOGGED}
                  </p>
                </div>
              </div>

              <SparklineTrend campaignId={campaign.id} />
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}

function SendMailDialog({ 
  campaign, 
  availableLeads, 
  leadsShortOfBook,
  mailStatus, 
  onClose 
}: { 
  campaign: Campaign; 
  availableLeads: any[]; 
  /** Set when the loaded leads are fewer than the book (DEFECT-0169). */
  leadsShortOfBook: { loaded: number; total: number } | null;
  mailStatus: { isConfigured: boolean; currentMode: 'test' | 'live' };
  onClose: () => void;
}) {
  const { toast } = useToast();
  const sendMutation = useSendDirectMail();
  const estimateMutation = useMailEstimate();
  const [pieceType, setPieceType] = useState<string>('postcard_4x6');
  const [selectedLeadIds, setSelectedLeadIds] = useState<number[]>(availableLeads.map(l => l.id));
  
  const fetchEstimate = () => {
    if (selectedLeadIds.length > 0) {
      estimateMutation.mutate({
        pieceType,
        recipientCount: selectedLeadIds.length,
      });
    }
  };

  useEffect(() => {
    fetchEstimate();
  }, []);

  const handlePieceTypeChange = (newType: string) => {
    setPieceType(newType);
    if (selectedLeadIds.length > 0) {
      estimateMutation.mutate({
        pieceType: newType,
        recipientCount: selectedLeadIds.length,
      });
    }
  };

  const handleSend = async () => {
    try {
      const result = await sendMutation.mutateAsync({
        campaignId: campaign.id,
        pieceType,
        leadIds: selectedLeadIds,
      });

      toast({
        title: result.isTestMode ? 'Test mail sent' : 'Mail sent',
        description: result.message,
      });
      onClose();
    } catch (error: any) {
      toast({
        title: 'Failed to send mail',
        description: error.message,
        variant: 'destructive',
      });
    }
  };

  const isTestMode = mailStatus.currentMode === 'test';
  const selectedPiece = pieceTypes.find(p => p.value === pieceType);
  const estimatedCost = selectedPiece ? selectedLeadIds.length * selectedPiece.cost : 0;

  return (
    <Dialog open={true} onOpenChange={() => onClose()}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Send direct mail</DialogTitle>
          <DialogDescription>
            Send mail pieces for campaign: {campaign.name}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          {/* Own Lob key (no credits) or RangeMeridian mail (credits) — founder decision 2026-10-17. */}
          <MailLaneCard compact showRates={false} />
          <div className="space-y-2">
            <Label htmlFor="piece-type-trigger">Mail piece type</Label>
            <Select value={pieceType} onValueChange={handlePieceTypeChange}>
              <SelectTrigger id="piece-type-trigger" aria-label="Mail piece type" data-testid="select-piece-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pieceTypes.map(type => (
                  <SelectItem key={type.value} value={type.value}>
                    {type.label} (${type.cost.toFixed(2)} each)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Card className={isTestMode ? 'border-acr-accent dark:border-acr-accent' : 'border-acr-warn-soft dark:border-acr-warn-soft'}>
            <CardContent className="p-4">
              <div className="flex items-center gap-3">
                {isTestMode ? (
                  <TestTube className="w-5 h-5 text-acr-accent" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="w-5 h-5 text-acr-warn" aria-hidden="true" />
                )}
                <div>
                  <p className="font-medium">
                    {isTestMode ? 'Test mode active' : 'Live mode active'}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {isTestMode
                      ? 'No actual mail will be sent or charged.'
                      : <>Real mail will be sent. Estimated cost: <span className="tabular-nums font-medium">${estimatedCost.toFixed(2)}</span> ({selectedLeadIds.length.toLocaleString()} recipients).</>}
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>

          {leadsShortOfBook && (
            <p className="text-sm text-muted-foreground" role="note" data-testid="text-send-mail-partial">
              These recipients come from the first {leadsShortOfBook.loaded.toLocaleString()} of your{" "}
              {leadsShortOfBook.total.toLocaleString()} leads. Leads beyond them are not in this send.
            </p>
          )}

          {estimateMutation.isPending && (
            <Card className="border-muted">
              <CardContent className="p-3">
                <div className="flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" aria-hidden="true" />
                  <span className="text-sm text-muted-foreground">Checking credit balance…</span>
                </div>
              </CardContent>
            </Card>
          )}

          {estimateMutation.error && (
            <Card className="border-acr-neg-soft dark:border-acr-neg-soft" role="alert">
              <CardContent className="p-3">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-acr-neg" aria-hidden="true" />
                  <span className="text-sm text-acr-neg dark:text-acr-neg">
                    Couldn't check your credit balance. Please try again.
                  </span>
                </div>
              </CardContent>
            </Card>
          )}

          {estimateMutation.data && !estimateMutation.isPending && (
            <Card className={estimateMutation.data.hasEnoughCredits ? 'border-acr-pos-soft dark:border-acr-pos-soft' : 'border-acr-neg-soft dark:border-acr-neg-soft'}>
              <CardContent className="p-3">
                <div className="flex items-center gap-2">
                  {estimateMutation.data.hasEnoughCredits ? (
                    <CheckCircle className="w-4 h-4 text-acr-pos" aria-hidden="true" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-acr-neg" aria-hidden="true" />
                  )}
                  <span className="text-sm">
                    {estimateMutation.data.hasEnoughCredits
                      ? <>You have enough credits — <span className="tabular-nums font-medium">${(estimateMutation.data.creditBalance / 100).toFixed(2)}</span> available.</>
                      : <>Insufficient credits — need <span className="tabular-nums font-medium">${(estimateMutation.data.creditsNeeded / 100).toFixed(2)}</span> more.</>}
                  </span>
                </div>
              </CardContent>
            </Card>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} data-testid="button-cancel-send">
            {Verbs.CANCEL}
          </Button>
          <Button
            onClick={handleSend}
            disabled={
              sendMutation.isPending ||
              selectedLeadIds.length === 0 ||
              estimateMutation.isPending ||
              !!estimateMutation.error ||
              (estimateMutation.data && !estimateMutation.data.hasEnoughCredits)
            }
            data-testid="button-confirm-send"
          >
            {sendMutation.isPending ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                Sending…
              </>
            ) : (
              <>
                <Send className="w-4 h-4 mr-2" aria-hidden="true" />
                {isTestMode ? 'Send test mail' : 'Send mail'}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CampaignDetailDrawer({ campaign, onClose }: { campaign: Campaign; onClose: () => void }) {
  // Leads with a logged reply; 0 means none logged, not a measured 0%.
  const replies = campaign.totalResponded || 0;
  const replyRate = campaignReplyRate(replies, campaign.totalSent || 0);
  const { mutate: updateCampaign, isPending } = useUpdateCampaign();
  const { data: leads, total: leadTotal, isPartial: leadsPartial } = useLeads();
  const { data: mailStatus } = useDirectMailStatus();
  const { data: mailAttribution } = useMailAttribution(campaign.id);
  const [showSendDialog, setShowSendDialog] = useState(false);
  const [showMessageSend, setShowMessageSend] = useState(false);
  // Sending needs the role that may create a campaign; the server checks it on
  // every request. Unknown (loading, or a failed read) leaves the button live.
  const canSend = useUserPermissions().data?.permissions.canCreateCampaign !== false;
  const { toast } = useToast();
  const testSend = useTestSendCampaign();

  // 6b: hand-rolled overlay a11y per 5l dialog-Esc rule — at minimum
  // role=dialog + aria-modal + aria-labelledby + Escape handler. Full
  // focus-trap + focus-restoration would require converting to Radix
  // Sheet, deferred as a larger refactor.
  const titleId = `campaign-detail-title-${campaign.id}`;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !showSendDialog && !showMessageSend) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, showSendDialog, showMessageSend]);

  const toggleStatus = () => {
    const newStatus = campaign.status === 'active' ? 'paused' : 'active';
    updateCampaign(
      { id: campaign.id, status: newStatus },
      {
        onSuccess: () => {
          toast({
            title: newStatus === 'paused' ? 'Campaign paused' : 'Campaign activated',
            // Nothing sends an active campaign on its own, on any channel.
            description: newStatus === 'active' ? 'Nothing has been sent. Use the Send button when you are ready.' : undefined,
          });
        },
        onError: (err: any) => {
          toast({
            title: `Couldn't ${newStatus === 'paused' ? 'pause' : 'activate'} campaign`,
            description: `${err?.message ?? 'Network error'} — the campaign status is unchanged.`,
            variant: 'destructive',
          });
        },
      },
    );
  };

  const handleTestSend = () => {
    testSend.mutate(campaign.id, {
      onSuccess: (data) => {
        toast({ title: "Test email sent", description: `Sent to ${data.to}` });
      },
      onError: (err: any) => {
        toast({ title: "Couldn't send test email", description: `${err.message} — no email was sent.`, variant: "destructive" });
      },
    });
  };

  const isDirectMail = campaign.type === 'direct_mail';
  const isEmail = campaign.type === 'email';
  const messageChannel = isEmail ? 'email' as const : campaign.type === 'sms' ? 'sms' as const : null;
  const availableLeads = leads?.filter((l: any) => l.address && l.city && l.state && l.zip) || [];

  return (
    <div className="fixed inset-0 z-floating bg-black/50 backdrop-blur-sm" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="fixed right-0 top-0 h-full w-full max-w-xl bg-background shadow-2xl overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        <div className="sticky top-0 z-docked bg-surface-chrome backdrop-blur border-b p-6">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h2 id={titleId} className="text-xl font-bold">{campaign.name}</h2>
              <Badge className={`capitalize ${statusColors[campaign.status] || statusColors.draft}`}>
                {campaign.status}
              </Badge>
            </div>
            <div className="flex gap-2 flex-wrap">
              {isEmail && (
                <Button
                  variant="outline"
                  onClick={handleTestSend}
                  disabled={testSend.isPending}
                  data-testid="button-test-send-email"
                >
                  {testSend.isPending ? (
                    <><Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" /> Sending…</>
                  ) : (
                    <><TestTube className="w-4 h-4 mr-2" aria-hidden="true" /> Send test email</>
                  )}
                </Button>
              )}
              {messageChannel && (
                <Button
                  onClick={() => setShowMessageSend(true)}
                  disabled={!canSend}
                  data-testid="button-send-campaign"
                >
                  <Send className="w-4 h-4 mr-2" aria-hidden="true" /> {isEmail ? 'Send email' : 'Send texts'}
                </Button>
              )}
              {isDirectMail && mailStatus?.isConfigured && (
                <Button
                  onClick={() => setShowSendDialog(true)}
                  data-testid="button-send-mail"
                >
                  <Mail className="w-4 h-4 mr-2" aria-hidden="true" /> Send mail
                </Button>
              )}
              {campaign.status !== 'completed' && (
                <Button
                  variant="outline"
                  onClick={toggleStatus}
                  disabled={isPending}
                  data-testid="button-toggle-status"
                >
                  {campaign.status === 'active' ? (
                    <>
                      <Pause className="w-4 h-4 mr-2" aria-hidden="true" /> Pause
                    </>
                  ) : (
                    <>
                      <Play className="w-4 h-4 mr-2" aria-hidden="true" /> Activate
                    </>
                  )}
                </Button>
              )}
              <Button variant="ghost" onClick={onClose} aria-label="Close campaign detail">Close</Button>
            </div>
          </div>
        </div>

        {showSendDialog && (
          <SendMailDialog 
            campaign={campaign}
            availableLeads={availableLeads}
            leadsShortOfBook={leadsPartial ? { loaded: leads?.length ?? 0, total: leadTotal ?? 0 } : null}
            mailStatus={mailStatus!}
            onClose={() => setShowSendDialog(false)}
          />
        )}

        {showMessageSend && messageChannel && (
          <SendCampaignDialog campaign={campaign} channel={messageChannel} onClose={() => setShowMessageSend(false)} />
        )}

        <div className="p-6 space-y-6">
          {messageChannel && !canSend && (
            <p className="text-sm text-muted-foreground" data-testid="text-send-needs-role">
              Sending a campaign needs an owner or admin.
            </p>
          )}
          <div className="grid grid-cols-2 gap-4">
            <Card className="glass-panel">
              <CardContent className="p-4 text-center">
                <p className="text-3xl font-bold tabular-nums">{(campaign.totalSent || 0).toLocaleString()}</p>
                <p className="text-sm text-muted-foreground">Total sent</p>
              </CardContent>
            </Card>
            <Card className="glass-panel">
              <CardContent className="p-4 text-center">
                {replies > 0 ? (
                  <p className="text-3xl font-bold text-acr-pos tabular-nums" data-testid="text-drawer-responses">{replies.toLocaleString()}</p>
                ) : (
                  <p className="text-xl font-medium text-muted-foreground" data-testid="text-drawer-responses">{NO_REPLIES_LOGGED}</p>
                )}
                <p className="text-sm text-muted-foreground">Responses</p>
              </CardContent>
            </Card>
          </div>

          <Card className="glass-panel">
            <CardHeader>
              <CardTitle className="text-base">Campaign metrics</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {replyRate !== null && (
                  <div data-testid="drawer-response-rate">
                    <div className="flex justify-between text-sm mb-1">
                      <span>Response rate</span>
                      <span className="tabular-nums">{replyRate.toFixed(1)}%</span>
                    </div>
                    <Progress value={replyRate} className="h-2" aria-label={`Response rate ${replyRate.toFixed(1)}%`} />
                  </div>
                )}
                <p className="text-xs text-muted-foreground" data-testid="text-replies-counted">
                  {campaignRepliesCountedSentence()}
                </p>
                <p className="text-xs text-muted-foreground" data-testid="text-engagement-not-tracked">
                  {campaignEngagementNotTrackedSentence()}
                </p>
              </div>
            </CardContent>
          </Card>

          {isDirectMail && mailAttribution && (
            <Card className="glass-panel border-acr-accent dark:border-acr-accent">
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <Mail className="w-4 h-4 text-acr-accent" aria-hidden="true" />
                  Direct mail performance
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div className="bg-muted/50 rounded-card p-3 text-center">
                    <p className="text-2xl font-bold tabular-nums">{mailAttribution.totalSent.toLocaleString()}</p>
                    <p className="text-xs text-muted-foreground">Pieces sent</p>
                  </div>
                  <div className="bg-muted/50 rounded-card p-3 text-center">
                    {mailAttribution.attributedResponses > 0 ? (
                      <p className="text-2xl font-bold text-acr-pos tabular-nums" data-testid="text-mail-responses">{mailAttribution.attributedResponses.toLocaleString()}</p>
                    ) : (
                      <p className="text-base font-medium text-muted-foreground" data-testid="text-mail-responses">{NO_REPLIES_LOGGED}</p>
                    )}
                    <p className="text-xs text-muted-foreground">Responses</p>
                  </div>
                </div>

                {mailAttribution.estimatedDeliveryDate && (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Calendar className="w-4 h-4" aria-hidden="true" />
                    <span>Est. delivery: {format(new Date(mailAttribution.estimatedDeliveryDate), 'PPP')}</span>
                  </div>
                )}

                {mailAttribution.responseRate !== null && <div data-testid="mail-response-rate">
                  <div className="flex justify-between text-sm mb-1">
                    <span>Response rate</span>
                    <span className="font-medium tabular-nums">{mailAttribution.responseRate.toFixed(1)}%</span>
                  </div>
                  <Progress value={Math.min(mailAttribution.responseRate, 10)} max={10} className="h-2" />
                  {mailAttribution.industryBenchmark && (
                    <p className="text-xs text-muted-foreground mt-1">
                      Industry benchmark:{" "}
                      <span className="tabular-nums">
                        {mailAttribution.industryBenchmark.rangeMin != null &&
                        mailAttribution.industryBenchmark.rangeMax != null
                          ? `${mailAttribution.industryBenchmark.rangeMin}–${mailAttribution.industryBenchmark.rangeMax}%`
                          : `${mailAttribution.industryBenchmark.value}%`}
                      </span>{" "}
                      <span className="opacity-70">
                        ({mailAttribution.industryBenchmark.source}, {mailAttribution.industryBenchmark.asOf})
                      </span>
                      {mailAttribution.responseRate >=
                        (mailAttribution.industryBenchmark.rangeMin ??
                          mailAttribution.industryBenchmark.value) && (
                        <span className="text-acr-pos ml-1">— above average</span>
                      )}
                    </p>
                  )}
                </div>}

                {mailAttribution.costPerResponse !== null && (
                  <div className="flex items-center justify-between text-sm border-t pt-3">
                    <span className="text-muted-foreground flex items-center gap-1">
                      <DollarSign className="w-3.5 h-3.5" aria-hidden="true" />
                      Cost per response
                    </span>
                    <span className="font-medium tabular-nums">${mailAttribution.costPerResponse.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground flex items-center gap-1">
                    <DollarSign className="w-3.5 h-3.5" aria-hidden="true" />
                    Total spend
                  </span>
                  <span className="tabular-nums">${(mailAttribution.totalCostCents / 100).toFixed(2)}</span>
                </div>
              </CardContent>
            </Card>
          )}

          {campaign.content && (
            <Card className="glass-panel">
              <CardHeader>
                <CardTitle className="text-base">Content</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="bg-muted/50 rounded-card p-4 text-sm whitespace-pre-wrap">
                  {campaign.content}
                </div>
              </CardContent>
            </Card>
          )}

          {campaign.scheduledDate && (
            <Card className="glass-panel">
              <CardContent className="p-4">
                <div className="flex items-center gap-3">
                  <Calendar className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                  <div>
                    <p className="text-sm text-muted-foreground">Planned send date</p>
                    <p className="font-medium">{formatCalendarDate(campaign.scheduledDate)}</p>
                    <p className="text-xs text-muted-foreground">
                      A reminder for you — RangeMeridian does not send automatically on this date.
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {campaign.budget && (
            <Card className="glass-panel">
              <CardHeader>
                <CardTitle className="text-base">Budget</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="flex justify-between items-center">
                  <span className="text-muted-foreground">Spent</span>
                  <span className="tabular-nums">{usd(campaign.spent, { noCents: true })} / {usd(campaign.budget, { noCents: true })}</span>
                </div>
                <Progress
                  value={Number(campaign.budget) > 0 ? (Number(campaign.spent || 0) / Number(campaign.budget) * 100) : 0}
                  className="h-2 mt-2"
                />
              </CardContent>
            </Card>
          )}

          <OptimizerSuggestionsPanel campaign={campaign} />

          <div className="pt-4 border-t">
            <AbTestManager campaign={campaign} />
          </div>

          <div className="pt-4 border-t">
            <CampaignVariantsPanel campaign={campaign} />
          </div>

          <div className="pt-4 border-t">
            <h3 className="text-lg font-semibold mb-4">Response analytics</h3>
            <CampaignAnalytics campaignId={campaign.id} />
          </div>
        </div>
      </div>
    </div>
  );
}

interface HealthService {
  name: string;
  status: string;
  message?: string;
}

function CampaignForm({ onSuccess }: { onSuccess: () => void }) {
  const { mutate, isPending } = useCreateCampaign();
  const { toast } = useToast();
  const [selectedTemplate, setSelectedTemplate] = useState<string>("");
  const { data: healthData } = useQuery<{ services: HealthService[] }>({
    queryKey: ['/api/system/health'],
  });
  // The live lead count, shown beside the form's Recipients note (DEFECT-0169).
  // Recipients are picked in the send dialog; the form itself sends no filter.
  const { data: leads, total: leadTotal } = useLeads();
  const leadCount = leadTotal ?? (Array.isArray(leads) ? leads.length : 0);

  // Determine which channels are configured
  const emailConfigured = healthData?.services?.find(s => s.name === 'email')?.status !== 'unconfigured';
  const smsConfigured = healthData?.services?.find(s => s.name === 'twilio')?.status !== 'unconfigured';
  const channelStatus: Record<string, boolean> = {
    direct_mail: true, // always available (uses Lob, checked separately)
    email: emailConfigured !== false,
    sms: smsConfigured !== false,
  };

  const form = useForm<z.infer<typeof campaignFormSchema>>({
    resolver: zodResolver(campaignFormSchema),
    defaultValues: {
      status: "draft",
      type: "direct_mail",
    }
  });

  const campaignType = form.watch("type");
  const watchedLanguage = form.watch("language");
  const campaignLanguage: OutreachLanguage = isOutreachLanguage(watchedLanguage) ? watchedLanguage : "en";
  const availableTemplates = useCampaignTemplates(campaignLanguage, campaignType);

  const handleTemplateSelect = (templateId: string) => {
    setSelectedTemplate(templateId);
    const template = availableTemplates.find(t => t.id === templateId);
    if (template) {
      form.setValue("subject", template.subject);
      form.setValue("content", template.content);
    }
  };

  const onSubmit = (data: z.infer<typeof campaignFormSchema>) => {
    mutate(data, {
      onSuccess,
      onError: (err: any) => {
        toast({
          title: "Couldn't create campaign",
          description: `${refusalMessage(err)} — your draft is preserved. Try again or check the system status.`,
          variant: "destructive",
        });
      },
    });
  };

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4 pt-4">
      <div className="space-y-2">
        <Label htmlFor="campaign-name">
          Campaign name <span className="text-destructive" aria-hidden="true">*</span>
        </Label>
        <Input
          id="campaign-name"
          {...form.register("name")}
          placeholder="Q1 offer mailer"
          autoCapitalize="words"
          required
          data-testid="input-campaign-name"
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label htmlFor="campaign-type-trigger" className="text-sm font-medium">
            Type <span className="text-destructive" aria-hidden="true">*</span>
          </Label>
          <TooltipProvider>
            <Select
              value={form.watch("type")}
              onValueChange={(val) => {
                if (!channelStatus[val]) return;
                form.setValue("type", val);
                setSelectedTemplate("");
              }}
            >
              <SelectTrigger id="campaign-type-trigger" aria-label="Campaign type" data-testid="select-campaign-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {campaignTypes.map(type => {
                  const configured = channelStatus[type.value] !== false;
                  const item = (
                    <SelectItem
                      key={type.value}
                      value={type.value}
                      disabled={!configured}
                      className={!configured ? "opacity-50" : ""}
                    >
                      <div className="flex items-center gap-2">
                        <type.icon className="w-4 h-4" aria-hidden="true" />
                        {type.label}
                        {!configured && <span className="text-xs text-muted-foreground ml-1">(not configured)</span>}
                      </div>
                    </SelectItem>
                  );
                  if (!configured) {
                    return (
                      <Tooltip key={type.value}>
                        <TooltipTrigger asChild>{item}</TooltipTrigger>
                        <TooltipContent>Configure in Settings &rarr; Integrations</TooltipContent>
                      </Tooltip>
                    );
                  }
                  return item;
                })}
              </SelectContent>
            </Select>
          </TooltipProvider>
        </div>

        <div className="space-y-2">
          <Label htmlFor="schedule-date">Planned send date (optional)</Label>
          <Input
            id="schedule-date"
            type="date"
            aria-describedby="schedule-date-help"
            value={calendarDateToInput(form.watch("scheduledDate"))}
            onChange={(e) => form.setValue("scheduledDate", calendarDateFromInput(e.target.value) ?? null)}
            data-testid="input-schedule-date"
          />
          <p id="schedule-date-help" className="text-xs text-muted-foreground">
            For your planning only. Campaigns are not sent automatically on this date — send it when you're ready.
          </p>
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="campaign-language-trigger">Language of this campaign</Label>
        <Select
          value={campaignLanguage}
          onValueChange={(val) => {
            if (!isOutreachLanguage(val)) return;
            form.setValue("language", val);
            setSelectedTemplate("");
          }}
        >
          <SelectTrigger id="campaign-language-trigger" aria-describedby="campaign-language-help" data-testid="select-campaign-language">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {OUTREACH_LANGUAGES.map((l) => (
              <SelectItem key={l} value={l}>{OUTREACH_LANGUAGE_LABELS[l]}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p id="campaign-language-help" className="text-xs text-muted-foreground">
          You choose the language. RangeMeridian never guesses it from an owner's name or where they live.
          An owner who asked for a language keeps it on their lead.
        </p>
      </div>

      <div className="space-y-2">
        <Label id="template-group-label">Template</Label>
        <div
          role="radiogroup"
          aria-labelledby="template-group-label"
          className="grid grid-cols-1 gap-2"
        >
          {availableTemplates.map((template) => {
            const selected = selectedTemplate === template.id;
            return (
              <button
                key={template.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => handleTemplateSelect(template.id)}
                className={`text-left p-3 rounded-card border transition-colors hover-elevate focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
                  selected ? "border-primary bg-primary/5" : "border-border"
                }`}
                data-testid={`template-${template.id}`}
              >
                <div className="flex items-start gap-3">
                  <div
                    aria-hidden="true"
                    className={`mt-0.5 w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
                      selected ? "border-primary" : "border-muted-foreground"
                    }`}
                  >
                    {selected && <div className="w-2 h-2 rounded-full bg-primary" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-sm">{template.name}</p>
                    <p className="text-xs text-muted-foreground">{template.description}</p>
                  </div>
                </div>
              </button>
            );
          })}
          <button
            type="button"
            role="radio"
            aria-checked={selectedTemplate === "custom"}
            onClick={() => {
              setSelectedTemplate("custom");
              form.setValue("subject", "");
              form.setValue("content", "");
            }}
            className={`text-left p-3 rounded-card border transition-colors hover-elevate focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
              selectedTemplate === "custom" ? "border-primary bg-primary/5" : "border-border"
            }`}
            data-testid="template-custom"
          >
            <div className="flex items-start gap-3">
              <div
                aria-hidden="true"
                className={`mt-0.5 w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
                  selectedTemplate === "custom" ? "border-primary" : "border-muted-foreground"
                }`}
              >
                {selectedTemplate === "custom" && <div className="w-2 h-2 rounded-full bg-primary" />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm">Custom message</p>
                <p className="text-xs text-muted-foreground">Write your own content from scratch.</p>
              </div>
            </div>
          </button>
        </div>
        {/* Rendered from the same table the send routes fill from and refuse
            against (DEFECT-0169). It used to list twelve variables, most of
            which no channel filled, and direct mail fills none. */}
        <p className="text-xs text-muted-foreground mt-2" data-testid="text-campaign-variables">
          {isCampaignChannel(campaignType) && fillableMergeTokens(campaignType).length > 0
            ? `Variables: ${fillableMergeTokens(campaignType).map((t) => `{{${t}}}`).join(", ")}. Any other {{…}} is refused at send.`
            : "Direct mail is printed exactly as written: it fills no {{…}} variables, and a campaign containing one is refused at send."}
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          To make per-parcel offers from assessed values, use the{" "}
          <Link href="/blind-offer-wizard" className="underline hover:text-foreground">Blind Offer wizard</Link>.
        </p>
      </div>

      <div className="space-y-1" data-testid="text-recipients-chosen-at-send">
        <p className="text-sm font-medium">Recipients</p>
        <p className="text-xs text-muted-foreground">
          You choose who receives this campaign when you send it, from your{" "}
          {leadCount.toLocaleString()} current leads. Or upload a fresh CSV on the{" "}
          <Link href="/leads" className="underline hover:text-foreground">Leads</Link> page first.
        </p>
      </div>

      {campaignType !== "sms" && (
        <div className="space-y-2">
          <Label htmlFor="campaign-subject">
            Subject <span className="text-muted-foreground font-normal">(email and direct mail)</span>
          </Label>
          <Input
            id="campaign-subject"
            {...form.register("subject")}
            autoCapitalize="sentences"
            placeholder="We'd like to buy your land"
            data-testid="input-subject"
          />
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="campaign-content">
          Content <span className="text-destructive" aria-hidden="true">*</span>
        </Label>
        <Textarea
          id="campaign-content"
          {...form.register("content")}
          autoCapitalize="sentences"
          placeholder="Dear {{firstName}}, I'm interested in purchasing your property in {{county}} County…"
          rows={6}
          required
          data-testid="input-content"
        />
      </div>

      {campaignType === "sms" && (
        <SmsMediaUrlField form={form} />
      )}

      <div className="space-y-2">
        <Label htmlFor="campaign-budget">Budget</Label>
        <div className="relative">
          <span
            className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none text-sm"
            aria-hidden="true"
          >
            $
          </span>
          <Input
            id="campaign-budget"
            {...form.register("budget")}
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            placeholder="500"
            className="pl-7 text-right tabular-nums"
            aria-label="Budget in US dollars"
            data-testid="input-budget"
          />
        </div>
      </div>

      <div className="pt-2 space-y-2">
        <Button type="submit" className="w-full" disabled={isPending} data-testid="button-create-campaign-submit">
          {isPending ? (
            <>
              <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
              Creating…
            </>
          ) : (
            "Create campaign"
          )}
        </Button>
        <div className="text-xs text-muted-foreground text-center space-y-1" data-testid="text-campaign-costs">
          <p>Sending costs: email $0.01 each, SMS $0.03 each, MMS (with image) $0.05 each.</p>
          <p>Direct mail: $0.75–$1.25 per piece (varies by size).</p>
        </div>
      </div>
    </form>
  );
}

// SMS-channel composer add-on: a single public image/video URL Twilio
// can fetch and attach as MMS. URL paste only (no S3 upload pipeline —
// out of scope per the MMS rollout spec). Twilio enforces size/format
// limits server-side; we only validate that it looks like https + image
// or video so we don't bill customers for obvious typos.
function SmsMediaUrlField({ form }: { form: ReturnType<typeof useForm<z.infer<typeof campaignFormSchema>>> }) {
  // The schema field is mediaUrls: text[]; UI exposes a single URL for
  // now (Twilio MMS commonly allows 1 image per message in US/CA).
  const mediaUrlsValue = (form.watch("mediaUrls" as any) as string[] | null | undefined) ?? [];
  const currentUrl = mediaUrlsValue[0] ?? "";
  const trimmed = currentUrl.trim();
  const looksValid =
    trimmed === "" ||
    (/^https:\/\//i.test(trimmed) && /\.(jpg|jpeg|png|gif|webp|mp4|mov|3gp)(\?.*)?$/i.test(trimmed));

  return (
    <div className="space-y-2">
      <Label htmlFor="campaign-media-url">
        Image / video URL <span className="text-muted-foreground font-normal">(optional — MMS)</span>
      </Label>
      <Input
        id="campaign-media-url"
        type="url"
        inputMode="url"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="https://example.com/property-photo.jpg"
        defaultValue={currentUrl}
        onChange={(e) => {
          const v = e.target.value.trim();
          form.setValue("mediaUrls" as any, v ? [v] : []);
        }}
        aria-invalid={!looksValid}
        aria-describedby="campaign-media-url-help"
        data-testid="input-media-url"
      />
      <p id="campaign-media-url-help" className="text-xs text-muted-foreground">
        {looksValid
          ? "Paste a public https URL to a property photo. Costs $0.05/recipient (vs $0.03 for plain SMS)."
          : "URL must be https and end in .jpg, .png, .gif, .webp, .mp4, .mov, or .3gp."}
      </p>
      {trimmed && looksValid && (
        <p className="text-xs text-muted-foreground italic" data-testid="text-mms-preview">
          [image attached] — recipients will see your message text plus this media.
        </p>
      )}
    </div>
  );
}
