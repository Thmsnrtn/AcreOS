/**
 * The owner of record's name and mailing address on a tax certificate: the
 * fields the "Add certificate" form shows, and the dialog that adds or corrects
 * them afterwards. A mailed redemption notice goes to this address and is
 * refused without it. Whether an address is complete is the notice's own rule
 * (`missingOwnerAddressParts`), so this form cannot accept what the notice
 * would refuse. Saving changes the record only; nothing is mailed.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { MapPin } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { missingOwnerAddressParts, type OwnerMailingAddress } from "@shared/tax/notice";

export interface OwnerAddressDraft { line1: string; city: string; state: string; zip: string }
export const EMPTY_OWNER_ADDRESS: OwnerAddressDraft = { line1: "", city: "", state: "", zip: "" };

/** The address to send: null when every part is blank, and `problem` when only some are filled in. */
export function ownerAddressToSend(d: OwnerAddressDraft): { address: OwnerAddressDraft | null; problem: string | null } {
  const address = { line1: d.line1.trim(), city: d.city.trim(), state: d.state.trim(), zip: d.zip.trim() };
  const missing = missingOwnerAddressParts(address);
  if (missing.length === 4) return { address: null, problem: null };
  return { address, problem: missing.length > 0 ? `Add the owner's ${missing.join(", ")}, or leave the whole address blank.` : null };
}

export function OwnerAddressFields({ idPrefix, value, onChange }: { idPrefix: string; value: OwnerAddressDraft; onChange: (v: OwnerAddressDraft) => void }) {
  const field = (key: keyof OwnerAddressDraft, label: string, className = "", extra: { maxLength?: number; inputMode?: "numeric" } = {}) => (
    <div className={`space-y-1 ${className}`}>
      <Label htmlFor={`${idPrefix}-${key}`} className="text-xs">{label}</Label>
      <Input id={`${idPrefix}-${key}`} value={value[key]} onChange={(e) => onChange({ ...value, [key]: key === "state" ? e.target.value.toUpperCase() : e.target.value })} {...extra} />
    </div>
  );
  const problem = ownerAddressToSend(value).problem;
  return (
    <div className="grid grid-cols-6 gap-2">
      {field("line1", "Owner's street address (with any unit number)", "col-span-6", { maxLength: 200 })}
      {field("city", "City", "col-span-3", { maxLength: 120 })}
      {field("state", "State", "col-span-1", { maxLength: 2 })}
      {field("zip", "ZIP code", "col-span-2", { maxLength: 10, inputMode: "numeric" })}
      {problem && <p className="col-span-6 text-xs text-muted-foreground" data-testid="owner-address-problem">{problem}</p>}
    </div>
  );
}

interface OwnerRecord { ownerName: string | null; ownerAddress: OwnerMailingAddress | null }

/** Opens the owner's name and address on one certificate. `onSaved` runs once the change is stored. */
export function OwnerAddressButton({ certificateId, buttonLabel, testId, onSaved }: { certificateId: string; buttonLabel: string; testId: string; onSaved?: () => void }) {
  const [open, setOpen] = useState(false);
  const q = useQuery<{ certificate: OwnerRecord }>({ queryKey: [`/api/tax-certificates/${certificateId}`], enabled: open });
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)} data-testid={testId}>
        <MapPin className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        {buttonLabel}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Owner's name and mailing address</DialogTitle>
            <DialogDescription>Where a mailed redemption notice goes. Copy it from the county's record. Saving it mails nothing.</DialogDescription>
          </DialogHeader>
          {q.isLoading ? (
            <Skeleton className="h-40" aria-label="Loading the owner's address" />
          ) : q.isError || !q.data?.certificate ? (
            <QueryErrorState error={q.error} onRetry={() => void q.refetch()} isRetrying={q.isFetching} title="The certificate could not be loaded" />
          ) : (
            <OwnerForm certificateId={certificateId} record={q.data.certificate} onSaved={() => { setOpen(false); onSaved?.(); }} />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function OwnerForm({ certificateId, record, onSaved }: { certificateId: string; record: OwnerRecord; onSaved: () => void }) {
  const { toast } = useToast();
  const a = record.ownerAddress;
  const [name, setName] = useState(record.ownerName ?? "");
  const [draft, setDraft] = useState<OwnerAddressDraft>({ line1: a?.line1 ?? "", city: a?.city ?? "", state: a?.state ?? "", zip: a?.zip ?? "" });
  const { address, problem } = ownerAddressToSend(draft);
  const id = `cert-owner-${certificateId}`;

  const save = useMutation({
    mutationFn: async () => {
      await apiRequest("PATCH", `/api/tax-certificates/${certificateId}`, { ownerName: name.trim() || null, ownerAddress: address });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ predicate: ({ queryKey: [k] }) => typeof k === "string" && k.startsWith("/api/tax-certificates") });
      toast({ title: "Owner's address saved", description: "Nothing was mailed." });
      onSaved();
    },
  });

  return (
    <form className="space-y-3" aria-label="Owner of record" onSubmit={(e) => { e.preventDefault(); if (!problem) save.mutate(); }}>
      <div className="space-y-1">
        <Label htmlFor={`${id}-name`} className="text-xs">Owner's name</Label>
        <Input id={`${id}-name`} maxLength={240} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <OwnerAddressFields idPrefix={id} value={draft} onChange={setDraft} />
      <p className="text-xs text-muted-foreground">A mailed notice needs the name and every part of the address.</p>
      {save.isError && (
        <p role="alert" className="text-xs text-destructive" data-testid="owner-address-refused">
          Not saved. {save.error instanceof ApiError && save.error.body?.message ? save.error.body.message : save.error instanceof Error ? save.error.message : String(save.error)}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={problem !== null || save.isPending} data-testid="button-save-owner-address">{save.isPending ? "Saving…" : "Save address"}</Button>
      </div>
    </form>
  );
}
