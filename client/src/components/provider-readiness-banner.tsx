import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Settings } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";

type Channel = "email" | "sms";

/** Where a customer connects the accounts their email and texts go out on. */
export const SENDING_ACCOUNTS_PATH = "/settings/byok";

const WORDS = {
  email: { ready: "Email ready", missing: "Email not connected", how: "Connect Amazon SES to send" },
  sms: { ready: "Texts ready", missing: "Texts not connected", how: "Connect Twilio to send" },
} as const;

/** Whether this org's own email and texts can go out. Undefined while unknown. */
export function useSendingStatus(): Record<Channel, boolean> | undefined {
  const { data } = useQuery<Record<Channel, boolean>>({
    queryKey: ["/api/integrations/status"],
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  return data;
}

/** Says why a message cannot go out yet, and opens the page that fixes it. */
export function ProviderReadinessBanner({ channel }: { channel: Channel }) {
  const status = useSendingStatus();
  // Not read yet, or not readable: the send itself still answers.
  if (!status || status[channel]) return null;
  return (
    <div
      className="flex items-center gap-2 p-2 rounded-md bg-acr-warn/10 border border-acr-warn/20"
      data-testid={`banner-connect-${channel}`}
    >
      <AlertTriangle className="h-4 w-4 text-acr-warn flex-shrink-0" aria-hidden="true" />
      <span className="text-sm text-acr-warn">{WORDS[channel].how}</span>
      <Button asChild size="sm" variant="outline" className="ml-auto border-acr-warn/30 hover:bg-acr-warn/10">
        <Link href={SENDING_ACCOUNTS_PATH} data-testid={`link-connect-${channel}`}>
          <Settings className="h-3 w-3 mr-1" aria-hidden="true" />
          Connect
        </Link>
      </Button>
    </div>
  );
}

/** Ready or not, beside a reply box. */
export function ProviderStatusIndicator({ channel }: { channel: Channel }) {
  const status = useSendingStatus();
  if (!status) return null;
  const ready = status[channel];
  const Icon = ready ? CheckCircle2 : AlertTriangle;
  return (
    <span
      className={`inline-flex items-center gap-1 text-xs ${ready ? "text-acr-pos" : "text-acr-warn"}`}
      data-testid={`indicator-${channel}-${ready ? "ready" : "missing"}`}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {ready ? WORDS[channel].ready : WORDS[channel].missing}
    </span>
  );
}
