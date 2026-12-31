/**
 * NativeMailPanel — the native business-inbox surface (R1c, slices 2-3).
 *
 * Self-contained: fetches its own data and manages its own state so it can be
 * dropped into the Inbox door's "Mail" tab (mirroring TeamChatPanel). It reads
 * and sends through the customer's Clerk-linked Gmail / Outlook ON-DEMAND — no
 * message body is ever persisted client- or server-side. Renders NO page chrome
 * (no Sidebar, no PageShell, no document title).
 *
 * Two panes: a mailbox picker + message list on the left, a reading pane +
 * reply composer on the right. Empty state (no mailbox connected) links to the
 * connectors hub at /settings/byok.
 */

import { useEffect, useId, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import DOMPurify from "isomorphic-dompurify";
import { ApiError, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useDrafts } from "@/hooks/use-drafts";
import { Mail, Send, Loader2, ArrowLeft, Search, Settings2, RefreshCw, Sparkles } from "lucide-react";
import { relative } from "@/lib/format";
import { Verbs } from "@/lib/labels";

// ── Types (mirror the mailboxClient normalized shapes) ──────────────────────

interface MailboxRow {
  id: number;
  provider: string;
  emailAddress: string;
  status: string;
  settings?: MailboxSettings | null;
  /** Linked by the signed-in user — the only mailboxes they may read or send from. */
  mine?: boolean;
}

interface MailboxSettings {
  signature?: string;
  aiReplyTone?: string;
  showLabels?: boolean;
}

interface NormalizedMessage {
  id: string;
  threadId: string;
  from: string;
  fromName: string;
  subject: string;
  snippet: string;
  date: string;
  unread: boolean;
}

interface FullMessage extends NormalizedMessage {
  bodyHtml?: string;
  bodyText?: string;
  to?: string;
  /** RFC Message-ID — what a reply's In-Reply-To must carry to thread. */
  internetMessageId?: string;
}


function initials(name?: string, email?: string): string {
  if (name && name.trim()) {
    const parts = name.trim().split(" ");
    return (parts[0][0] + (parts[1]?.[0] ?? "")).toUpperCase();
  }
  return (email?.[0] ?? "?").toUpperCase();
}

// ── Fine-tuning dialog ──────────────────────────────────────────────────────

function MailboxSettingsDialog({ mailbox }: { mailbox: MailboxRow }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [signature, setSignature] = useState(mailbox.settings?.signature ?? "");
  const sigId = useId();

  // Re-seed local state when the dialog opens against the current row.
  useEffect(() => {
    if (open) {
      setSignature(mailbox.settings?.signature ?? "");
    }
  }, [open, mailbox]);

  const save = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("PATCH", `/api/mailbox/${mailbox.id}/settings`, { signature });
      if (!res.ok) throw new Error("save failed");
      return res.json();
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/mailbox"] });
      toast({ title: "Mailbox settings saved" });
      setOpen(false);
    },
    onError: () => toast({ title: "Couldn't save settings", variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Fine-tune ${mailbox.emailAddress}`}
          data-testid="button-mailbox-settings"
        >
          <Settings2 className="h-4 w-4" aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Fine-tune {mailbox.emailAddress}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={sigId}>Signature</Label>
            <Textarea
              id={sigId}
              rows={3}
              placeholder="— Sent from RangeMeridian"
              aria-describedby={`${sigId}-hint`}
              value={signature}
              onChange={(e) => setSignature(e.target.value)}
              data-testid="input-mailbox-signature"
            />
            <p id={`${sigId}-hint`} className="text-xs text-muted-foreground">
              Added to the end of every reply you send from this mailbox in RangeMeridian.
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button
            onClick={() => save.mutate()}
            disabled={save.isPending}
            data-testid="button-save-mailbox-settings"
          >
            {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
            {Verbs.SAVE}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function escapeHtml(t: string): string {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ── Reading pane + reply composer ───────────────────────────────────────────

/** An unsent reply to one message. */
type MailReplyDraft = { text: string; open: boolean; sending: boolean };
const EMPTY_MAIL_REPLY: MailReplyDraft = { text: "", open: false, sending: false };

function MessageReader({
  mailboxId,
  selected,
  draft,
  changeDraft,
  onBack,
}: {
  mailboxId: number;
  selected: NormalizedMessage;
  /** This message's own unsent reply. Held by the panel, never by the reader. */
  draft: MailReplyDraft;
  changeDraft: (update: (draft: MailReplyDraft) => MailReplyDraft) => void;
  onBack: () => void;
}) {
  const { toast } = useToast();
  const { text: replyText, open: showReply } = draft;

  const { data, isLoading, isError } = useQuery<{ message: FullMessage }>({
    queryKey: ["/api/mailbox", mailboxId, "messages", selected.id],
    queryFn: async () => {
      const res = await apiRequest(
        "GET",
        `/api/mailbox/${mailboxId}/messages/${encodeURIComponent(selected.id)}`,
      );
      if (!res.ok) throw new Error(`${res.status}`);
      return res.json();
    },
  });

  const full = data?.message;

  // One-line Pax summary — ON REQUEST. Summarizing sends this message's text
  // to Pax's AI provider, so it is the reader's choice per message rather
  // than something that happens on open (quality directive 2026-09-29). The
  // server holds nothing; a blank summary just renders no chip.
  const [wantSummary, setWantSummary] = useState(false);
  const { data: summaryData, isLoading: summaryLoading } = useQuery<{ summary: string }>({
    queryKey: ["/api/mailbox", mailboxId, "messages", selected.id, "summary"],
    enabled: wantSummary,
    queryFn: async () => {
      const res = await apiRequest(
        "GET",
        `/api/mailbox/${mailboxId}/messages/${encodeURIComponent(selected.id)}/summary`,
      );
      if (!res.ok) throw new Error(`${res.status}`);
      return res.json();
    },
    staleTime: 1000 * 60 * 30,
  });
  const summary = summaryData?.summary?.trim();

  // allow-no-invalidation: on-demand send — nothing is cached to go stale; the
  // list refetches live and the reply is delivered straight from the mailbox.
  const send = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/mailbox/${mailboxId}/send`, {
        to: selected.from,
        subject: selected.subject ? `Re: ${selected.subject}` : "",
        // Escaped: typed text is text, not markup ("<" used to break the mail).
        body: `<p>${escapeHtml(replyText).replace(/\n/g, "<br>")}</p>`,
        // The RFC Message-ID, not the provider's API id (which never threads).
        inReplyTo: full?.internetMessageId,
        threadId: selected.threadId,
        // Outlook threads a reply only through its reply endpoint, by id.
        replyToMessageId: selected.id,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.message || "Couldn't send");
      }
      return res.json() as Promise<{ provider?: string; from?: string }>;
    },
    onMutate: () => changeDraft((d) => ({ ...d, sending: true })),
    onSuccess: (result) => {
      // Accepted by the provider is what we know — not delivered. Microsoft's
      // 202 means "accepted for processing".
      toast({
        title: result?.provider === "outlook" ? "Accepted by Microsoft" : "Accepted by Gmail",
        description: `Sent from ${result?.from ?? "your own mailbox"}. Delivery isn't confirmed here — check your Sent folder if in doubt.`,
      });
      changeDraft(() => EMPTY_MAIL_REPLY);
    },
    onError: (err) => {
      changeDraft((d) => ({ ...d, sending: false }));
      // The draft stays in the box either way. When the outcome is unknown
      // the message may already be sent — say so instead of inviting a retry.
      const unknown = err instanceof ApiError && err.body?.error === "send_outcome_unknown";
      toast({
        title: unknown ? "Not sure it was sent" : "Couldn't send reply",
        description: unknown
          ? "We couldn't confirm whether your mail provider received it. Check your Sent folder before sending again — your draft is still here."
          : err instanceof Error
            ? err.message
            : "Try again in a moment.",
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
          aria-label="Back to message list"
          data-testid="button-mail-back"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        </Button>
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <Avatar className="h-9 w-9">
            <AvatarFallback className="text-xs">
              {initials(selected.fromName, selected.from)}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <div className="font-medium truncate">{selected.fromName || selected.from}</div>
            <div className="text-xs text-muted-foreground truncate">{selected.from}</div>
          </div>
        </div>
        <Button
          size="sm"
          onClick={() => changeDraft((d) => ({ ...d, open: !d.open }))}
          data-testid="button-mail-reply"
          aria-expanded={showReply}
        >
          <Send className="h-4 w-4 mr-1" aria-hidden="true" />
          Reply
        </Button>
      </div>

      <ScrollArea className="flex-1">
        <div className="p-4 space-y-4">
          <h2 className="text-section-h2">{selected.subject || "(No subject)"}</h2>
          {/* One-line Pax summary — the "what is this" glance above the body. */}
          {!wantSummary ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setWantSummary(true)}
              data-testid="button-summarize-message"
              title="Sends this message's text to Pax's AI provider to summarize it"
            >
              <Sparkles className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
              Summarize with Pax
            </Button>
          ) : summaryLoading ? (
            <div
              className="flex items-center gap-2 rounded-card border border-primary/20 bg-primary/5 px-3 py-2"
              role="status"
              aria-live="polite"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="sr-only">Summarizing…</span>
              <Skeleton announce={false} className="h-3.5 w-2/3" />
            </div>
          ) : summary ? (
            <p className="flex items-start gap-2 rounded-card border border-primary/20 bg-primary/5 px-3 py-2 text-sm text-foreground/90">
              <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>{summary}</span>
            </p>
          ) : null}
          {isLoading ? (
            <div className="space-y-2" role="status" aria-live="polite">
              <span className="sr-only">Loading message…</span>
              <Skeleton announce={false} className="h-4 w-3/4" />
              <Skeleton announce={false} className="h-4 w-full" />
              <Skeleton announce={false} className="h-4 w-5/6" />
            </div>
          ) : isError ? (
            <p className="text-sm text-acr-warn" role="alert">
              Couldn't load this message. It stays safe in your mailbox — try selecting it again.
            </p>
          ) : full?.bodyHtml ? (
            <div
              className="prose prose-sm dark:prose-invert max-w-none"
              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(full.bodyHtml) }}
            />
          ) : (
            <div className="whitespace-pre-wrap text-sm">
              {full?.bodyText || selected.snippet || "(No content)"}
            </div>
          )}

          {showReply && (
            <div className="border-t pt-4 space-y-3">
              <Label htmlFor="mail-reply" className="sr-only">
                Reply to {selected.from}
              </Label>
              <Textarea
                id="mail-reply"
                placeholder="Type your reply…"
                value={replyText}
                onChange={(e) => { const text = e.target.value; changeDraft((d) => ({ ...d, text })); }}
                rows={5}
                autoCapitalize="sentences"
                data-testid="input-mail-reply"
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={() => changeDraft((d) => ({ ...EMPTY_MAIL_REPLY, sending: d.sending }))}
                  data-testid="button-mail-cancel-reply"
                >
                  {Verbs.CANCEL}
                </Button>
                <Button
                  onClick={() => send.mutate()}
                  disabled={!replyText.trim() || draft.sending}
                  data-testid="button-mail-send-reply"
                >
                  {draft.sending ? (
                    <Loader2 className="h-4 w-4 mr-1 animate-spin" aria-hidden="true" />
                  ) : (
                    <Send className="h-4 w-4 mr-1" aria-hidden="true" />
                  )}
                  Send
                </Button>
              </div>
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

// ── Panel ────────────────────────────────────────────────────────────────────

export function NativeMailPanel() {
  const [activeMailboxId, setActiveMailboxId] = useState<number | null>(null);
  const [selected, setSelected] = useState<NormalizedMessage | null>(null);
  const drafts = useDrafts(EMPTY_MAIL_REPLY);
  const openKey = `${activeMailboxId}:${selected?.id}`;
  const [search, setSearch] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");

  const { data: mailboxData, isLoading: mailboxesLoading, isLoadingError: mailboxesFailed, error: mailboxesError, refetch: refetchMailboxes, isRefetching: mailboxesRetrying } = useQuery<{
    mailboxes: MailboxRow[];
  }>({
    queryKey: ["/api/mailbox"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/mailbox");
      return res.json();
    },
  });

  // Only the mailboxes this user linked: reading or sending acts as the
  // linking person's own account, and the server refuses anyone else's.
  const mailboxes = useMemo(() => (mailboxData?.mailboxes ?? []).filter((m) => m.mine !== false), [mailboxData]);

  // Auto-select the first connected mailbox.
  useEffect(() => {
    if (activeMailboxId === null && mailboxes.length > 0) {
      setActiveMailboxId(mailboxes[0].id);
    }
  }, [mailboxes, activeMailboxId]);

  const activeMailbox = mailboxes.find((m) => m.id === activeMailboxId) ?? null;

  const {
    data: listData,
    isLoading: listLoading,
    isError: listError,
    isFetching: listFetching,
    refetch,
  } = useQuery<{ messages: NormalizedMessage[]; nextPageToken?: string }>({
    queryKey: ["/api/mailbox", activeMailboxId, "messages", submittedQuery],
    enabled: activeMailboxId !== null,
    queryFn: async () => {
      const qs = submittedQuery ? `?q=${encodeURIComponent(submittedQuery)}` : "";
      const res = await apiRequest("GET", `/api/mailbox/${activeMailboxId}/messages${qs}`);
      if (!res.ok) throw new Error(`${res.status}`);
      return res.json();
    },
  });

  const messages = listData?.messages ?? [];

  // A failed read is not "no mailbox": a connected one must not be asked for again.
  if (mailboxesFailed) {
    return (
      <div className="flex-1 flex items-center justify-center p-4">
        <QueryErrorState
          error={mailboxesError}
          onRetry={() => void refetchMailboxes()}
          isRetrying={mailboxesRetrying}
          title="Couldn't load your mail"
          description="Your connected inbox hasn't changed. Try again."
          testId="error-state-native-mail"
        />
      </div>
    );
  }

  // No mailbox connected → agency empty state pointing at the connectors hub.
  if (!mailboxesLoading && mailboxes.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-4">
        <EmptyState
          icon={Mail}
          headline="Connect your business inbox"
          subtitle="Link your own Gmail or Outlook and RangeMeridian becomes the intelligent inbox over it — your account, your mail, no copy kept here."
          cta={{
            label: "Connect a mailbox",
            href: "/settings/byok",
            "data-testid": "native-mail-connect",
          }}
          actionIcon={null}
          testId="native-mail-empty"
        />
      </div>
    );
  }

  return (
    <div className="flex flex-1 overflow-hidden min-h-0" data-testid="native-mail-panel">
      {/* ── Left: mailbox picker + message list ── */}
      <div className={`${selected ? "hidden md:flex" : "flex"} w-full md:w-96 border-r flex-col min-h-0`}>
        <div className="p-3 border-b space-y-2">
          <div className="flex items-center gap-2">
            {mailboxesLoading ? (
              <Skeleton className="h-9 flex-1" />
            ) : (
              <Select
                value={activeMailboxId ? String(activeMailboxId) : undefined}
                onValueChange={(v) => {
                  setActiveMailboxId(Number(v));
                  setSelected(null);
                }}
              >
                <SelectTrigger className="flex-1" data-testid="select-active-mailbox" aria-label="Choose mailbox">
                  <SelectValue placeholder="Choose a mailbox" />
                </SelectTrigger>
                <SelectContent>
                  {mailboxes.map((mb) => (
                    <SelectItem key={mb.id} value={String(mb.id)}>
                      {mb.emailAddress}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {activeMailbox && <MailboxSettingsDialog mailbox={activeMailbox} />}
            <Button
              size="icon"
              variant="ghost"
              aria-label="Refresh messages"
              onClick={() => refetch()}
              disabled={listFetching}
              data-testid="button-mail-refresh"
            >
              <RefreshCw className={`h-4 w-4 ${listFetching ? "animate-spin" : ""}`} aria-hidden="true" />
            </Button>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setSubmittedQuery(search.trim());
            }}
            className="relative"
          >
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <Input
              type="search"
              placeholder="Search this mailbox…"
              aria-label="Search mailbox"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              data-testid="input-mail-search"
            />
          </form>
        </div>

        <ScrollArea className="flex-1">
          {listLoading ? (
            <div className="p-3 space-y-3" role="status" aria-live="polite">
              <span className="sr-only">Loading messages…</span>
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="flex items-start gap-3">
                  <Skeleton announce={false} className="h-9 w-9 rounded-full shrink-0" />
                  <div className="flex-1 space-y-1.5">
                    <Skeleton announce={false} className="h-3.5 w-1/2" />
                    <Skeleton announce={false} className="h-3 w-3/4" />
                  </div>
                </div>
              ))}
            </div>
          ) : listError ? (
            <div className="p-6 text-center">
              <p className="text-sm text-acr-warn mb-3" role="alert">
                Couldn't reach this mailbox right now.
              </p>
              <Button variant="outline" size="sm" onClick={() => refetch()} data-testid="button-mail-retry">
                <RefreshCw className="h-4 w-4 mr-1" aria-hidden="true" />
                Try again
              </Button>
            </div>
          ) : messages.length === 0 ? (
            <div className="p-8 text-center text-sm text-muted-foreground">
              {submittedQuery ? "No messages match your search." : "No messages in this mailbox."}
            </div>
          ) : (
            <ul className="list-none p-0 m-0" role="list" aria-label="Messages">
              {messages.map((msg) => (
                <li key={msg.id}>
                  <div
                    role="button"
                    tabIndex={0}
                    aria-current={selected?.id === msg.id ? "true" : undefined}
                    onClick={() => setSelected(msg)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelected(msg);
                      }
                    }}
                    className={`flex items-start gap-3 p-3 cursor-pointer border-b transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
                      selected?.id === msg.id
                        ? "bg-[color:var(--acr-brand-soft)]"
                        : "hover:bg-[color:var(--acr-surface-2)]"
                    }`}
                    data-testid={`native-mail-row-${msg.id}`}
                  >
                    <Avatar className="h-9 w-9 shrink-0">
                      <AvatarFallback className="text-xs">
                        {initials(msg.fromName, msg.from)}
                      </AvatarFallback>
                    </Avatar>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-sm truncate ${msg.unread ? "font-semibold text-[color:var(--acr-ink)]" : "text-[color:var(--acr-ink-2)]"}`}
                        >
                          {msg.fromName || msg.from}
                        </span>
                        <span className="text-xs text-[color:var(--acr-ink-3)] shrink-0 tabular-nums">
                          {relative(msg.date)}
                        </span>
                      </div>
                      <div
                        className={`text-sm truncate ${msg.unread ? "font-medium text-[color:var(--acr-ink)]" : "text-[color:var(--acr-ink-3)]"}`}
                      >
                        {msg.subject || "(No subject)"}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">{msg.snippet}</div>
                      {msg.unread && (
                        <Badge variant="secondary" className="mt-1 text-xs">
                          Unread
                        </Badge>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>
      </div>

      {/* ── Right: reading pane ── */}
      <div className={`${selected ? "flex" : "hidden md:flex"} flex-1 flex-col min-w-0`}>
        {selected && activeMailboxId !== null ? (
          <MessageReader
            // One reader per message: a reply is only ever for the one it is under.
            key={openKey}
            mailboxId={activeMailboxId}
            selected={selected}
            draft={drafts.read(openKey)}
            changeDraft={(update) => drafts.change(openKey, update)}
            onBack={() => setSelected(null)}
          />
        ) : (
          <div className="flex-1 flex items-center justify-center p-4">
            <EmptyState
              icon={Mail}
              headline="Select a message"
              subtitle="Choose a message from the list to read and reply here."
              cta={{ label: "", _noOp: true }}
              testId="native-mail-select-prompt"
            />
          </div>
        )}
      </div>
    </div>
  );
}
