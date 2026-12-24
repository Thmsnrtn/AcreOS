import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { relative } from "@/lib/format";
import {
  Mail, MailOpen, MailX, MousePointer, MessageSquare, MessageCircle,
  FileText, Package, PhoneOutgoing, PhoneIncoming, StickyNote,
  ArrowRightCircle, DollarSign, Upload, Filter, ChevronDown, ChevronUp, Loader2,
  CheckSquare, ListPlus, ListChecks, Clock, Send, Eye, Reply, Inbox
} from "lucide-react";
import { useState } from "react";
import { motion } from "@/lib/motion-features";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { EmptyState } from "@/components/empty-state";
import type { ActivityEvent, ActivityEventType } from "@shared/schema";
import { ACTIVITY_EVENT_TYPES } from "@shared/constants/activity";
import { useMemberName } from "@/hooks/use-member-name";

const eventTypeIcons: Record<ActivityEventType, typeof Mail> = {
  email_sent: Mail,
  email_opened: MailOpen,
  email_clicked: MousePointer,
  email_opted_out: MailX,
  sms_sent: MessageSquare,
  sms_delivered: MessageCircle,
  mail_sent: FileText,
  mail_delivered: Package,
  call_made: PhoneOutgoing,
  call_received: PhoneIncoming,
  call_not_placed: PhoneOutgoing,
  note_added: StickyNote,
  stage_changed: ArrowRightCircle,
  payment_received: DollarSign,
  document_uploaded: Upload,
  task_completed: CheckSquare,
  task_created: ListPlus,
  task_updated: ListChecks,
  // W6.2b — synthetic track events mapped from the real source tables.
  offer_sent: Send,
  offer_viewed: Eye,
  offer_response: Reply,
  response_received: Inbox,
};

const eventTypeColors: Record<ActivityEventType, string> = {
  email_sent: "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/15 dark:text-acr-accent",
  email_opened: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
  email_clicked: "bg-acr-brand-soft text-acr-brand-soft-ink dark:bg-acr-brand-soft dark:text-acr-brand-soft-ink",
  email_opted_out: "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink",
  sms_sent: "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/15 dark:text-acr-accent",
  sms_delivered: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
  mail_sent: "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink",
  mail_delivered: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
  call_made: "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/15 dark:text-acr-accent",
  call_received: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
  call_not_placed: "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink",
  note_added: "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink",
  stage_changed: "bg-acr-brand-soft text-acr-brand-soft-ink dark:bg-acr-brand-soft dark:text-acr-brand-soft-ink",
  payment_received: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
  document_uploaded: "bg-muted text-muted-foreground",
  task_completed: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
  task_created: "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/15 dark:text-acr-accent",
  task_updated: "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink",
  offer_sent: "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/15 dark:text-acr-accent",
  offer_viewed: "bg-acr-brand-soft text-acr-brand-soft-ink dark:bg-acr-brand-soft dark:text-acr-brand-soft-ink",
  offer_response: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
  response_received: "bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink",
};

interface TimelineEventProps {
  event: ActivityEvent;
  /** The teammate who did it, or null when there is no name to show. */
  byName: string | null;
}

function TimelineEvent({ event, byName }: TimelineEventProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const eventType = event.eventType as ActivityEventType;
  const Icon = eventTypeIcons[eventType] || FileText;
  const colorClass = eventTypeColors[eventType] || "bg-muted text-foreground";
  const eventInfo = ACTIVITY_EVENT_TYPES[eventType];
  const eventDate = new Date(event.eventDate);
  const metadata = event.metadata as Record<string, unknown> | null;
  const hasMetadata = metadata && Object.keys(metadata).length > 0;

  return (
    <div className="flex gap-3 pb-4" data-testid={`timeline-event-${event.id}`}>
      <div className="flex flex-col items-center" aria-hidden="true">
        <div className={`flex items-center justify-center w-8 h-8 rounded-full ${colorClass}`}>
          <Icon className="w-4 h-4" />
        </div>
        <div className="w-0.5 flex-1 bg-border mt-2" />
      </div>
      <div className="flex-1 pb-2">
        <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex-1 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className={`text-xs ${colorClass}`}>
                  {eventInfo?.name || eventType}
                </Badge>
                {event.campaignId && (
                  <Badge variant="secondary" className="text-xs">
                    Campaign
                  </Badge>
                )}
              </div>
              <p className="mt-1 text-sm text-foreground" data-testid={`timeline-event-description-${event.id}`}>
                {event.description}
              </p>
              <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-muted-foreground">
                <time dateTime={eventDate.toISOString()} title={format(eventDate, "PPpp")}>
                  {relative(eventDate)}
                </time>
                {byName && (
                  <>
                    <span>by</span>
                    <span className="font-medium" data-testid={`timeline-event-by-${event.id}`}>{byName}</span>
                  </>
                )}
              </div>
            </div>
            {hasMetadata && (
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={isExpanded ? "Hide event details" : "Show event details"}
                  aria-expanded={isExpanded}
                  data-testid={`timeline-event-expand-${event.id}`}
                >
                  {isExpanded ? (
                    <ChevronUp className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="w-4 h-4" aria-hidden="true" />
                  )}
                </Button>
              </CollapsibleTrigger>
            )}
          </div>
          {hasMetadata && (
            <CollapsibleContent>
              <div 
                className="mt-2 p-2 bg-muted/50 rounded-md text-sm"
                data-testid={`timeline-event-metadata-${event.id}`}
              >
                <dl className="space-y-1">
                  {metadata && Object.entries(metadata).map(([key, value]) => {
                    if (value === undefined || value === null) return null;
                    const displayKey = key
                      .replace(/([A-Z])/g, " $1")
                      .replace(/^./, (s) => s.toUpperCase())
                      .trim();
                    let displayValue = String(value);
                    if (key === "amount" && typeof value === "number") {
                      displayValue = new Intl.NumberFormat("en-US", {
                        style: "currency",
                        currency: "USD",
                      }).format(value);
                    } else if (key === "callDuration" && typeof value === "number") {
                      const mins = Math.floor(value / 60);
                      const secs = value % 60;
                      displayValue = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
                    }
                    return (
                      <div key={key} className="flex gap-2">
                        <dt className="font-medium text-muted-foreground min-w-24">{displayKey}:</dt>
                        <dd className="text-foreground">{displayValue}</dd>
                      </div>
                    );
                  })}
                </dl>
              </div>
            </CollapsibleContent>
          )}
        </Collapsible>
      </div>
    </div>
  );
}

interface ActivityTimelineProps {
  entityType: "lead" | "property" | "deal";
  entityId: number;
  className?: string;
  /**
   * W6.2 — override the fetch URL (e.g. /api/deals/:id/track, which unions
   * events across the deal, its property, AND the seller lead into one
   * lead → mail → response → offer → close track). Without it, the default
   * single-entity timeline endpoint is used.
   */
  endpointOverride?: string;
}

export function ActivityTimeline({ entityType, entityId, className, endpointOverride }: ActivityTimelineProps) {
  const [selectedEventTypes, setSelectedEventTypes] = useState<Set<ActivityEventType>>(new Set());

  const memberName = useMemberName();

  const eventTypesParam = selectedEventTypes.size > 0
    ? `?eventTypes=${Array.from(selectedEventTypes).join(",")}`
    : "";

  const endpoint = endpointOverride ?? `/api/${entityType}s/${entityId}/timeline`;
  const { data: events = [], isLoading, error } = useQuery<ActivityEvent[]>({
    queryKey: [endpoint, Array.from(selectedEventTypes)],
    queryFn: async () => {
      const res = await fetch(`${endpoint}${eventTypesParam}`);
      if (!res.ok) throw new Error("Failed to fetch timeline");
      return res.json();
    },
  });

  const toggleEventType = (type: ActivityEventType) => {
    const newSet = new Set(selectedEventTypes);
    if (newSet.has(type)) {
      newSet.delete(type);
    } else {
      newSet.add(type);
    }
    setSelectedEventTypes(newSet);
  };

  const clearFilters = () => {
    setSelectedEventTypes(new Set());
  };

  return (
    <Card className={className} data-testid="activity-timeline">
      <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
        <CardTitle className="text-lg">Activity Timeline</CardTitle>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button 
              variant="outline" 
              size="sm"
              data-testid="timeline-filter-button"
            >
              <Filter className="w-4 h-4 mr-2" />
              Filter
              {selectedEventTypes.size > 0 && (
                <Badge variant="secondary" className="text-xs ml-2">
                  {selectedEventTypes.size}
                </Badge>
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel>Filter by Event Type</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {Object.entries(ACTIVITY_EVENT_TYPES).map(([type, info]) => (
              <DropdownMenuCheckboxItem
                key={type}
                checked={selectedEventTypes.has(type as ActivityEventType)}
                onCheckedChange={() => toggleEventType(type as ActivityEventType)}
                data-testid={`timeline-filter-${type}`}
              >
                {info.name}
              </DropdownMenuCheckboxItem>
            ))}
            {selectedEventTypes.size > 0 && (
              <>
                <DropdownMenuSeparator />
                <Button 
                  variant="ghost" 
                  size="sm" 
                  className="w-full justify-start"
                  onClick={clearFilters}
                  data-testid="timeline-clear-filters"
                >
                  Clear filters
                </Button>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div
            className="space-y-4 py-2"
            data-testid="timeline-loading"
            role="status"
            aria-busy="true"
            aria-label="Loading activity timeline"
          >
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="flex gap-3">
                <Skeleton className="w-8 h-8 rounded-full shrink-0" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-3 w-full max-w-[280px]" />
                  <Skeleton className="h-3 w-20" />
                </div>
              </div>
            ))}
            <span className="sr-only">Loading…</span>
          </div>
        ) : error ? (
          <div role="alert" className="py-8 text-center text-muted-foreground" data-testid="timeline-error">
            Couldn't load timeline. Refresh the page or try again in a moment.
          </div>
        ) : events.length === 0 ? (
          <EmptyState
            icon={Clock}
            headline="No activity yet"
            subtitle="Phone calls, emails, status changes, and notes will appear here as interactions are logged."
            // TODO(cta): timeline is a read-only log — no user action creates activity directly here
            cta={{ label: "", _noOp: true }}
          />
        ) : (
          <ScrollArea className="h-[400px] pr-4">
            <motion.ol
              variants={staggerContainer}
              initial="hidden"
              animate="visible"
              aria-label="Activity timeline"
              className="space-y-0 relative list-none p-0 m-0"
            >
              {events.map((event) => (
                <motion.li key={event.id} variants={staggerItem}>
                  <TimelineEvent event={event} byName={memberName(event.userId)} />
                </motion.li>
              ))}
            </motion.ol>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}
