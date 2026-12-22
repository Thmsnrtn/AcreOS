/**
 * Add a cash buyer with a buy box, or edit a buyer's buy box.
 *
 * A buyer is a lead plus a buyer profile. Adding one either uses a lead already
 * on file or creates one (type "buyer") through the ordinary lead route, then
 * saves the buy box with POST /api/ai/buyer-matching/profile. Nothing here
 * records any texting or calling consent.
 *
 * Mount it only while open: the fields are read once, on mount.
 */
import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { LeadCombobox } from "@/components/record-pickers";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { readNumber } from "./readNumber";

/** One row of GET /api/buyer-profiles. */
export interface Buyer {
  id: number;
  leadId: number | null;
  name: string | null;
  email: string | null;
  optedOut: boolean;
  isActive: boolean;
  targetStates: string[];
  targetCounties: string[];
  priceRangeMin: number | null;
  priceRangeMax: number | null;
  acreageMin: number | null;
  acreageMax: number | null;
  financingType: string | null;
  lastContactDate: string | null;
}

interface BuyBox {
  targetStates: string[] | null;
  targetCounties: string[] | null;
  priceRangeMin: number | null;
  priceRangeMax: number | null;
  acreageMin: number | null;
  acreageMax: number | null;
  financing: boolean;
}

const list = (raw: string) => {
  const items = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? items : null;
};
const text = (n: number | null | undefined) => (n == null ? "" : String(n));

function initialBox(b?: Buyer) {
  return {
    states: b?.targetStates.join(", ") ?? "",
    counties: b?.targetCounties.join(", ") ?? "",
    minPrice: text(b?.priceRangeMin),
    maxPrice: text(b?.priceRangeMax),
    minAcres: text(b?.acreageMin),
    maxAcres: text(b?.acreageMax),
    cash: b ? b.financingType === "cash" : true,
  };
}

/** The buy box, or the first thing wrong with it. */
function readBuyBox(f: ReturnType<typeof initialBox>): BuyBox | { error: string } {
  const states = list(f.states)?.map((s) => s.toUpperCase()) ?? null;
  if (states?.some((s) => !/^[A-Z]{2}$/.test(s))) return { error: "Use two-letter state codes, separated by commas." };
  const minPrice = readNumber(f.minPrice);
  const maxPrice = readNumber(f.maxPrice);
  if (minPrice === undefined || maxPrice === undefined) return { error: "Prices must be dollar amounts." };
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) return { error: "The lowest price is above the highest price." };
  const minAcres = readNumber(f.minAcres);
  const maxAcres = readNumber(f.maxAcres);
  if (minAcres === undefined || maxAcres === undefined) return { error: "Acreage must be a number." };
  if (minAcres !== null && maxAcres !== null && minAcres > maxAcres) return { error: "The smallest acreage is above the largest acreage." };
  return {
    targetStates: states,
    targetCounties: list(f.counties),
    priceRangeMin: minPrice,
    priceRangeMax: maxPrice,
    acreageMin: minAcres,
    acreageMax: maxAcres,
    financing: f.cash,
  };
}

export function BuyerDialog({ buyer, buyers, onClose }: { buyer?: Buyer; buyers: Buyer[]; onClose: () => void }) {
  const { toast } = useToast();
  const [box, setBox] = useState(() => initialBox(buyer));
  const [source, setSource] = useState<"new" | "existing">("new");
  const [leadId, setLeadId] = useState<number | null>(null);
  const [person, setPerson] = useState({ firstName: "", lastName: "", email: "", phone: "" });
  // Set once the new lead is saved, so a retry after a failed buy box does not
  // create the same person twice.
  const [savedLeadId, setSavedLeadId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async (values: BuyBox) => {
      if (buyer) {
        await apiRequest("PATCH", `/api/buyer-profiles/${buyer.id}`, values);
        return;
      }
      let id = source === "existing" ? leadId : savedLeadId;
      if (id === null) {
        const res = await apiRequest("POST", "/api/leads", {
          type: "buyer",
          firstName: person.firstName.trim(),
          lastName: person.lastName.trim(),
          email: person.email.trim() || null,
          phone: person.phone.trim() || null,
        }, { idempotent: true });
        const lead = (await res.json()) as { id: number };
        id = lead.id;
        setSavedLeadId(id);
      }
      // The create route takes a criterion or nothing: leave blanks out.
      const given = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
      await apiRequest("POST", "/api/ai/buyer-matching/profile", { leadId: id, ...given });
    },
    onSuccess: () => {
      toast({ title: buyer ? "Buy box saved" : "Buyer added" });
      onClose();
    },
    onError: (err) => setError(refusalMessage(err)),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/buyer-profiles"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesaler/dashboard"] });
      if (!buyer) queryClient.invalidateQueries({ queryKey: ["/api/leads"] });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!buyer && source === "new" && savedLeadId === null && !person.firstName.trim()) return setError("Enter the buyer's first name.");
    if (!buyer && source === "existing") {
      if (leadId === null) return setError("Choose the lead.");
      if (buyers.some((b) => b.leadId === leadId)) return setError("That lead is already on your buyer list. Edit their buy box there.");
    }
    const values = readBuyBox(box);
    if ("error" in values) return setError(values.error);
    setError(null);
    save.mutate(values);
  };

  const boxField = (key: Exclude<keyof typeof box, "cash">, id: string, label: string, placeholder: string, numeric = false) => (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input id={id} value={box[key]} inputMode={numeric ? "decimal" : undefined} placeholder={placeholder} onChange={(e) => setBox((b) => ({ ...b, [key]: e.target.value }))} />
    </div>
  );
  const personField = (key: keyof typeof person, id: string, label: string, type = "text") => (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input id={id} type={type} value={person[key]} disabled={savedLeadId !== null} onChange={(e) => setPerson((p) => ({ ...p, [key]: e.target.value }))} />
    </div>
  );

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{buyer ? `Buy box: ${buyer.name ?? "buyer"}` : "Add a cash buyer"}</DialogTitle>
          <DialogDescription>
            What this buyer wants to buy. Leave a line blank if they haven't said.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4" data-testid="buyer-form">
          {buyer ? (
            buyer.leadId !== null && (
              <p className="text-xs text-muted-foreground">
                Name, email and phone are on the lead. <Link href={`/leads/${buyer.leadId}`} className="text-primary hover:underline">Open the lead</Link>
              </p>
            )
          ) : (
            <div className="space-y-3">
              <RadioGroup value={source} onValueChange={(v) => setSource(v as "new" | "existing")} className="flex gap-6" aria-label="Who is the buyer?" disabled={savedLeadId !== null}>
                <div className="flex items-center gap-2">
                  <RadioGroupItem value="new" id="buyer-source-new" />
                  <Label htmlFor="buyer-source-new" className="text-sm">New person</Label>
                </div>
                <div className="flex items-center gap-2">
                  <RadioGroupItem value="existing" id="buyer-source-existing" />
                  <Label htmlFor="buyer-source-existing" className="text-sm">Already a lead</Label>
                </div>
              </RadioGroup>
              {source === "existing" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="buyer-lead" className="text-xs">Lead *</Label>
                  <LeadCombobox id="buyer-lead" value={leadId} onChange={setLeadId} aria-label="Lead" />
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {personField("firstName", "buyer-first", "First name *")}
                  {personField("lastName", "buyer-last", "Last name")}
                  {personField("email", "buyer-email", "Email (a blast needs one)", "email")}
                  {personField("phone", "buyer-phone", "Phone", "tel")}
                </div>
              )}
              {savedLeadId !== null && (
                <p className="text-xs text-muted-foreground" data-testid="buyer-lead-saved">
                  This person is saved as a lead. Only the buy box is left to save.
                </p>
              )}
            </div>
          )}
          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">Buy box</legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {boxField("states", "buyer-states", "States", "AZ, NM")}
              {boxField("counties", "buyer-counties", "Counties", "Apache, Navajo")}
              {boxField("minPrice", "buyer-min-price", "Lowest price $", "5,000", true)}
              {boxField("maxPrice", "buyer-max-price", "Highest price $", "60,000", true)}
              {boxField("minAcres", "buyer-min-acres", "Smallest acreage", "2", true)}
              {boxField("maxAcres", "buyer-max-acres", "Largest acreage", "40", true)}
            </div>
            <div className="flex items-start gap-2">
              <Checkbox id="buyer-cash" checked={box.cash} onCheckedChange={(v) => setBox((b) => ({ ...b, cash: v === true }))} />
              <Label htmlFor="buyer-cash" className="text-sm font-normal">
                Pays cash. A blast goes to cash buyers only unless you change its filter.
              </Label>
            </div>
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive" data-testid="buyer-form-error">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
            <Button type="submit" disabled={save.isPending} data-testid="buyer-save">
              {save.isPending ? "Saving…" : buyer ? Verbs.SAVE : "Add buyer"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
