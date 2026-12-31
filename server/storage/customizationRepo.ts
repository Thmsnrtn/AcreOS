// Workspace-customization data layer: custom field definitions + values,
// saved views (incl. default-view management), workspace presets, and
// notification preferences. Extracted from the god-class server/storage.ts
// in the storage refactor. Methods are merged into DatabaseStorage.prototype
// at construction time; `this` refers to the full DatabaseStorage instance.

import { and, countDistinct, desc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { omitProtectedFields } from "../utils/updatePayload";
import { db } from "../db";
import {
  customFieldDefinitions,
  customFieldValues,
  savedViews,
  workspacePresets,
  type CustomFieldDefinition,
  type CustomFieldValue,
  type SavedView,
  type WorkspacePreset,
  type InsertCustomFieldDefinition,
  type InsertSavedView,
  type InsertWorkspacePreset,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";
import { clock } from "../utils/clock";

/**
 * Which saved views a person may see: the ones shared with the team, and their
 * own. A view that records no creator belongs to nobody, so hiding it would
 * hide it from everyone; it stays visible to the organization.
 */
const savedViewVisibleTo = (viewerId: string) =>
  or(eq(savedViews.isShared, true), eq(savedViews.createdBy, viewerId), isNull(savedViews.createdBy));

export const customizationRepo = {
  // Custom Field Definitions
  async getCustomFieldDefinitions(this: DatabaseStorage, orgId: number, entityType?: string): Promise<CustomFieldDefinition[]> {
    if (entityType) {
      return await db.select().from(customFieldDefinitions)
        .where(and(
          eq(customFieldDefinitions.organizationId, orgId),
          eq(customFieldDefinitions.entityType, entityType)
        ))
        .orderBy(customFieldDefinitions.displayOrder, customFieldDefinitions.id);
    }
    return await db.select().from(customFieldDefinitions)
      .where(eq(customFieldDefinitions.organizationId, orgId))
      .orderBy(customFieldDefinitions.displayOrder, customFieldDefinitions.id);
  },

  async getCustomFieldDefinition(this: DatabaseStorage, orgId: number, id: number): Promise<CustomFieldDefinition | undefined> {
    const [definition] = await db.select().from(customFieldDefinitions)
      .where(and(eq(customFieldDefinitions.organizationId, orgId), eq(customFieldDefinitions.id, id)));
    return definition;
  },

  async createCustomFieldDefinition(this: DatabaseStorage, definition: InsertCustomFieldDefinition): Promise<CustomFieldDefinition> {
    const [newDefinition] = await db.insert(customFieldDefinitions).values(definition).returning();
    return newDefinition;
  },

  async updateCustomFieldDefinition(this: DatabaseStorage, id: number, updates: Partial<InsertCustomFieldDefinition>, organizationId?: number): Promise<CustomFieldDefinition> {
    const conditions = [eq(customFieldDefinitions.id, id)];
    if (organizationId) conditions.push(eq(customFieldDefinitions.organizationId, organizationId));
    const [updated] = await db.update(customFieldDefinitions)
      .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
      .where(and(...conditions))
      .returning();
    return updated;
  },

  /** How many records have something stored in this field: what deleting the field would lose. */
  async countCustomFieldRecords(this: DatabaseStorage, organizationId: number, definitionId: number): Promise<number> {
    const [row] = await db.select({ records: countDistinct(customFieldValues.entityId) })
      .from(customFieldValues)
      .innerJoin(customFieldDefinitions, eq(customFieldValues.definitionId, customFieldDefinitions.id))
      .where(and(
        eq(customFieldDefinitions.organizationId, organizationId),
        eq(customFieldValues.definitionId, definitionId),
        isNotNull(customFieldValues.value),
        ne(customFieldValues.value, ""),
      ));
    return row?.records ?? 0;
  },

  async deleteCustomFieldDefinition(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    // Verify definition belongs to org before deleting child records
    if (organizationId) {
      const [def] = await db.select().from(customFieldDefinitions)
        .where(and(eq(customFieldDefinitions.id, id), eq(customFieldDefinitions.organizationId, organizationId)));
      if (!def) return;
    }
    await db.delete(customFieldValues).where(eq(customFieldValues.definitionId, id));
    const conditions = [eq(customFieldDefinitions.id, id)];
    if (organizationId) conditions.push(eq(customFieldDefinitions.organizationId, organizationId));
    await db.delete(customFieldDefinitions).where(and(...conditions));
  },

  // Custom Field Values
  /**
   * TENANT SCOPE (2026-09-04): `organizationId` is REQUIRED, not optional.
   * This method previously took no tenant key at all, so the only caller
   * (GET /api/custom-fields/values/:entityType/:entityId) returned any
   * organization's custom-field values for a guessed entity id. Values are
   * reached through their definition, and definitions are org-owned, so the
   * predicate belongs on the joined definition.
   */
  async getCustomFieldValues(this: DatabaseStorage, entityType: string, entityId: number, organizationId: number): Promise<(CustomFieldValue & { definition: CustomFieldDefinition })[]> {
    const results = await db.select({
      value: customFieldValues,
      definition: customFieldDefinitions,
    })
      .from(customFieldValues)
      .innerJoin(customFieldDefinitions, eq(customFieldValues.definitionId, customFieldDefinitions.id))
      .where(and(
        eq(customFieldDefinitions.organizationId, organizationId),
        eq(customFieldDefinitions.entityType, entityType),
        eq(customFieldValues.entityId, entityId)
      ))
      .orderBy(customFieldDefinitions.displayOrder, customFieldDefinitions.id);

    return results.map(r => ({ ...r.value, definition: r.definition }));
  },

  async setCustomFieldValue(this: DatabaseStorage, definitionId: number, entityId: number, value: string | null): Promise<CustomFieldValue> {
    const [existing] = await db.select().from(customFieldValues)
      .where(and(
        eq(customFieldValues.definitionId, definitionId),
        eq(customFieldValues.entityId, entityId)
      ));

    if (existing) {
      const [updated] = await db.update(customFieldValues)
        .set({ value, updatedAt: clock.now() })
        .where(eq(customFieldValues.id, existing.id))
        .returning();
      return updated;
    } else {
      const [created] = await db.insert(customFieldValues)
        .values({ definitionId, entityId, value })
        .returning();
      return created;
    }
  },

  async deleteCustomFieldValuesForEntity(this: DatabaseStorage, entityType: string, entityId: number): Promise<void> {
    const definitions = await this.getCustomFieldDefinitions(0, entityType);
    const definitionIds = definitions.map(d => d.id);
    if (definitionIds.length > 0) {
      await db.delete(customFieldValues)
        .where(and(
          eq(customFieldValues.entityId, entityId),
          sql`${customFieldValues.definitionId} = ANY(${definitionIds})`
        ));
    }
  },

  // Saved Views
  // `viewerId` is the signed-in person: another member's unshared view is not
  // listed for them and cannot be read by its id (savedViewVisibleTo).
  async getSavedViews(this: DatabaseStorage, orgId: number, viewerId: string, entityType?: string): Promise<SavedView[]> {
    const conditions = [eq(savedViews.organizationId, orgId), savedViewVisibleTo(viewerId)];
    if (entityType) conditions.push(eq(savedViews.entityType, entityType));
    return await db.select().from(savedViews)
      .where(and(...conditions))
      .orderBy(desc(savedViews.isDefault), savedViews.name);
  },

  async getSavedView(this: DatabaseStorage, orgId: number, viewerId: string, id: number): Promise<SavedView | undefined> {
    const [view] = await db.select().from(savedViews)
      .where(and(eq(savedViews.organizationId, orgId), savedViewVisibleTo(viewerId), eq(savedViews.id, id)));
    return view;
  },

  async createSavedView(this: DatabaseStorage, view: InsertSavedView): Promise<SavedView> {
    const [newView] = await db.insert(savedViews).values(view).returning();
    return newView;
  },

  async updateSavedView(this: DatabaseStorage, id: number, updates: Partial<InsertSavedView>, organizationId?: number): Promise<SavedView> {
    const conditions = [eq(savedViews.id, id)];
    if (organizationId) conditions.push(eq(savedViews.organizationId, organizationId));
    const [updated] = await db.update(savedViews)
      .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
      .where(and(...conditions))
      .returning();
    return updated;
  },

  async deleteSavedView(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    const conditions = [eq(savedViews.id, id)];
    if (organizationId) conditions.push(eq(savedViews.organizationId, organizationId));
    await db.delete(savedViews).where(and(...conditions));
  },

  // A person's own unshared default replaces only their own previous one. A
  // shared default replaces the team's, and theirs; never another member's own.
  async setDefaultView(this: DatabaseStorage, orgId: number, viewerId: string, view: SavedView): Promise<SavedView> {
    const viewId = view.id;
    const isTheirOwn = !view.isShared && view.createdBy === viewerId;
    await db.update(savedViews)
      .set({ isDefault: false, updatedAt: clock.now() })
      .where(and(
        eq(savedViews.organizationId, orgId),
        eq(savedViews.entityType, view.entityType),
        isTheirOwn
          ? and(eq(savedViews.createdBy, viewerId), sql`${savedViews.isShared} IS NOT TRUE`)
          : savedViewVisibleTo(viewerId),
      ));
    
    const [updated] = await db.update(savedViews)
      .set({ isDefault: true, updatedAt: clock.now() })
      .where(and(eq(savedViews.id, viewId), eq(savedViews.organizationId, orgId)))
      .returning();
    return updated;
  },

  // Workspace Presets
  async getWorkspacePresets(this: DatabaseStorage, orgId: number, userId?: string): Promise<WorkspacePreset[]> {
    if (userId) {
      return await db.select().from(workspacePresets)
        .where(and(
          eq(workspacePresets.organizationId, orgId),
          eq(workspacePresets.userId, userId)
        ))
        .orderBy(workspacePresets.sortOrder, workspacePresets.name);
    }
    return await db.select().from(workspacePresets)
      .where(eq(workspacePresets.organizationId, orgId))
      .orderBy(workspacePresets.sortOrder, workspacePresets.name);
  },

  async getWorkspacePreset(this: DatabaseStorage, orgId: number, id: number): Promise<WorkspacePreset | undefined> {
    const [preset] = await db.select().from(workspacePresets)
      .where(and(eq(workspacePresets.organizationId, orgId), eq(workspacePresets.id, id)));
    return preset;
  },

  async createWorkspacePreset(this: DatabaseStorage, preset: InsertWorkspacePreset): Promise<WorkspacePreset> {
    const [newPreset] = await db.insert(workspacePresets).values(preset).returning();
    return newPreset;
  },

  async updateWorkspacePreset(this: DatabaseStorage, id: number, updates: Partial<InsertWorkspacePreset>, organizationId?: number): Promise<WorkspacePreset> {
    const conditions = [eq(workspacePresets.id, id)];
    if (organizationId) conditions.push(eq(workspacePresets.organizationId, organizationId));
    const [updated] = await db.update(workspacePresets)
      .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
      .where(and(...conditions))
      .returning();
    return updated;
  },

  async deleteWorkspacePreset(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    const conditions = [eq(workspacePresets.id, id)];
    if (organizationId) conditions.push(eq(workspacePresets.organizationId, organizationId));
    await db.delete(workspacePresets).where(and(...conditions));
  },

  // Notification Preferences — REMOVED (P10-2 Gate 1, 2026-11-30): the
  // legacy table-backed storage methods were removed with their only
  // caller (the /api/notification-preferences routes). The
  // notification_preferences table itself is untouched.
};

export type CustomizationRepo = typeof customizationRepo;
