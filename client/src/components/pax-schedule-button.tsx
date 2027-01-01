import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Clock, Loader2 } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { apiRequest } from "@/lib/queryClient";

const SCHEDULE_PRESETS = [
  { value: "daily_8am", label: "Every day at 8 AM" },
  { value: "daily_6pm", label: "Every day at 6 PM" },
  { value: "weekly_monday_9am", label: "Every Monday at 9 AM" },
  { value: "weekly_friday_5pm", label: "Every Friday at 5 PM" },
  { value: "hourly", label: "Every hour" },
];

/** "Los Angeles time", for the zone this device is in. */
const zoneName = (zone: string) => `${(zone.split("/").pop() ?? zone).replace(/_/g, " ")} time`;

interface PaxScheduleButtonProps {
  currentPrompt: string;
  disabled?: boolean;
}

export function PaxScheduleButton({ currentPrompt, disabled }: PaxScheduleButtonProps) {
  const [open, setOpen] = useState(false);
  const [taskName, setTaskName] = useState("");
  const [schedule, setSchedule] = useState("daily_8am");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const { toast } = useToast();
  const qc = useQueryClient();

  const createMutation = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", "/api/ai/scheduled-tasks", { name: taskName, prompt: currentPrompt, schedule, timezone });
      return r.json();
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/ai/scheduled-tasks"] });
      setOpen(false);
      setTaskName("");
      toast({ title: "Prompt scheduled", description: `Times are ${zoneName(timezone)}.` });
    },
    onError: (error) => {
      toast({ title: "Nothing was scheduled", description: refusalMessage(error), variant: "destructive" });
    },
  });

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 flex-shrink-0"
            onClick={() => setOpen(true)}
            disabled={disabled || !currentPrompt.trim()}
            aria-label="Schedule task"
          >
            <Clock className="w-3.5 h-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="left">Schedule this prompt</TooltipContent>
      </Tooltip>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm flex items-center gap-2">
              <Clock className="w-4 h-4 text-primary" aria-hidden="true" />
              Schedule task
            </DialogTitle>
          </DialogHeader>

          <form
            id="pax-schedule-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!taskName.trim() || createMutation.isPending) return;
              createMutation.mutate();
            }}
          >
            <div>
              <Label htmlFor="pax-task-name" className="text-xs text-muted-foreground mb-1 block">Task name</Label>
              <Input
                id="pax-task-name"
                autoFocus
                placeholder="Morning briefing"
                value={taskName}
                onChange={(e) => setTaskName(e.target.value)}
                autoCapitalize="sentences"
                required
                className="text-sm"
              />
            </div>

            <div>
              <Label htmlFor="pax-schedule" className="text-xs text-muted-foreground mb-1 block">Schedule</Label>
              <Select value={schedule} onValueChange={setSchedule}>
                <SelectTrigger id="pax-schedule" className="text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SCHEDULE_PRESETS.map((p) => (
                    <SelectItem key={p.value} value={p.value} className="text-sm">
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="mt-1 text-xs text-muted-foreground" data-testid="text-schedule-zone">Times are {zoneName(timezone)}.</p>
            </div>

            <div>
              <p className="text-xs text-muted-foreground mb-1 block">Prompt preview</p>
              <div className="rounded-md border bg-muted/30 p-2 text-caption text-muted-foreground line-clamp-3">
                {currentPrompt}
              </div>
            </div>
          </form>

          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>{Verbs.CANCEL}</Button>
            <Button
              type="submit"
              form="pax-schedule-form"
              size="sm"
              disabled={!taskName.trim() || createMutation.isPending}
            >
              {createMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
              Schedule
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
