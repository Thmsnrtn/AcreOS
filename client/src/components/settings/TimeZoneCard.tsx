/**
 * TimeZoneCard: the account's time zone (Settings → Organization).
 *
 * Due dates, late payments, reports and Pax all read organizations.timezone.
 * The column starts as Eastern Time and nothing ever wrote it, so an account
 * anywhere else ran on Eastern days.
 */
import { useEffect, useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useOrganization, useUserPermissions } from "@/hooks/use-organization";
import { useToast } from "@/hooks/use-toast";
import { deviceTimeZone } from "@/lib/device-time-zone";
import { Verbs } from "@/lib/labels";
import { apiRequest } from "@/lib/queryClient";
import type { OrganizationView } from "@shared/accountViews";
import { US_TIME_ZONES, timeZoneLabel } from "@shared/dates/timeZones";

export function TimeZoneCard() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const selectId = useId();
  const orgQuery = useOrganization();
  const roleQuery = useUserPermissions();
  // An account with no zone on file is read as UTC (server/utils/orgToday.ts).
  const stored = orgQuery.data ? (orgQuery.data.timezone ?? "UTC") : "";
  const [draft, setDraft] = useState(stored);
  useEffect(() => setDraft(stored), [stored]);

  const device = deviceTimeZone();
  // The saved zone and this device's are always on the list, whatever they are.
  const listed: string[] = US_TIME_ZONES.map((z) => z.value);
  const options = [...listed, ...[stored, device].filter((z, i, all): z is string => !!z && !listed.includes(z) && all.indexOf(z) === i)];

  const save = useMutation({
    mutationFn: async (timezone: string) => {
      const res = await apiRequest("PATCH", "/api/organization", { timezone });
      return (await res.json()) as OrganizationView;
    },
    onSuccess: (org, timezone) => {
      queryClient.setQueryData(["/api/organization"], org);
      toast({ title: "Time zone saved", description: `Your account runs on ${timeZoneLabel(timezone)} now.` });
    },
    // What is due today, late or this month can change on every screen.
    onSettled: () => queryClient.invalidateQueries(),
  });

  const loadError = orgQuery.isLoadingError ? orgQuery : roleQuery.isLoadingError ? roleQuery : null;
  const canEdit = roleQuery.data?.role === "owner" || roleQuery.data?.role === "admin";

  return (
    <Card data-testid="card-time-zone">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="flex items-center gap-2">
          <Clock className="w-5 h-5" aria-hidden="true" />
          Time zone
        </CardTitle>
        <CardDescription>
          Sets when your day starts: what is due today, what is late, and which day and year a payment counts in.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loadError ? (
          <QueryErrorState
            compact
            error={loadError.error}
            onRetry={() => void loadError.refetch()}
            isRetrying={loadError.isRefetching}
            title="Couldn't load your time zone"
            testId="error-time-zone"
          />
        ) : !orgQuery.data || !roleQuery.data ? (
          <Skeleton className="h-11 w-full" announceText="Loading time zone" />
        ) : !canEdit ? (
          <div className="space-y-3 text-sm">
            <p data-testid="text-time-zone">{timeZoneLabel(stored)}</p>
            <p className="text-muted-foreground">An owner or admin can change this.</p>
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (draft !== stored && !save.isPending) save.mutate(draft);
            }}
          >
            <div className="space-y-2">
              <Label htmlFor={selectId}>Your account runs on</Label>
              <Select value={draft} onValueChange={setDraft}>
                <SelectTrigger id={selectId} className="min-h-11 sm:max-w-sm" data-testid="select-time-zone">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.map((zone) => (
                    <SelectItem key={zone} value={zone}>
                      {timeZoneLabel(zone)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {device && device !== draft && (
                <p className="text-sm text-muted-foreground" data-testid="text-device-time-zone">
                  This device is set to {timeZoneLabel(device)}.
                </p>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              Due dates you already set stay the same. A payment taken near midnight can move to the day before or after
              in your reports.
            </p>
            <Button
              type="submit"
              className="min-h-11"
              disabled={draft === stored || save.isPending}
              data-testid="button-save-time-zone"
            >
              {save.isPending ? "Saving…" : Verbs.SAVE}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
