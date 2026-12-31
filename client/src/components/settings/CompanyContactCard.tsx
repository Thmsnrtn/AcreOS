/**
 * CompanyContactCard — the phone, email and address a customer prints under
 * their company name (Settings → Organization).
 *
 * Borrower statements, offer letters, contracts and flyers read
 * organizations.settings.companyPhone / companyEmail / companyAddress, and
 * PATCH /api/organization has always accepted them, but no screen set them, so
 * every document went out without them.
 *
 * The same email and phone are where plan notices go (server/services/dunning.ts),
 * so the card says that before anyone fills them in.
 */
import { useEffect, useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Contact } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useOrganization, useUserPermissions } from "@/hooks/use-organization";
import { useToast } from "@/hooks/use-toast";
import { Verbs } from "@/lib/labels";
import { apiRequest } from "@/lib/queryClient";
import type { OrganizationView } from "@shared/accountViews";
import { isEmailShape } from "@shared/security/emailShape";

type ContactDetails = { companyPhone: string; companyEmail: string; companyAddress: string };

function storedDetails(org: OrganizationView | undefined): ContactDetails {
  return {
    companyPhone: org?.settings?.companyPhone ?? "",
    companyEmail: org?.settings?.companyEmail ?? "",
    companyAddress: org?.settings?.companyAddress ?? "",
  };
}

export function CompanyContactCard() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const phoneId = useId();
  const emailId = useId();
  const addressId = useId();
  const orgQuery = useOrganization();
  const roleQuery = useUserPermissions();
  const stored = storedDetails(orgQuery.data);
  const [draft, setDraft] = useState<ContactDetails>(stored);

  // Follow the stored values when they load or change, not on every render: a
  // refetch that brings the same values back must not wipe what is being typed.
  const { companyPhone, companyEmail, companyAddress } = stored;
  useEffect(() => {
    setDraft({ companyPhone, companyEmail, companyAddress });
  }, [companyPhone, companyEmail, companyAddress]);

  const trimmed: ContactDetails = {
    companyPhone: draft.companyPhone.trim(),
    companyEmail: draft.companyEmail.trim(),
    companyAddress: draft.companyAddress.trim(),
  };
  const changed =
    trimmed.companyPhone !== companyPhone ||
    trimmed.companyEmail !== companyEmail ||
    trimmed.companyAddress !== companyAddress;
  const emailWrong = trimmed.companyEmail !== "" && !isEmailShape(trimmed.companyEmail);

  const save = useMutation({
    // Only these three go up. The server merges them over the stored settings,
    // so a teammate's change to another setting is not put back.
    mutationFn: async (settings: ContactDetails) => {
      const res = await apiRequest("PATCH", "/api/organization", { settings });
      return (await res.json()) as OrganizationView;
    },
    onSuccess: (org) => {
      queryClient.setQueryData(["/api/organization"], org);
      toast({ title: "Contact details saved", description: "New documents use them. Ones already sent keep what they had." });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["/api/organization"] }),
  });

  const loadError = orgQuery.isLoadingError ? orgQuery : roleQuery.isLoadingError ? roleQuery : null;
  const canEdit = roleQuery.data?.role === "owner" || roleQuery.data?.role === "admin";

  return (
    <Card data-testid="card-company-contact">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="flex items-center gap-2">
          <Contact className="w-5 h-5" aria-hidden="true" />
          Company contact details
        </CardTitle>
        <CardDescription>
          Printed under your company name on borrower statements, offer letters, contracts and flyers. Anything left blank
          is left off.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loadError ? (
          <QueryErrorState
            compact
            error={loadError.error}
            onRetry={() => void loadError.refetch()}
            isRetrying={loadError.isRefetching}
            title="Couldn't load your contact details"
            testId="error-company-contact"
          />
        ) : !orgQuery.data || !roleQuery.data ? (
          <div className="space-y-4">
            <Skeleton className="h-11 w-full" announceText="Loading contact details" />
            <Skeleton className="h-11 w-full" announce={false} />
            <Skeleton className="h-11 w-full" announce={false} />
          </div>
        ) : !canEdit ? (
          <div className="space-y-3 text-sm">
            <dl className="space-y-2">
              {(
                [
                  ["Phone", companyPhone],
                  ["Email", companyEmail],
                  ["Address", companyAddress],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="flex flex-wrap gap-x-2">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="break-words">{value || "Not set"}</dd>
                </div>
              ))}
            </dl>
            <p className="text-muted-foreground">An owner or admin can change these.</p>
          </div>
        ) : (
          <form
            noValidate
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (changed && !emailWrong && !save.isPending) save.mutate(trimmed);
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor={phoneId}>Phone</Label>
                <Input
                  id={phoneId}
                  type="tel"
                  autoComplete="work tel"
                  maxLength={50}
                  value={draft.companyPhone}
                  onChange={(e) => setDraft((d) => ({ ...d, companyPhone: e.target.value }))}
                  data-testid="input-company-phone"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor={emailId}>Email</Label>
                <Input
                  id={emailId}
                  type="email"
                  autoComplete="work email"
                  maxLength={255}
                  value={draft.companyEmail}
                  onChange={(e) => setDraft((d) => ({ ...d, companyEmail: e.target.value }))}
                  aria-invalid={emailWrong || undefined}
                  aria-describedby={emailWrong ? `${emailId}-error` : undefined}
                  data-testid="input-company-email"
                />
                {emailWrong && (
                  <p id={`${emailId}-error`} className="text-sm text-destructive" data-testid="text-company-email-error">
                    Enter a full email address, like name@example.com.
                  </p>
                )}
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor={addressId}>Address</Label>
              <Input
                id={addressId}
                autoComplete="work street-address"
                maxLength={500}
                value={draft.companyAddress}
                onChange={(e) => setDraft((d) => ({ ...d, companyAddress: e.target.value }))}
                data-testid="input-company-address"
              />
              <p className="text-sm text-muted-foreground">
                Street, city, state and ZIP on one line. The return address on mail is separate, in Mail Settings under
                Notifications.
              </p>
            </div>
            <p className="text-sm text-muted-foreground" data-testid="text-plan-payment-notices">
              We use these too. If a payment for your plan fails, we email this address instead of the account owner's
              and text this phone once. The owner can turn the text off in Notifications.
            </p>
            <Button
              type="submit"
              className="min-h-11"
              disabled={!changed || emailWrong || save.isPending}
              data-testid="button-save-company-contact"
            >
              {save.isPending ? "Saving…" : Verbs.SAVE}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
