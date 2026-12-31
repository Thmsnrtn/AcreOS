/** Change a campaign that nobody has received yet. */
import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useUpdateCampaign } from "@/hooks/use-campaigns";
import { calendarDateFromInput, calendarDateToInput } from "@/lib/calendar-date";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { fillableMergeTokens, isCampaignChannel, leftoverPlaceholders, unfillableMergeTokens } from "@shared/outreach/campaignMergeTokens";
import type { Campaign } from "@shared/schema";

/** What must still be replaced before this copy can be sent, while it is being written. */
export function CampaignCopyHint({ channel, texts }: { channel: string; texts: Array<string | null | undefined> }) {
  const text = texts.filter(Boolean).join("\n");
  const left = [
    ...leftoverPlaceholders(text),
    ...(isCampaignChannel(channel) ? unfillableMergeTokens(text, channel).map((t) => `{{${t}}}`) : []),
  ];
  if (left.length === 0) return null;
  return (
    <p className="text-sm text-acr-warn-soft-ink" role="status" data-testid="text-copy-needs-words">
      Put your own words in place of {left.join(", ")} before you send. RangeMeridian cannot fill {left.length === 1 ? "it" : "them"} in.
    </p>
  );
}

export function EditCampaignDialog({ campaign, onClose }: { campaign: Campaign; onClose: () => void }) {
  const update = useUpdateCampaign();
  const [name, setName] = useState(campaign.name);
  const [subject, setSubject] = useState(campaign.subject ?? "");
  const [content, setContent] = useState(campaign.content ?? "");
  const [planned, setPlanned] = useState(calendarDateToInput(campaign.scheduledDate));
  const [budget, setBudget] = useState(campaign.budget ?? "");
  const hasSubject = campaign.type !== "sms";

  const save = (e: FormEvent) => {
    e.preventDefault();
    update.mutate(
      {
        id: campaign.id,
        name: name.trim(),
        ...(hasSubject ? { subject: subject.trim() || null } : {}),
        content,
        scheduledDate: calendarDateFromInput(planned) ?? null,
        budget: budget.trim() || null,
      },
      { onSuccess: onClose },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !update.isPending && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[600px]" data-testid="dialog-edit-campaign">
        <DialogHeader>
          <DialogTitle>Edit campaign</DialogTitle>
          <DialogDescription>You can change it until it has been sent to somebody.</DialogDescription>
        </DialogHeader>
        <form onSubmit={save} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="edit-campaign-name">Campaign name</Label>
            <Input id="edit-campaign-name" value={name} onChange={(e) => setName(e.target.value)} required data-testid="input-edit-campaign-name" />
          </div>
          {hasSubject && (
            <div className="space-y-2">
              <Label htmlFor="edit-campaign-subject">{campaign.type === "direct_mail" ? "Subject (printed on the back of a postcard)" : "Subject"}</Label>
              <Input id="edit-campaign-subject" value={subject} onChange={(e) => setSubject(e.target.value)} data-testid="input-edit-subject" />
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="edit-campaign-content">Content</Label>
            <Textarea
              id="edit-campaign-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={10}
              required
              aria-describedby="edit-campaign-variables"
              data-testid="input-edit-content"
            />
            <p id="edit-campaign-variables" className="text-xs text-muted-foreground">
              {isCampaignChannel(campaign.type) &&
                `Filled in for each lead: ${fillableMergeTokens(campaign.type).map((t) => `{{${t}}}`).join(", ")}.`}
            </p>
            <CampaignCopyHint channel={campaign.type} texts={[hasSubject ? subject : null, content]} />
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="edit-campaign-date">Planned send date (optional)</Label>
              <Input id="edit-campaign-date" type="date" value={planned} onChange={(e) => setPlanned(e.target.value)} data-testid="input-edit-date" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-campaign-budget">Budget in dollars (optional)</Label>
              <Input
                id="edit-campaign-budget"
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
                data-testid="input-edit-budget"
              />
            </div>
          </div>
          {update.isError && (
            <p className="text-sm text-acr-neg" role="alert" data-testid="text-edit-error">
              {refusalMessage(update.error)} Your changes are not saved.
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={update.isPending} onClick={onClose}>
              {Verbs.CANCEL}
            </Button>
            <Button type="submit" disabled={update.isPending || !name.trim()} data-testid="button-save-campaign">
              {update.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              Save changes
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
