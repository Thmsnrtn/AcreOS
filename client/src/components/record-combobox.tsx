/**
 * RecordCombobox — choose one (or several) of the org's own records by what a
 * person recognises it by (a name, an address, a date and an amount), never by
 * typing its database number.
 *
 * `PropertyCombobox` is the same idea for properties and searches on the
 * server. This one is the presentational core the Lead, Deal and Note pickers
 * in `record-pickers.tsx` sit on: the caller supplies the options and says
 * whether the list is searched on the server (`onSearch`) or filtered here, and
 * whether more records exist than were loaded (`total`, `onLoadMore`) — a list
 * that stops at the first page must say so, not read as "that is all of them".
 */
import { useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

export interface RecordOption {
  id: number;
  label: string;
}

export interface RecordComboboxProps {
  /** Chosen ids. A single-choice picker passes zero or one. */
  selected: number[];
  /** Called with the id that was picked (single) or toggled (multiple). */
  onPick: (id: number) => void;
  options: RecordOption[];
  /** Words for the thing being chosen, singular: "lead", "deal", "note". */
  noun: string;
  multiple?: boolean;
  isLoading?: boolean;
  isError?: boolean;
  onRetry?: () => void;
  /** Server-searched lists pass this; otherwise the loaded options are filtered here. */
  onSearch?: (term: string) => void;
  /** For an optional link: offers "No {noun}" and calls this. */
  onClear?: () => void;
  /** How many records exist in all, when more than `options` were loaded. */
  total?: number;
  onLoadMore?: () => void;
  /** The chosen record's name when it is not among `options` (a preselected value). */
  selectedLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
  /** Passed by FormControl so validation messages attach to the control. */
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  "data-testid"?: string;
  className?: string;
}

export function RecordCombobox({
  selected,
  onPick,
  options,
  noun,
  multiple = false,
  isLoading = false,
  isError = false,
  onRetry,
  onSearch,
  total,
  onLoadMore,
  onClear,
  selectedLabel,
  placeholder,
  disabled,
  id,
  className,
  ...rest
}: RecordComboboxProps) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");

  const byId = new Map(options.map((o) => [o.id, o.label]));
  const names = selected.map((s) => byId.get(s) ?? selectedLabel ?? `Chosen ${noun}`);
  const triggerText =
    selected.length === 0
      ? placeholder ?? `Choose a ${noun}…`
      : multiple
        ? selected.length === 1
          ? names[0]
          : `${selected.length} ${noun}s chosen`
        : names[0];

  const needle = input.trim().toLowerCase();
  const shown = onSearch || !needle ? options : options.filter((o) => o.label.toLowerCase().includes(needle));

  return (
    <Popover open={open} onOpenChange={setOpen} modal>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={rest["aria-label"] ?? `Choose a ${noun}`}
          aria-describedby={rest["aria-describedby"]}
          aria-invalid={rest["aria-invalid"]}
          data-testid={rest["data-testid"]}
          disabled={disabled}
          className={cn("w-full justify-between font-normal", selected.length === 0 && "text-muted-foreground", className)}
        >
          <span className="truncate">{triggerText}</span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[var(--radix-popover-trigger-width)] min-w-[280px] p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput
            placeholder={`Search ${noun}s…`}
            value={input}
            onValueChange={(v) => {
              setInput(v);
              onSearch?.(v);
            }}
          />
          <CommandList>
            {isError ? (
              <div className="px-3 py-4 text-sm text-muted-foreground" role="alert">
                Couldn't load your {noun}s.{" "}
                {onRetry && (
                  <button
                    type="button"
                    className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                    onClick={onRetry}
                  >
                    Try again
                  </button>
                )}
              </div>
            ) : isLoading ? (
              <div className="px-3 py-4 text-sm text-muted-foreground">Loading…</div>
            ) : (
              <>
                <CommandEmpty>{needle ? `No ${noun}s match.` : `No ${noun}s yet.`}</CommandEmpty>
                <CommandGroup>
                  {onClear && (
                    <CommandItem
                      value="__none"
                      onSelect={() => {
                        onClear();
                        setOpen(false);
                      }}
                    >
                      <Check className={cn("mr-2 h-4 w-4", selected.length === 0 ? "opacity-100" : "opacity-0")} aria-hidden="true" />
                      No {noun}
                    </CommandItem>
                  )}
                  {shown.map((o) => (
                    <CommandItem
                      key={o.id}
                      value={String(o.id)}
                      onSelect={() => {
                        onPick(o.id);
                        if (!multiple) setOpen(false);
                      }}
                    >
                      <Check className={cn("mr-2 h-4 w-4", selected.includes(o.id) ? "opacity-100" : "opacity-0")} aria-hidden="true" />
                      <span className="truncate">{o.label}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
                {total !== undefined && total > options.length && (
                  <div className="px-3 py-2 text-xs text-muted-foreground" data-testid="record-combobox-more">
                    Showing {options.length} of {total}
                    {onSearch ? " — type to narrow." : "."}{" "}
                    {onLoadMore && !onSearch && (
                      <button
                        type="button"
                        className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                        onClick={onLoadMore}
                      >
                        Show more
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
