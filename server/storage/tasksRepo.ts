// Task-management data layer: task CRUD, completion, and the recurring-task
// engine (due sweep + next-occurrence creation). Extracted from the
// god-class server/storage.ts in the storage refactor. Methods are merged
// into DatabaseStorage.prototype at construction time; `this` refers to the
// full DatabaseStorage instance (this.logActivity resolves against the
// composed prototype). When a repeating task comes round again is worked out
// in ../utils/taskRecurrence.

import { and, desc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { omitProtectedFields } from "../utils/updatePayload";
import { db } from "../db";
import {
  tasks,
  type Task,
  type InsertTask,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";
import { clock } from "../utils/clock";
import { orgToday } from "../utils/orgToday";
import { nextDueDates } from "../utils/taskRecurrence";

export const tasksRepo = {
  // Tasks (17.1, 17.2)
  async getTasks(this: DatabaseStorage, orgId: number, filters?: { status?: string; priority?: string; assignedTo?: number; entityType?: string; entityId?: number; openOnly?: boolean; dueFrom?: Date; dueBefore?: Date }): Promise<Task[]> {
    let conditions = [eq(tasks.organizationId, orgId)];
    
    if (filters?.status) {
      conditions.push(eq(tasks.status, filters.status));
    }
    if (filters?.priority) {
      conditions.push(eq(tasks.priority, filters.priority));
    }
    if (filters?.assignedTo !== undefined) {
      conditions.push(eq(tasks.assignedTo, filters.assignedTo));
    }
    if (filters?.entityType) {
      conditions.push(eq(tasks.entityType, filters.entityType));
    }
    if (filters?.entityId !== undefined) {
      conditions.push(eq(tasks.entityId, filters.entityId));
    }
    if (filters?.openOnly) {
      conditions.push(inArray(tasks.status, ["pending", "in_progress"]));
    }
    if (filters?.dueFrom) {
      conditions.push(gte(tasks.dueDate, filters.dueFrom));
    }
    if (filters?.dueBefore) {
      conditions.push(lt(tasks.dueDate, filters.dueBefore));
    }
    
    return await db.select().from(tasks)
      .where(and(...conditions))
      .orderBy(desc(tasks.dueDate), desc(tasks.priority));
  },

  async getTask(this: DatabaseStorage, orgId: number, id: number): Promise<Task | undefined> {
    const [task] = await db.select().from(tasks)
      .where(and(eq(tasks.organizationId, orgId), eq(tasks.id, id)));
    return task;
  },

  async createTask(this: DatabaseStorage, task: InsertTask): Promise<Task> {
    const [newTask] = await db.insert(tasks).values(task).returning();
    await this.logActivity({
      organizationId: task.organizationId,
      action: "created",
      entityType: "task",
      entityId: newTask.id,
      description: `Task "${newTask.title}" created`,
    });
    return newTask;
  },

  async updateTask(this: DatabaseStorage, id: number, updates: Partial<InsertTask>, organizationId?: number): Promise<Task> {
    const conditions = [eq(tasks.id, id)];
    if (organizationId) conditions.push(eq(tasks.organizationId, organizationId));
    const now = clock.now();
    // When it was completed follows its status: kept while it stays completed,
    // cleared when it is reopened.
    const completedAt = updates.status === undefined
      ? {}
      : { completedAt: updates.status === "completed" ? sql`coalesce(${tasks.completedAt}, ${sql.param(now, tasks.completedAt)})` : null };
    const [updated] = await db.update(tasks)
      .set({ ...omitProtectedFields(updates), ...completedAt, updatedAt: now })
      .where(and(...conditions))
      .returning();
    return updated;
  },

  async deleteTask(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    const conditions = [eq(tasks.id, id)];
    if (organizationId) conditions.push(eq(tasks.organizationId, organizationId));
    await db.delete(tasks).where(and(...conditions));
  },

  async completeTask(this: DatabaseStorage, id: number, organizationId?: number): Promise<Task> {
    const conditions = [eq(tasks.id, id)];
    if (organizationId) conditions.push(eq(tasks.organizationId, organizationId));
    const [completed] = await db.update(tasks)
      .set({
        status: "completed",
        completedAt: clock.now(),
        updatedAt: clock.now()
      })
      .where(and(...conditions))
      .returning();
    
    await this.logActivity({
      organizationId: completed.organizationId,
      action: "completed",
      entityType: "task",
      entityId: completed.id,
      description: `Task "${completed.title}" completed`,
    });
    
    return completed;
  },

  // Scoped 2026-08-21. This took no organizationId and returned every org's due
  // recurring tasks. Its only two callers are POST /api/tasks/process-recurring
  // (registered twice — routes.ts and routes-crm-extras.ts), behind nothing but
  // `isAuthenticated, getOrCreateOrg`, and each looped the results into
  // `createNextRecurringTask`. So any authenticated user of any org could insert
  // a task row into EVERY other organization, null out their parent tasks'
  // nextOccurrence, and read the created rows back — title, description,
  // assignedTo and entityId are all copied from the foreign parent — in the
  // response body. A cross-tenant read and write from one unauthenticated-in-
  // practice button.
  //
  // Adjudicated by hand rather than by the refutation fleet: it was claim 7 of 8
  // and the run capped refutation at 6, so it came back reported as UNVERIFIED,
  // not as safe. The cap is why it is here and not in the same commit as the
  // other five.
  async getRecurringTasksDue(this: DatabaseStorage, organizationId: number): Promise<Task[]> {
    return await db.select().from(tasks)
      .where(and(
        eq(tasks.organizationId, organizationId),
        eq(tasks.isRecurring, true),
        eq(tasks.status, "completed"),
        lte(tasks.nextOccurrence, clock.now())
      ));
  },

  /**
   * Makes the task that follows a completed repeating one. A task is followed
   * once: completing it again after reopening it, or two taps at once, makes no
   * second copy, and this answers undefined.
   */
  async createNextRecurringTask(this: DatabaseStorage, organizationId: number, parentTask: Task): Promise<Task | undefined> {
    if (parentTask.organizationId !== organizationId) {
      throw new Error("createNextRecurringTask: the parent task belongs to another organization");
    }
    const thisTask = and(eq(tasks.id, parentTask.id), eq(tasks.organizationId, organizationId));

    return await db.transaction(async (tx) => {
      // The row lock makes a second completion wait for the first one's copy.
      const [locked] = await tx.select({ id: tasks.id }).from(tasks).where(thisTask).for("update");
      if (!locked) return undefined;
      const [follower] = await tx.select({ id: tasks.id }).from(tasks)
        .where(and(eq(tasks.organizationId, organizationId), eq(tasks.parentTaskId, parentTask.id)))
        .limit(1);

      let created: Task | undefined;
      if (!follower) {
        const rule = parentTask.recurrenceRule as string;
        // With no due date it repeats from today, the organization's today.
        const due = parentTask.dueDate ?? await orgToday(organizationId, clock.now(), tx);
        const { next, following } = nextDueDates(due, rule, parentTask.nextOccurrence);
        const newTask: InsertTask = {
          organizationId: parentTask.organizationId,
          title: parentTask.title,
          description: parentTask.description,
          dueDate: next,
          priority: parentTask.priority as "low" | "medium" | "high" | "urgent",
          status: "pending",
          assignedTo: parentTask.assignedTo,
          createdBy: parentTask.createdBy,
          entityType: parentTask.entityType as "lead" | "property" | "deal" | "none",
          entityId: parentTask.entityId,
          isRecurring: true,
          recurrenceRule: rule,
          nextOccurrence: following,
          parentTaskId: parentTask.id,
        };
        [created] = await tx.insert(tasks).values(newTask).returning();
      }

      await tx.update(tasks).set({ nextOccurrence: null }).where(thisTask);
      return created;
    });
  },

};

export type TasksRepo = typeof tasksRepo;
