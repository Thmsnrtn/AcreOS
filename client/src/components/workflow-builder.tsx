import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Plus,
  Trash2,
  ChevronDown,
  ChevronUp,
  Zap,
  Mail,
  ListTodo,
  Database,
  Brain,
  Bell,
  Clock,
  Loader2,
  ArrowDown,
  GripVertical,
  AlertCircle,
} from "lucide-react";
import type {
  Workflow,
  WorkflowTrigger,
  WorkflowAction,
  WorkflowTriggerEvent,
  WorkflowActionType
} from "@shared/schema";
import { Verbs } from "@/lib/labels";
import {
  isLiveWorkflowTriggerEvent,
  TRIGGER_NOT_LIVE_MESSAGE,
} from "@shared/workflow-live-triggers";
import { WORKFLOW_UPDATE_FIELDS, workflowFieldsFor, workflowRecordFor, type WorkflowRecord } from "@shared/workflows/workflowFields";

// ─── WorkflowConfig type (spec-compatible) ───────────────────────────────────

export interface WorkflowConfig {
  name: string;
  description?: string;
  trigger: { event: string; filter?: Record<string, any> };
  actions: Array<{ id: string; type: string; config: Record<string, any> }>;
  isActive: boolean;
}

const TRIGGER_OPTIONS: { value: WorkflowTriggerEvent; label: string; description: string }[] = [
  { value: "lead.created", label: "Lead Created", description: "When a new lead is added to the system" },
  { value: "lead.updated", label: "Lead Updated", description: "When any lead field is modified" },
  { value: "lead.status_changed", label: "Lead Status Changed", description: "When a lead's status changes" },
  { value: "property.created", label: "Property Created", description: "When a new property is added" },
  { value: "property.updated", label: "Property Updated", description: "When property details change" },
  { value: "property.status_changed", label: "Property Status Changed", description: "When property status changes" },
  { value: "deal.created", label: "Deal Created", description: "When a new deal is started" },
  { value: "deal.updated", label: "Deal Updated", description: "When deal information is updated" },
  { value: "deal.stage_changed", label: "Deal Stage Changed", description: "When deal moves to a new stage" },
  { value: "payment.received", label: "Payment Received", description: "When a payment is recorded" },
  { value: "payment.missed", label: "Payment Missed", description: "When a payment becomes overdue" },
];

const ACTION_OPTIONS: { value: WorkflowActionType; label: string; icon: React.ElementType; description: string }[] = [
  { value: "send_email", label: "Send Email", icon: Mail, description: "Send an automated email" },
  { value: "create_task", label: "Create Task", icon: ListTodo, description: "Create a task for your team" },
  { value: "update_record", label: "Update Record", icon: Database, description: "Update a lead, property, or deal" },
  { value: "run_agent_skill", label: "Run a Pax skill", icon: Brain, description: "Pax runs one of its skills on the record" },
  { value: "send_notification", label: "Send Notification", icon: Bell, description: "Send an in-app notification" },
  { value: "delay", label: "Delay", icon: Clock, description: "Wait before the next action" },
];

/** A Pax skill a step can run, as `GET /api/workflows/trigger-types` lists it. */
type SkillOption = { id: string; name: string; records: WorkflowRecord[]; aliases: string[] };

type Examples = { to: string; subject: string; body: string; taskTitle: string; noticeTitle: string; notice: string };

const PLAIN_EXAMPLES: Examples = {
  to: "user@example.com",
  subject: "A quick update",
  body: "What the email should say…",
  taskTitle: "Follow up",
  noticeTitle: "Something needs a look",
  notice: "What your team should know",
};

/**
 * Example wording for each trigger. Only names that trigger can fill in: see
 * shared/workflows/workflowFields.ts.
 */
function examplesFor(event: string): Examples {
  if (event === "payment.received") {
    return { ...PLAIN_EXAMPLES, subject: "Payment received", noticeTitle: "Payment received", notice: "A payment of {{payment.amount}} came in" };
  }
  if (event === "payment.missed") {
    return { ...PLAIN_EXAMPLES, subject: "Payment overdue", taskTitle: "Call about the missed payment", noticeTitle: "Payment missed", notice: "A payment is {{payment.daysLate}} days late" };
  }
  switch (workflowRecordFor(event)) {
    case "lead":
      return {
        to: "{{lead.email}} or user@example.com",
        subject: "Welcome {{lead.firstName}}!",
        body: "Hi {{lead.firstName}}, thank you for your interest…",
        taskTitle: "Follow up with {{lead.firstName}}",
        noticeTitle: "New lead alert",
        notice: "Take a look at {{lead.firstName}} {{lead.lastName}}",
      };
    case "property":
      return { ...PLAIN_EXAMPLES, subject: "Update on {{property.address}}", taskTitle: "Check {{property.address}}", noticeTitle: "Property update", notice: "{{property.address}} is now {{property.status}}" };
    case "deal":
      return { ...PLAIN_EXAMPLES, subject: "Deal update", taskTitle: "Review the {{deal.amount}} deal", noticeTitle: "Deal update", notice: "A deal is now {{deal.status}}" };
    default:
      return PLAIN_EXAMPLES;
  }
}

const CONDITION_OPERATORS = [
  { value: "equals", label: "Equals" },
  { value: "not_equals", label: "Does not equal" },
  { value: "contains", label: "Contains" },
  { value: "greater_than", label: "Greater than" },
  { value: "less_than", label: "Less than" },
  { value: "in", label: "Is in" },
  { value: "not_in", label: "Is not in" },
];

type Condition = {
  field: string;
  operator: "equals" | "not_equals" | "contains" | "greater_than" | "less_than" | "in" | "not_in";
  value: any;
};

interface WorkflowBuilderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workflow?: Workflow | null;
  onSave: (data: { name: string; description: string; trigger: WorkflowTrigger; actions: WorkflowAction[] }) => void;
  isSaving?: boolean;
}

function generateId() {
  return `action_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * The form is filled in from `workflow` once, when it mounts, so that a refresh
 * of the list never overwrites what is being typed. The caller must therefore
 * give it a new `key` each time it is opened.
 */
export function WorkflowBuilder({ open, onOpenChange, workflow, onSave, isSaving }: WorkflowBuilderProps) {
  const [name, setName] = useState(workflow?.name || "");
  const [description, setDescription] = useState(workflow?.description || "");
  const [triggerEvent, setTriggerEvent] = useState<WorkflowTriggerEvent | "">(workflow?.trigger?.event || "");
  const [conditions, setConditions] = useState<Condition[]>(workflow?.trigger?.conditions || []);
  const [actions, setActions] = useState<WorkflowAction[]>(workflow?.actions || []);
  const [expandedAction, setExpandedAction] = useState<string | null>(null);

  const examples = examplesFor(triggerEvent);
  const fields = workflowFieldsFor(triggerEvent);
  const record = workflowRecordFor(triggerEvent);

  const skillsQuery = useQuery<{ skills: SkillOption[] }>({
    queryKey: ["/api/workflows/trigger-types"],
    enabled: open,
    staleTime: Infinity,
  });
  const skills = skillsQuery.data?.skills ?? [];
  const usableSkills = record ? skills.filter((s) => s.records.includes(record)) : [];
  // A Pax skill is offered only where one can run on what the trigger gives it.
  const actionChoices = ACTION_OPTIONS.filter((o) => o.value !== "run_agent_skill" || usableSkills.length > 0);

  const handleClose = () => onOpenChange(false);

  const handleSave = () => {
    if (!name || !triggerEvent || actions.length === 0) return;

    onSave({
      name,
      description,
      trigger: {
        event: triggerEvent,
        conditions: conditions.length > 0 ? conditions : undefined,
      },
      actions,
    });
  };

  const addCondition = () => {
    setConditions([...conditions, { field: "", operator: "equals", value: "" }]);
  };

  const updateCondition = (index: number, updates: Partial<Condition>) => {
    setConditions(conditions.map((c, i) => (i === index ? { ...c, ...updates } : c)));
  };

  const removeCondition = (index: number) => {
    setConditions(conditions.filter((_, i) => i !== index));
  };

  const addAction = (type: WorkflowActionType) => {
    const newAction: WorkflowAction = {
      id: generateId(),
      type,
      config: {},
    };
    setActions([...actions, newAction]);
    setExpandedAction(newAction.id);
  };

  const updateAction = (id: string, updates: Partial<WorkflowAction>) => {
    setActions(actions.map((a) => (a.id === id ? { ...a, ...updates } : a)));
  };

  const removeAction = (id: string) => {
    setActions(actions.filter((a) => a.id !== id));
    if (expandedAction === id) setExpandedAction(null);
  };

  const moveAction = (index: number, direction: "up" | "down") => {
    if (direction === "up" && index === 0) return;
    if (direction === "down" && index === actions.length - 1) return;

    const newActions = [...actions];
    const targetIndex = direction === "up" ? index - 1 : index + 1;
    [newActions[index], newActions[targetIndex]] = [newActions[targetIndex], newActions[index]];
    setActions(newActions);
  };

  const getActionIcon = (type: WorkflowActionType) => {
    const option = ACTION_OPTIONS.find((o) => o.value === type);
    return option?.icon || Zap;
  };

  const fieldHint = (
    <p className="text-xs text-muted-foreground mt-1 break-words" data-testid="text-field-hint">
      {fields.length > 0
        ? `You can use: ${fields.map((f) => `{{${f}}}`).join(", ")}`
        : triggerEvent
          ? "Write this out in full. This trigger has no details to fill in."
          : "Choose a trigger above to see the details you can fill in."}
    </p>
  );

  const renderSkillConfig = (action: WorkflowAction) => {
    const chosenId = action.config.skillId || "";
    const chosen = skills.find((s) => s.id === chosenId || s.aliases.includes(chosenId));
    const unusable = chosen && record && !chosen.records.includes(record) ? chosen : undefined;
    return (
      <div className="space-y-3" data-testid={`action-config-${action.id}`}>
        <div>
          <Label htmlFor={`select-skill-${action.id}`}>Pax skill</Label>
          <Select
            value={chosen?.id ?? chosenId}
            onValueChange={(v) => updateAction(action.id, { config: { ...action.config, skillId: v } })}
          >
            <SelectTrigger id={`select-skill-${action.id}`} data-testid={`select-skill-${action.id}`}>
              <SelectValue placeholder="Choose a skill" />
            </SelectTrigger>
            <SelectContent>
              {usableSkills.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
              {chosenId && !usableSkills.some((s) => s.id === chosen?.id) && (
                <SelectItem value={chosen?.id ?? chosenId}>{chosen?.name ?? chosenId}</SelectItem>
              )}
            </SelectContent>
          </Select>
          {skillsQuery.isError ? (
            <p className="text-xs text-muted-foreground mt-1" data-testid={`text-skills-failed-${action.id}`}>
              The list of skills did not load.{" "}
              <Button type="button" variant="ghost" size="sm" className="h-auto p-0 text-xs text-primary underline underline-offset-4" onClick={() => skillsQuery.refetch()}>
                {Verbs.RETRY}
              </Button>
            </p>
          ) : unusable ? (
            <p className="text-xs text-acr-warn mt-1" data-testid={`text-skill-problem-${action.id}`}>
              {unusable.name} works on a {unusable.records.join(" or ")}, and this trigger is about a {record}. Choose another skill or remove this step.
            </p>
          ) : skillsQuery.isSuccess && chosenId && !chosen ? (
            <p className="text-xs text-acr-warn mt-1" data-testid={`text-skill-problem-${action.id}`}>
              "{chosenId}" is not on the list of skills a workflow can use, so this step may do nothing. Choose another skill or remove this step.
            </p>
          ) : null}
        </div>
        <div>
          <Label htmlFor={`textarea-skill-params-${action.id}`}>Additional parameters <span className="text-muted-foreground/70">(JSON)</span></Label>
          <Textarea
            id={`textarea-skill-params-${action.id}`}
            value={JSON.stringify(action.config.skillParams || {}, null, 2)}
            onChange={(e) => {
              try {
                const params = JSON.parse(e.target.value);
                updateAction(action.id, { config: { ...action.config, skillParams: params } });
              } catch {
                // Invalid JSON, ignore
              }
            }}
            rows={2}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="font-mono text-xs"
            data-testid={`textarea-skill-params-${action.id}`}
          />
        </div>
      </div>
    );
  };

  const renderActionConfig = (action: WorkflowAction) => {
    switch (action.type) {
      case "send_email":
        return (
          <div className="space-y-3" data-testid={`action-config-${action.id}`}>
            <div>
              <Label htmlFor={`input-email-to-${action.id}`}>To <span className="text-muted-foreground/70">(an email address)</span></Label>
              <Input
                id={`input-email-to-${action.id}`}
                placeholder={examples.to}
                value={action.config.to || ""}
                onChange={(e) => updateAction(action.id, { config: { ...action.config, to: e.target.value } })}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                data-testid={`input-email-to-${action.id}`}
              />
              {fields.includes("lead.email") && (
                <p className="text-xs text-muted-foreground mt-1">
                  Use {"{{lead.email}}"} to write to the lead
                </p>
              )}
            </div>
            <div>
              <Label htmlFor={`input-email-subject-${action.id}`}>Subject</Label>
              <Input
                id={`input-email-subject-${action.id}`}
                placeholder={examples.subject}
                value={action.config.subject || ""}
                onChange={(e) => updateAction(action.id, { config: { ...action.config, subject: e.target.value } })}
                autoCapitalize="sentences"
                data-testid={`input-email-subject-${action.id}`}
              />
            </div>
            <div>
              <Label htmlFor={`textarea-email-body-${action.id}`}>Body</Label>
              <Textarea
                id={`textarea-email-body-${action.id}`}
                placeholder={examples.body}
                value={action.config.body || ""}
                onChange={(e) => updateAction(action.id, { config: { ...action.config, body: e.target.value } })}
                rows={4}
                autoCapitalize="sentences"
                data-testid={`textarea-email-body-${action.id}`}
              />
              {fieldHint}
            </div>
          </div>
        );

      case "create_task":
        return (
          <div className="space-y-3" data-testid={`action-config-${action.id}`}>
            <div>
              <Label htmlFor={`input-task-title-${action.id}`}>Task title</Label>
              <Input
                id={`input-task-title-${action.id}`}
                placeholder={examples.taskTitle}
                value={action.config.title || ""}
                onChange={(e) => updateAction(action.id, { config: { ...action.config, title: e.target.value } })}
                autoCapitalize="sentences"
                data-testid={`input-task-title-${action.id}`}
              />
            </div>
            <div>
              <Label htmlFor={`textarea-task-description-${action.id}`}>Description</Label>
              <Textarea
                id={`textarea-task-description-${action.id}`}
                placeholder="Task description…"
                value={action.config.description || ""}
                onChange={(e) => updateAction(action.id, { config: { ...action.config, description: e.target.value } })}
                rows={2}
                autoCapitalize="sentences"
                data-testid={`textarea-task-description-${action.id}`}
              />
              {fieldHint}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor={`input-task-due-${action.id}`}>Due in (days)</Label>
                <Input
                  id={`input-task-due-${action.id}`}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  placeholder="3"
                  value={action.config.dueInDays || ""}
                  onChange={(e) => updateAction(action.id, { config: { ...action.config, dueInDays: parseInt(e.target.value) || 0 } })}
                  data-testid={`input-task-due-${action.id}`}
                />
              </div>
              <div>
                <Label htmlFor={`select-task-priority-${action.id}`}>Priority</Label>
                <Select
                  value={action.config.priority || "medium"}
                  onValueChange={(v) => updateAction(action.id, { config: { ...action.config, priority: v as "low" | "medium" | "high" } })}
                >
                  <SelectTrigger id={`select-task-priority-${action.id}`} data-testid={`select-task-priority-${action.id}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="low">Low</SelectItem>
                    <SelectItem value="medium">Medium</SelectItem>
                    <SelectItem value="high">High</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
        );

      case "update_record":
        return (
          <div className="space-y-3" data-testid={`action-config-${action.id}`}>
            <div>
              <Label htmlFor={`select-record-type-${action.id}`}>Record type</Label>
              <Select
                value={action.config.entityType || ""}
                onValueChange={(v) => updateAction(action.id, { config: { ...action.config, entityType: v as "lead" | "property" | "deal" } })}
              >
                <SelectTrigger id={`select-record-type-${action.id}`} data-testid={`select-record-type-${action.id}`}>
                  <SelectValue placeholder="Select record type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="lead">Lead</SelectItem>
                  <SelectItem value="property">Property</SelectItem>
                  <SelectItem value="deal">Deal</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor={`input-record-field-${action.id}`}>Field to update</Label>
              <Input
                id={`input-record-field-${action.id}`}
                placeholder="status"
                list={`record-fields-${action.id}`}
                value={Object.keys(action.config.updates || {})[0] || ""}
                onChange={(e) => {
                  const oldKey = Object.keys(action.config.updates || {})[0];
                  const value = action.config.updates?.[oldKey] || "";
                  updateAction(action.id, {
                    config: {
                      ...action.config,
                      updates: { [e.target.value]: value },
                    },
                  });
                }}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                data-testid={`input-record-field-${action.id}`}
              />
              <datalist id={`record-fields-${action.id}`}>
                {(action.config.entityType ? WORKFLOW_UPDATE_FIELDS[action.config.entityType] ?? [] : []).map((f) => <option key={f} value={f} />)}
              </datalist>
              <p className="text-xs text-muted-foreground mt-1">
                Pick one from the list or type the exact field name. A name that is not a real field stops the workflow at this step.
              </p>
            </div>
            <div>
              <Label htmlFor={`input-record-value-${action.id}`}>New value</Label>
              <Input
                id={`input-record-value-${action.id}`}
                placeholder="qualified"
                value={Object.values(action.config.updates || {})[0] || ""}
                onChange={(e) => {
                  const key = Object.keys(action.config.updates || {})[0] ?? "";
                  updateAction(action.id, {
                    config: {
                      ...action.config,
                      updates: { [key]: e.target.value },
                    },
                  });
                }}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                data-testid={`input-record-value-${action.id}`}
              />
            </div>
          </div>
        );

      case "run_agent_skill":
        return renderSkillConfig(action);

      case "send_notification":
        return (
          <div className="space-y-3" data-testid={`action-config-${action.id}`}>
            <div>
              <Label htmlFor={`input-notification-title-${action.id}`}>Title</Label>
              <Input
                id={`input-notification-title-${action.id}`}
                placeholder={examples.noticeTitle}
                value={action.config.title || ""}
                onChange={(e) => updateAction(action.id, { config: { ...action.config, title: e.target.value } })}
                autoCapitalize="sentences"
                data-testid={`input-notification-title-${action.id}`}
              />
            </div>
            <div>
              <Label htmlFor={`textarea-notification-message-${action.id}`}>Message</Label>
              <Textarea
                id={`textarea-notification-message-${action.id}`}
                placeholder={examples.notice}
                value={action.config.message || ""}
                onChange={(e) => updateAction(action.id, { config: { ...action.config, message: e.target.value } })}
                rows={2}
                autoCapitalize="sentences"
                data-testid={`textarea-notification-message-${action.id}`}
              />
              {fieldHint}
            </div>
            <div>
              <Label htmlFor={`select-notification-type-${action.id}`}>Type</Label>
              <Select
                value={action.config.notificationType || "info"}
                onValueChange={(v) => updateAction(action.id, { config: { ...action.config, notificationType: v as "info" | "success" | "warning" } })}
              >
                <SelectTrigger id={`select-notification-type-${action.id}`} data-testid={`select-notification-type-${action.id}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="info">Info</SelectItem>
                  <SelectItem value="success">Success</SelectItem>
                  <SelectItem value="warning">Warning</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        );

      case "delay": {
        const currentMinutes = action.config.delayMinutes || 0;
        const displayValue = currentMinutes >= 1440 && currentMinutes % 1440 === 0
          ? currentMinutes / 1440
          : currentMinutes >= 60 && currentMinutes % 60 === 0
            ? currentMinutes / 60
            : currentMinutes;
        const displayUnit = currentMinutes >= 1440 && currentMinutes % 1440 === 0
          ? "days"
          : currentMinutes >= 60 && currentMinutes % 60 === 0
            ? "hours"
            : "minutes";
            
        return (
          <div className="space-y-3" data-testid={`action-config-${action.id}`}>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor={`input-delay-amount-${action.id}`}>Amount</Label>
                <Input
                  id={`input-delay-amount-${action.id}`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  placeholder="30"
                  value={displayValue || ""}
                  onChange={(e) => {
                    const amount = parseInt(e.target.value) || 0;
                    const multipliers: Record<string, number> = { minutes: 1, hours: 60, days: 1440 };
                    updateAction(action.id, { config: { ...action.config, delayMinutes: amount * multipliers[displayUnit] } });
                  }}
                  data-testid={`input-delay-amount-${action.id}`}
                />
              </div>
              <div>
                <Label htmlFor={`select-delay-unit-${action.id}`}>Unit</Label>
                <Select
                  value={displayUnit}
                  onValueChange={(v) => {
                    const multipliers: Record<string, number> = { minutes: 1, hours: 60, days: 1440 };
                    updateAction(action.id, {
                      config: {
                        ...action.config,
                        delayMinutes: displayValue * multipliers[v],
                      },
                    });
                  }}
                >
                  <SelectTrigger id={`select-delay-unit-${action.id}`} data-testid={`select-delay-unit-${action.id}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="minutes">Minutes</SelectItem>
                    <SelectItem value="hours">Hours</SelectItem>
                    <SelectItem value="days">Days</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
        );
      }

      default:
        return null;
    }
  };

  const isValid = name && triggerEvent && actions.length > 0;

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-3xl max-h-[90vh] flex flex-col" data-testid="dialog-workflow-builder">
        <DialogHeader>
          <DialogTitle data-testid="text-builder-title">
            {workflow ? "Edit Workflow" : "Create Workflow"}
          </DialogTitle>
        </DialogHeader>

        <ScrollArea className="flex-1 pr-4">
          <div className="space-y-6 pb-4">
            {/* Basic Info */}
            <div className="space-y-4">
              <div>
                <Label htmlFor="workflow-name">Workflow Name</Label>
                <Input
                  id="workflow-name"
                  placeholder="e.g., Welcome New Leads"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  data-testid="input-workflow-name"
                />
              </div>
              <div>
                <Label htmlFor="workflow-description">Description (optional)</Label>
                <Textarea
                  id="workflow-description"
                  placeholder="What does this workflow do?"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={2}
                  data-testid="textarea-workflow-description"
                />
              </div>
            </div>

            {/* Trigger Section */}
            <Card data-testid="card-trigger-section">
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <Zap className="w-4 h-4 text-acr-warn" />
                  Trigger
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <Label>When this happens...</Label>
                  <Select value={triggerEvent} onValueChange={(v) => setTriggerEvent(v as WorkflowTriggerEvent)}>
                    <SelectTrigger data-testid="select-trigger-event">
                      <SelectValue placeholder="Select a trigger event" />
                    </SelectTrigger>
                    <SelectContent>
                      {TRIGGER_OPTIONS.map((trigger) => (
                        <SelectItem key={trigger.value} value={trigger.value}>
                          <div className="flex flex-col">
                            <span className="flex items-center gap-2">
                              {trigger.label}
                              {!isLiveWorkflowTriggerEvent(trigger.value) && (
                                <Badge variant="outline" className="text-xs font-normal">
                                  Not yet live
                                </Badge>
                              )}
                            </span>
                            <span className="text-xs text-muted-foreground">{trigger.description}</span>
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {triggerEvent && !isLiveWorkflowTriggerEvent(triggerEvent) && (
                    <div
                      className="flex items-start gap-2 rounded-md border border-acr-warn/30 bg-acr-warn/5 px-3 py-2 mt-2"
                      data-testid="trigger-not-live-notice"
                    >
                      <AlertCircle className="w-3.5 h-3.5 text-acr-warn mt-0.5 shrink-0" aria-hidden="true" />
                      <p className="text-xs text-acr-warn leading-snug">
                        {TRIGGER_NOT_LIVE_MESSAGE} You can still save this workflow — it will
                        activate automatically once the event goes live.
                      </p>
                    </div>
                  )}
                </div>

                {/* Conditions */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>Conditions (optional)</Label>
                    <Button type="button" variant="outline" size="sm" onClick={addCondition} data-testid="button-add-condition">
                      <Plus className="w-3 h-3 mr-1" /> Add Condition
                    </Button>
                  </div>
                  {conditions.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No conditions. Workflow will run for all matching events.</p>
                  ) : (
                    <div className="space-y-2">
                      {conditions.map((condition, index) => (
                        <div key={index} className="flex items-center gap-2 flex-wrap">
                          {index > 0 && <Badge variant="secondary">AND</Badge>}
                          <Input
                            aria-label={`Condition ${index + 1} field`}
                            placeholder="field"
                            value={condition.field}
                            onChange={(e) => updateCondition(index, { field: e.target.value })}
                            className="w-24 flex-shrink-0"
                            data-testid={`input-condition-field-${index}`}
                          />
                          <Select value={condition.operator} onValueChange={(v: any) => updateCondition(index, { operator: v })}>
                            <SelectTrigger className="w-32" data-testid={`select-condition-operator-${index}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {CONDITION_OPERATORS.map((op) => (
                                <SelectItem key={op.value} value={op.value}>{op.label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Input
                            aria-label={`Condition ${index + 1} value`}
                            placeholder={condition.operator === "in" || condition.operator === "not_in" ? "value, value" : "value"}
                            value={condition.value}
                            onChange={(e) => updateCondition(index, { value: e.target.value })}
                            className="flex-1 min-w-[100px]"
                            data-testid={`input-condition-value-${index}`}
                          />
                          <Button type="button" variant="ghost" size="icon" onClick={() => removeCondition(index)} aria-label={`Remove condition ${index + 1}`} data-testid={`button-remove-condition-${index}`}>
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>

            {/* Timeline/Flow Arrow */}
            {triggerEvent && (
              <div className="flex justify-center">
                <ArrowDown className="w-6 h-6 text-muted-foreground" />
              </div>
            )}

            {/* Actions Section */}
            <Card data-testid="card-actions-section">
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <ListTodo className="w-4 h-4 text-acr-accent" />
                  Actions
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {actions.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Add actions that will run when the trigger fires.</p>
                ) : (
                  <>
                  {workflow?.isActive && (
                    <p className="text-xs text-muted-foreground" data-testid="text-waiting-runs-note">
                      Changes apply from the next run. A run that is already waiting finishes with the steps it started with. To stop it, turn the workflow off.
                    </p>
                  )}
                  <div className="space-y-3">
                    {actions.map((action, index) => {
                      const ActionIcon = getActionIcon(action.type);
                      const isExpanded = expandedAction === action.id;
                      const actionOption = ACTION_OPTIONS.find((o) => o.value === action.type);

                      return (
                        <div key={action.id}>
                          <Card className="border" data-testid={`card-action-${action.id}`}>
                            <div
                              className="flex items-center gap-2 p-3 cursor-pointer hover-elevate rounded-t-md"
                              onClick={() => setExpandedAction(isExpanded ? null : action.id)}
                              data-testid={`action-header-${action.id}`}
                            >
                              <GripVertical className="w-4 h-4 text-muted-foreground" />
                              <Badge variant="outline" className="text-xs">
                                {index + 1}
                              </Badge>
                              <ActionIcon className="w-4 h-4" />
                              <span className="font-medium flex-1">{actionOption?.label || action.type}</span>
                              <div className="flex items-center gap-1">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  onClick={(e) => { e.stopPropagation(); moveAction(index, "up"); }}
                                  disabled={index === 0}
                                  aria-label={`Move action ${index + 1} up`}
                                  data-testid={`button-move-up-${action.id}`}
                                >
                                  <ChevronUp className="w-4 h-4" aria-hidden="true" />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  onClick={(e) => { e.stopPropagation(); moveAction(index, "down"); }}
                                  disabled={index === actions.length - 1}
                                  aria-label={`Move action ${index + 1} down`}
                                  data-testid={`button-move-down-${action.id}`}
                                >
                                  <ChevronDown className="w-4 h-4" aria-hidden="true" />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  onClick={(e) => { e.stopPropagation(); removeAction(action.id); }}
                                  aria-label={`Remove action ${index + 1}`}
                                  data-testid={`button-remove-action-${action.id}`}
                                >
                                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                                </Button>
                              </div>
                            </div>
                            {isExpanded && (
                              <div className="p-3 pt-0 border-t">
                                {renderActionConfig(action)}
                              </div>
                            )}
                          </Card>
                          {index < actions.length - 1 && (
                            <div className="flex justify-center py-1">
                              <ArrowDown className="w-4 h-4 text-muted-foreground" />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  </>
                )}

                {/* Add Action Dropdown */}
                <div className="pt-2">
                  <Label className="mb-2 block">Add Action</Label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {actionChoices.map((option) => (
                      <Button
                        key={option.value}
                        type="button"
                        variant="outline"
                        className="justify-start gap-2"
                        onClick={() => addAction(option.value)}
                        data-testid={`button-add-action-${option.value}`}
                      >
                        <option.icon className="w-4 h-4" />
                        <span className="truncate">{option.label}</span>
                      </Button>
                    ))}
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </ScrollArea>

        <DialogFooter className="gap-2 pt-4 border-t">
          <Button type="button" variant="outline" onClick={handleClose} data-testid="button-cancel">
            {Verbs.CANCEL}
          </Button>
          <Button type="button" onClick={handleSave} disabled={!isValid || isSaving} data-testid="button-save-workflow">
            {isSaving && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
            {workflow ? "Update Workflow" : "Create Workflow"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
