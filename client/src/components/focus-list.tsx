import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { QueryErrorState } from "@/components/query-error-state";
import { Flame, Sun, Snowflake, Skull, Phone, Mail, MessageSquare, Target, Loader2, CheckCircle, ArrowRight, Sparkles } from "lucide-react";
import { relative } from "@/lib/format";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import type { Lead } from "@shared/schema";

type LeadWithScore = Lead & {
  score: number;
  nurturingStage: string;
  scoreFactors?: Record<string, number>;
};

function getStageIcon(stage: string) {
  switch (stage) {
    case "hot":
      return <Flame className="w-3 h-3" />;
    case "warm":
      return <Sun className="w-3 h-3" />;
    case "cold":
      return <Snowflake className="w-3 h-3" />;
    default:
      return <Skull className="w-3 h-3" />;
  }
}

function getStageStyle(stage: string) {
  switch (stage) {
    case "hot":
      return "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink";
    case "warm":
      return "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink";
    case "cold":
      return "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/30 dark:text-acr-accent";
    default:
      return "bg-muted text-foreground dark:bg-acr-bg-sunken dark:text-muted-foreground";
  }
}

// Determine the recommended next action based on lead data
interface NextAction {
  type: "call" | "email" | "sms" | "research";
  label: string;
  reason: string;
  priority: "high" | "medium" | "low";
}

function getNextAction(lead: LeadWithScore): NextAction {
  const hasPhone = !!lead.phone;
  const hasEmail = !!lead.email;
  const neverContacted = !lead.lastContactedAt;
  const stage = lead.nurturingStage;
  const status = lead.status;
  
  // Hot leads: prioritize direct contact
  if (stage === "hot") {
    if (hasPhone) {
      return {
        type: "call",
        label: "Call now",
        reason: neverContacted ? "Hot lead, never contacted" : "Hot lead, ready to engage",
        priority: "high",
      };
    }
    if (hasEmail) {
      return {
        type: "email",
        label: "Send email",
        reason: "Hot lead, no phone - email urgently",
        priority: "high",
      };
    }
    return {
      type: "research",
      label: "Find contact",
      reason: "Hot lead but missing contact info",
      priority: "high",
    };
  }
  
  // Warm leads: balanced approach
  if (stage === "warm") {
    if (status === "contacting" && hasPhone) {
      return {
        type: "call",
        label: "Follow up call",
        reason: "Continue conversation",
        priority: "medium",
      };
    }
    if (hasEmail) {
      return {
        type: "email",
        label: "Send email",
        reason: neverContacted ? "Introduce yourself" : "Check in with email",
        priority: "medium",
      };
    }
    if (hasPhone) {
      return {
        type: "sms",
        label: "Send SMS",
        reason: "Quick text to re-engage",
        priority: "medium",
      };
    }
    return {
      type: "research",
      label: "Research lead",
      reason: "Gather more info before outreach",
      priority: "low",
    };
  }
  
  // Cold leads: gentle nurturing
  if (hasEmail) {
    return {
      type: "email",
      label: "Nurture email",
      reason: "Keep relationship warm",
      priority: "low",
    };
  }
  if (hasPhone) {
    return {
      type: "sms",
      label: "Check-in text",
      reason: "Light touch to stay top of mind",
      priority: "low",
    };
  }
  return {
    type: "research",
    label: "Update info",
    reason: "Missing contact details",
    priority: "low",
  };
}

function getActionIcon(type: NextAction["type"]) {
  switch (type) {
    case "call":
      return <Phone className="w-3 h-3" />;
    case "email":
      return <Mail className="w-3 h-3" />;
    case "sms":
      return <MessageSquare className="w-3 h-3" />;
    case "research":
      return <Target className="w-3 h-3" />;
  }
}

function getPriorityStyle(priority: NextAction["priority"]) {
  switch (priority) {
    case "high":
      return "bg-acr-warn-soft text-acr-warn-soft-ink border-acr-warn-soft dark:bg-acr-warn-soft/20 dark:text-acr-warn-soft-ink dark:border-acr-warn-soft";
    case "medium":
      return "bg-acr-warn-soft text-acr-warn-soft-ink border-acr-warn-soft dark:bg-acr-warn-soft/20 dark:text-acr-warn-soft-ink dark:border-acr-warn-soft";
    case "low":
      return "bg-muted text-muted-foreground border-border dark:bg-acr-bg-sunken/50 dark:text-muted-foreground dark:border-border";
  }
}

export function FocusList() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: focusLeads, isLoading, isLoadingError, error, refetch } = useQuery<LeadWithScore[]>({
    queryKey: ["/api/leads/focus"],
  });

  const markContactedMutation = useMutation({
    mutationFn: async (leadId: number) => {
      const res = await fetch(`/api/leads/${leadId}/mark-contacted`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to mark as contacted");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/leads/focus"] });
      queryClient.invalidateQueries({ queryKey: ["/api/leads"] });
      toast({
        title: "Lead updated",
        description: "Marked as contacted - great follow-up!",
      });
    },
    onError: () => {
      toast({
        title: "Couldn't update lead",
        description: "The lead's existing status is unchanged. Try again.",
        variant: "destructive",
      });
    },
  });

  // Mutation for marking lead as contacted
  const recordContactMutation = useMutation({
    mutationFn: async ({ leadId, method }: { leadId: number; method: string }) => {
      const res = await apiRequest("POST", `/api/leads/${leadId}/record-contact`, { method });
      if (!res.ok) {
        throw new Error("Failed to record contact");
      }
      return res.json();
    },
    onMutate: async ({ leadId }) => {
      // Cancel outgoing refetches
      await queryClient.cancelQueries({ queryKey: ["/api/leads/focus"] });
      
      // Snapshot previous value
      const previousLeads = queryClient.getQueryData<LeadWithScore[]>(["/api/leads/focus"]);
      
      // Optimistically remove the lead from the focus list
      queryClient.setQueryData<LeadWithScore[]>(["/api/leads/focus"], (old) => 
        old?.filter((lead) => lead.id !== leadId) ?? []
      );
      
      return { previousLeads };
    },
    onSuccess: () => {
      // Invalidate leads list to reflect the updated lastContactedAt
      queryClient.invalidateQueries({ queryKey: ["/api/leads"] });
      
      toast({
        title: "Contact recorded",
        description: "Lead marked as contacted.",
      });
    },
    onError: (error, _, context) => {
      // Roll back on error
      if (context?.previousLeads) {
        queryClient.setQueryData(["/api/leads/focus"], context.previousLeads);
      }
      toast({
        title: "Couldn't record contact",
        description: "The lead is back on your focus list. Try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      // Refetch to ensure consistency
      queryClient.invalidateQueries({ queryKey: ["/api/leads/focus"] });
    },
  });

  const handleMarkContacted = (lead: LeadWithScore, method: string = "manual") => {
    recordContactMutation.mutate({ leadId: lead.id, method });
  };

  const handleCall = (lead: LeadWithScore) => {
    if (lead.phone) {
      window.open(`tel:${lead.phone}`, "_self");
      // Auto-mark as contacted when calling
      handleMarkContacted(lead, "call");
    }
  };

  const handleEmail = (lead: LeadWithScore) => {
    if (lead.email) {
      window.open(`mailto:${lead.email}`, "_blank");
      // Auto-mark as contacted when emailing
      handleMarkContacted(lead, "email");
    }
  };

  const handleSMS = (lead: LeadWithScore) => {
    if (lead.phone) {
      window.open(`sms:${lead.phone}`, "_self");
      // Auto-mark as contacted when texting
      handleMarkContacted(lead, "sms");
    }
  };

  const executeAction = (lead: LeadWithScore, action: NextAction) => {
    switch (action.type) {
      case "call":
        handleCall(lead);
        break;
      case "email":
        handleEmail(lead);
        break;
      case "sms":
        handleSMS(lead);
        break;
      case "research":
        // Could navigate to lead detail in future
        break;
    }
  };

  if (isLoading) {
    return (
      <Card data-testid="focus-list-loading" role="status" aria-busy="true" aria-label="Loading daily focus">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Target className="w-4 h-4" aria-hidden="true" />
            Daily focus
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3" role="status" aria-busy="true" aria-live="polite">
          <span className="sr-only">Loading daily focus</span>
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton announce={false} className="h-9 w-9 rounded-full shrink-0" />
              <div className="flex-1 min-w-0 space-y-1.5">
                <Skeleton announce={false} className="h-4 w-1/2 max-w-40" />
                <Skeleton announce={false} className="h-3 w-3/4 max-w-56" />
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    );
  }

  if (isLoadingError) {
    return (
      <QueryErrorState
        compact
        error={error}
        onRetry={() => void refetch()}
        title="Couldn't load today's follow-ups"
        testId="error-state-focus-list"
      />
    );
  }

  if (!focusLeads || focusLeads.length === 0) {
    return (
      <Card data-testid="focus-list-empty">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Target className="w-4 h-4" />
            Daily Focus
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="text-center py-6">
            <div className="w-12 h-12 rounded-full bg-acr-pos-soft dark:bg-acr-pos-soft/30 flex items-center justify-center mx-auto mb-3">
              <Sparkles className="w-6 h-6 text-acr-pos dark:text-acr-pos" />
            </div>
            <p className="text-sm font-medium text-acr-pos dark:text-acr-pos">
              All caught up!
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              No leads need follow-up today
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card data-testid="focus-list">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Target className="w-4 h-4" />
          Daily Focus
          <Badge variant="secondary" className="ml-auto text-xs">
            {focusLeads.length}
          </Badge>
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Top leads not contacted in 24h
        </p>
      </CardHeader>
      <CardContent className="space-y-2">
        {focusLeads.map((lead) => {
          const nextAction = getNextAction(lead);
          const isPending = recordContactMutation?.isPending &&
            recordContactMutation.variables?.leadId === lead.id;

          return (
            <div
              key={lead.id}
              className={`p-3 rounded-card border bg-card transition-shadow ${
                isPending ? "opacity-50" : "hover:shadow-sm"
              }`}
              data-testid={`focus-lead-${lead.id}`}
            >
              <div className="flex items-start gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-sm truncate">
                      {lead.firstName} {lead.lastName}
                    </span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Badge
                          variant="outline"
                          className={`text-xs border-0 flex items-center gap-1 ${getStageStyle(lead.nurturingStage)}`}
                          data-testid={`badge-score-${lead.id}`}
                        >
                          {getStageIcon(lead.nurturingStage)}
                          {lead.nurturingStage}
                        </Badge>
                      </TooltipTrigger>
                      <TooltipContent>
                        <span>Score: {lead.score}/100</span>
                      </TooltipContent>
                    </Tooltip>
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">
                    {lead.lastContactedAt ? (
                      <>Last contact: {relative(lead.lastContactedAt)}</>
                    ) : (
                      <>Never contacted</>
                    )}
                  </div>
                </div>
              <div className="flex items-center gap-1 shrink-0">
                {lead.phone && (
                  <>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-8 w-8"
                          onClick={() => handleCall(lead)}
                          disabled={isPending}
                          aria-label="Call lead"
                          data-testid={`button-call-${lead.id}`}
                        >
                          <Phone className="w-4 h-4" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Call & mark contacted</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-8 w-8"
                          onClick={() => handleSMS(lead)}
                          disabled={isPending}
                          aria-label="Send SMS"
                          data-testid={`button-sms-${lead.id}`}
                        >
                          <MessageSquare className="w-4 h-4" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>SMS & mark contacted</TooltipContent>
                    </Tooltip>
                  </>
                )}
                {lead.email && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8"
                        onClick={() => handleEmail(lead)}
                        disabled={isPending}
                        aria-label="Email lead"
                        data-testid={`button-email-${lead.id}`}
                      >
                        <Mail className="w-4 h-4" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Email & mark contacted</TooltipContent>
                  </Tooltip>
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 text-acr-pos-soft-ink hover:text-acr-pos-soft-ink hover:bg-acr-pos-soft dark:text-acr-pos-soft-ink dark:hover:bg-acr-pos-soft/30"
                      onClick={() => handleMarkContacted ? handleMarkContacted(lead, "manual") : markContactedMutation.mutate(lead.id)}
                      disabled={isPending || markContactedMutation?.isPending}
                      aria-label="Mark as contacted"
                      data-testid={`button-mark-contacted-${lead.id}`}
                    >
                      {isPending || markContactedMutation?.isPending ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <CheckCircle className="w-4 h-4" />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Mark as contacted</TooltipContent>
                </Tooltip>
              </div>
              </div>

              {/* Next Action Guidance */}
              <div className="mt-2 pt-2 border-t border-dashed">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => executeAction(lead, nextAction)}
                      className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-xs font-medium border transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${getPriorityStyle(nextAction.priority)}`}
                      aria-label={`${nextAction.label} — ${nextAction.reason}`}
                      data-testid={`button-next-action-${lead.id}`}
                    >
                      <span className="flex items-center gap-1.5">
                        {getActionIcon(nextAction.type)}
                        {nextAction.label}
                      </span>
                      <ArrowRight className="w-3 h-3 opacity-60" aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    <span>{nextAction.reason}</span>
                  </TooltipContent>
                </Tooltip>
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
