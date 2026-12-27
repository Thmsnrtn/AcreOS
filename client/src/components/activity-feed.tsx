import { useQuery, useInfiniteQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { relative } from "@/lib/format";
import { 
  Mail, MailOpen, MailX, MousePointer, MessageSquare, MessageCircle,
  FileText, Package, PhoneOutgoing, PhoneIncoming, StickyNote,
  ArrowRightCircle, DollarSign, Upload, Filter, Loader2,
  Users, Building2, Briefcase, Activity, ExternalLink,
  CheckSquare, ListPlus, ListChecks, Send, Eye, Reply, Inbox
} from "lucide-react";
import { useState, useCallback, useRef, useEffect } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Link } from "wouter";
import type { ActivityEvent, ActivityEventType } from "@shared/schema";
import { ACTIVITY_EVENT_TYPES } from "@shared/constants/activity";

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

const entityTypeIcons: Record<string, typeof Users> = {
  lead: Users,
  property: Building2,
  deal: Briefcase,
};

interface ActivityFeedResponse {
  events: ActivityEvent[];
  hasMore: boolean;
  /** null for a member limited to their assigned leads. */
  total: number | null;
}

interface ActivityFeedItemProps {
  event: ActivityEvent;
}

function ActivityFeedItem({ event }: ActivityFeedItemProps) {
  const eventType = event.eventType as ActivityEventType;
  const Icon = eventTypeIcons[eventType] || FileText;
  const colorClass = eventTypeColors[eventType] || "bg-muted text-foreground";
  const eventInfo = ACTIVITY_EVENT_TYPES[eventType];
  const eventDate = new Date(event.eventDate);
  const EntityIcon = entityTypeIcons[event.entityType] || Activity;

  const getEntityLink = () => {
    switch (event.entityType) {
      case "lead":
        return `/leads/${event.entityId}`;
      case "property":
        return `/parcels/${event.entityId}`;
      case "deal":
        return `/deals/${event.entityId}`;
      default:
        return null;
    }
  };

  const entityLink = getEntityLink();

  return (
    <div 
      className="flex gap-3 p-3 border-b last:border-b-0 hover-elevate"
      data-testid={`activity-feed-item-${event.id}`}
    >
      <div className={`flex items-center justify-center w-10 h-10 rounded-full shrink-0 ${colorClass}`}>
        <Icon className="w-5 h-5" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-2 mb-1">
          <Badge variant="outline" className={`text-xs ${colorClass}`}>
            {eventInfo?.name || eventType}
          </Badge>
          <Badge variant="secondary" className="text-xs flex items-center gap-1">
            <EntityIcon className="w-3 h-3" />
            {event.entityType}
          </Badge>
        </div>
        <p 
          className="text-sm text-foreground line-clamp-2"
          data-testid={`activity-feed-description-${event.id}`}
        >
          {event.description}
        </p>
        <div className="flex flex-wrap items-center gap-2 mt-1">
          <span 
            className="text-xs text-muted-foreground"
            title={format(eventDate, "PPpp")}
          >
            {relative(eventDate)}
          </span>
          {entityLink && (
            <Button
              asChild
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              data-testid={`activity-feed-link-${event.id}`}
            >
              <Link href={entityLink}>
                <ExternalLink className="w-3 h-3 mr-1" aria-hidden="true" />
                View
              </Link>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

type EntityFilter = "all" | "lead" | "property" | "deal";

interface ActivityFeedProps {
  className?: string;
  maxHeight?: string;
  compact?: boolean;
}

export function ActivityFeed({ className, maxHeight = "500px", compact = false }: ActivityFeedProps) {
  const [selectedEventTypes, setSelectedEventTypes] = useState<Set<ActivityEventType>>(new Set());
  const [entityFilter, setEntityFilter] = useState<EntityFilter>("all");
  const observerRef = useRef<IntersectionObserver | null>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);

  const buildQueryParams = (offset: number) => {
    const params = new URLSearchParams();
    params.set("limit", "20");
    params.set("offset", String(offset));
    if (selectedEventTypes.size > 0) {
      params.set("eventTypes", Array.from(selectedEventTypes).join(","));
    }
    if (entityFilter !== "all") {
      params.set("entityType", entityFilter);
    }
    return params.toString();
  };

  const {
    data,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isLoading,
    error,
  } = useInfiniteQuery<ActivityFeedResponse>({
    queryKey: ["/api/activity", Array.from(selectedEventTypes), entityFilter],
    queryFn: async ({ pageParam = 0 }) => {
      const res = await fetch(`/api/activity?${buildQueryParams(pageParam as number)}`);
      if (!res.ok) throw new Error("Failed to fetch activity feed");
      return res.json();
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      if (!lastPage.hasMore) return undefined;
      return allPages.reduce((acc, page) => acc + page.events.length, 0);
    },
  });

  const handleObserver = useCallback(
    (entries: IntersectionObserverEntry[]) => {
      const target = entries[0];
      if (target.isIntersecting && hasNextPage && !isFetchingNextPage) {
        fetchNextPage();
      }
    },
    [fetchNextPage, hasNextPage, isFetchingNextPage]
  );

  useEffect(() => {
    const element = loadMoreRef.current;
    if (!element) return;

    observerRef.current = new IntersectionObserver(handleObserver, {
      threshold: 0.1,
    });
    observerRef.current.observe(element);

    return () => {
      if (observerRef.current) {
        observerRef.current.disconnect();
      }
    };
  }, [handleObserver]);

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
    setEntityFilter("all");
  };

  const allEvents = data?.pages.flatMap((page) => page.events) || [];
  const hasFilters = selectedEventTypes.size > 0 || entityFilter !== "all";

  return (
    <Card className={className} data-testid="activity-feed">
      <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
        <CardTitle className="text-lg flex items-center gap-2">
          <Activity className="w-5 h-5" />
          {compact ? "Activity" : "Recent Activity"}
        </CardTitle>
        <div className="flex items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="min-h-11 min-w-12 capitalize"
                data-testid="activity-feed-entity-filter"
              >
                {entityFilter === "all" ? "All" : entityFilter}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Entity Type</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {(["all", "lead", "property", "deal"] as EntityFilter[]).map((type) => (
                <DropdownMenuCheckboxItem
                  key={type}
                  checked={entityFilter === type}
                  onCheckedChange={() => setEntityFilter(type)}
                  data-testid={`activity-feed-entity-${type}`}
                >
                  {type.charAt(0).toUpperCase() + type.slice(1)}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              {/* In compact mode the visible label collapses to "", leaving a
                  button whose only content is an icon — announced as "button"
                  and nothing else. axe: button-name, critical. A static scan
                  cannot see this: the element is not size="icon", and its text
                  disappears behind a ternary rather than being absent from the
                  source. The label is unconditional so it holds in both modes. */}
              <Button 
                variant="outline" 
                size="sm"
                aria-label="Filter activity by type"
                data-testid="activity-feed-filter-button"
              >
                <Filter className="w-4 h-4 mr-2" aria-hidden="true" />
                {compact ? "" : "Filter"}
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
                  data-testid={`activity-feed-filter-${type}`}
                >
                  {info.name}
                </DropdownMenuCheckboxItem>
              ))}
              {hasFilters && (
                <>
                  <DropdownMenuSeparator />
                  <Button 
                    variant="ghost" 
                    size="sm" 
                    className="w-full justify-start"
                    onClick={clearFilters}
                    data-testid="activity-feed-clear-filters"
                  >
                    Clear all filters
                  </Button>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {isLoading ? (
          <div role="status" aria-busy="true" aria-live="polite" data-testid="activity-feed-loading">
            <span className="sr-only">Loading activity feed</span>
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex gap-3 p-3 border-b last:border-b-0">
                <Skeleton announce={false} className="w-10 h-10 rounded-full shrink-0" />
                <div className="flex-1 min-w-0 space-y-1.5">
                  <Skeleton announce={false} className="h-4 w-1/2 max-w-48" />
                  <Skeleton announce={false} className="h-3 w-3/4 max-w-64" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="py-8 text-center text-muted-foreground" data-testid="activity-feed-error">
            Failed to load activity feed
          </div>
        ) : allEvents.length === 0 ? (
          <div className="py-8 text-center text-muted-foreground" data-testid="activity-feed-empty">
            No activity recorded yet
          </div>
        ) : (
          <ScrollArea style={{ height: maxHeight }}>
            <div>
              {allEvents.map((event) => (
                <ActivityFeedItem key={event.id} event={event} />
              ))}
              <div ref={loadMoreRef} className="py-2">
                {isFetchingNextPage && (
                  <div className="flex items-center justify-center">
                    <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                  </div>
                )}
              </div>
            </div>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}
