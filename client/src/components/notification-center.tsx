import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import { useAuth } from "@/hooks/use-auth";
import { useWebSocketChannel } from "@/hooks/use-websocket-channel";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { QueryErrorState } from "@/components/query-error-state";
import { 
  Bell, 
  CheckCircle2, 
  AlertCircle,
  Clock,
  UserPlus,
  DollarSign,
  MessageSquare,
  Workflow,
  AlertTriangle,
  CheckCheck
} from "lucide-react";
import { format } from "date-fns";
import { relative } from "@/lib/format";
import { Link } from "wouter";
import type { Notification } from "@shared/schema";

const notificationIcons: Record<string, any> = {
  task_assigned: UserPlus,
  task_due: Clock,
  task_overdue: AlertTriangle,
  deal_update: CheckCircle2,
  deal_stage_changed: Workflow,
  payment_received: DollarSign,
  payment_missed: AlertCircle,
  lead_response: MessageSquare,
  lead_assigned: UserPlus,
  team_mention: MessageSquare,
  automation_triggered: Workflow,
  system_alert: AlertTriangle,
  // v3: Agent action notification types
  agent_action_completed: CheckCircle2,
  agent_decision_made: Workflow,
  trust_promotion: CheckCheck,
  agent_proactive: Workflow,
};

const notificationColors: Record<string, string> = {
  task_assigned: "text-acr-accent",
  task_due: "text-acr-warn",
  task_overdue: "text-acr-neg",
  deal_update: "text-acr-pos",
  deal_stage_changed: "text-acr-brand",
  payment_received: "text-acr-pos",
  payment_missed: "text-acr-neg",
  lead_response: "text-acr-accent",
  lead_assigned: "text-acr-accent",
  team_mention: "text-acr-brand",
  automation_triggered: "text-acr-warn",
  system_alert: "text-acr-neg",
  // v3: Agent action colors
  agent_action_completed: "text-acr-pos",
  agent_decision_made: "text-acr-accent",
  trust_promotion: "text-acr-warn",
  agent_proactive: "text-acr-brand",
};

export function NotificationCenter() {
  const [isOpen, setIsOpen] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const { user } = useAuth();

  const { data: allNotifications, isLoadingError, error, refetch } = useQuery<Notification[]>({
    queryKey: ["/api/notifications"],
  });

  const notifications = unreadOnly
    ? allNotifications?.filter((n) => !n.isRead)
    : allNotifications;

  const { data: countData } = useQuery<{ count: number }>({
    queryKey: ["/api/notifications/count"],
    // Cohesion Wave-1: WebSocket is now the primary delivery path (see the
    // user-channel subscription below). The poll is retained purely as a
    // belt-and-suspenders fallback for when the socket is disconnected, so
    // it drops from 30s to a long 5-min safety interval.
    refetchInterval: 300000,
  });

  // Live notifications: the server publishes `notification.new` to the
  // recipient's own `user:{id}` channel the moment a row is created. On
  // receipt we refetch the list + count so the badge updates instantly.
  // Strictly user-scoped — a socket only ever receives its own user channel,
  // so another user's notification can never land here.
  useWebSocketChannel(
    user?.id ? `user:${user.id}` : "",
    (event) => {
      if (event.type !== "notification.new") return;
      queryClient.invalidateQueries({ queryKey: ["/api/notifications"] });
      queryClient.invalidateQueries({ queryKey: ["/api/notifications/count"] });
    },
  );

  // Optimistic — the notification dropdown should reflect `isRead: true`
  // instantly when the user taps a row, even on cellular. Factory snapshots
  // the cached lists and rolls back on server reject.
  const markReadMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: async ({ id }) => {
      const response = await apiRequest("PUT", `/api/notifications/${id}/read`);
      return response.json();
    },
    listKeys: [["/api/notifications"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ isRead: true }),
    extraInvalidateKeys: [["/api/notifications/count"]],
  });

  const markAllReadMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("PUT", "/api/notifications/read-all");
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/notifications"] });
      queryClient.invalidateQueries({ queryKey: ["/api/notifications/count"] });
    },
  });

  const unreadCount = countData?.count || 0;

  const handleNotificationClick = (notification: Notification) => {
    if (!notification.isRead) {
      markReadMutation.mutate({ id: notification.id });
    }
    setIsOpen(false);
  };

  const getEntityLink = (notification: Notification): string | null => {
    // A notice that says where it opens is taken at its word, inside this app only.
    const actionUrl = (notification.metadata as { actionUrl?: unknown } | null)?.actionUrl;
    if (typeof actionUrl === "string" && /^\/(?![/\\])/.test(actionUrl)) return actionUrl;

    if (!notification.entityType || !notification.entityId) return null;

    // A notice's record number is always one of the lender's own loans (a bought
    // note has no number), and those open on the Finance page.
    if (notification.entityType === "note") return `/finance?note=${notification.entityId}`;

    const links: Record<string, string> = {
      lead: `/leads`,
      property: `/properties`,
      deal: `/deals`,
      task: `/tasks`,
      payment: `/finance`,
    };
    
    return links[notification.entityType] || null;
  };

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative"
          aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : "Notifications"}
          aria-haspopup="dialog"
          aria-expanded={isOpen}
          data-testid="button-notifications"
        >
          <Bell className="w-5 h-5" aria-hidden="true" />
          {unreadCount > 0 && (
            <Badge
              variant="destructive"
              className="absolute -top-1 -right-1 h-5 min-w-5 flex items-center justify-center p-0 text-xs"
              data-testid="badge-notification-count"
              aria-hidden="true"
            >
              {unreadCount > 99 ? "99+" : unreadCount}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-0" align="end">
        <div className="flex items-center justify-between p-3 border-b">
          <h4 className="font-semibold">Notifications</h4>
          <div className="flex items-center gap-1">
            <Button
              variant={unreadOnly ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setUnreadOnly((v) => !v)}
              className="h-7 text-xs"
              aria-pressed={unreadOnly}
              data-testid="button-unread-only"
            >
              {unreadOnly ? "All" : `Unread${unreadCount > 0 ? ` (${unreadCount})` : ""}`}
            </Button>
            {unreadCount > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => markAllReadMutation.mutate()}
                disabled={markAllReadMutation.isPending}
                className="h-7 text-xs"
                data-testid="button-mark-all-read"
                aria-label={`Mark all ${unreadCount} notifications as read`}
              >
                <CheckCheck className="w-4 h-4 mr-1" aria-hidden="true" />
                Mark all
              </Button>
            )}
          </div>
        </div>
        
        <ScrollArea className="h-80">
          {notifications && notifications.length > 0 ? (
            <ul className="divide-y list-none p-0 m-0" aria-label="Notifications list">
              {notifications.map((notification) => {
                const Icon = notificationIcons[notification.type] || Bell;
                const colorClass = notificationColors[notification.type] || "text-muted-foreground";
                const link = getEntityLink(notification);

                const content = (
                  <div
                    className={`p-3 cursor-pointer transition-colors ${
                      notification.isRead ? "bg-background" : "bg-muted/30"
                    } hover:bg-muted/50`}
                    onClick={() => handleNotificationClick(notification)}
                    data-testid={`notification-item-${notification.id}`}
                  >
                    <div className="flex gap-3">
                      <div className={`flex-shrink-0 ${colorClass}`}>
                        <Icon className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className={`text-sm ${notification.isRead ? "" : "font-medium"}`}>
                          {notification.title}
                        </p>
                        {notification.message && (
                          <p className="text-xs text-muted-foreground line-clamp-2 mt-1">
                            {notification.message}
                          </p>
                        )}
                        <p className="text-xs text-muted-foreground mt-1">
                          {notification.createdAt && relative(notification.createdAt)}
                        </p>
                      </div>
                      {!notification.isRead && (
                        <div className="flex-shrink-0">
                          <div className="w-2 h-2 rounded-full bg-primary" aria-hidden="true" />
                          <span className="sr-only">Unread</span>
                        </div>
                      )}
                    </div>
                  </div>
                );

                if (link) {
                  return (
                    <li key={notification.id}>
                      <Link href={link}>{content}</Link>
                    </li>
                  );
                }

                return <li key={notification.id}>{content}</li>;
              })}
            </ul>
          ) : isLoadingError ? (
            <QueryErrorState
              compact
              error={error}
              onRetry={() => void refetch()}
              title="Couldn't load your notifications"
              testId="error-state-notifications"
            />
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center px-4">
              <Bell className="w-10 h-10 text-muted-foreground mb-3" aria-hidden="true" />
              <p className="text-sm font-medium">No notifications</p>
              <p className="text-xs text-muted-foreground">You're all caught up!</p>
            </div>
          )}
        </ScrollArea>
        
        <div className="p-2 border-t">
          <Button asChild variant="ghost" className="w-full justify-center" size="sm">
            <Link href="/activity">View all activity</Link>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
