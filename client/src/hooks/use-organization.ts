import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest, throwIfResNotOk } from "@/lib/queryClient";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import type { Organization } from "@shared/schema";
import type { OrganizationView, TeamMemberView } from "@shared/accountViews";
import { teamRoleLabel, type TeamRole } from "@shared/teamRoles";

export interface DashboardStats {
  totalLeads: number;
  activeLeads: number;
  activeDeals: number;
  activeProperties: number;
  activeNotes: number;
  monthlyRevenue: number;
  recentActivity: Array<{
    id: number;
    action: string;
    entityType: string;
    entityId: number;
    description?: string;
    createdAt: string;
  }>;
}

export interface StripeProduct {
  id: string;
  name: string;
  description: string | null;
  active: boolean;
  metadata: Record<string, string>;
  prices: Array<{
    id: string;
    unit_amount: number;
    currency: string;
    recurring: { interval: string; interval_count: number } | null;
    active: boolean;
    metadata: Record<string, string>;
  }>;
}

export interface StripeSubscription {
  id: string;
  status: string;
  /**
   * Unix seconds, from the server's `subscriptionPeriod`: the pinned Stripe API
   * carries the period on the items, not here. Null when Stripe named none.
   */
  period: { start: number; end: number } | null;
  cancel_at_period_end: boolean;
  /** Unix seconds at which a cancelled subscription ends; null while it renews. */
  ends_at: number | null;
  items: {
    data: Array<{
      price: {
        id: string;
        product: string;
        unit_amount: number;
        currency: string;
        recurring: { interval: string };
      };
    }>;
  };
}

// The served shape of GET /api/organization — an allowlist, not the row.
export function useOrganization() {
  return useQuery<OrganizationView>({
    queryKey: ["/api/organization"],
    queryFn: async () => {
      const res = await fetch("/api/organization", { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
  });
}

export function useDashboardStats() {
  return useQuery<DashboardStats>({
    queryKey: ["/api/dashboard/stats"],
    queryFn: async () => {
      const res = await fetch("/api/dashboard/stats", { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
    staleTime: 30_000, // match server cache TTL
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
}

export interface UsageLimitsData {
  tier: "free" | "starter" | "professional" | "enterprise";
  usage: {
    leads: { current: number; limit: number | null; percentage: number | null };
    properties: { current: number; limit: number | null; percentage: number | null };
    notes: { current: number; limit: number | null; percentage: number | null };
    ai_requests: { current: number; limit: number | null; percentage: number | null };
  };
}

export function useUsageLimits() {
  return useQuery<UsageLimitsData>({
    queryKey: ["/api/usage"],
    queryFn: async () => {
      const res = await fetch("/api/usage", { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
  });
}

/**
 * A failed plan-catalog read, carrying the HTTP status and the server's own
 * message. It used to throw "Failed to fetch products" — words QueryErrorState
 * classifies as a NETWORK failure ("Offline"), so a deployment with no Stripe
 * configured (503 SERVICE_UNAVAILABLE) told the customer their connection was
 * down, and retried a state no retry can change.
 */
export class StripeProductsError extends Error {
  constructor(readonly status: number, serverMessage: string) {
    super(`${status}: ${serverMessage}`);
    this.name = "StripeProductsError";
  }
  get unavailable(): boolean {
    return this.status === 503;
  }
}

export function useStripeProducts() {
  return useQuery<StripeProduct[], Error>({
    queryKey: ["/api/stripe/products"],
    queryFn: async () => {
      const res = await fetch("/api/stripe/products", { credentials: "include" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
        const message = typeof body?.message === "string" && body.message ? body.message : "Plans couldn't be loaded.";
        throw new StripeProductsError(res.status, message);
      }
      return res.json();
    },
    // An unconfigured billing provider does not come back by retrying.
    retry: (failureCount, error) => !(error instanceof StripeProductsError && error.unavailable) && failureCount < 1,
  });
}

export function useStripeSubscription() {
  return useQuery<{ subscription: StripeSubscription | null }>({
    queryKey: ["/api/stripe/subscription"],
    queryFn: async () => {
      const res = await fetch("/api/stripe/subscription", { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
  });
}

export function useCreateCheckoutSession() {
  // allow-no-invalidation: returns a Stripe URL the browser navigates away to — nothing cached changes here
  return useMutation({
    mutationFn: async (priceId: string) => {
      const res = await apiRequest("POST", "/api/stripe/checkout", { priceId }, { idempotent: true });
      return res.json() as Promise<{ url: string }>;
    },
  });
}

export function useCreatePortalSession() {
  // allow-no-invalidation: returns a Stripe portal URL the browser navigates away to — nothing cached changes here
  return useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/stripe/portal", {}, { idempotent: true });
      return res.json() as Promise<{ url: string }>;
    },
  });
}

export function useUpdateOrganization() {
  // Optimistic org-settings patch — name / investorType edits should
  // reflect instantly in the sidebar + workspace switcher. The org cache
  // hosts a single object (not a list), so we use detailKey; the helper
  // patches `{ ...detail, ...patch }` against the cached org row.
  return useOptimisticUpdate<Partial<Organization> & { id?: number }, Organization>({
    mutationFn: async (updates) => {
      const res = await apiRequest("PATCH", "/api/organization", updates);
      return res.json() as Promise<Organization>;
    },
    listKeys: [],
    detailKey: () => ["/api/organization"],
    // No row matching needed — only detailKey patching is used.
    getId: () => "org",
    buildPatch: (updates) => {
      const { id: _id, ...rest } = updates;
      return rest;
    },
  });
}

// Phase 3 Week 14 (Liana §1+§3, Reyna §1): standardized to 4 pragmatic roles
// + `va`. Legacy values are remapped to `member` server-side.
export type Role = TeamRole;

export interface RolePermissions {
  canAccessSettings: boolean;
  canManageBilling: boolean;
  canDeleteOrg: boolean;
  canManageTeam: boolean;
  canCreateCampaign: boolean;
  canDeleteCampaign: boolean;
  canExportData: boolean;
  canImportData: boolean;
  canDeleteLeads: boolean;
  canDeleteProperties: boolean;
  canDeleteDeals: boolean;
  canDeleteNotes: boolean;
  canEditLeads: boolean;
  canEditProperties: boolean;
  canEditDeals: boolean;
  canEditNotes: boolean;
  canCreateLeads: boolean;
  canCreateProperties: boolean;
  canCreateDeals: boolean;
  canCreateNotes: boolean;
  canViewLeads: boolean;
  canViewProperties: boolean;
  canViewDeals: boolean;
  canViewNotes: boolean;
  canAssignLeads: boolean;
  viewOnlyAssignedLeads: boolean;
}

export interface UserPermissions {
  userId: string;
  teamMemberId: number;
  role: Role;
  permissions: RolePermissions;
  availableRoles: Role[];
}

export function useUserPermissions() {
  return useQuery<UserPermissions>({
    queryKey: ["/api/me/permissions"],
    queryFn: async () => {
      const res = await fetch("/api/me/permissions", { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
  });
}

// The served shape of GET /api/team. `email` is null for teammates when the
// caller's role does not see teammates' addresses (their own is always set).
export interface TeamMember extends Omit<TeamMemberView, "role"> {
  role: Role;
  /** EFFECTIVE assigned-only flag — computed by the server's resolver, the same one it enforces with. */
  viewOnlyAssignedLeads?: boolean;
  /** The stored per-member override; null = the role's default applies. */
  viewOnlyAssignedLeadsOverride?: boolean | null;
}

export function useTeamMembers() {
  return useQuery<TeamMember[]>({
    queryKey: ["/api/team"],
    queryFn: async () => {
      const res = await fetch("/api/team", { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
  });
}

export function useUpdateTeamMemberRole() {
  // Optimistic role update — settings UI should reflect the new role
  // instantly in the team table. Rolls back on permission rejection.
  return useOptimisticUpdate<{ memberId: number; role: Role }, TeamMember>({
    mutationFn: async ({ memberId, role }) => {
      const res = await apiRequest("PATCH", `/api/team/${memberId}/role`, { role });
      return res.json();
    },
    listKeys: [["/api/team"]],
    getId: ({ memberId }) => memberId,
    // Patch maps memberId -> id; emit only the role field.
    buildPatch: ({ role }) => ({ role }),
    extraInvalidateKeys: [["/api/me/permissions"]],
  });
}

/** How many open leads and tasks a teammate holds; asked when removing them. */
export function useTeamMemberOpenWork(memberId: number | null) {
  return useQuery<{ openLeads: number; openTasks: number }>({
    queryKey: ["/api/team", memberId, "open-work"],
    queryFn: async () => {
      const res = await fetch(`/api/team/${memberId}/open-work`, { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
    enabled: memberId !== null,
    staleTime: 0,
  });
}

// Takes a teammate's access away (the row stays, marked inactive); inviting
// them again restores it.
export function useRemoveTeamMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (memberId: number) => {
      const res = await apiRequest("DELETE", `/api/team/${memberId}`);
      return res.json() as Promise<{ id: number; isActive: boolean }>;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/team"] });
    },
  });
}

// Reyna §1: per-user assigned-leads-only override.
export function useUpdateTeamMemberViewOnly() {
  return useOptimisticUpdate<
    { memberId: number; viewOnlyAssignedLeads: boolean | null },
    TeamMember
  >({
    mutationFn: async ({ memberId, viewOnlyAssignedLeads }) => {
      const res = await apiRequest(
        "PATCH",
        `/api/team/${memberId}/view-only-assigned-leads`,
        { viewOnlyAssignedLeads },
      );
      return res.json();
    },
    listKeys: [["/api/team"]],
    getId: ({ memberId }) => memberId,
    // null clears the override; the effective value then comes back from the
    // server (role default), so only an explicit boolean is patched in early.
    buildPatch: ({ viewOnlyAssignedLeads }) => ({
      viewOnlyAssignedLeadsOverride: viewOnlyAssignedLeads,
      ...(viewOnlyAssignedLeads !== null ? { viewOnlyAssignedLeads } : {}),
    }),
  });
}

// Blanco §1: org co-owners.
export interface OrgCoOwner {
  id: number;
  organizationId: number;
  userId: string;
  addedAt: string;
  addedBy: string;
}

export function useOrgCoOwners() {
  return useQuery<OrgCoOwner[]>({
    queryKey: ["/api/organization/co-owners"],
    queryFn: async () => {
      const res = await fetch("/api/organization/co-owners", {
        credentials: "include",
      });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
  });
}

export function useAddOrgCoOwner() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId }: { userId: string }) => {
      const res = await apiRequest("POST", "/api/organization/co-owners", {
        userId,
      });
      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.message || "Failed to add co-owner");
      }
      return res.json() as Promise<OrgCoOwner>;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/organization/co-owners"] });
    },
  });
}

export function useRemoveOrgCoOwner() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId }: { userId: string }) => {
      const res = await apiRequest(
        "DELETE",
        `/api/organization/co-owners/${encodeURIComponent(userId)}`,
      );
      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.message || "Failed to remove co-owner");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/organization/co-owners"] });
    },
  });
}

export const getRoleLabel = teamRoleLabel;

export function getRoleBadgeStyle(role: string): string {
  switch (role) {
    case "owner":
      return "bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink";
    case "admin":
      return "bg-acr-brand-soft text-acr-brand-soft-ink dark:bg-acr-brand-soft/30 dark:text-acr-brand-soft-ink";
    case "member":
      return "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/30 dark:text-acr-accent";
    case "viewer":
      return "bg-muted text-foreground dark:bg-acr-bg-sunken dark:text-muted-foreground";
    case "va":
      return "bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/30 dark:text-acr-accent";
    default:
      return "bg-muted text-foreground dark:bg-acr-bg-sunken dark:text-muted-foreground";
  }
}
