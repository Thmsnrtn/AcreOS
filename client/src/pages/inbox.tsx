import { DoorHeading, doorDataState } from "@/components/door-heading";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import DOMPurify from "isomorphic-dompurify";
import { ErrorBoundary } from "@/components/error-boundary";
import { Sidebar, useSidebarCollapsed } from "@/components/layout-sidebar";
import "./today.css";
import { useQuery, useQueries, useMutation } from "@tanstack/react-query";
import { ApiError, queryClient, apiRequest, generateIdempotencyKey } from "@/lib/queryClient";
import { refusalMessage } from "@/lib/error-utils";
import { plainTextToHtml } from "@shared/outreach/plainTextHtml";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import { useToast } from "@/hooks/use-toast";
import { useDrafts } from "@/hooks/use-drafts";
import { useState, useMemo, useEffect, useRef } from "react";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useScrollRestoration } from "@/hooks/use-scroll-restoration";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { InboxMessage, Lead, Conversation, Message } from "@shared/schema";
import { format, isToday, isThisWeek } from "date-fns";
import { ProviderReadinessBanner, ProviderStatusIndicator } from "@/components/provider-readiness-banner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, ClearedEmpty, EmptyFilter } from "@/components/empty-state";
import { ListSkeleton } from "@/components/list-skeleton";
import { ContentReveal } from "@/components/ContentReveal";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import {
  Search,
  Mail,
  Star,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Send,
  MailOpen,
  Loader2,
  User,
  ExternalLink,
  MessageSquare,
  Phone,
  Sparkles,
  RefreshCw,
  Users,
} from "lucide-react";
import { Link } from "wouter";
import { Verbs } from "@/lib/labels";
import { TeamChatPanel } from "@/components/team-chat-panel";
import { NativeMailPanel } from "@/components/native-mail-panel";
import { usePaxNeedsYouCount } from "@/hooks/usePaxNeedsYou";
import { PAX_LABELS } from "@shared/pax-glossary-core";

type ChannelFilter = "all" | "email" | "sms" | "team" | "mail";
type StatusFilter = "all" | "unread" | "starred" | "archived";

type UnifiedItem = {
  type: "email";
  data: InboxMessage;
  timestamp: Date;
} | {
  type: "sms";
  data: Conversation;
  timestamp: Date;
};

/**
 * One key for the words being sent. Pressing Send again with the same words
 * carries the same key, so a first try that did go out is not sent twice.
 */
type SendKey = { key: string; text: string };
const keyFor = (held: SendKey | null, text: string): SendKey =>
  held?.text === text ? held : { key: generateIdempotencyKey(), text };
/** The request left and no answer came back (or only a broken one): it may have been sent. */
const answerNeverCame = (error: unknown) => !(error instanceof ApiError) || error.status >= 500;
const NOT_HEARD = { title: "We didn't hear back", variant: "destructive" } as const;

/** An unsent email reply, and what is still being done for it. */
type ReplyDraft = {
  text: string;
  open: boolean;
  /** Shown above the text while it is Pax's own words; null once edited. */
  attribution: string | null;
  error: string | null;
  autoDrafted: boolean;
  drafting: boolean;
  sending: boolean;
  sendKey: SendKey | null;
  /** A try that may have gone out: asks before sending the same words again. */
  maybeSent: boolean;
};
const EMPTY_REPLY: ReplyDraft = { text: "", open: false, attribution: null, error: null, autoDrafted: false, drafting: false, sending: false, sendKey: null, maybeSent: false };

/** An unsent text message. */
type TextDraft = { text: string; sending: boolean; sendKey: SendKey | null };
const EMPTY_TEXT: TextDraft = { text: "", sending: false, sendKey: null };

function getInitials(name?: string | null, email?: string | null): string {
  if (name) {
    const parts = name.split(" ");
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    return name.slice(0, 2).toUpperCase();
  }
  if (email) {
    return email.slice(0, 2).toUpperCase();
  }
  return "??";
}

function formatMessageDate(date: Date | string | null): string {
  if (!date) return "";
  const d = new Date(date);
  const now = new Date();
  const diffDays = Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
  
  if (diffDays === 0) {
    return format(d, "h:mm a");
  } else if (diffDays === 1) {
    return "Yesterday";
  } else if (diffDays < 7) {
    return format(d, "EEEE");
  } else {
    return format(d, "MMM d");
  }
}

function ChannelBadge({ channel }: { channel: "email" | "sms" }) {
  if (channel === "sms") {
    return (
      <Badge variant="outline" className="text-xs flex items-center gap-1" data-testid="badge-channel-sms">
        <Phone className="h-3 w-3" aria-hidden="true" />
        SMS
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="text-xs flex items-center gap-1" data-testid="badge-channel-email">
      <Mail className="h-3 w-3" aria-hidden="true" />
      Email
    </Badge>
  );
}

function handleRowKeyDown(e: React.KeyboardEvent, onSelect: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    onSelect();
  }
}

/**
 * Brings one archived email back to the inbox. The Archived tab had no way
 * out: the archive dialog promised one that no button or route provided.
 */
function useRestoreEmail(onRestored?: () => void) {
  return useOptimisticUpdate<{ id: number }>({
    mutationFn: async ({ id }) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/unarchive`);
      return res.json();
    },
    listKeys: [["/api/inbox"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ isArchived: false }),
    extraInvalidateKeys: [["/api/inbox/unread-count"], ["/api/inbox/unified"]],
    successToast: { title: "Message restored", description: "It is back in your inbox." },
  }, {
    onSuccess: () => onRestored?.(),
  });
}

function EmailMessageRow({
  message,
  isSelected,
  onSelect,
  leadName,
  onArchive,
}: {
  message: InboxMessage;
  isSelected: boolean;
  onSelect: () => void;
  leadName?: string;
  onArchive?: () => void;
}) {
  const { toast } = useToast();
  // Hand-rolled snapshot/rollback collapsed to the shared factory. Optimistic
  // toggle: flip isStarred across every cached inbox list immediately.
  const starMutation = useOptimisticUpdate<{ id: number; isStarred: boolean }>({
    mutationFn: async ({ id }) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/star`);
      return res.json();
    },
    listKeys: [["/api/inbox"]],
    extraInvalidateKeys: [["/api/inbox/unified"]],
    getId: ({ id }) => id,
    buildPatch: ({ isStarred }) => ({ isStarred: !isStarred }),
    successToast: false,
  });

  const archiveMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: async ({ id }) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/archive`);
      return res.json();
    },
    listKeys: [["/api/inbox"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ isArchived: true }),
    extraInvalidateKeys: [["/api/inbox/unread-count"], ["/api/inbox/unified"]],
    successToast: { title: "Archived", description: "Moved to archive." },
  }, {
    onSuccess: () => onArchive?.(),
  });
  const restoreMutation = useRestoreEmail(onArchive);
  const movePending = archiveMutation.isPending || restoreMutation.isPending;

  const senderLabel = message.senderName || message.senderEmail || "Unknown sender";
  const subjectLabel = message.subject || "(No subject)";


  return (
    // The row itself is not a button: it holds the star and archive buttons,
    // and a button inside a button is invisible to screen readers (axe
    // nested-interactive). The open-the-message target is the inner button;
    // the row keeps a mouse click on its padding for convenience.
    <div
      data-testid={`inbox-message-row-${message.id}`}
      onClick={onSelect}
      className={`group flex items-start gap-3 p-3 cursor-pointer border-b transition-colors ${
        isSelected
          ? "bg-[color:var(--acr-brand-soft)]"
          : message.isRead
            ? "hover:bg-[color:var(--acr-surface-2)]"
            : "bg-acr-brand-soft/30 hover:bg-acr-brand-soft/50"
      }`}
    >
      <button
        type="button"
        data-testid={`button-open-email-${message.id}`}

        aria-current={isSelected ? "true" : undefined}
        onClick={(e) => {
          e.stopPropagation();
          onSelect();
        }}
        className="flex flex-1 min-w-0 items-start gap-3 text-left rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
      <Avatar className="h-9 w-9 flex-shrink-0">
        <AvatarFallback className="text-xs">
          {getInitials(message.senderName, message.senderEmail)}
        </AvatarFallback>
      </Avatar>

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          {/* Unread: --acr-ink (primary weight). Read: --acr-ink-2 (secondary). */}
          <span className={`text-sm truncate ${!message.isRead ? "font-semibold text-[color:var(--acr-ink)]" : "text-[color:var(--acr-ink-2)]"}`}>
            {senderLabel}
          </span>
          <span className="text-xs text-[color:var(--acr-ink-3)] flex-shrink-0 tabular-nums">
            {formatMessageDate(message.receivedAt)}
          </span>
        </div>

        <div className={`text-sm truncate ${!message.isRead ? "font-medium text-[color:var(--acr-ink)]" : "text-[color:var(--acr-ink-3)]"}`}>
          {subjectLabel}
        </div>

        <div className="flex items-center gap-2 mt-1 flex-wrap">
          <ChannelBadge channel="email" />
          {leadName && (
            <Badge variant="secondary" className="text-xs">
              {leadName}
            </Badge>
          )}
          {!message.isRead && (
            // Semantic unread dot uses --acr-brand (not --primary) to stay
            // theme-coherent. Aria-hidden: it carries no text of its own.
            // The row name now comes from its visible content.
            <span className="w-2 h-2 rounded-full bg-[color:var(--acr-brand)] flex-shrink-0" aria-hidden="true" />
          )}
        </div>
      </div>
      </button>

      {/* Fast-action row — visible on group-hover (desktop) or when row
          has focus (keyboard). On touch devices (which never fire hover)
          [@media(hover:none)]:opacity-60 keeps star + archive reachable
          since the inbox does not yet have a swipe affordance. Same
          touch-escape pattern as the Pax delete-conversation button
          (contract test #4). Touch targets bumped to 44 (iOS HIG). */}
      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-60 transition-opacity">
        <Button
          size="icon"
          variant="ghost"
          data-testid={`button-star-email-${message.id}`}
          onClick={(e) => {
            e.stopPropagation();
            starMutation.mutate({ id: message.id, isStarred: !!message.isStarred });
          }}
          disabled={starMutation.isPending}
          className={`min-h-11 min-w-11 pointer-fine:sm:h-7 pointer-fine:sm:w-7 pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 ${message.isStarred ? "text-[color:var(--acr-warn)]" : "text-[color:var(--acr-ink-3)]"}`}
          aria-label={message.isStarred ? `Unstar email from ${senderLabel}` : `Star email from ${senderLabel}`}
        >
          <Star className={`h-4 w-4 sm:h-3.5 sm:w-3.5 ${message.isStarred ? "fill-current" : ""}`} aria-hidden="true" />
        </Button>
        {onArchive && (
          <Button
            size="icon"
            variant="ghost"
            data-testid={`button-quick-${message.isArchived ? "restore" : "archive"}-email-${message.id}`}
            onClick={(e) => {
              e.stopPropagation();
              (message.isArchived ? restoreMutation : archiveMutation).mutate({ id: message.id });
            }}
            disabled={movePending}
            className="min-h-11 min-w-11 pointer-fine:sm:h-7 pointer-fine:sm:w-7 pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 text-[color:var(--acr-ink-3)]"
            aria-label={`${message.isArchived ? Verbs.RESTORE : Verbs.ARCHIVE} email from ${senderLabel}`}
          >
            {message.isArchived ? (
              <ArchiveRestore className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
            ) : (
              <Archive className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
            )}
          </Button>
        )}
      </div>
    </div>
  );
}

function SMSConversationRow({
  conversation,
  isSelected,
  onSelect,
  lead
}: {
  conversation: Conversation;
  isSelected: boolean;
  onSelect: () => void;
  lead?: Lead;
}) {
  const leadName = lead ? `${lead.firstName} ${lead.lastName}` : undefined;
  const contactLabel = leadName || lead?.phone || "Unknown";


  return (
    <div
      data-testid={`sms-conversation-row-${conversation.id}`}
      role="button"
      tabIndex={0}

      aria-current={isSelected ? "true" : undefined}
      onClick={onSelect}
      onKeyDown={(e) => handleRowKeyDown(e, onSelect)}
      className={`flex items-start gap-3 p-3 cursor-pointer border-b transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
        isSelected
          ? "bg-[color:var(--acr-brand-soft)]"
          : "hover:bg-[color:var(--acr-surface-2)]"
      }`}
    >
      <Avatar className="h-9 w-9 flex-shrink-0">
        <AvatarFallback className="text-xs">
          {getInitials(leadName, lead?.phone)}
        </AvatarFallback>
      </Avatar>

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm truncate font-medium text-[color:var(--acr-ink)]">
            {contactLabel}
          </span>
          <span className="text-xs text-[color:var(--acr-ink-3)] flex-shrink-0 tabular-nums">
            {formatMessageDate(conversation.lastMessageAt)}
          </span>
        </div>

        <div className="flex items-center gap-2 mt-1 flex-wrap">
          <ChannelBadge channel="sms" />
          {lead?.phone && (
            <Badge variant="secondary" className="text-xs tabular-nums">
              {lead.phone}
            </Badge>
          )}
        </div>
      </div>
    </div>
  );
}

function EmailMessageDetail({ 
  message,
  lead,
  draft,
  changeDraft,
  onBack
}: { 
  message: InboxMessage;
  lead?: Lead;
  /** This message's own unsent reply. Held by the page, never by the pane. */
  draft: ReplyDraft;
  changeDraft: (update: (draft: ReplyDraft) => ReplyDraft) => void;
  onBack: () => void;
}) {
  const { toast } = useToast();
  const { text: replyText, open: showReply, attribution: paxAttribution, error: draftError } = draft;
  const [pendingArchive, setPendingArchive] = useState(false);

  // allow-no-invalidation: the AI draft lands in this message's own unsent reply
  const draftReplyMutation = useMutation({
    mutationFn: async (textThen: string) => {
      const res = await apiRequest("POST", "/api/ai/draft-reply", {
        messageId: message.id,
        priorDraft: textThen || undefined,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.message || "Couldn't draft a reply");
      }
      return res.json() as Promise<{ draft: string; attribution: string; model: string }>;
    },
    onMutate: () => changeDraft((d) => ({ ...d, drafting: true, error: null })),
    onSuccess: (data, textThen) => changeDraft((d) => ({
      ...d,
      drafting: false,
      // Words typed while Pax was writing are the person's: they stay.
      ...(d.text === textThen ? { text: data.draft, attribution: data.attribution } : {}),
    })),
    onError: (err) => changeDraft((d) => ({
      ...d,
      drafting: false,
      error: err instanceof Error ? err.message : "Couldn't draft a reply",
    })),
  });

  // Auto-trigger a draft the first time the user opens the reply panel.
  // Subsequent opens (e.g. after Cancel + Reply) don't re-trigger so the
  // user's prior draft is preserved.
  useEffect(() => {
    if (draft.open && !draft.autoDrafted && !draft.text && !draft.drafting) {
      changeDraft((d) => ({ ...d, autoDrafted: true }));
      draftReplyMutation.mutate("");
    }
  }, [draft, changeDraft, draftReplyMutation]);

  // Mark-read / mark-unread / star / archive on a single message — all
  // four are pure optimistic flips. Factory snapshots every cached inbox
  // list and the unread-count cache so rollback restores correctly.
  const markReadMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: async ({ id }) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/read`);
      return res.json();
    },
    listKeys: [["/api/inbox"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ isRead: true }),
    extraInvalidateKeys: [["/api/inbox/unread-count"], ["/api/inbox/unified"]],
    successToast: false,
  });

  const markUnreadMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: async ({ id }) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/unread`);
      return res.json();
    },
    listKeys: [["/api/inbox"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ isRead: false }),
    extraInvalidateKeys: [["/api/inbox/unread-count"], ["/api/inbox/unified"]],
    successToast: false,
  });

  const starMutation = useOptimisticUpdate<{ id: number; isStarred: boolean }>({
    mutationFn: async ({ id }) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/star`);
      return res.json();
    },
    listKeys: [["/api/inbox"]],
    extraInvalidateKeys: [["/api/inbox/unified"]],
    getId: ({ id }) => id,
    buildPatch: ({ isStarred }) => ({ isStarred: !isStarred }),
    successToast: false,
  });

  const archiveMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: async ({ id }) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/archive`);
      return res.json();
    },
    listKeys: [["/api/inbox"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ isArchived: true }),
    extraInvalidateKeys: [["/api/inbox/unread-count"], ["/api/inbox/unified"]],
    successToast: { title: "Message archived", description: "The message has been moved to archive." },
  }, {
    onSuccess: () => onBack(),
  });
  const restoreMutation = useRestoreEmail(onBack);

  const sendReplyMutation = useMutation({
    mutationFn: async (sendKey: SendKey) => {
      const res = await apiRequest("POST", "/api/send-email", {
        to: message.senderEmail,
        subject: `Re: ${message.subject || "(No subject)"}`,
        text: sendKey.text,
        html: plainTextToHtml(sendKey.text),
        inReplyToMessageId: message.messageId,
        // The lead this reply belongs to: their next answer comes back to them.
        leadId: message.leadId ?? undefined,
      }, { idempotencyKey: sendKey.key });
      return res.json();
    },
    onMutate: (sendKey) => changeDraft((d) => ({ ...d, sending: true, sendKey, maybeSent: false })),
    onSettled: () => {
      if (message.leadId) queryClient.invalidateQueries({ queryKey: [`/api/leads/${message.leadId}/emails`] });
    },
    onSuccess: () => {
      toast({
        title: "Reply sent",
        description: "Your reply has been sent successfully.",
      });
      changeDraft(() => ({ ...EMPTY_REPLY, autoDrafted: true }));
    },
    onError: (error: Error) => {
      const maybeSent = error instanceof ApiError && error.status === 409;
      changeDraft((d) => ({ ...d, sending: false, maybeSent }));
      if (maybeSent) return;
      if (answerNeverCame(error)) {
        toast({ ...NOT_HEARD, description: "Your reply may have been sent. Your draft is still here. Press Send again to check: it won't go out twice." });
        return;
      }
      toast({
        title: "Couldn't send reply",
        description: `${refusalMessage(error)} Your draft is still here.`,
        variant: "destructive",
      });
    },
  });

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 p-4 border-b flex-wrap">
        <Button
          size="icon"
          variant="ghost"
          onClick={onBack}
          className="md:hidden"
          aria-label="Back to inbox"
          data-testid="button-back-to-list"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        </Button>

        <div className="flex items-center gap-2 flex-wrap flex-1">
          <ChannelBadge channel="email" />
          <Button
            size="sm"
            variant="outline"
            onClick={() => message.isRead ? markUnreadMutation.mutate({ id: message.id }) : markReadMutation.mutate({ id: message.id })}
            disabled={markReadMutation.isPending || markUnreadMutation.isPending}
            data-testid="button-toggle-read"
            aria-pressed={!message.isRead}
          >
            {markReadMutation.isPending || markUnreadMutation.isPending ? (
              <Loader2 className="h-4 w-4 mr-1 animate-spin" aria-hidden="true" />
            ) : message.isRead ? (
              <Mail className="h-4 w-4 mr-1" aria-hidden="true" />
            ) : (
              <MailOpen className="h-4 w-4 mr-1" aria-hidden="true" />
            )}
            {message.isRead ? "Mark unread" : "Mark read"}
          </Button>

          <Button
            size="sm"
            variant="outline"
            onClick={() => starMutation.mutate({ id: message.id, isStarred: !!message.isStarred })}
            disabled={starMutation.isPending}
            data-testid="button-star-message"
            aria-pressed={!!message.isStarred}
            className={message.isStarred ? "text-acr-warn" : ""}
          >
            <Star className={`h-4 w-4 mr-1 ${message.isStarred ? "fill-current" : ""}`} aria-hidden="true" />
            {message.isStarred ? "Unstar" : "Star"}
          </Button>

          {message.isArchived ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => restoreMutation.mutate({ id: message.id })}
              disabled={restoreMutation.isPending}
              data-testid="button-restore-message"
              aria-label={`${Verbs.RESTORE} email: ${message.subject || "(No subject)"}`}
            >
              {restoreMutation.isPending ? (
                <Loader2 className="h-4 w-4 mr-1 animate-spin" aria-hidden="true" />
              ) : (
                <ArchiveRestore className="h-4 w-4 mr-1" aria-hidden="true" />
              )}
              {Verbs.RESTORE}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setPendingArchive(true)}
              disabled={archiveMutation.isPending}
              data-testid="button-archive-message"
              aria-label={`Archive email: ${message.subject || "(No subject)"}`}
            >
              {archiveMutation.isPending ? (
                <Loader2 className="h-4 w-4 mr-1 animate-spin" aria-hidden="true" />
              ) : (
                <Archive className="h-4 w-4 mr-1" aria-hidden="true" />
              )}
              {Verbs.ARCHIVE}
            </Button>
          )}

          <Button
            size="sm"
            onClick={() => changeDraft((d) => ({ ...d, open: !d.open }))}
            data-testid="button-reply"
            aria-expanded={showReply}
            aria-controls="inbox-reply-panel"
            data-tour="inbox-ai-draft"
          >
            <Send className="h-4 w-4 mr-1" aria-hidden="true" />
            Reply
          </Button>
        </div>
      </div>

      <ScrollArea className="flex-1">
        <div className="p-4 space-y-4">
          <div className="flex items-start gap-3">
            <Avatar className="h-10 w-10">
              <AvatarFallback>
                {getInitials(message.senderName, message.senderEmail)}
              </AvatarFallback>
            </Avatar>
            
            <div className="flex-1">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <div className="font-medium">
                    {message.senderName || message.senderEmail}
                  </div>
                  {message.senderEmail && (
                    <a
                      href={`mailto:${message.senderEmail}`}
                      className="text-sm text-muted-foreground hover:underline"
                    >
                      {message.senderEmail}
                    </a>
                  )}
                </div>
                <div className="text-sm text-muted-foreground tabular-nums">
                  {message.receivedAt && (
                    <time dateTime={new Date(message.receivedAt).toISOString()}>
                      {format(new Date(message.receivedAt), "PPpp")}
                    </time>
                  )}
                </div>
              </div>

              {lead && (
                <Link
                  href={`/leads/${lead.id}`}
                  className="inline-flex items-center gap-1 mt-2 text-sm text-primary hover:underline focus-visible:underline"
                  data-testid="link-to-lead"
                  aria-label={`View lead ${lead.firstName} ${lead.lastName}`}
                >
                  <User className="h-3 w-3" aria-hidden="true" />
                  {lead.firstName} {lead.lastName}
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </Link>
              )}
            </div>
          </div>

          <div className="border-t pt-4">
            {/* Subject line sits at subsection level — it heads the message body,
                not a page section. text-section-h2 (18px/500) is the right tier. */}
            <h2 className="text-section-h2 mb-4">
              {message.subject || "(No subject)"}
            </h2>
            
            {message.bodyHtml ? (
              <div 
                className="prose prose-sm dark:prose-invert max-w-none"
                dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(message.bodyHtml) }}
              />
            ) : (
              <div className="whitespace-pre-wrap text-sm">
                {message.bodyText || "(No content)"}
              </div>
            )}
          </div>

          {showReply && (
            <Card className="mt-4 rounded-card" id="inbox-reply-panel">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-sm">Reply to {message.senderName || message.senderEmail}</CardTitle>
                  <ProviderStatusIndicator channel="email" />
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <ProviderReadinessBanner channel="email" compact />

                {/* Pax draft attribution — only shown after the autodraft
                    lands. User can keep the draft, edit it, or regenerate. */}
                {paxAttribution && !draft.drafting && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-md bg-acr-brand-soft text-acr-brand-soft-ink text-xs">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                      {paxAttribution}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs hover:bg-acr-brand/15"
                      onClick={() => draftReplyMutation.mutate(replyText)}
                      disabled={draft.drafting}
                      data-testid="button-regenerate-draft"
                      aria-label="Regenerate Pax draft"
                    >
                      <RefreshCw className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                      Regenerate
                    </Button>
                  </div>
                )}

                {paxAttribution && <RequiredDisclaimer type="ai" />}

                {draft.drafting && !replyText && (
                  <div className="flex items-center gap-2 px-3 py-2 rounded-md bg-muted text-muted-foreground text-xs">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    Pax is drafting a reply…
                  </div>
                )}

                {draftError && !replyText && (
                  <p className="text-xs text-acr-warn">
                    {draftError}. You can still write a reply manually below.
                  </p>
                )}

                <Textarea
                  placeholder="Type your reply…"
                  aria-label="Reply message"
                  value={replyText}
                  onChange={(e) => {
                    // Once the user edits, the draft is theirs — drop the Pax
                    // attribution so they don't feel like they're sending an
                    // AI reply when in fact they reshaped it.
                    const text = e.target.value;
                    changeDraft((d) => ({ ...d, text, attribution: null }));
                  }}
                  rows={5}
                  autoCapitalize="sentences"
                  data-testid="input-reply-text"
                />
                <div className="flex justify-end gap-2">
                  <Button
                    variant="outline"
                    onClick={() => changeDraft((d) => ({ ...EMPTY_REPLY, drafting: d.drafting, sending: d.sending }))}
                    data-testid="button-cancel-reply"
                  >
                    {Verbs.CANCEL}
                  </Button>
                  <Button
                    onClick={() => sendReplyMutation.mutate(keyFor(draft.sendKey, replyText))}
                    disabled={!replyText.trim() || draft.sending}
                    data-testid="button-send-reply"
                  >
                    {draft.sending ? (
                      <Loader2 className="h-4 w-4 mr-1 animate-spin" aria-hidden="true" />
                    ) : (
                      <Send className="h-4 w-4 mr-1" aria-hidden="true" />
                    )}
                    Send
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </ScrollArea>

      <ConfirmDialog
        open={pendingArchive}
        onOpenChange={(open) => { if (!open) setPendingArchive(false); }}
        title={`Archive email: "${message.subject || "(No subject)"}"?`}
        description={`The email moves to your Archived tab. To bring it back, open it there and choose ${Verbs.RESTORE}. Nothing is deleted.`}
        confirmLabel="Archive email"
        onConfirm={() => {
          archiveMutation.mutate({ id: message.id });
          setPendingArchive(false);
        }}
        isLoading={archiveMutation.isPending}
      />
      <ConfirmDialog
        open={draft.maybeSent}
        onOpenChange={(open) => { if (!open) changeDraft((d) => ({ ...d, maybeSent: false })); }}
        title="Send it again?"
        description={`Your reply may already have reached ${message.senderEmail}, and we can't tell. If it did, sending again means they get it twice.`}
        confirmLabel="Send again"
        variant="default"
        onConfirm={() => sendReplyMutation.mutate(keyFor(null, replyText))}
      />
    </div>
  );
}

function SMSConversationDetail({ 
  conversation,
  lead,
  draft,
  changeDraft,
  onBack
}: { 
  conversation: Conversation;
  lead?: Lead;
  /** This conversation's own unsent text. Held by the page, never by the pane. */
  draft: TextDraft;
  changeDraft: (update: (draft: TextDraft) => TextDraft) => void;
  onBack: () => void;
}) {
  const { toast } = useToast();
  const newMessage = draft.text;

  const { data: messages = [], isLoading: isLoadingMessages, isError: isMessagesError, error: messagesError, isFetching: isMessagesFetching, refetch: refetchMessages } = useQuery<Message[]>({
    queryKey: ["/api/conversations", conversation.id, "messages"],
  });

  useEffect(() => {
    if (isMessagesError) {
      toast({
        title: "Couldn't load messages",
        description: "Check your connection and try again.",
        variant: "destructive",
      });
    }
  }, [isMessagesError, toast]);

  const sendSmsMutation = useMutation({
    mutationFn: async (sendKey: SendKey) => {
      if (!lead?.id) throw new ApiError(404, "No lead associated with this conversation", null);
      const res = await apiRequest("POST", `/api/leads/${lead.id}/sms`, {
        message: sendKey.text,
      }, { idempotencyKey: sendKey.key });
      return res.json();
    },
    onMutate: (sendKey) => changeDraft((d) => ({ ...d, sending: true, sendKey })),
    // After a lost answer too: a text that did go out then shows above the box.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/conversations", conversation.id, "messages"] });
      queryClient.invalidateQueries({ queryKey: ["/api/conversations"] });
      queryClient.invalidateQueries({ queryKey: ["/api/inbox/unified"] });
    },
    onSuccess: () => {
      toast({
        title: "SMS sent",
        description: "Your message has been sent successfully.",
      });
      changeDraft(() => EMPTY_TEXT);
    },
    onError: (error: Error) => {
      changeDraft((d) => ({ ...d, sending: false }));
      if (error instanceof ApiError && error.body?.error === "IDEMPOTENCY_IN_PROGRESS") {
        toast({ title: "Still sending", description: "Your first try is still going out. Your message is still here. Give it a minute, then press Send again: it won't go out twice." });
        return;
      }
      if (answerNeverCame(error)) {
        toast({ ...NOT_HEARD, description: "Your text may have been sent. If it isn't in the conversation in a minute, press Send again." });
        return;
      }
      toast({
        title: "Couldn't send SMS",
        description: `${refusalMessage(error)} Your message is still here.`,
        variant: "destructive",
      });
    },
  });

  const leadName = lead ? `${lead.firstName} ${lead.lastName}` : "Contact details unavailable";

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 p-4 border-b flex-wrap">
        <Button
          size="icon"
          variant="ghost"
          onClick={onBack}
          className="md:hidden"
          aria-label="Back to inbox"
          data-testid="button-back-to-list-sms"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        </Button>

        <div className="flex items-center gap-3 flex-1 min-w-0">
          <Avatar className="h-10 w-10">
            <AvatarFallback>
              {getInitials(leadName, lead?.phone)}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <div className="font-medium flex items-center gap-2 flex-wrap">
              {leadName}
              <ChannelBadge channel="sms" />
            </div>
            {lead?.phone ? (
              <a
                href={`tel:${lead.phone}`}
                className="text-sm text-muted-foreground hover:underline tabular-nums"
              >
                {lead.phone}
              </a>
            ) : (
              <div className="text-sm text-muted-foreground">Phone unavailable</div>
            )}
          </div>
        </div>

        {lead && (
          <Link
            href={`/leads/${lead.id}`}
            data-testid="link-to-lead-sms"
            aria-label={`View lead ${leadName}`}
          >
            <Button size="sm" variant="outline">
              <User className="h-4 w-4 mr-1" aria-hidden="true" />
              View lead
            </Button>
          </Link>
        )}
      </div>

      <ScrollArea className="flex-1 p-4">
        {isLoadingMessages ? (
          <div className="space-y-4" aria-busy="true">
            <div className="flex justify-start">
              <Skeleton className="h-12 w-[60%] rounded-card" announceText="Loading messages" />
            </div>
            <div className="flex justify-end">
              <Skeleton className="h-10 w-[50%] rounded-card" announce={false} />
            </div>
            <div className="flex justify-start">
              <Skeleton className="h-14 w-[65%] rounded-card" announce={false} />
            </div>
          </div>
        ) : isMessagesError ? (
          <QueryErrorState
            error={messagesError as Error}
            onRetry={() => refetchMessages()}
            isRetrying={isMessagesFetching}
            compact
            title="Couldn't load messages"
            description="This conversation couldn't be loaded. Try again."
            testId="sms-messages-error"
          />
        ) : messages.length === 0 ? (
          /* Data-empty SMS thread: the conversation record exists but has no
             messages yet (e.g. created by a campaign that hasn't fired yet).
             This IS a data-empty state — use EmptyState with a real CTA. */
          <EmptyState
            icon={MessageSquare}
            headline="Thread starts the moment you hit send"
            subtitle="Pax threads every reply against this lead."
            cta={{ label: "Send a message", onClick: () => document.querySelector<HTMLTextAreaElement>('[data-testid="input-sms-message"]')?.focus() }}
            actionIcon={null}
            testId="sms-empty-thread"
          />
        ) : (
          <div
            className="space-y-4"
            role="log"
            aria-label={`SMS conversation with ${leadName}`}
            aria-live="polite"
          >
            {messages.map((msg) => (
              <div
                key={msg.id}
                data-testid={`sms-message-${msg.id}`}
                className={`flex ${msg.direction === "outbound" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[80%] p-3 rounded-card ${
                    msg.direction === "outbound"
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted"
                  }`}
                >
                  <p className="text-sm whitespace-pre-wrap">{msg.content}</p>
                  <p className={`text-xs mt-1 tabular-nums ${
                    msg.direction === "outbound" ? "text-primary-foreground/70" : "text-muted-foreground"
                  }`}>
                    <span className="sr-only">{msg.direction === "outbound" ? "Sent " : "Received "}</span>
                    {formatMessageDate(msg.createdAt)}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}
      </ScrollArea>

      <div className="border-t p-4 space-y-3">
        <ProviderReadinessBanner channel="sms" compact />
        <div className="flex gap-2">
          <Textarea
            placeholder="Type your message…"
            aria-label="SMS message"
            value={newMessage}
            onChange={(e) => { const text = e.target.value; changeDraft((d) => ({ ...d, text })); }}
            rows={2}
            className="resize-none"
            autoCapitalize="sentences"
            data-testid="input-sms-message"
          />
          <Button
            onClick={() => sendSmsMutation.mutate(keyFor(draft.sendKey, newMessage))}
            disabled={!newMessage.trim() || draft.sending || !lead?.id}
            data-testid="button-send-sms"
            aria-label="Send SMS"
          >
            {draft.sending ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-4 w-4" aria-hidden="true" />
            )}
          </Button>
        </div>
        {!lead?.id && (
          <p className="text-xs text-muted-foreground mt-2" role="alert">
            Can't send SMS until this conversation's contact is available.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The one pinned pointer from the Inbox to the Pax queue (spec §3c). Reads
 * the same count every badge reads (usePaxNeedsYouCount — live on
 * `pax.needs_you`, 5-minute poll fallback). Renders NOTHING until the server
 * has answered and the count is above zero: a chip must not invent a 0, and
 * an empty queue needs no pointer. The word is "waiting", not "drafts" —
 * under "Ask before everything" a record change waits here too, and a chip
 * that called it a draft would be describing a thing it did not read.
 */
function PaxNeedsYouChip() {
  const { count } = usePaxNeedsYouCount();
  if (count === null || count <= 0) return null;
  return (
    <Link
      href="/ai"
      className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-3 min-h-11 md:min-h-8 text-sm font-medium text-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`${count} ${PAX_LABELS.queue.toLowerCase()} — open Pax`}
      data-testid="inbox-pax-needs-you-chip"
    >
      <span>
        {count} {PAX_LABELS.queue.toLowerCase()} → Pax
      </span>
    </Link>
  );
}

export default function InboxPage() {
  useDocumentTitle("Inbox");
  const { isCollapsed } = useSidebarCollapsed();
  const [channelFilter, setChannelFilter] = useState<ChannelFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedItem, setSelectedItem] = useState<UnifiedItem | null>(null);
  const replyDrafts = useDrafts(EMPTY_REPLY);
  const textDrafts = useDrafts(EMPTY_TEXT);
  const openEmailId = selectedItem?.type === "email" ? selectedItem.data.id : null;
  // The open email as it is now, not as it was when it was clicked: it can
  // leave the list it was opened from (a read one leaves Unread). Opening it
  // seeds this read, and starring or marking it refreshes it.
  const { data: openEmailNow, isError: openEmailFailed, error: openEmailError, refetch: refetchOpenEmail, isFetching: openEmailFetching } = useQuery<InboxMessage>({
    queryKey: ["/api/inbox", openEmailId],
    enabled: openEmailId !== null,
  });

  const emailQueryParams = useMemo(() => {
    const params: Record<string, string> = {};
    if (statusFilter === "unread") {
      params.isRead = "false";
      params.isArchived = "false";
    } else if (statusFilter === "starred") {
      params.isStarred = "true";
      params.isArchived = "false";
    } else if (statusFilter === "archived") {
      params.isArchived = "true";
    } else {
      params.isArchived = "false";
    }
    return params;
  }, [statusFilter]);

  // The default queryFn joins queryKey parts with "/", so passing an
  // object as a key part produces "/api/inbox/[object Object]" and a 404.
  // Provide explicit queryFns that build the URL from the params object
  // via URLSearchParams. The object stays in the queryKey for cache
  // discrimination; only the URL build path needs to change.
  // W7 perf: email messages + SMS conversations load in ONE round trip via
  // /api/inbox/unified (the /api/today pattern). The channel filter rides
  // in the queryKey/URL so a filtered view skips the other channel's fetch
  // server-side — same behavior the two `enabled` gates used to provide.
  // Mutations that touch either list must invalidate the
  // ["/api/inbox/unified"] prefix alongside the legacy keys.
  const {
    data: unifiedInbox,
    isLoading: isLoadingUnified,
    isError: isUnifiedError,
    error: unifiedError,
    isFetching: isUnifiedFetching,
    refetch: refetchUnified,
  } = useQuery<{ emails: InboxMessage[]; emailTotal?: number; smsConversations: Conversation[] }>({
    queryKey: ["/api/inbox/unified", { ...emailQueryParams, channel: channelFilter }],
    queryFn: async () => {
      const qs = new URLSearchParams({ ...emailQueryParams, channel: channelFilter }).toString();
      const res = await fetch(`/api/inbox/unified?${qs}`, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: ${res.statusText}`);
      return res.json();
    },
  });
  const inboxFiltered = channelFilter !== "all" || statusFilter !== "all" || searchQuery.trim() !== "";
  const emailMessages = unifiedInbox?.emails ?? [];
  // The server lists the newest matching emails (at most 50) and counts every
  // matching email in the mailbox; the list says when it is the newest part.
  const emailTotal = unifiedInbox?.emailTotal ?? emailMessages.length;
  const smsConversations = unifiedInbox?.smsConversations ?? [];
  const isLoadingEmail = isLoadingUnified;
  const isLoadingSms = isLoadingUnified;
  const isEmailError = isUnifiedError;
  const isSmsError = isUnifiedError;
  const emailError = unifiedError;
  const smsError = unifiedError;
  const isEmailFetching = isUnifiedFetching;
  const isSmsFetching = isUnifiedFetching;
  const refetchEmail = refetchUnified;
  const refetchSms = refetchUnified;

  const { data: unreadCountData, isError: unreadCountFailed, refetch: refetchUnreadCount } = useQuery<{ count: number }>({
    queryKey: ["/api/inbox/unread-count"],
  });

  // Resolve only the identities referenced by the served inbox window (plus an
  // opened thread). The paginated lead book is not a contact lookup index.
  const leadIds = useMemo(() => [...new Set([
    ...emailMessages.map(message => message.leadId),
    ...smsConversations.map(conversation => conversation.leadId),
    selectedItem?.data.leadId,
  ].filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b), [emailMessages, smsConversations, selectedItem]);
  const leadQueries = useQueries({ queries: leadIds.map(id => ({
    queryKey: ["/api/leads", "by-id", id],
    queryFn: async (): Promise<Lead> => {
      const response = await apiRequest("GET", `/api/leads/${id}`);
      const lead: Lead = await response.json();
      if (!lead || lead.id !== id) throw new Error("Contact details could not be verified");
      return lead;
    },
    retry: false,
  })) });
  const failedLeadQueries = leadQueries.filter(query => query.isError);

  const { toast } = useToast();
  const unreadCount = unreadCountData?.count ?? 0;
  // FAILED IS NOT EMPTY: with no count ever read, 0 is not "nothing waiting".
  const unreadCountUnknown = unreadCountFailed && unreadCountData === undefined;
  const isLoading = isLoadingEmail || isLoadingSms;

  // W2-6: the inbox page itself is height-locked (`main` is h-[100dvh]) —
  // the message LIST scrolls inside a Radix ScrollArea. The ref sits on the
  // stable list-column wrapper (the ScrollArea remounts across empty/error/
  // filter states); the hook resolves the viewport beneath it at read time.
  const listColumnRef = useRef<HTMLDivElement>(null);
  useScrollRestoration(!isLoading, { containerRef: listColumnRef });

  // Surface a recoverable error only when a query that actually feeds the
  // current channel view fails — so an SMS-only failure doesn't blank the
  // Email tab, and vice versa.
  const showEmail = channelFilter === "all" || channelFilter === "email";
  const showSms = channelFilter === "all" || channelFilter === "sms";
  const isListError = (showEmail && isEmailError) || (showSms && isSmsError);
  const listError = ((showEmail && isEmailError ? emailError : null) ||
    (showSms && isSmsError ? smsError : null)) as Error | null;
  const isListRetrying = isEmailFetching || isSmsFetching;
  const refetchList = () => {
    if (showEmail) refetchEmail();
    if (showSms) refetchSms();
  };

  const leadsMap = new Map<number, Lead>();
  leadQueries.forEach((query, index) => {
    if (query.isSuccess && query.data?.id === leadIds[index]) leadsMap.set(leadIds[index], query.data);
  });

  const unifiedItems = useMemo(() => {
    const items: UnifiedItem[] = [];
    
    if (channelFilter === "all" || channelFilter === "email") {
      emailMessages.forEach(msg => {
        items.push({
          type: "email",
          data: msg,
          timestamp: msg.receivedAt ? new Date(msg.receivedAt) : new Date(0),
        });
      });
    }
    
    if (channelFilter === "all" || channelFilter === "sms") {
      smsConversations.forEach(conv => {
        items.push({
          type: "sms",
          data: conv,
          timestamp: conv.lastMessageAt ? new Date(conv.lastMessageAt) : new Date(0),
        });
      });
    }
    
    items.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    
    return items;
  }, [emailMessages, smsConversations, channelFilter]);

  const filteredItems = useMemo(() => {
    if (!searchQuery.trim()) return unifiedItems;
    const query = searchQuery.toLowerCase();
    return unifiedItems.filter(item => {
      if (item.type === "email") {
        const msg = item.data;
        return (
          msg.senderName?.toLowerCase().includes(query) ||
          msg.senderEmail?.toLowerCase().includes(query) ||
          msg.subject?.toLowerCase().includes(query) ||
          msg.bodyText?.toLowerCase().includes(query)
        );
      } else {
        const conv = item.data;
        const lead = leadsMap.get(conv.leadId);
        const leadName = lead ? `${lead.firstName} ${lead.lastName}`.toLowerCase() : "";
        const phone = lead?.phone?.toLowerCase() || "";
        return leadName.includes(query) || phone.includes(query);
      }
    });
  }, [unifiedItems, searchQuery, leadsMap]);

  const selectedLead = useMemo(() => {
    if (!selectedItem) return undefined;
    if (selectedItem.type === "email" && selectedItem.data.leadId) {
      return leadsMap.get(selectedItem.data.leadId);
    }
    if (selectedItem.type === "sms") {
      return leadsMap.get(selectedItem.data.leadId);
    }
    return undefined;
  }, [selectedItem, leadsMap]);

  const markReadMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/inbox/${id}/read`);
      return res.json();
    },
    // Optimistic mark-as-read: flip isRead in every cached inbox list and
    // decrement the unread badge count instantly.
    onMutate: async (id: number) => {
      await queryClient.cancelQueries({ queryKey: ["/api/inbox"] });
      await queryClient.cancelQueries({ queryKey: ["/api/inbox/unread-count"] });
      const snapshots: Array<[readonly unknown[], unknown]> = [];
      const entries = queryClient.getQueriesData({ queryKey: ["/api/inbox"] });
      for (const [key, value] of entries) {
        snapshots.push([key, value]);
        if (Array.isArray(value)) {
          queryClient.setQueryData(key, value.map((m: any) =>
            m?.id === id ? { ...m, isRead: true } : m
          ));
        } else if ((value as { id?: number } | undefined)?.id === id) {
          queryClient.setQueryData(key, { ...(value as object), isRead: true });
        }
      }
      const prevCount = queryClient.getQueryData<{ count: number }>(["/api/inbox/unread-count"]);
      if (prevCount && typeof prevCount.count === "number") {
        snapshots.push([["/api/inbox/unread-count"], prevCount]);
        queryClient.setQueryData(["/api/inbox/unread-count"], {
          ...prevCount,
          count: Math.max(0, prevCount.count - 1),
        });
      }
      return { snapshots };
    },
    onError: (_err, _id, context) => {
      if (context?.snapshots) {
        for (const [key, value] of context.snapshots) {
          queryClient.setQueryData(key, value);
        }
      }
      toast({
        title: "Couldn't mark as read",
        description: "Please try again in a moment.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/inbox"] });
      queryClient.invalidateQueries({ queryKey: ["/api/inbox/unified"] });
      queryClient.invalidateQueries({ queryKey: ["/api/inbox/unread-count"] });
    },
  });

  const handleSelectItem = (item: UnifiedItem) => {
    setSelectedItem(item);
    // Shown at once, and dated 0 so the server is asked for the current one.
    if (item.type === "email") queryClient.setQueryData(["/api/inbox", item.data.id], item.data, { updatedAt: 0 });
    if (item.type === "email" && !item.data.isRead) {
      markReadMutation.mutate(item.data.id);
    }
  };

  const getEmptyMessage = (): { headline: string; subtitle: string } => {
    if (channelFilter === "sms") {
      return { headline: "No SMS conversations", subtitle: "SMS conversations will appear here." };
    }
    // These three are states an email has and a text conversation does not.
    const textsAreUnderAll = channelFilter === "all" ? " Texts are listed under All." : "";
    switch (statusFilter) {
      case "unread":
        return { headline: "No unread emails", subtitle: `You're caught up on email.${textsAreUnderAll}` };
      case "starred":
        return { headline: "No starred emails", subtitle: `Star an email to find it quickly.${textsAreUnderAll}` };
      case "archived":
        return { headline: "No archived emails", subtitle: `Emails you archive appear here.${textsAreUnderAll}` };
      default:
        return { headline: "No messages", subtitle: "Your inbox is empty." };
    }
  };

  /**
   * Group the filtered items into temporal buckets for triage-shaped section
   * headers ("Today · 3 messages", "This week · 5 messages", "Earlier").
   * Returns buckets in order; empty buckets are omitted.
   */
  type TimeBucket = "today" | "week" | "earlier";
  const groupedItems = useMemo(() => {
    const buckets: Record<TimeBucket, UnifiedItem[]> = { today: [], week: [], earlier: [] };
    for (const item of filteredItems) {
      const t = item.timestamp;
      if (isToday(t)) {
        buckets.today.push(item);
      } else if (isThisWeek(t, { weekStartsOn: 1 })) {
        buckets.week.push(item);
      } else {
        buckets.earlier.push(item);
      }
    }
    return buckets;
  }, [filteredItems]);

  const BUCKET_LABELS: Record<TimeBucket, string> = {
    today: "Today",
    week: "This week",
    earlier: "Earlier",
  };

  return (
    // min-h-dvh (not min-h-screen) so iOS Safari's dynamic address bar
    // doesn't push content below the visible viewport. pb-[…] reserves
    // space for MobileBottomNav (~72px + iOS safe-area) so the message
    // list and reply panel don't sit under it on mobile.
    <div
      className="flex min-h-[100dvh] bg-background"
      // env(safe-area-inset-top) clears the Dynamic Island / notch in
      // standalone PWA mode. The inbox uses a custom layout (no PageShell)
      // so we apply the inset here rather than inheriting it from PageShell's
      // outer wrapper. Desktop reads it as 0.
      style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
    >
      <Sidebar />

      {/* id="main-content" — the skip-link landmark PageShell normally owns.
          The inbox keeps its custom full-height frame but must not lose the
          landmark (W2.4 shell consistency). */}
      <main id="main-content" className={`flex-1 min-w-0 pt-16 md:pt-0 flex flex-col h-[100dvh] pb-[calc(4.5rem+env(safe-area-inset-bottom))] md:pb-0 transition-all duration-200 ${isCollapsed ? "md:ml-[76px]" : "md:ml-[17rem]"}`}>
        <ErrorBoundary>
        <div className="flex items-center justify-between gap-4 p-4 border-b flex-wrap">
          {/* Inbox hero header — canonical text-hero (32px/600) via acr-cc-greeting.
              No inline fontSize override: the token governs. */}
          {unreadCountUnknown ? (
            <div>
              <div className="acr-eyebrow">Inbox</div>
              <h1 className="acr-cc-greeting" data-testid="text-inbox-title">
                Couldn&apos;t check.
                <span className="acr-cc-greeting-soft"> Your inbox may have new messages.</span>
              </h1>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => void refetchUnreadCount()}
                data-testid="inbox-unread-retry-button"
              >
                Try again
              </Button>
            </div>
          ) : unreadCount > 0 ? (
            <div>
              <div className="acr-eyebrow">Inbox</div>
              <h1 className="acr-cc-greeting" data-testid="text-inbox-title">
                {unreadCount.toLocaleString()}
                <span className="acr-cc-greeting-soft">
                  {" "}{unreadCount === 1 ? "unread message" : "unread messages"}
                </span>
              </h1>
            </div>
          ) : (
            <DoorHeading
              title="Inbox"
              titleTestId="text-inbox-title"
              intro="All caught up. Nothing waiting."
              state={doorDataState({
                isLoading: isLoadingUnified,
                isError: isUnifiedError,
                // A filtered or searched view that matches nothing is not an
                // empty inbox — only the unfiltered list can say "new".
                count: unifiedInbox && !inboxFiltered
                  ? unifiedInbox.emails.length + unifiedInbox.smsConversations.length
                  : undefined,
              })}
            />
          )}

          <PaxNeedsYouChip />

          <div className="relative w-full md:w-64">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <Input
              type="search"
              inputMode="search"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Search messages…"
              aria-label="Search messages"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9"
              data-testid="input-search-inbox"
            />
          </div>
        </div>

        <Tabs value={channelFilter} onValueChange={(v) => setChannelFilter(v as ChannelFilter)} className="border-b">
          <TabsList className="w-full justify-start rounded-none border-none h-12 p-0 bg-transparent" aria-label="Channel">
            <TabsTrigger
              value="all"
              className="min-h-11 data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-channel-all"
            >
              <MessageSquare className="h-4 w-4 mr-1" aria-hidden="true" />
              All channels
            </TabsTrigger>
            <TabsTrigger
              value="email"
              className="min-h-11 data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-channel-email"
            >
              <Mail className="h-4 w-4 mr-1" aria-hidden="true" />
              Email
            </TabsTrigger>
            <TabsTrigger
              value="sms"
              className="min-h-11 data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-channel-sms"
            >
              <Phone className="h-4 w-4 mr-1" aria-hidden="true" />
              SMS
            </TabsTrigger>
            <TabsTrigger
              value="team"
              className="min-h-11 data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-channel-team"
            >
              <Users className="h-4 w-4 mr-1" aria-hidden="true" />
              Team
            </TabsTrigger>
            <TabsTrigger
              value="mail"
              className="min-h-11 data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-channel-mail"
            >
              <Mail className="h-4 w-4 mr-1" aria-hidden="true" />
              Mail
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {channelFilter !== "sms" && channelFilter !== "team" && channelFilter !== "mail" && (
          <Tabs value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilter)} className="border-b">
            <TabsList className="w-full justify-start rounded-none border-none h-12 p-0 bg-transparent" aria-label="Status">
              <TabsTrigger
                value="all"
                className="min-h-11 min-w-11 px-3 text-sm data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
                data-testid="tab-status-all"
              >
                All
              </TabsTrigger>
              <TabsTrigger
                value="unread"
                className="min-h-11 text-sm data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
                data-testid="tab-status-unread"
              >
                Unread
                {unreadCount > 0 && (
                  <Badge variant="secondary" className="ml-1 text-xs tabular-nums">
                    {unreadCount.toLocaleString()}
                  </Badge>
                )}
              </TabsTrigger>
              <TabsTrigger
                value="starred"
                className="min-h-11 text-sm data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
                data-testid="tab-status-starred"
              >
                Starred
              </TabsTrigger>
              <TabsTrigger
                value="archived"
                className="min-h-11 text-sm data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
                data-testid="tab-status-archived"
              >
                Archived
              </TabsTrigger>
            </TabsList>
          </Tabs>
        )}

        {channelFilter === "team" ? (
          <TeamChatPanel />
        ) : channelFilter === "mail" ? (
          <NativeMailPanel />
        ) : (
        <div className="flex-1 flex flex-col overflow-hidden">
          {leadQueries.some(query => query.isPending) && <p className="p-3 text-sm text-muted-foreground" role="status">Loading contact details…</p>}
          {failedLeadQueries.length > 0 && <QueryErrorState
            error={failedLeadQueries[0].error}
            onRetry={() => { failedLeadQueries.forEach(query => void query.refetch()); }}
            isRetrying={failedLeadQueries.some(query => query.isFetching)}
            title="Couldn't load some contact details"
            description="Messages remain available. Contact search and replies may be incomplete until those details can be read."
            compact testId="inbox-contact-error"
          />}
          <div className="flex-1 flex overflow-hidden">
          <div ref={listColumnRef} className={`${selectedItem ? "hidden md:block" : ""} w-full md:w-96 border-r overflow-hidden flex flex-col`}>
            <ContentReveal
              ready={!isLoading}
              skeleton={<ListSkeleton count={5} />}
            >
            {isListError ? (
              <div className="flex-1 flex items-center justify-center p-4 w-full">
                <QueryErrorState
                  error={listError}
                  onRetry={refetchList}
                  isRetrying={isListRetrying}
                  title="Couldn't load your messages"
                  description="Your inbox couldn't be reached. Your messages are safe — try again."
                  testId="inbox-list-error"
                />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="flex-1 flex items-center justify-center p-4 w-full">
                {/* Filter/search returned nothing but there ARE messages → EmptyFilter */}
                {searchQuery.trim() && unifiedItems.length > 0 ? (
                  <EmptyFilter
                    filterCount={1}
                    onClearFilters={() => setSearchQuery("")}
                    headline="No messages match your search"
                    clearLabel="Clear search"
                  />
                ) : statusFilter === "unread" && unifiedItems.length > 0 ? (
                  /* Unread filter returned zero but there are messages → ClearedEmpty (inbox zero) */
                  <ClearedEmpty
                    headline="All caught up — no unread messages"
                    subtitle="Nothing needs your attention right now."
                    archiveCount={unifiedItems.length}
                    onShowArchive={() => setStatusFilter("all")}
                    archiveLabel="View all messages"
                  />
                ) : statusFilter === "starred" && unifiedItems.length > 0 ? (
                  <ClearedEmpty
                    headline="No starred messages"
                    subtitle="Star messages to find them quickly later."
                    archiveCount={unifiedItems.length}
                    onShowArchive={() => setStatusFilter("all")}
                    archiveLabel="View all messages"
                  />
                ) : (
                  // DATA-EMPTY state — the inbox genuinely has no messages.
                  // CTA points to Settings > Providers where mailbox/SMS is connected.
                  // Archived, SMS-only, or status-filtered zero-message states above
                  // handle their own specific archetypes; this is the catch-all.
                  <EmptyState
                    icon={channelFilter === "sms" ? Phone : Mail}
                    {...getEmptyMessage()}
                    cta={
                      statusFilter !== "all" && channelFilter !== "sms"
                        ? {
                            label: "View all messages",
                            onClick: () => setStatusFilter("all"),
                            "data-testid": "inbox-empty-view-all",
                          }
                        : {
                            label: "Connect a mailbox",
                            href: "/settings?tab=providers",
                            "data-testid": "inbox-empty-connect-mailbox",
                          }
                    }
                    actionIcon={null}
                  />
                )}
              </div>
            ) : (
              <ScrollArea className="flex-1">
                {emailTotal > emailMessages.length && (
                  <p className="px-3 py-2 text-caption text-[color:var(--acr-ink-2)]" data-testid="inbox-email-scope">
                    Showing the {emailMessages.length} newest of {emailTotal.toLocaleString()} emails.
                  </p>
                )}
                {/* Temporal section grouping — triage-shaped, not flat-list-shaped.
                    Each bucket header uses text-section-h2 per the typography system. */}
                {(["today", "week", "earlier"] as TimeBucket[]).map((bucket) => {
                  const items = groupedItems[bucket];
                  if (items.length === 0) return null;
                  const unreadInBucket = items.filter(
                    (i) => i.type === "email" && !(i.data as InboxMessage).isRead
                  ).length;
                  const narrativeSuffix = unreadInBucket > 0
                    ? ` · ${unreadInBucket} unread`
                    : "";
                  return (
                    <div key={bucket}>
                      {/* Section divider — text-section-h2 is 18px/500 per SYSTEM-V1 §1.2 */}
                      <div className="px-3 py-2 border-b bg-[color:var(--acr-bg-sunken)]">
                        <h2 className="text-section-h2 text-[color:var(--acr-ink-2)]">
                          {BUCKET_LABELS[bucket]}
                          <span className="text-caption font-normal text-[color:var(--acr-ink-2)] ml-2">
                            {items.length} message{items.length !== 1 ? "s" : ""}{narrativeSuffix}
                          </span>
                        </h2>
                      </div>
                      <ul className="list-none p-0 m-0" role="list" aria-label={`${BUCKET_LABELS[bucket]}: ${items.length} message${items.length !== 1 ? "s" : ""}`}>
                        {items.map((item) => (
                          <li key={item.type === "email" ? `email-${item.data.id}` : `sms-${item.data.id}`}>
                            {item.type === "email" ? (
                              <EmailMessageRow
                                message={item.data}
                                isSelected={selectedItem?.type === "email" && selectedItem.data.id === item.data.id}
                                onSelect={() => handleSelectItem(item)}
                                leadName={item.data.leadId
                                  ? (() => {
                                      const lead = leadsMap.get(item.data.leadId!);
                                      return lead ? `${lead.firstName} ${lead.lastName}` : undefined;
                                    })()
                                  : undefined}
                                onArchive={() => {
                                  if (selectedItem?.type === "email" && selectedItem.data.id === item.data.id) {
                                    setSelectedItem(null);
                                  }
                                }}
                              />
                            ) : (
                              <SMSConversationRow
                                conversation={item.data}
                                isSelected={selectedItem?.type === "sms" && selectedItem.data.id === item.data.id}
                                onSelect={() => handleSelectItem(item)}
                                lead={leadsMap.get(item.data.leadId)}
                              />
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </ScrollArea>
            )}
            </ContentReveal>
          </div>

          <div className={`${selectedItem ? "" : "hidden md:flex"} flex-1 flex flex-col`}>
            {openEmailFailed && (
              <QueryErrorState
                error={openEmailError}
                onRetry={() => refetchOpenEmail()}
                isRetrying={openEmailFetching}
                compact
                title="Couldn't check this email for changes"
                description="Its star and its read mark may be out of date."
                testId="open-email-error"
              />
            )}
            {selectedItem ? (
              selectedItem.type === "email" ? (
                // The key matters: without it one pane serves every message, and
                // a reply typed for one person is still in the box for the next.
                <EmailMessageDetail
                  key={selectedItem.data.id}
                  message={openEmailNow?.id === selectedItem.data.id ? openEmailNow : selectedItem.data}
                  lead={selectedLead}
                  draft={replyDrafts.read(selectedItem.data.id)}
                  changeDraft={(update) => replyDrafts.change(selectedItem.data.id, update)}
                  onBack={() => setSelectedItem(null)}
                />
              ) : (
                <SMSConversationDetail
                  key={selectedItem.data.id}
                  conversation={selectedItem.data}
                  lead={selectedLead}
                  draft={textDrafts.read(selectedItem.data.id)}
                  changeDraft={(update) => textDrafts.change(selectedItem.data.id, update)}
                  onBack={() => setSelectedItem(null)}
                />
              )
            ) : (
              <div className="flex-1 flex items-center justify-center p-4">
                {/* SELECTION-PROMPT STATE — not a data-empty state.
                    The inbox has messages; the user hasn't selected one yet.
                    Per wave-3 EmptyState consolidation rules: _noOp + TODO(cta).
                    TODO(cta): selection prompt — the CTA is implicit (click a
                    message in the list). No button needed; the panel's purpose
                    is orientation, not agency. */}
                <EmptyState
                  icon={MessageSquare}
                  headline="Select a message"
                  subtitle="Choose a conversation from the list to read it here."
                  cta={{ label: "", _noOp: true }}
                />
              </div>
            )}
          </div>
        </div>
        </div>
        )}
        </ErrorBoundary>
      </main>
    </div>
  );
}
