import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { useOperationKey } from "@/hooks/use-operation-key";
import { Plus, Edit, Trash2, Users, Play, Pause, StopCircle, Eye, Loader2, UserPlus, PowerOff } from "lucide-react";
import { SequenceBuilder, type SequenceStepData } from "@/components/sequence-builder";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EnrollLeadsDialog } from "@/components/enroll-leads-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import type { CampaignSequence, SequenceStep, SequenceEnrollment, Lead } from "@shared/schema";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { useUserPermissions } from "@/hooks/use-organization";

type SequenceWithSteps = CampaignSequence & { steps: SequenceStep[] };
/**
 * What a saved enrollment trigger is called on screen. `new_lead` starts for
 * leads added one at a time, never for an import (founder decision 2026-12-28;
 * server/services/sequenceEnrollment.ts). Nothing reads `stage_change`, so it
 * is not offered; a sequence already saved with it says it is not automatic.
 */
const TRIGGER_LABELS: Record<string, string> = {
  manual: "You enroll leads",
  new_lead: "Each new seller lead",
  stage_change: "When lead stage changes (not automatic)",
};
const triggerLabel = (trigger: string) => TRIGGER_LABELS[trigger] ?? `${trigger} (not automatic)`;

type EnrollmentWithDetails = SequenceEnrollment & { sequence: CampaignSequence; lead: Lead };

export function SequencesContent() {
  const { toast } = useToast();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [selectedSequence, setSelectedSequence] = useState<SequenceWithSteps | null>(null);
  const [viewingSequence, setViewingSequence] = useState<SequenceWithSteps | null>(null);
  // Pending delete target — when set, a confirm dialog gates the destructive call.
  const [pendingDelete, setPendingDelete] = useState<CampaignSequence | null>(null);
  const [enrolling, setEnrolling] = useState<CampaignSequence | null>(null);
  const [formData, setFormData] = useState({
    name: "",
    description: "",
    enrollmentTrigger: "manual" as "manual" | "new_lead" | "stage_change",
    isActive: true,
  });
  const [steps, setSteps] = useState<SequenceStepData[]>([]);

  const { data: sequences, isLoading, error: sequencesError, refetch: refetchSequences } = useQuery<CampaignSequence[]>({
    queryKey: ["/api/sequences"],
  });

  // A sequence sends on the org's accounts: the server lets only roles that
  // may create a campaign build, edit, enroll or resume one, and only roles
  // that may delete a campaign delete one. Pause and cancel stay open.
  // (Unknown while loading → the server decides.)
  const userPermissions = useUserPermissions();
  // If the role could not be read, leave the controls live: the server checks
  // the role on every request and refuses a member, so a failed read never
  // hides an action from someone entitled to it.
  const roleUnknown = userPermissions.isError;
  const canSend = roleUnknown || userPermissions.data?.permissions.canCreateCampaign !== false;
  const canDelete = roleUnknown || userPermissions.data?.permissions.canDeleteCampaign !== false;

  const { data: stats, isLoadingError: statsFailed } = useQuery<{ sequenceId: number; name: string; totalEnrollments: number; activeEnrollments: number; completedEnrollments: number }[]>({
    queryKey: ["/api/sequences/stats"],
  });

  const { data: enrollments, error: enrollmentsError, refetch: refetchEnrollments } = useQuery<EnrollmentWithDetails[]>({
    queryKey: ["/api/enrollments/active"],
  });

  const createKey = useOperationKey();
  const createMutation = useMutation({
    mutationFn: async (data: { sequence: typeof formData; steps: SequenceStepData[] }) => {
      // One request, saved whole or not at all. The key is held for a retry of
      // the same draft, so a second tap or a lost answer never makes a second one.
      const body = {
        ...data.sequence,
        steps: data.steps.map((step) => ({
          delayDays: step.delayDays,
          channel: step.channel,
          subject: step.subject ?? null,
          content: step.content,
          conditionType: step.conditionType,
          conditionDays: step.conditionDays ?? null,
        })),
      };
      const res = await apiRequest("POST", "/api/sequences", body, { idempotencyKey: createKey.keyFor(body) });
      return res.json();
    },
    onSuccess: () => {
      createKey.settle();
      queryClient.invalidateQueries({ queryKey: ["/api/sequences"] });
      queryClient.invalidateQueries({ queryKey: ["/api/sequences/stats"] });
      setIsDialogOpen(false);
      resetForm();
      toast({ title: "Sequence created successfully" });
    },
    onError: () => {
      toast({ title: "Couldn't create sequence", description: "Your draft is still here. Press Create sequence to try again.", variant: "destructive" });
    },
  });

  const updateMutation = useMutation({
    mutationFn: async (data: { id: number; sequence: typeof formData; steps: SequenceStepData[] }) => {
      // One request: the steps change together, a step that was already there
      // stays the same step, and people part-way through keep their place.
      await apiRequest("PUT", `/api/sequences/${data.id}`, {
        ...data.sequence,
        steps: data.steps.map((step) => ({
          id: step.id,
          delayDays: step.delayDays,
          channel: step.channel,
          subject: step.subject ?? null,
          content: step.content,
          conditionType: step.conditionType,
          conditionDays: step.conditionDays ?? null,
        })),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/sequences"] });
      queryClient.invalidateQueries({ queryKey: ["/api/sequences/stats"] });
      setIsDialogOpen(false);
      resetForm();
      toast({ title: "Sequence updated successfully" });
    },
    onError: () => {
      toast({ title: "Couldn't update sequence", description: "The existing sequence is unchanged. Try again or check the system status.", variant: "destructive" });
    },
  });

  // Sends the one change and nothing else, which is what the server accepts
  // even while the account is read-only: stopping is always allowed.
  const turnOffMutation = useMutation({
    mutationFn: (id: number) => apiRequest("PUT", `/api/sequences/${id}`, { isActive: false }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/sequences"] });
      toast({ title: "Sequence turned off", description: "Nothing more goes out from it." });
    },
    onError: () => {
      toast({ title: "Couldn't turn off the sequence", description: "It is still on. Try again.", variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/sequences/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/sequences"] });
      queryClient.invalidateQueries({ queryKey: ["/api/sequences/stats"] });
      toast({ title: "Sequence deleted successfully" });
    },
    onError: () => {
      toast({ title: "Couldn't delete sequence", description: "The sequence still exists. Active enrollments are unaffected.", variant: "destructive" });
    },
  });

  // Pause / resume / cancel each flip enrollment status — instant UX is
  // important since these are exposed on table rows. Factory snapshots
  // the list cache so a server reject rolls back the optimistic patch.
  const pauseEnrollmentMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: ({ id }) => apiRequest("POST", `/api/enrollments/${id}/pause`, {}),
    listKeys: [["/api/enrollments/active"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ status: "paused" }),
    successToast: { title: "Enrollment paused" },
  });

  const resumeEnrollmentMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: ({ id }) => apiRequest("POST", `/api/enrollments/${id}/resume`, {}),
    listKeys: [["/api/enrollments/active"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ status: "active" }),
    successToast: { title: "Enrollment resumed" },
  });

  const cancelEnrollmentMutation = useOptimisticUpdate<{ id: number }>({
    mutationFn: ({ id }) => apiRequest("POST", `/api/enrollments/${id}/cancel`, {}),
    listKeys: [["/api/enrollments/active"]],
    getId: ({ id }) => id,
    buildPatch: () => ({ status: "cancelled" }),
    successToast: { title: "Enrollment cancelled" },
  });

  const resetForm = () => {
    setFormData({ name: "", description: "", enrollmentTrigger: "manual", isActive: true });
    setSteps([]);
    setSelectedSequence(null);
  };

  const handleEdit = async (sequence: CampaignSequence) => {
    try {
      const res = await apiRequest("GET", `/api/sequences/${sequence.id}`);
      const fullSequence: SequenceWithSteps = await res.json();
      setSelectedSequence(fullSequence);
      setFormData({
        name: fullSequence.name,
        description: fullSequence.description || "",
        enrollmentTrigger: fullSequence.enrollmentTrigger as any,
        isActive: fullSequence.isActive ?? true,
      });
      setSteps(
        fullSequence.steps.map((s: SequenceStep) => ({
          id: s.id,
          stepNumber: s.stepNumber,
          delayDays: s.delayDays,
          channel: s.channel as any,
          templateId: s.templateId ?? undefined,
          subject: s.subject ?? undefined,
          content: s.content,
          conditionType: s.conditionType as any,
          conditionDays: s.conditionDays ?? undefined,
        }))
      );
      setIsDialogOpen(true);
    } catch (err: any) {
      toast({ title: "Couldn't load sequence", description: `${err?.message ?? "Network error"} — try again.`, variant: "destructive" });
    }
  };

  const handleView = async (sequence: CampaignSequence) => {
    try {
      const res = await apiRequest("GET", `/api/sequences/${sequence.id}`);
      const fullSequence: SequenceWithSteps = await res.json();
      setViewingSequence(fullSequence);
    } catch (err: any) {
      toast({ title: "Couldn't load sequence", description: `${err?.message ?? "Network error"} — try again.`, variant: "destructive" });
    }
  };

  const handleSubmit = () => {
    if (!formData.name) {
      toast({ title: "Please enter a sequence name", variant: "destructive" });
      return;
    }
    if (steps.length === 0) {
      toast({ title: "Please add at least one step", variant: "destructive" });
      return;
    }
    if (selectedSequence) {
      updateMutation.mutate({ id: selectedSequence.id, sequence: formData, steps });
    } else {
      createMutation.mutate({ sequence: formData, steps });
    }
  };

  const getStats = (sequenceId: number) => {
    return stats?.find((s) => s.sequenceId === sequenceId);
  };

  if (isLoading) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading sequences"
        className="flex items-center justify-center h-96"
      >
        <Loader2 className="w-8 h-8 animate-spin" aria-hidden="true" />
        <span className="sr-only">Loading…</span>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="sequences-content">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold" data-testid="text-sequences-title">Drip Campaign Sequences</h2>
          <p className="text-muted-foreground">
            Create multi-touch automated follow-up sequences
          </p>
          {!canSend && (
            <p className="text-sm text-muted-foreground mt-1" data-testid="text-sequences-need-role">
              Building and starting sequences needs an owner or admin. You can still pause or cancel an
              enrollment.
            </p>
          )}
        </div>
        <Dialog open={isDialogOpen} onOpenChange={(open) => { setIsDialogOpen(open); if (!open) resetForm(); }}>
          <DialogTrigger asChild>
            <Button className="shrink-0" data-testid="button-create-sequence" disabled={!canSend}>
              <Plus className="w-4 h-4 mr-2" />
              Create Sequence
            </Button>
          </DialogTrigger>
          <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{selectedSequence ? "Edit sequence" : "Create new sequence"}</DialogTitle>
              <DialogDescription>
                Build a multi-step automated follow-up sequence
              </DialogDescription>
            </DialogHeader>

            <form
              id="sequence-form"
              className="space-y-6 py-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (createMutation.isPending || updateMutation.isPending) return;
                handleSubmit();
              }}
            >
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="name">Sequence name</Label>
                  <Input
                    id="name"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    placeholder="e.g., New lead welcome series"
                    autoCapitalize="sentences"
                    required
                    data-testid="input-sequence-name"
                  />
                </div>
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">Who gets this sequence</legend>
                  <RadioGroup
                    value={formData.enrollmentTrigger}
                    onValueChange={(v) => setFormData({ ...formData, enrollmentTrigger: v as typeof formData.enrollmentTrigger })}
                    aria-label="Who gets this sequence"
                  >
                    <div className="flex items-center gap-2">
                      <RadioGroupItem value="manual" id="trigger-manual" data-testid="radio-trigger-manual" />
                      <Label htmlFor="trigger-manual">Leads you choose</Label>
                    </div>
                    <div className="flex items-center gap-2">
                      <RadioGroupItem value="new_lead" id="trigger-new-lead" data-testid="radio-trigger-new-lead" />
                      <Label htmlFor="trigger-new-lead">Each new seller lead too</Label>
                    </div>
                  </RadioGroup>
                  <p className="text-sm text-muted-foreground" data-testid="text-enrollment-how">
                    {formData.enrollmentTrigger === "new_lead"
                      ? "Starts for each seller lead you or a teammate adds by hand, or asks Pax to add, once this sequence is on. These messages really go out. An imported list never starts it."
                      : "After saving, use Enroll leads on the sequence."}
                  </p>
                  {formData.enrollmentTrigger === "stage_change" && (
                    <p className="text-sm text-acr-warn" data-testid="text-trigger-not-automatic">
                      Saved as: {triggerLabel(formData.enrollmentTrigger)}. No lead has been added by it.
                    </p>
                  )}
                </fieldset>
              </div>

              <div className="space-y-2">
                <Label htmlFor="description">Description</Label>
                <Textarea
                  id="description"
                  value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  placeholder="Describe the purpose of this sequence…"
                  autoCapitalize="sentences"
                  data-testid="textarea-sequence-description"
                />
              </div>

              <div className="flex items-center gap-2">
                <Switch
                  id="is-active"
                  checked={formData.isActive}
                  onCheckedChange={(checked) => setFormData({ ...formData, isActive: checked })}
                  data-testid="switch-is-active"
                />
                <Label htmlFor="is-active">Active (steps send, and leads can be enrolled)</Label>
              </div>

              <div className="border-t pt-6">
                <h3 className="text-lg font-medium mb-4">Sequence steps</h3>
                <SequenceBuilder steps={steps} onStepsChange={setSteps} />
              </div>
            </form>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => { setIsDialogOpen(false); resetForm(); }}>
                {Verbs.CANCEL}
              </Button>
              <Button
                type="submit"
                form="sequence-form"
                disabled={createMutation.isPending || updateMutation.isPending}
                data-testid="button-save-sequence"
              >
                {(createMutation.isPending || updateMutation.isPending) && (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                )}
                {selectedSequence ? "Update sequence" : "Create sequence"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      <Tabs defaultValue="sequences">
        <TabsList>
          <TabsTrigger value="sequences" data-testid="tab-sequences">Sequences</TabsTrigger>
          <TabsTrigger value="enrollments" data-testid="tab-enrollments">Enrollments</TabsTrigger>
        </TabsList>

        <TabsContent value="sequences" className="space-y-4">
          {sequencesError && !sequences ? (
            <QueryErrorState error={sequencesError} onRetry={() => refetchSequences()} title="Couldn't load your sequences" />
          ) : sequences?.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                <p className="mb-4">No sequences created yet</p>
                <Button onClick={() => setIsDialogOpen(true)} disabled={!canSend}>
                  <Plus className="w-4 h-4 mr-2" />
                  Create Your First Sequence
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {sequences?.map((sequence) => {
                const sequenceStats = getStats(sequence.id);
                return (
                  <Card key={sequence.id} data-testid={`card-sequence-${sequence.id}`}>
                    <CardHeader className="pb-3">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <CardTitle className="text-lg">{sequence.name}</CardTitle>
                          <CardDescription className="line-clamp-2">
                            {sequence.description || "No description"}
                          </CardDescription>
                        </div>
                        <Badge variant={sequence.isActive ? "default" : "secondary"}>
                          {sequence.isActive ? "Active" : "Inactive"}
                        </Badge>
                      </div>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center gap-4 text-sm text-muted-foreground mb-4">
                        <div className="flex items-center gap-1">
                          <Users className="w-4 h-4" />
                          <span data-testid={`text-enrolled-${sequence.id}`}>
                            {statsFailed ? "Enrolled count didn't load" : stats ? `${sequenceStats?.totalEnrollments || 0} enrolled` : "Counting…"}
                          </span>
                        </div>
                        <Badge variant="outline" data-testid={`badge-trigger-${sequence.id}`}>{triggerLabel(sequence.enrollmentTrigger)}</Badge>
                      </div>
                      
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          onClick={() => setEnrolling(sequence)}
                          disabled={!canSend || !sequence.isActive}
                          data-testid={`button-enroll-leads-${sequence.id}`}
                        >
                          <UserPlus className="w-4 h-4 mr-1" aria-hidden="true" />
                          Enroll leads
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleView(sequence)}
                          data-testid={`button-view-sequence-${sequence.id}`}
                        >
                          <Eye className="w-4 h-4 mr-1" />
                          View
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleEdit(sequence)}
                          disabled={!canSend}
                          data-testid={`button-edit-sequence-${sequence.id}`}
                        >
                          <Edit className="w-4 h-4 mr-1" />
                          {Verbs.EDIT}
                        </Button>
                        {sequence.isActive && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => turnOffMutation.mutate(sequence.id)}
                            disabled={!canSend || turnOffMutation.isPending}
                            data-testid={`button-turn-off-sequence-${sequence.id}`}
                          >
                            <PowerOff className="w-4 h-4 mr-1" aria-hidden="true" />
                            Turn off
                          </Button>
                        )}
                        <Button aria-label="Delete"
                          variant="ghost"
                          size="sm"
                          onClick={() => setPendingDelete(sequence)}
                          disabled={!canDelete}
                          data-testid={`button-delete-sequence-${sequence.id}`}
                        >
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent value="enrollments">
          <Card>
            <CardHeader>
              <CardTitle>Enrollments</CardTitle>
              <CardDescription>
                Leads going through a sequence, and leads whose sequence is paused. Resume continues at the step shown.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {enrollmentsError && !enrollments ? (
                <QueryErrorState error={enrollmentsError} onRetry={() => refetchEnrollments()} title="Couldn't load enrollments" compact />
              ) : enrollments?.length === 0 ? (
                <p className="text-muted-foreground text-center py-8">
                  No active or paused enrollments. Use Enroll leads on a sequence to start one.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Lead</TableHead>
                      <TableHead>Sequence</TableHead>
                      <TableHead>Current Step</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Enrolled</TableHead>
                      <TableHead>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {enrollments?.map((enrollment) => (
                      <TableRow key={enrollment.id} data-testid={`row-enrollment-${enrollment.id}`}>
                        <TableCell>
                          {enrollment.lead?.firstName} {enrollment.lead?.lastName}
                          <br />
                          <span className="text-sm text-muted-foreground">{enrollment.lead?.email}</span>
                        </TableCell>
                        <TableCell>{enrollment.sequence?.name}</TableCell>
                        <TableCell>Step {enrollment.currentStep + 1}</TableCell>
                        <TableCell>
                          <Badge variant={enrollment.status === "active" ? "default" : "secondary"}>
                            {enrollment.status}
                          </Badge>
                          {enrollment.status === "paused" && enrollment.pauseReason && (
                            <p className="mt-1 max-w-xs text-xs text-muted-foreground" data-testid={`text-pause-reason-${enrollment.id}`}>
                              {enrollment.pauseReason}
                            </p>
                          )}
                        </TableCell>
                        <TableCell>
                          {formatDate(enrollment.enrolledAt)}
                        </TableCell>
                        <TableCell>
                          <div className="flex gap-1">
                            {enrollment.status === "active" ? (
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => pauseEnrollmentMutation.mutate({ id: enrollment.id })}
                                aria-label="Pause enrollment"
                                data-testid={`button-pause-enrollment-${enrollment.id}`}
                              >
                                <Pause className="w-4 h-4" />
                              </Button>
                            ) : (
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => resumeEnrollmentMutation.mutate({ id: enrollment.id })}
                                disabled={!canSend}
                                aria-label="Resume enrollment"
                                data-testid={`button-resume-enrollment-${enrollment.id}`}
                              >
                                <Play className="w-4 h-4" />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => cancelEnrollmentMutation.mutate({ id: enrollment.id })}
                              aria-label="Cancel enrollment"
                              data-testid={`button-cancel-enrollment-${enrollment.id}`}
                            >
                              <StopCircle className="w-4 h-4" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog open={!!viewingSequence} onOpenChange={() => setViewingSequence(null)}>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{viewingSequence?.name}</DialogTitle>
            <DialogDescription>
              {viewingSequence?.description || "No description"}
            </DialogDescription>
          </DialogHeader>
          <div className="py-4">
            {viewingSequence && (
              <SequenceBuilder
                steps={viewingSequence.steps.map((s) => ({
                  id: s.id,
                  stepNumber: s.stepNumber,
                  delayDays: s.delayDays,
                  channel: s.channel as any,
                  templateId: s.templateId ?? undefined,
                  subject: s.subject ?? undefined,
                  content: s.content,
                  conditionType: s.conditionType as any,
                  conditionDays: s.conditionDays ?? undefined,
                }))}
                onStepsChange={() => {}}
                readOnly
              />
            )}
          </div>
        </DialogContent>
      </Dialog>

      {enrolling && <EnrollLeadsDialog sequence={enrolling} onClose={() => setEnrolling(null)} />}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="Delete sequence?"
        description={
          pendingDelete
            ? `Permanently delete "${pendingDelete.name}"? Any active enrollments will be cancelled. This cannot be undone.`
            : ""
        }
        confirmLabel="Delete sequence"
        variant="destructive"
        isLoading={deleteMutation.isPending}
        onConfirm={() => {
          if (pendingDelete) {
            deleteMutation.mutate(pendingDelete.id, {
              onSettled: () => setPendingDelete(null),
            });
          }
        }}
      />
    </div>
  );
}
