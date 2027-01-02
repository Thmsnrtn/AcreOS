/**
 * What a landlord writes down on a walk-through: the date, the kind, and what
 * each room was like. The same form records an inspection and corrects one.
 * A room left at "Not checked" is not saved, so the record never says a room
 * was looked at when it was not.
 */
import { useState } from "react";
import { PlusCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { todayForInput } from "@/lib/calendar-date";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import {
  INSPECTION_KIND_NAMES, ROOM_CONDITION_NAMES, ROOM_CONDITIONS, type InspectedRoom, type RoomCondition,
} from "@shared/rental/inspections";
import type { InspectionKind } from "@shared/schema";

export interface InspectionValues {
  kind: InspectionKind;
  inspectionDate: string;
  conductedBy: string | null;
  checklist: InspectedRoom[];
  notes: string | null;
}

interface RoomDraft { area: string; condition: RoomCondition | ""; notes: string }

const USUAL_ROOMS = ["Kitchen", "Living room", "Bedroom", "Bathroom", "Floors", "Walls and paint", "Windows and doors", "Appliances", "Outside"];
const SELECT = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function InspectionForm({ initial, saving, error, submitLabel, onSubmit, onCancel }: {
  initial?: InspectionValues;
  saving: boolean;
  error: unknown;
  submitLabel: string;
  onSubmit: (values: InspectionValues) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<InspectionKind | "">(initial?.kind ?? "");
  const [date, setDate] = useState(initial?.inspectionDate ?? "");
  const [by, setBy] = useState(initial?.conductedBy ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [rooms, setRooms] = useState<RoomDraft[]>(() =>
    initial
      ? initial.checklist.map((r) => ({ area: r.area, condition: r.condition, notes: r.notes ?? "" }))
      : USUAL_ROOMS.map((area) => ({ area, condition: "", notes: "" })));
  const change = (i: number, patch: Partial<RoomDraft>) => setRooms((all) => all.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const unnamed = rooms.some((r) => r.condition !== "" && !r.area.trim());
  // Words typed beside a room nobody rated would be lost on saving.
  const unrated = rooms.filter((r) => r.condition === "" && r.notes.trim());
  const ready = kind !== "" && date !== "" && !unnamed && unrated.length === 0;

  const submit = () => {
    if (kind === "" || !ready) return;
    onSubmit({
      kind,
      inspectionDate: date,
      conductedBy: by.trim() || null,
      notes: notes.trim() || null,
      checklist: rooms.flatMap((r) =>
        r.condition === "" ? [] : [{ area: r.area.trim(), condition: r.condition, ...(r.notes.trim() ? { notes: r.notes.trim() } : {}) }]),
    });
  };

  return (
    <div className="space-y-4 text-sm" data-testid="inspection-form">
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <Label htmlFor="inspection-kind">Kind</Label>
          <select id="inspection-kind" className={SELECT} value={kind} onChange={(e) => setKind(e.target.value as InspectionKind | "")}>
            <option value="">Choose one</option>
            {(Object.keys(INSPECTION_KIND_NAMES) as InspectionKind[]).map((k) => <option key={k} value={k}>{INSPECTION_KIND_NAMES[k]}</option>)}
          </select>
        </div>
        <div>
          <Label htmlFor="inspection-date">Date you walked it</Label>
          <Input id="inspection-date" type="date" max={todayForInput()} value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="inspection-by">Who did it (optional)</Label>
          <Input id="inspection-by" value={by} maxLength={200} onChange={(e) => setBy(e.target.value)} />
        </div>
      </div>
      {kind === "move_out" && (
        <p className="text-muted-foreground" data-testid="inspection-move-out-note">
          The deposit deadline is counted from this date, or from the day the lease ended if that came first. Ending the lease is a separate step.
        </p>
      )}

      <fieldset className="space-y-2">
        <legend className="font-medium">Rooms</legend>
        <p className="text-muted-foreground">Rooms left at “Not checked” are not saved.</p>
        {rooms.map((r, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[1fr_9rem_1.5fr]">
            <Input aria-label={`Room ${i + 1}`} value={r.area} maxLength={120} onChange={(e) => change(i, { area: e.target.value })} />
            <select
              aria-label={`Condition of ${r.area.trim() || `room ${i + 1}`}`}
              className={SELECT}
              value={r.condition}
              onChange={(e) => change(i, { condition: e.target.value as RoomCondition | "" })}
            >
              <option value="">Not checked</option>
              {ROOM_CONDITIONS.map((c) => <option key={c} value={c}>{ROOM_CONDITION_NAMES[c]}</option>)}
            </select>
            <Input
              aria-label={`Notes on ${r.area.trim() || `room ${i + 1}`}`}
              placeholder="Notes"
              value={r.notes}
              maxLength={2000}
              onChange={(e) => change(i, { notes: e.target.value })}
            />
          </div>
        ))}
        <Button type="button" size="sm" variant="outline" onClick={() => setRooms((all) => [...all, { area: "", condition: "", notes: "" }])}>
          <PlusCircle className="mr-1 h-4 w-4" aria-hidden="true" /> Add a room
        </Button>
      </fieldset>

      <div>
        <Label htmlFor="inspection-notes">Anything else (optional)</Label>
        <Textarea id="inspection-notes" value={notes} maxLength={10_000} onChange={(e) => setNotes(e.target.value)} />
      </div>

      {unnamed && <p role="alert" className="text-destructive">Name every room you rated.</p>}
      {unrated.length > 0 && (
        <p role="alert" className="text-destructive">
          Choose a condition for {unrated.map((r) => r.area.trim() || "the unnamed room").join(", ")}, or clear the notes there.
        </p>
      )}
      {error ? (
        <p role="alert" className="text-destructive" data-testid="inspection-error">{refusalMessage(error)}</p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>{Verbs.CANCEL}</Button>
        <Button type="button" disabled={!ready || saving} onClick={submit} data-testid="button-save-inspection">{submitLabel}</Button>
      </div>
    </div>
  );
}
