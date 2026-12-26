/**
 * The customer's own support tickets, inside Help → Support.
 *
 * Tickets are a different record from the cases listed below them: Pax files
 * one when the customer asks for a person, and the problem reporter files one.
 * Pax tells the customer "you can follow it under Help → Support", so this is
 * where that has to be true: every ticket, the whole conversation, who
 * replied, and a place to answer.
 *
 * The server decides what is here. The list is the signed-in person's own
 * tickets, and the thread carries no internal notes (supportTicketView.ts).
 */
import { useState, type ReactNode } from "react";
import { BRAND_EMAIL } from "@shared/brand";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Bot, ChevronDown, ChevronRight, Headphones, Loader2, Send, Ticket, User } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatDateTime } from "@/lib/format";
import { useToast } from "@/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { QueryErrorState } from "@/components/query-error-state";
import { PaxMessageText } from "@/components/pax/PaxMessageText";

const TICKETS_KEY = "/api/support/tickets";

interface SupportTicketView {
  id: number;
  subject: string;
  description: string;
  status: string;
  inSupportQueue: boolean;
  createdAt: string | null;
}

interface TicketMessageView {
  id: number;
  role: "user" | "agent";
  agentName: string | null;
  content: string;
  actionsPerformed: Array<{ result: { pendingApproval: true; pendingActionId: number } }>;
  createdAt: string | null;
}

interface TicketThread {
  ticket: SupportTicketView;
  messages: TicketMessageView[];
}

const isDone = (status: string) => status === "resolved" || status === "closed";

function statusOf(t: SupportTicketView): { label: string; className: string } {
  if (t.inSupportQueue) return { label: "In the support queue", className: "bg-acr-brand/10 text-acr-brand border-acr-brand/20" };
  switch (t.status) {
    case "waiting_on_customer":
      return { label: "Waiting for your reply", className: "bg-acr-warn/10 text-acr-warn border-acr-warn/20" };
    case "in_progress":
      return { label: "In progress", className: "bg-acr-brand/10 text-acr-brand border-acr-brand/20" };
    case "resolved":
      return { label: "Resolved", className: "bg-acr-pos/10 text-acr-pos border-acr-pos/20" };
    case "closed":
      return { label: "Closed", className: "bg-muted/10 text-muted-foreground border-border/20" };
    default:
      return { label: "Open", className: "bg-acr-accent/10 text-acr-accent border-acr-accent/20" };
  }
}

function Message({ who, fromCustomer, at, children }: { who: string; fromCustomer: boolean; at: string | null; children: ReactNode }) {
  return (
    <li className={`flex gap-3 ${fromCustomer ? "flex-row-reverse" : ""}`}>
      <div
        className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${fromCustomer ? "bg-primary text-primary-foreground" : "bg-muted"}`}
        aria-hidden="true"
      >
        {fromCustomer ? <User className="w-4 h-4" /> : who === "Pax" ? <Bot className="w-4 h-4" /> : <Headphones className="w-4 h-4" />}
      </div>
      <div className={`min-w-0 max-w-[80%] ${fromCustomer ? "text-right" : ""}`}>
        <p className="text-xs text-muted-foreground mb-1">
          <span className="font-medium">{who}</span>
          {at ? ` · ${formatDateTime(at)}` : ""}
        </p>
        <div className={`inline-block p-3 rounded-card text-left ${fromCustomer ? "bg-primary text-primary-foreground" : "bg-muted"}`}>{children}</div>
      </div>
    </li>
  );
}

function TicketConversation({ ticketId }: { ticketId: number }) {
  const { toast } = useToast();
  const [reply, setReply] = useState("");
  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<TicketThread>({
    queryKey: [TICKETS_KEY, ticketId],
  });

  const send = useMutation({
    mutationFn: async (message: string): Promise<{ response: string | null; inSupportQueue: boolean }> => {
      const res = await apiRequest("POST", `${TICKETS_KEY}/${ticketId}/messages`, { message });
      return res.json();
    },
    onSuccess: (result) => {
      setReply("");
      // The list key is a prefix of this ticket's key, so both refresh.
      queryClient.invalidateQueries({ queryKey: [TICKETS_KEY] });
      if (result.inSupportQueue) {
        toast({
          title: "Message added to your ticket",
          description: "It is in the Eighty Chains support queue, so there is no instant answer. The reply will appear here.",
        });
      }
    },
    onError: (err: Error) => {
      toast({
        title: "Couldn't send message",
        description: `${err.message || "No message was sent"}. Your draft is still here.`,
        variant: "destructive",
      });
    },
  });

  if (isLoading) {
    return (
      <div className="space-y-3" aria-busy="true">
        <Skeleton className="h-12 w-3/5" announceText="Loading the conversation" />
        <Skeleton className="h-12 w-1/2 ml-auto" announce={false} />
      </div>
    );
  }
  if (isError || !data) {
    return (
      <QueryErrorState
        error={error}
        onRetry={() => refetch()}
        isRetrying={isRefetching}
        compact
        title="Couldn't open this ticket"
        description="The conversation is safe. This is just a display issue."
        testId={`error-support-ticket-${ticketId}`}
      />
    );
  }

  const { ticket, messages } = data;
  // Tickets from the problem reporter have no opening message on the thread;
  // show what was reported rather than an empty conversation.
  const openingOnThread = messages.some((m) => m.role === "user" && m.content === ticket.description);
  const submit = () => {
    if (!reply.trim() || send.isPending) return;
    send.mutate(reply.trim());
  };

  return (
    <div className="space-y-4">
      <ul className="space-y-4" aria-label={`Conversation on ticket #${ticket.id}`}>
        {!openingOnThread && (
          <Message who="You" fromCustomer at={ticket.createdAt}>
            <p className="text-sm whitespace-pre-wrap break-words">{ticket.description}</p>
          </Message>
        )}
        {messages.map((m) => (
          <Message key={m.id} who={m.role === "user" ? "You" : (m.agentName ?? "Eighty Chains support")} fromCustomer={m.role === "user"} at={m.createdAt}>
            <div data-testid={`ticket-message-${m.id}`}>
              {m.role === "user" ? <p className="text-sm whitespace-pre-wrap break-words">{m.content}</p> : <PaxMessageText content={m.content} />}
              {m.actionsPerformed.length > 0 && (
                <p className="text-xs mt-2">
                  Anything Pax needs you to approve is on <Link href="/today" className="underline">Today</Link>.
                </p>
              )}
            </div>
          </Message>
        ))}
      </ul>

      <form
        className="space-y-2 border-t pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Label htmlFor={`ticket-reply-${ticket.id}`}>{isDone(ticket.status) ? "Reply to reopen this ticket" : "Your reply"}</Label>
        <Textarea
          id={`ticket-reply-${ticket.id}`}
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          placeholder="Type your message…"
          rows={3}
          data-testid={`input-ticket-reply-${ticket.id}`}
        />
        <Button type="submit" className="min-h-11" disabled={!reply.trim() || send.isPending} data-testid={`button-ticket-reply-${ticket.id}`}>
          {send.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" /> : <Send className="w-4 h-4 mr-2" aria-hidden="true" />}
          {send.isPending ? "Sending…" : "Send reply"}
        </Button>
      </form>
    </div>
  );
}

export function SupportTickets() {
  const [openId, setOpenId] = useState<number | null>(null);
  const { data: tickets, isLoading, isError, error, refetch, isRefetching } = useQuery<SupportTicketView[]>({
    queryKey: [TICKETS_KEY],
  });

  // Nothing filed: the cases list below carries the empty state and its button.
  if (!isLoading && !isError && !tickets?.length) return null;

  return (
    <Card data-testid="card-support-tickets">
      <CardHeader className="pb-3">
        <CardTitle className="text-lg flex items-center gap-2">
          <Ticket className="w-5 h-5" aria-hidden="true" />
          Your tickets
        </CardTitle>
        <CardDescription>Requests Pax passed on for you, and problems you reported. Open one to read the replies and answer.</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-12 w-full" announceText="Loading your support tickets" />
            <Skeleton className="h-12 w-full" announce={false} />
          </div>
        ) : isError ? (
          <QueryErrorState
            error={error}
            onRetry={() => refetch()}
            isRetrying={isRefetching}
            compact
            title="Couldn't load your tickets"
            description={`Your tickets are safe. This is just a display issue. If it persists, email ${BRAND_EMAIL.support}.`}
            testId="error-support-tickets"
          />
        ) : (
          <ul className="divide-y">
            {tickets?.map((t) => {
              const open = openId === t.id;
              const status = statusOf(t);
              return (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => setOpenId(open ? null : t.id)}
                    aria-expanded={open}
                    aria-controls={open ? `ticket-panel-${t.id}` : undefined}
                    className="w-full min-h-11 py-3 px-2 text-left flex items-start gap-2 rounded-md hover-elevate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={`button-ticket-${t.id}`}
                  >
                    {open ? <ChevronDown className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> : <ChevronRight className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />}
                    <span className="flex-1 min-w-0">
                      <span className="block font-medium text-sm break-words">{t.subject}</span>
                      <span className="block text-xs text-muted-foreground">
                        Ticket #{t.id}
                        {t.createdAt ? ` · ${formatDateTime(t.createdAt)}` : ""}
                      </span>
                    </span>
                    <Badge variant="outline" className={`text-xs shrink-0 ${status.className}`} data-testid={`status-ticket-${t.id}`}>
                      {status.label}
                    </Badge>
                  </button>
                  {open && (
                    <div id={`ticket-panel-${t.id}`} className="px-2 pb-4 pt-2">
                      <TicketConversation ticketId={t.id} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
