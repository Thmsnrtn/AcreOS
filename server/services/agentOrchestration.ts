import { db } from "../db";
import { 
  agentSessions, 
  agentSessionSteps, 
  eventSubscriptions, 
  agentEvents, 
  outcomeTelemetry,
  agentTasks,
  type InsertAgentSession,
  type InsertAgentSessionStep,
  type InsertEventSubscription,
  type InsertAgentEvent,
  type InsertOutcomeTelemetry,
  type AgentSession,
  type AgentSessionStep,
} from "@shared/schema";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { SkillRegistry } from "./agent-skills";
import { logger } from "../utils/logger";
import { validateUrl, SSRFBlockedError } from "../middleware/fileUploadSecurity";
import { clock } from "../utils/clock";

const skillRegistry = new SkillRegistry();

export type SessionType =
  | "due_diligence_pod"
  | "acquisition_research"
  | "deal_analysis"
  | "market_intelligence"
  | "portfolio_monitoring"
  | "autonomous_acquisition_pipeline"   // Pillar 2: hands-off deal flow
  | "new_lead_processing"               // Session 6: enrich → score → assign → notify
  | "deal_analysis_workflow"            // Session 6: enrich → comps → intel → offer → draft
  | "delinquent_note_cascade"           // Session 6: grace → remind → escalate
  | "custom";

export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped" | "awaiting_approval";

export type TriggerAction = "create_task" | "start_session" | "call_webhook";

export interface PendingApproval {
  stepId: number;
  stepNumber: number;
  agentType: string;
  skillName?: string;
  reason: string;
  requestedAt: string;
  requestedBy?: string;
}

export interface StructuredOutput {
  data: any;
  timestamp: string;
  agentType: string;
  stepNumber: number;
  version: number;
}

export interface SessionContext {
  targetEntity?: { type: string; id: number };
  inputs?: Record<string, any>;
  intermediateResults?: Record<string, any>;
  decisions?: Array<{ agentType: string; decision: string; reasoning: string; timestamp: string }>;
  structuredOutputs?: Record<string, StructuredOutput[]>;
  pendingApprovals?: Record<string, PendingApproval>;
  outputHistory?: Array<{
    key: string;
    output: StructuredOutput;
    mergedAt: string;
  }>;
}

export interface StepDefinition {
  agentType: string;
  skillName?: string;
  input?: Record<string, any>;
  dependsOnSteps?: number[];
  description?: string;
}

export interface SessionConfig {
  maxSteps?: number;
  timeout?: number;
  requireHumanApproval?: string[];
  participatingAgents?: string[];
}

export interface ExecutionResult {
  success: boolean;
  output?: any;
  error?: string;
  executionTimeMs: number;
  awaitingApproval?: boolean;
}

export interface EventCondition {
  field: string;
  operator: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "in" | "exists";
  value: any;
}

export interface EventFilter {
  entityType?: string;
  entityId?: number;
  conditions?: EventCondition[];
}

export interface SubscriptionData {
  subscriberType: "agent" | "workflow" | "webhook";
  subscriberId: string;
  eventType: string;
  eventFilter?: EventFilter;
  triggerAction?: TriggerAction;
  triggerConfig?: {
    webhookUrl?: string;
    sessionType?: SessionType;
    taskPriority?: string;
    taskInput?: Record<string, any>;
  };
}

class AgentOrchestrationService {
  async createSession(
    organizationId: number,
    data: {
      name: string;
      sessionType: SessionType;
      initiatedBy?: string;
      config?: SessionConfig;
      sharedContext?: SessionContext;
    }
  ): Promise<AgentSession> {
    const initialContext: SessionContext = {
      ...data.sharedContext,
      structuredOutputs: data.sharedContext?.structuredOutputs || {},
      pendingApprovals: data.sharedContext?.pendingApprovals || {},
      outputHistory: data.sharedContext?.outputHistory || [],
      intermediateResults: data.sharedContext?.intermediateResults || {},
      decisions: data.sharedContext?.decisions || [],
    };

    const [session] = await db.insert(agentSessions).values({
      organizationId,
      name: data.name,
      sessionType: data.sessionType,
      initiatedBy: data.initiatedBy,
      config: data.config,
      sharedContext: initialContext,
      status: "active",
    }).returning();
    
    return session;
  }

  async getSession(organizationId: number, sessionId: number): Promise<AgentSession | null> {
    const [session] = await db
      .select()
      .from(agentSessions)
      .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.organizationId, organizationId)));
    return session || null;
  }

  async getSessionsByOrganization(organizationId: number, limit = 50): Promise<AgentSession[]> {
    return db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.organizationId, organizationId))
      .orderBy(desc(agentSessions.createdAt))
      .limit(limit);
  }

  async updateSessionContext(
    organizationId: number,
    sessionId: number,
    contextUpdate: Partial<SessionContext>
  ): Promise<void> {
    const session = await this.getSession(organizationId, sessionId);
    if (!session) throw new Error("Session not found");

    const currentContext = (session.sharedContext as SessionContext) || {};
    const timestamp = clock.now().toISOString();

    const newOutputHistory = [...(currentContext.outputHistory || [])];
    if (contextUpdate.intermediateResults) {
      for (const [key, value] of Object.entries(contextUpdate.intermediateResults)) {
        const structuredOutput: StructuredOutput = {
          data: value,
          timestamp,
          agentType: "unknown",
          stepNumber: 0,
          version: (currentContext.structuredOutputs?.[key]?.length || 0) + 1,
        };
        newOutputHistory.push({
          key,
          output: structuredOutput,
          mergedAt: timestamp,
        });
      }
    }

    const mergedStructuredOutputs = { ...(currentContext.structuredOutputs || {}) };
    if (contextUpdate.structuredOutputs) {
      for (const [key, outputs] of Object.entries(contextUpdate.structuredOutputs)) {
        if (!mergedStructuredOutputs[key]) {
          mergedStructuredOutputs[key] = [];
        }
        mergedStructuredOutputs[key] = [
          ...mergedStructuredOutputs[key],
          ...outputs,
        ];
      }
    }

    const newContext: SessionContext = {
      ...currentContext,
      ...contextUpdate,
      intermediateResults: {
        ...(currentContext.intermediateResults || {}),
        ...(contextUpdate.intermediateResults || {}),
      },
      decisions: [
        ...(currentContext.decisions || []),
        ...(contextUpdate.decisions || []),
      ],
      structuredOutputs: mergedStructuredOutputs,
      pendingApprovals: {
        ...(currentContext.pendingApprovals || {}),
        ...(contextUpdate.pendingApprovals || {}),
      },
      outputHistory: newOutputHistory,
    };

    await db
      .update(agentSessions)
      .set({ sharedContext: newContext })
      .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.organizationId, organizationId)));
  }

  async requestApproval(
    organizationId: number,
    sessionId: number,
    stepId: number,
    reason: string,
    requestedBy?: string
  ): Promise<PendingApproval> {
    const [step] = await db
      .select()
      .from(agentSessionSteps)
      .where(and(eq(agentSessionSteps.id, stepId), eq(agentSessionSteps.organizationId, organizationId)));

    if (!step) throw new Error("Step not found");

    const approval: PendingApproval = {
      stepId,
      stepNumber: step.stepNumber,
      agentType: step.agentType,
      skillName: step.skillUsed || undefined,
      reason,
      requestedAt: clock.now().toISOString(),
      requestedBy,
    };

    await db
      .update(agentSessionSteps)
      .set({ status: "awaiting_approval" })
      .where(and(eq(agentSessionSteps.id, stepId), eq(agentSessionSteps.organizationId, organizationId)));

    await this.updateSessionContext(organizationId, sessionId, {
      pendingApprovals: {
        [`step_${stepId}`]: approval,
      },
    });

    logger.info(`[orchestration] Approval requested for step ${stepId}: ${reason}`);
    return approval;
  }

  async approveStep(
    organizationId: number,
    sessionId: number,
    stepId: number,
    approvedBy: string
  ): Promise<{ approved: boolean; message: string }> {
    const session = await this.getSession(organizationId, sessionId);
    if (!session) throw new Error("Session not found");

    const context = session.sharedContext as SessionContext;
    const approvalKey = `step_${stepId}`;
    const pendingApproval = context.pendingApprovals?.[approvalKey];

    if (!pendingApproval) {
      return { approved: false, message: "No pending approval found for this step" };
    }

    const newPendingApprovals = { ...(context.pendingApprovals || {}) };
    delete newPendingApprovals[approvalKey];

    const updatedContext: SessionContext = {
      ...context,
      pendingApprovals: newPendingApprovals,
      decisions: [
        ...(context.decisions || []),
        {
          agentType: "human",
          decision: "approved",
          reasoning: `Step ${stepId} approved by ${approvedBy}`,
          timestamp: clock.now().toISOString(),
        },
      ],
    };

    await db
      .update(agentSessions)
      .set({
        sharedContext: updatedContext as any,
      })
      .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.organizationId, organizationId)));

    await db
      .update(agentSessionSteps)
      .set({ status: "pending" })
      .where(and(eq(agentSessionSteps.id, stepId), eq(agentSessionSteps.organizationId, organizationId)));

    logger.info(`[orchestration] Step ${stepId} approved by ${approvedBy}`);
    return { approved: true, message: "Step approved successfully" };
  }

  async getPendingApprovals(organizationId: number, sessionId: number): Promise<PendingApproval[]> {
    const session = await this.getSession(organizationId, sessionId);
    if (!session) throw new Error("Session not found");

    const context = session.sharedContext as SessionContext;
    return Object.values(context.pendingApprovals || {});
  }

  async completeSession(organizationId: number, sessionId: number, status: "completed" | "failed" | "cancelled" = "completed"): Promise<void> {
    await db
      .update(agentSessions)
      .set({ 
        status, 
        completedAt: clock.now() 
      })
      .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.organizationId, organizationId)));
  }

  async addStep(
    sessionId: number,
    organizationId: number,
    step: StepDefinition
  ): Promise<AgentSessionStep> {
    const existingSteps = await db
      .select()
      .from(agentSessionSteps)
      .where(and(eq(agentSessionSteps.sessionId, sessionId), eq(agentSessionSteps.organizationId, organizationId)));

    const stepNumber = existingSteps.length + 1;

    const [newStep] = await db.insert(agentSessionSteps).values({
      sessionId,
      organizationId,
      stepNumber,
      agentType: step.agentType,
      skillUsed: step.skillName,
      input: step.input,
      dependsOnSteps: step.dependsOnSteps,
      status: "pending",
    }).returning();

    return newStep;
  }

  async getSessionSteps(organizationId: number, sessionId: number): Promise<AgentSessionStep[]> {
    return db
      .select()
      .from(agentSessionSteps)
      .where(and(eq(agentSessionSteps.sessionId, sessionId), eq(agentSessionSteps.organizationId, organizationId)))
      .orderBy(agentSessionSteps.stepNumber);
  }

  private requiresApproval(step: AgentSessionStep, config?: SessionConfig): boolean {
    if (!config?.requireHumanApproval || config.requireHumanApproval.length === 0) {
      return false;
    }

    const checkStrings = [
      step.agentType,
      step.skillUsed,
      `${step.agentType}:${step.skillUsed}`,
    ].filter(Boolean) as string[];

    return checkStrings.some(s => 
      config.requireHumanApproval!.includes(s)
    );
  }

  async executeStep(organizationId: number, stepId: number, userId?: string): Promise<ExecutionResult> {
    const startTime = clock.nowMs();
    
    const [step] = await db
      .select()
      .from(agentSessionSteps)
      .where(and(eq(agentSessionSteps.id, stepId), eq(agentSessionSteps.organizationId, organizationId)));

    if (!step) {
      return { success: false, error: "Step not found", executionTimeMs: 0 };
    }

    if (step.status === "awaiting_approval") {
      return { 
        success: false, 
        error: "Step is awaiting human approval", 
        executionTimeMs: 0,
        awaitingApproval: true 
      };
    }

    const session = await this.getSession(organizationId, step.sessionId);
    if (!session) {
      return { success: false, error: "Session not found", executionTimeMs: 0 };
    }

    const config = session.config as SessionConfig;

    if (this.requiresApproval(step, config) && step.status === "pending") {
      await this.requestApproval(
        organizationId,
        step.sessionId,
        step.id,
        `Step "${step.skillUsed || step.agentType}" requires human approval before execution`,
        userId
      );
      return {
        success: false,
        error: "Step requires human approval",
        executionTimeMs: clock.nowMs() - startTime,
        awaitingApproval: true,
      };
    }

    await db
      .update(agentSessionSteps)
      .set({ status: "running", startedAt: clock.now() })
      .where(and(eq(agentSessionSteps.id, stepId), eq(agentSessionSteps.organizationId, organizationId)));

    try {
      if (step.dependsOnSteps && step.dependsOnSteps.length > 0) {
        const dependentSteps = await db
          .select()
          .from(agentSessionSteps)
          .where(
            and(
              eq(agentSessionSteps.sessionId, step.sessionId),
              eq(agentSessionSteps.organizationId, organizationId),
              inArray(agentSessionSteps.stepNumber, step.dependsOnSteps)
            )
          );

        const allCompleted = dependentSteps.every(s => s.status === "completed");
        if (!allCompleted) {
          throw new Error("Dependent steps not yet completed");
        }
      }

      let result: any;
      if (step.skillUsed) {
        const skill = skillRegistry.getSkillById(step.skillUsed);
        if (skill) {
          const sessionContext = session.sharedContext as SessionContext;
          const context = {
            organizationId: step.organizationId,
            userId: userId || "system",
            sharedContext: sessionContext,
          };
          
          const input = {
            ...(step.input || {}),
            ...(sessionContext?.intermediateResults || {}),
          };
          
          result = await skill.execute(input, context);
        } else {
          throw new Error(`Skill not found: ${step.skillUsed}`);
        }
      } else {
        result = { message: "Step completed (no skill specified)" };
      }

      const executionTimeMs = clock.nowMs() - startTime;
      const timestamp = clock.now().toISOString();

      await db
        .update(agentSessionSteps)
        .set({
          status: "completed",
          output: result,
          completedAt: clock.now(),
          executionTimeMs,
        })
        .where(and(eq(agentSessionSteps.id, stepId), eq(agentSessionSteps.organizationId, organizationId)));

      if (result?.data) {
        const outputKey = `step_${step.stepNumber}`;
        const structuredOutput: StructuredOutput = {
          data: result.data,
          timestamp,
          agentType: step.agentType,
          stepNumber: step.stepNumber,
          version: 1,
        };

        await this.updateSessionContext(organizationId, step.sessionId, {
          intermediateResults: {
            [outputKey]: result.data,
          },
          structuredOutputs: {
            [outputKey]: [structuredOutput],
          },
        });
      }

      return { success: true, output: result, executionTimeMs };
    } catch (error: any) {
      const executionTimeMs = clock.nowMs() - startTime;

      await db
        .update(agentSessionSteps)
        .set({
          status: "failed",
          error: error.message,
          completedAt: clock.now(),
          executionTimeMs,
        })
        .where(and(eq(agentSessionSteps.id, stepId), eq(agentSessionSteps.organizationId, organizationId)));

      return { success: false, error: error.message, executionTimeMs };
    }
  }

  async executeSession(organizationId: number, sessionId: number, userId?: string): Promise<{
    success: boolean;
    completedSteps: number;
    failedSteps: number;
    awaitingApproval: number;
    results: Array<{ stepNumber: number; result: ExecutionResult }>;
  }> {
    const steps = await this.getSessionSteps(organizationId, sessionId);
    const results: Array<{ stepNumber: number; result: ExecutionResult }> = [];
    let completedSteps = 0;
    let failedSteps = 0;
    let awaitingApproval = 0;

    for (const step of steps) {
      if (step.status === "completed") {
        completedSteps++;
        continue;
      }
      if (step.status === "skipped") continue;
      if (step.status === "awaiting_approval") {
        awaitingApproval++;
        continue;
      }

      const result = await this.executeStep(organizationId, step.id, userId);
      results.push({ stepNumber: step.stepNumber, result });

      if (result.awaitingApproval) {
        awaitingApproval++;
        continue;
      }

      if (result.success) {
        completedSteps++;
      } else {
        failedSteps++;
        break;
      }
    }

    const success = failedSteps === 0 && awaitingApproval === 0;
    if (success && completedSteps === steps.length) {
      await this.completeSession(organizationId, sessionId, "completed");
    } else if (failedSteps > 0) {
      await this.completeSession(organizationId, sessionId, "failed");
    }

    return { success, completedSteps, failedSteps, awaitingApproval, results };
  }

  async subscribe(
    organizationId: number,
    data: SubscriptionData
  ): Promise<{ id: number }> {
    const [subscription] = await db.insert(eventSubscriptions).values({
      organizationId,
      subscriberType: data.subscriberType,
      subscriberId: data.subscriberId,
      eventType: data.eventType,
      eventFilter: {
        ...(data.eventFilter || {}),
        triggerAction: data.triggerAction,
        triggerConfig: data.triggerConfig,
      } as any,
      isActive: true,
    }).returning();

    return { id: subscription.id };
  }

  async unsubscribe(organizationId: number, subscriptionId: number): Promise<void> {
    await db
      .update(eventSubscriptions)
      .set({ isActive: false })
      .where(and(eq(eventSubscriptions.id, subscriptionId), eq(eventSubscriptions.organizationId, organizationId)));
  }

  async getSubscriptions(organizationId: number, eventType?: string) {
    let query = db
      .select()
      .from(eventSubscriptions)
      .where(
        and(
          eq(eventSubscriptions.organizationId, organizationId),
          eq(eventSubscriptions.isActive, true)
        )
      );

    if (eventType) {
      query = db
        .select()
        .from(eventSubscriptions)
        .where(
          and(
            eq(eventSubscriptions.organizationId, organizationId),
            eq(eventSubscriptions.isActive, true),
            eq(eventSubscriptions.eventType, eventType)
          )
        );
    }

    return query;
  }

  private evaluateCondition(condition: EventCondition, payload: Record<string, any>): boolean {
    const fieldValue = this.getNestedValue(payload, condition.field);
    
    switch (condition.operator) {
      case "eq":
        return fieldValue === condition.value;
      case "neq":
        return fieldValue !== condition.value;
      case "gt":
        return typeof fieldValue === "number" && fieldValue > condition.value;
      case "gte":
        return typeof fieldValue === "number" && fieldValue >= condition.value;
      case "lt":
        return typeof fieldValue === "number" && fieldValue < condition.value;
      case "lte":
        return typeof fieldValue === "number" && fieldValue <= condition.value;
      case "contains":
        if (typeof fieldValue === "string") {
          return fieldValue.includes(condition.value);
        }
        if (Array.isArray(fieldValue)) {
          return fieldValue.includes(condition.value);
        }
        return false;
      case "in":
        return Array.isArray(condition.value) && condition.value.includes(fieldValue);
      case "exists":
        return fieldValue !== undefined && fieldValue !== null;
      default:
        return false;
    }
  }

  private getNestedValue(obj: Record<string, any>, path: string): any {
    return path.split(".").reduce((current, key) => current?.[key], obj);
  }

  private matchesFilter(
    filter: EventFilter | null,
    payload: Record<string, any>,
    relatedEntityType?: string,
    relatedEntityId?: number
  ): boolean {
    if (!filter) return true;

    if (filter.entityType && filter.entityType !== relatedEntityType) {
      return false;
    }
    if (filter.entityId && filter.entityId !== relatedEntityId) {
      return false;
    }

    if (filter.conditions && filter.conditions.length > 0) {
      return filter.conditions.every(condition => 
        this.evaluateCondition(condition, payload)
      );
    }

    return true;
  }

  private async triggerSubscriptionAction(
    subscription: any,
    event: any,
    organizationId: number
  ): Promise<void> {
    const filter = subscription.eventFilter as (EventFilter & { 
      triggerAction?: TriggerAction;
      triggerConfig?: Record<string, any>;
    }) | null;

    const triggerAction = filter?.triggerAction;
    const triggerConfig = filter?.triggerConfig;

    if (!triggerAction) {
      logger.info(`[orchestration] No trigger action for subscription ${subscription.id}`);
      return;
    }

    switch (triggerAction) {
      case "create_task":
        await db.insert(agentTasks).values({
          organizationId,
          agentType: subscription.subscriberId,
          status: "pending",
          priority: triggerConfig?.taskPriority || "normal",
          input: {
            ...(triggerConfig?.taskInput || {}),
            triggeredByEvent: event.id,
            eventType: event.eventType,
            eventPayload: event.payload,
          },
        });
        logger.info(`[orchestration] Created task for agent ${subscription.subscriberId} from event ${event.eventType}`);
        break;

      case "start_session":
        const sessionType = (triggerConfig?.sessionType || "custom") as SessionType;
        await this.createSession(organizationId, {
          name: `Auto-session from ${event.eventType}`,
          sessionType,
          initiatedBy: "event_trigger",
          sharedContext: {
            inputs: {
              triggeredByEvent: event.id,
              eventPayload: event.payload,
            },
          },
        });
        logger.info(`[orchestration] Started session from event ${event.eventType}`);
        break;

      case "call_webhook":
        if (triggerConfig?.webhookUrl) {
          try {
            // F-A10-1 / F1: Block SSRF via centralized validateUrl (regex + DNS resolution).
            try {
              await validateUrl(triggerConfig.webhookUrl);
            } catch (ssrfErr: any) {
              if (ssrfErr instanceof SSRFBlockedError) {
                logger.warn(`[orchestration] Webhook blocked: ${ssrfErr.message}`);
                break;
              }
              throw ssrfErr;
            }
            // Same bound as the customer webhook dispatcher; redirects are not followed.
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 10_000);
            let status: number;
            try {
              const res = await fetch(triggerConfig.webhookUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  eventId: event.id,
                  eventType: event.eventType,
                  payload: event.payload,
                  triggeredAt: clock.now().toISOString(),
                }),
                redirect: "manual",
                signal: controller.signal,
              });
              status = res.status;
            } finally {
              clearTimeout(timer);
            }
            logger.info(`[orchestration] Called webhook for event ${event.eventType}: ${status}`);
          } catch (error: any) {
            logger.error(`[orchestration] Webhook call failed: ${error.message}`);
          }
        }
        break;
    }
  }

  async publishEvent(
    organizationId: number,
    data: {
      eventType: string;
      eventSource: "system" | "user" | "agent" | "external";
      payload: Record<string, any>;
      relatedEntityType?: string;
      relatedEntityId?: number;
    }
  ): Promise<{ eventId: number; triggeredSubscriptions: number; actionsTriggered: number }> {
    const [event] = await db.insert(agentEvents).values({
      organizationId,
      eventType: data.eventType,
      eventSource: data.eventSource,
      payload: data.payload,
      relatedEntityType: data.relatedEntityType,
      relatedEntityId: data.relatedEntityId,
    }).returning();

    const subscriptions = await this.getSubscriptions(organizationId, data.eventType);

    let triggeredCount = 0;
    let actionsTriggered = 0;

    for (const sub of subscriptions) {
      const filter = sub.eventFilter as EventFilter | null;
      
      if (!this.matchesFilter(filter, data.payload, data.relatedEntityType, data.relatedEntityId)) {
        continue;
      }

      triggeredCount++;
      
      await db
        .update(eventSubscriptions)
        .set({
          lastTriggeredAt: clock.now(),
          triggerCount: sql`${eventSubscriptions.triggerCount} + 1`,
        })
        .where(and(eq(eventSubscriptions.id, sub.id), eq(eventSubscriptions.organizationId, organizationId)));

      logger.info(`[orchestration] Triggered subscription ${sub.id} for event ${data.eventType}`);

      try {
        await this.triggerSubscriptionAction(sub, event, organizationId);
        actionsTriggered++;
      } catch (error: any) {
        logger.error(`[orchestration] Failed to trigger action for subscription ${sub.id}: ${error.message}`);
      }
    }

    await db
      .update(agentEvents)
      .set({ processedAt: clock.now() })
      .where(and(eq(agentEvents.id, event.id), eq(agentEvents.organizationId, organizationId)));

    return { eventId: event.id, triggeredSubscriptions: triggeredCount, actionsTriggered };
  }

  async getEvents(
    organizationId: number,
    options?: {
      eventType?: string;
      limit?: number;
      unprocessedOnly?: boolean;
    }
  ) {
    const conditions = [eq(agentEvents.organizationId, organizationId)];
    
    if (options?.eventType) {
      conditions.push(eq(agentEvents.eventType, options.eventType));
    }
    if (options?.unprocessedOnly) {
      conditions.push(isNull(agentEvents.processedAt));
    }

    return db
      .select()
      .from(agentEvents)
      .where(and(...conditions))
      .orderBy(desc(agentEvents.createdAt))
      .limit(options?.limit || 100);
  }

  async recordOutcome(
    organizationId: number,
    data: {
      outcomeType: string;
      outcome: { success: boolean; value?: number; details?: Record<string, any> };
      contributingFactors?: Record<string, any>;
      relatedLeadId?: number;
      relatedPropertyId?: number;
      relatedDealId?: number;
    }
  ): Promise<{ id: number }> {
    const [telemetry] = await db.insert(outcomeTelemetry).values({
      organizationId,
      outcomeType: data.outcomeType,
      outcome: data.outcome,
      contributingFactors: data.contributingFactors,
      relatedLeadId: data.relatedLeadId,
      relatedPropertyId: data.relatedPropertyId,
      relatedDealId: data.relatedDealId,
    }).returning();

    return { id: telemetry.id };
  }

  async getOutcomes(
    organizationId: number,
    options?: {
      outcomeType?: string;
      successOnly?: boolean;
      limit?: number;
    }
  ) {
    const conditions = [eq(outcomeTelemetry.organizationId, organizationId)];

    if (options?.outcomeType) {
      conditions.push(eq(outcomeTelemetry.outcomeType, options.outcomeType));
    }

    let results = await db
      .select()
      .from(outcomeTelemetry)
      .where(and(...conditions))
      .orderBy(desc(outcomeTelemetry.createdAt))
      .limit(options?.limit || 100);

    if (options?.successOnly) {
      results = results.filter(r => (r.outcome as any)?.success === true);
    }

    return results;
  }

  async analyzeOutcomes(
    organizationId: number,
    outcomeType: string
  ): Promise<{
    totalCount: number;
    successCount: number;
    successRate: number;
    avgValue?: number;
    topFactors: Array<{ factor: string; correlation: number }>;
  }> {
    const outcomes = await this.getOutcomes(organizationId, { outcomeType, limit: 500 });

    const totalCount = outcomes.length;
    const successCount = outcomes.filter(o => (o.outcome as any)?.success).length;
    const successRate = totalCount > 0 ? successCount / totalCount : 0;

    const values = outcomes
      .filter(o => (o.outcome as any)?.value !== undefined)
      .map(o => (o.outcome as any).value as number);
    const avgValue = values.length > 0 
      ? values.reduce((a, b) => a + b, 0) / values.length 
      : undefined;

    const factorCounts: Record<string, { success: number; total: number }> = {};
    for (const outcome of outcomes) {
      const factors = outcome.contributingFactors as Record<string, any>;
      if (!factors) continue;

      const isSuccess = (outcome.outcome as any)?.success;
      
      for (const [key, value] of Object.entries(factors)) {
        const factorKey = `${key}:${JSON.stringify(value)}`;
        if (!factorCounts[factorKey]) {
          factorCounts[factorKey] = { success: 0, total: 0 };
        }
        factorCounts[factorKey].total++;
        if (isSuccess) factorCounts[factorKey].success++;
      }
    }

    const topFactors = Object.entries(factorCounts)
      .map(([factor, counts]) => ({
        factor,
        correlation: counts.total > 5 ? counts.success / counts.total : 0,
      }))
      .filter(f => f.correlation > 0.5)
      .sort((a, b) => b.correlation - a.correlation)
      .slice(0, 10);

    return {
      totalCount,
      successCount,
      successRate,
      avgValue,
      topFactors,
    };
  }

  async getStructuredOutputs(organizationId: number, sessionId: number): Promise<Record<string, StructuredOutput[]>> {
    const session = await this.getSession(organizationId, sessionId);
    if (!session) throw new Error("Session not found");
    
    const context = session.sharedContext as SessionContext;
    return context.structuredOutputs || {};
  }

  async getOutputHistory(organizationId: number, sessionId: number): Promise<SessionContext["outputHistory"]> {
    const session = await this.getSession(organizationId, sessionId);
    if (!session) throw new Error("Session not found");
    
    const context = session.sharedContext as SessionContext;
    return context.outputHistory || [];
  }

  async createDueDiligencePod(
    organizationId: number,
    data: {
      propertyId: number;
      initiatedBy?: string;
    }
  ): Promise<AgentSession> {
    const session = await this.createSession(organizationId, {
      name: `Due Diligence Pod - Property ${data.propertyId}`,
      sessionType: "due_diligence_pod",
      initiatedBy: data.initiatedBy,
      sharedContext: {
        targetEntity: { type: "property", id: data.propertyId },
        inputs: { propertyId: data.propertyId },
        intermediateResults: {},
        decisions: [],
        structuredOutputs: {},
        pendingApprovals: {},
        outputHistory: [],
      },
      config: {
        participatingAgents: ["research", "operations"],
        requireHumanApproval: ["high_risk_assessment"],
        maxSteps: 10,
        timeout: 300000,
      },
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "lookupParcel",
      input: { propertyId: data.propertyId },
      description: "Lookup parcel data",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "lookupEnvironmental",
      input: { propertyId: data.propertyId },
      dependsOnSteps: [1],
      description: "Check environmental risks",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "researchComps",
      input: { propertyId: data.propertyId },
      dependsOnSteps: [1],
      description: "Research comparable sales",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "browserResearch",
      input: { 
        templateName: "County Assessor Lookup",
        propertyId: data.propertyId,
      },
      dependsOnSteps: [1],
      description: "Check county assessor records",
    });

    return session;
  }

  // ─── Session 6: Workflow Templates ─────────────────────────────────────────

  /**
   * New Lead Processing: enrich → score → assign campaign → notify.
   * Auto-runs in supervised+ autonomy levels.
   */
  async createNewLeadProcessing(
    organizationId: number,
    data: {
      leadId: number;
      initiatedBy?: string;
    }
  ): Promise<AgentSession> {
    const session = await this.createSession(organizationId, {
      name: `New Lead Processing - Lead ${data.leadId}`,
      sessionType: "new_lead_processing",
      initiatedBy: data.initiatedBy ?? "trigger_monitor",
      sharedContext: {
        targetEntity: { type: "lead", id: data.leadId },
        inputs: { leadId: data.leadId, autoRun: true },
        intermediateResults: {},
        decisions: [],
        structuredOutputs: {},
        pendingApprovals: {},
        outputHistory: [],
      },
      config: {
        participatingAgents: ["research", "communications", "operations"],
        requireHumanApproval: [],
        maxSteps: 4,
        timeout: 120000,
      },
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "enrichLead",
      input: { leadId: data.leadId },
      description: "Enrich lead with available data sources",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "scoreLead",
      input: { leadId: data.leadId },
      dependsOnSteps: [1],
      description: "Score lead based on enriched data",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "communications",
      skillName: "assignCampaign",
      input: { leadId: data.leadId },
      dependsOnSteps: [2],
      description: "Assign lead to appropriate campaign",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "operations",
      skillName: "notifyTeam",
      input: { leadId: data.leadId, event: "new_lead_processed" },
      dependsOnSteps: [3],
      description: "Notify team of new lead assignment",
    });

    return session;
  }

  /**
   * Deal Analysis: enrich → comps → intelligence report → calculate offer → draft offer letter.
   * Pauses at the offer step for human approval.
   */
  async createDealAnalysis(
    organizationId: number,
    data: {
      dealId: number;
      propertyId: number;
      initiatedBy?: string;
    }
  ): Promise<AgentSession> {
    const session = await this.createSession(organizationId, {
      name: `Deal Analysis - Deal ${data.dealId}`,
      sessionType: "deal_analysis_workflow",
      initiatedBy: data.initiatedBy,
      sharedContext: {
        targetEntity: { type: "deal", id: data.dealId },
        inputs: { dealId: data.dealId, propertyId: data.propertyId },
        intermediateResults: {},
        decisions: [],
        structuredOutputs: {},
        pendingApprovals: {},
        outputHistory: [],
      },
      config: {
        participatingAgents: ["research", "deals"],
        requireHumanApproval: ["deals:draftOfferLetter"],
        maxSteps: 5,
        timeout: 300000,
      },
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "enrichProperty",
      input: { propertyId: data.propertyId },
      description: "Enrich property data for deal analysis",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "researchComps",
      input: { propertyId: data.propertyId },
      dependsOnSteps: [1],
      description: "Research comparable sales",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "research",
      skillName: "generateIntelligenceReport",
      input: { dealId: data.dealId, propertyId: data.propertyId },
      dependsOnSteps: [2],
      description: "Generate intelligence report from enriched data and comps",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "deals",
      skillName: "calculateOffer",
      input: { dealId: data.dealId, propertyId: data.propertyId },
      dependsOnSteps: [3],
      description: "Calculate offer based on intelligence report",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "deals",
      skillName: "draftOfferLetter",
      input: { dealId: data.dealId },
      dependsOnSteps: [4],
      description: "Draft offer letter — pauses for human approval",
    });

    return session;
  }

  /**
   * Delinquent Note Cascade: wait grace → remind → wait 7d → remind → wait 14d → escalate.
   */
  async createDelinquentNoteCascade(
    organizationId: number,
    data: {
      noteId: number;
      propertyId?: number;
      initiatedBy?: string;
    }
  ): Promise<AgentSession> {
    const session = await this.createSession(organizationId, {
      name: `Delinquent Note Cascade - Note ${data.noteId}`,
      sessionType: "delinquent_note_cascade",
      initiatedBy: data.initiatedBy ?? "trigger_monitor",
      sharedContext: {
        targetEntity: { type: "note", id: data.noteId },
        inputs: { noteId: data.noteId, propertyId: data.propertyId },
        intermediateResults: {},
        decisions: [],
        structuredOutputs: {},
        pendingApprovals: {},
        outputHistory: [],
      },
      config: {
        participatingAgents: ["communications", "operations"],
        requireHumanApproval: ["operations:escalateDelinquency"],
        maxSteps: 6,
        timeout: 0, // No timeout — cascade spans weeks
      },
    });

    await this.addStep(session.id, organizationId, {
      agentType: "operations",
      skillName: "waitGracePeriod",
      input: { noteId: data.noteId, waitDays: 5 },
      description: "Wait for grace period to expire (5 days)",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "communications",
      skillName: "sendPaymentReminder",
      input: { noteId: data.noteId, reminderLevel: 1 },
      dependsOnSteps: [1],
      description: "Send first payment reminder",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "operations",
      skillName: "waitPeriod",
      input: { noteId: data.noteId, waitDays: 7 },
      dependsOnSteps: [2],
      description: "Wait 7 days after first reminder",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "communications",
      skillName: "sendPaymentReminder",
      input: { noteId: data.noteId, reminderLevel: 2 },
      dependsOnSteps: [3],
      description: "Send second payment reminder",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "operations",
      skillName: "waitPeriod",
      input: { noteId: data.noteId, waitDays: 14 },
      dependsOnSteps: [4],
      description: "Wait 14 days after second reminder",
    });

    await this.addStep(session.id, organizationId, {
      agentType: "operations",
      skillName: "escalateDelinquency",
      input: { noteId: data.noteId, escalationLevel: "formal" },
      dependsOnSteps: [5],
      description: "Escalate delinquent note — requires human approval",
    });

    return session;
  }

  async createAcquisitionRadarSession(
    organizationId: number,
    data: {
      targetCounty: string;
      targetState: string;
      criteria?: Record<string, any>;
      initiatedBy?: string;
    }
  ): Promise<AgentSession> {
    const session = await this.createSession(organizationId, {
      name: `Acquisition Radar - ${data.targetCounty}, ${data.targetState}`,
      sessionType: "acquisition_research",
      initiatedBy: data.initiatedBy,
      sharedContext: {
        inputs: {
          county: data.targetCounty,
          state: data.targetState,
          criteria: data.criteria,
        },
        intermediateResults: {},
        decisions: [],
        structuredOutputs: {},
        pendingApprovals: {},
        outputHistory: [],
      },
      config: {
        participatingAgents: ["research", "deals"],
        maxSteps: 15,
        timeout: 600000,
      },
    });

    return session;
  }
}

export const agentOrchestration = new AgentOrchestrationService();
