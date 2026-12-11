/**
 * Lead, Deal and Note pickers — choose the record by name, never by number.
 *
 * Forms that used to ask for "Lead ID", "Deal ID" or "Note ID" (a database
 * number no customer has seen) use these instead. All three read the org's own
 * records through the same endpoints the rest of the app reads, and say so when
 * the list shown is shorter than the book.
 */
import { useEffect, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { propertyLabel } from "@/components/property-combobox";
import { RecordCombobox, type RecordOption } from "@/components/record-combobox";
import { useLead, useLeadsPaginated } from "@/hooks/use-leads";
import { useNotes } from "@/hooks/use-notes";
import { usePropertiesByIds } from "@/hooks/use-properties";
import type { Deal, Lead, Note, Property } from "@shared/schema";

interface PickerBase {
  id?: string;
  /** For an optional link: offers "No …" and calls this. */
  onClear?: () => void;
  className?: string;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  "data-testid"?: string;
  placeholder?: string;
}

function leadName(l: Pick<Lead, "firstName" | "lastName" | "email" | "phone">): string {
  const name = `${l.firstName} ${l.lastName}`.trim() || "Unnamed lead";
  const how = l.email || l.phone;
  return how ? `${name} · ${how}` : name;
}

/** Pick a lead; the search runs on the server so a lead past the first page is still found. */
export function LeadCombobox({ value, onChange, ...rest }: PickerBase & { value: number | null; onChange: (id: number) => void }) {
  const [input, setInput] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setTerm(input), 250);
    return () => clearTimeout(t);
  }, [input]);
  const q = useLeadsPaginated({ page: 1, pageSize: 25, q: term });
  // The chosen lead's own read: its name is what the closed picker shows, so
  // its failure is the picker's failure too — never a silent "Chosen lead".
  const chosen = useLead(value ?? 0);
  const options: RecordOption[] = (q.data?.data ?? []).map((l) => ({ id: l.id, label: leadName(l) }));
  return (
    <RecordCombobox
      {...rest}
      noun="lead"
      selected={value ? [value] : []}
      onPick={onChange}
      options={options}
      total={q.data?.total}
      onSearch={setInput}
      selectedLabel={chosen.data ? leadName(chosen.data) : undefined}
      isLoading={q.isLoading}
      isError={q.isError || chosen.isError}
      onRetry={() => {
        q.refetch();
        chosen.refetch();
      }}
    />
  );
}

const DEAL_PAGE = 100;
type DealsPage = { data: Deal[]; total: number; page: number; totalPages: number };

function dealLabel(d: Deal, property: Property | undefined): string {
  const kind = d.type === "disposition" ? "Sale" : "Purchase";
  const where = property ? propertyLabel(property) : "a property";
  return `${kind} of ${where} · ${String(d.status).replace(/_/g, " ")}`;
}

/** Pick a deal; the book is read a page at a time and "Show more" reaches the rest. */
export function DealCombobox({ value, onChange, ...rest }: PickerBase & { value: number | null; onChange: (id: number) => void }) {
  const q = useInfiniteQuery<DealsPage>({
    // Bare '/api/deals' prefix, so every deal write invalidates this list too.
    queryKey: ["/api/deals", "picker"],
    initialPageParam: 1,
    queryFn: async ({ pageParam }) => {
      const res = await fetch(`/api/deals?page=${pageParam}&pageSize=${DEAL_PAGE}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch deals");
      return res.json();
    },
    getNextPageParam: (last) => (last.page < last.totalPages ? last.page + 1 : undefined),
  });
  const deals = (q.data?.pages ?? []).flatMap((p) => p.data);
  // The properties read names every deal; without it each label degrades to
  // "a property", so its failure is the picker's failure, with one retry.
  const props = usePropertiesByIds(deals.map((d) => d.propertyId));
  const options: RecordOption[] = deals.map((d) => ({ id: d.id, label: dealLabel(d, props.data?.get(d.propertyId)) }));
  return (
    <RecordCombobox
      {...rest}
      noun="deal"
      selected={value ? [value] : []}
      onPick={onChange}
      options={options}
      total={q.data?.pages[0]?.total}
      onLoadMore={q.hasNextPage ? () => q.fetchNextPage() : undefined}
      isLoading={q.isLoading}
      isError={q.isError || props.isError}
      onRetry={() => {
        q.refetch();
        props.refetch();
      }}
    />
  );
}

function money(v: string | number | null | undefined): string {
  const n = Number(v);
  return Number.isFinite(n) ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n) : "—";
}

function noteLabel(n: Note, property: Property | undefined): string {
  return `${property ? propertyLabel(property) : "Note"} · ${money(n.currentBalance)} balance`;
}

/** Pick one note, or several with `multiple` (a pool). */
export function NoteCombobox({
  selected,
  onPick,
  multiple,
  ...rest
}: PickerBase & { selected: number[]; onPick: (id: number) => void; multiple?: boolean }) {
  const q = useNotes();
  const notes = (q.data ?? []) as Note[];
  // As in DealCombobox: the properties read names every note, so its failure
  // is the picker's failure, with one retry.
  const props = usePropertiesByIds(notes.map((n) => n.propertyId));
  const options: RecordOption[] = notes.map((n) => ({ id: n.id, label: noteLabel(n, n.propertyId ? props.data?.get(n.propertyId) : undefined) }));
  return (
    <RecordCombobox
      {...rest}
      noun="note"
      multiple={multiple}
      selected={selected}
      onPick={onPick}
      options={options}
      isLoading={q.isLoading}
      isError={q.isError || props.isError}
      onRetry={() => {
        q.refetch();
        props.refetch();
      }}
    />
  );
}
