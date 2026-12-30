/**
 * A lease's inspections: the ones on record, and recording a new one. Opened
 * from the lease's row on /leases. Photos and the deposit figures live on the
 * inspection's own page, which this links to.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";

import { InspectionForm, type InspectionValues } from "@/components/rentals/inspection-form";
import { QueryErrorFor } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCalendarDate } from "@/lib/calendar-date";
import { postJson } from "@/lib/lease-form";
import { queryClient } from "@/lib/queryClient";
import { INSPECTION_KIND_NAMES } from "@shared/rental/inspections";
import type { InspectionKind } from "@shared/schema";

interface InspectionSummary {
  id: string;
  leaseId: string | null;
  kind: InspectionKind;
  inspectionDate: string;
  areas: number;
  damaged: number;
  photoCount: number;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function LeaseInspections({ leaseId, propertyId, name }: { leaseId: string; propertyId: number; name: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" className="mt-1" data-testid={`inspections-${leaseId}`} onClick={() => setOpen(true)}>
        Inspections
      </Button>
      {open && (
        <Dialog open onOpenChange={(o) => { if (!o) setOpen(false); }}>
          <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Inspections</DialogTitle>
              <DialogDescription>{name}</DialogDescription>
            </DialogHeader>
            <Body leaseId={leaseId} propertyId={propertyId} />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function Body({ leaseId, propertyId }: { leaseId: string; propertyId: number }) {
  const [adding, setAdding] = useState(false);
  const [, navigate] = useLocation();
  const key = ["/api/properties", propertyId, "inspections"];
  const list = useQuery<{ inspections: InspectionSummary[] }>({
    queryKey: key,
    queryFn: async () => {
      const res = await fetch(`/api/properties/${propertyId}/inspections`, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: inspections`);
      return res.json();
    },
  });
  const save = useMutation({
    mutationFn: (values: InspectionValues) =>
      postJson<{ inspection: { id: string } }>(`/api/properties/${propertyId}/inspections`, { ...values, leaseId }),
    onSuccess: ({ inspection }) => {
      void queryClient.invalidateQueries({ queryKey: key });
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      navigate(`/inspections/${inspection.id}`);
    },
  });

  if (adding) {
    return (
      <InspectionForm
        saving={save.isPending}
        error={save.error}
        submitLabel="Save inspection"
        onSubmit={(values) => save.mutate(values)}
        onCancel={() => { save.reset(); setAdding(false); }}
      />
    );
  }
  const mine = list.data?.inspections.filter((i) => i.leaseId === leaseId) ?? [];
  return (
    <div className="space-y-3 text-sm">
      {list.isError ? (
        <QueryErrorFor q={list} what="this lease's inspections" />
      ) : list.isLoading ? (
        <Skeleton className="h-16" />
      ) : mine.length === 0 ? (
        <p data-testid="no-inspections">
          None recorded yet. A move-in inspection with photos is what shows, at move-out, which damage is new.
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {mine.map((i) => (
            <li key={i.id}>
              <Link
                href={`/inspections/${i.id}`}
                className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="font-medium">{INSPECTION_KIND_NAMES[i.kind]}, {formatCalendarDate(i.inspectionDate)}</span>
                <span className="text-muted-foreground">
                  {count(i.areas, "room", "rooms")}{i.damaged > 0 ? `, ${i.damaged} damaged` : ""}, {count(i.photoCount, "photo", "photos")}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <Button onClick={() => setAdding(true)} data-testid="button-add-inspection">Record an inspection</Button>
    </div>
  );
}
