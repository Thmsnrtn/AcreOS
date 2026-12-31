import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/StatusBadge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { 
  Shield, 
  FileText, 
  Clock, 
  Trash2, 
  AlertTriangle, 
  CheckCircle2, 
  XCircle, 
  User, 
  Calendar,
  Loader2,
  RefreshCw,
  Search,
  PhoneOff
} from "lucide-react";
import { useState } from "react";
import { useUserPermissions } from "@/hooks/use-organization";
import { format } from "date-fns";
import type { AuditLogEntry } from "@shared/schema";

interface RetentionPolicy {
  enabled: boolean;
  retentionDays: number;
}

interface RetentionPolicies {
  leads: RetentionPolicy;
  closedDeals: RetentionPolicy;
  auditLogs: RetentionPolicy;
  communications: RetentionPolicy;
}

interface TcpaStats {
  total: number;
  withConsent: number;
  withoutConsent: number;
  optedOut: number;
}

export function ComplianceSettings() {
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState<"audit" | "tcpa" | "retention">("audit");
  
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold flex items-center gap-2">
          <Shield className="w-5 h-5" aria-hidden="true" />
          Compliance & data governance
        </h2>
        <p className="text-muted-foreground text-sm">
          The paper trail: who did what, who's agreed to be contacted, and how long records are kept.
        </p>
      </div>

      <div role="tablist" aria-label="Compliance sections" className="flex flex-wrap gap-2">
        <Button
          type="button"
          role="tab"
          aria-selected={activeTab === "audit"}
          variant={activeTab === "audit" ? "default" : "outline"}
          onClick={() => setActiveTab("audit")}
          data-testid="button-tab-audit"
        >
          <FileText className="w-4 h-4 mr-2" aria-hidden="true" />
          Audit log
        </Button>
        <Button
          type="button"
          role="tab"
          aria-selected={activeTab === "tcpa"}
          variant={activeTab === "tcpa" ? "default" : "outline"}
          onClick={() => setActiveTab("tcpa")}
          data-testid="button-tab-tcpa"
        >
          <PhoneOff className="w-4 h-4 mr-2" aria-hidden="true" />
          Texting & calling consent
        </Button>
        <Button
          type="button"
          role="tab"
          aria-selected={activeTab === "retention"}
          variant={activeTab === "retention" ? "default" : "outline"}
          onClick={() => setActiveTab("retention")}
          data-testid="button-tab-retention"
        >
          <Clock className="w-4 h-4 mr-2" aria-hidden="true" />
          Data retention
        </Button>
      </div>

      {activeTab === "audit" && <AuditLogViewer />}
      {activeTab === "tcpa" && <TcpaCompliancePanel />}
      {activeTab === "retention" && <RetentionPoliciesPanel />}
    </div>
  );
}

function AuditLogViewer() {
  const { toast } = useToast();
  const [filters, setFilters] = useState({
    action: "",
    entityType: "",
    limit: 50,
    offset: 0
  });

  // Someone limited to their assigned leads gets no total (null), only whether there is more.
  const { data, isLoading, isLoadingError, error, refetch, isFetching } = useQuery<{ logs: AuditLogEntry[]; count: number | null; hasMore?: boolean }>({
    queryKey: ["/api/audit-log", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters.action) params.set("action", filters.action);
      if (filters.entityType) params.set("entityType", filters.entityType);
      params.set("limit", filters.limit.toString());
      params.set("offset", filters.offset.toString());
      
      const res = await fetch(`/api/audit-log?${params.toString()}`);
      if (!res.ok) throw new Error("Failed to fetch audit logs");
      return res.json();
    }
  });

  const getActionBadge = (action: string) => {
    switch (action) {
      case "create":
        return <StatusBadge status="success" label="Create" />;
      case "update":
        return <StatusBadge status="active" label="Update" />;
      case "delete":
        return <StatusBadge status="error" label="Delete" />;
      case "consent_granted":
        return <StatusBadge status="success" label="Consent granted" />;
      case "consent_revoked":
        return <StatusBadge status="warning" label="Consent revoked" />;
      case "data_purge":
        return <StatusBadge status="error" label="Data purge" />;
      default:
        return <StatusBadge status={action} />;
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <FileText className="w-4 h-4" aria-hidden="true" />
          Audit trail
        </CardTitle>
        <CardDescription>
          Complete record of all system activities for compliance and security.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-3 items-end">
          <div className="space-y-1">
            <Label htmlFor="audit-filter-action">Action</Label>
            <Select value={filters.action || "all"} onValueChange={(v) => setFilters(f => ({ ...f, action: v === "all" ? "" : v, offset: 0 }))}>
              <SelectTrigger id="audit-filter-action" className="w-[180px]" data-testid="select-audit-action">
                <SelectValue placeholder="All actions" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All actions</SelectItem>
                <SelectItem value="create">Create</SelectItem>
                <SelectItem value="update">Update</SelectItem>
                <SelectItem value="delete">Delete</SelectItem>
                <SelectItem value="consent_granted">Consent granted</SelectItem>
                <SelectItem value="consent_revoked">Consent revoked</SelectItem>
                <SelectItem value="data_purge">Data purge</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <Label htmlFor="audit-filter-entity">Record type</Label>
            <Select value={filters.entityType || "all"} onValueChange={(v) => setFilters(f => ({ ...f, entityType: v === "all" ? "" : v, offset: 0 }))}>
              <SelectTrigger id="audit-filter-entity" className="w-[180px]" data-testid="select-audit-entity">
                <SelectValue placeholder="All records" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All records</SelectItem>
                <SelectItem value="lead">Lead</SelectItem>
                <SelectItem value="property">Property</SelectItem>
                <SelectItem value="deal">Deal</SelectItem>
                <SelectItem value="note">Note</SelectItem>
                <SelectItem value="settings">Settings</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={() => refetch()}
            disabled={isFetching}
            aria-busy={isFetching}
            aria-label="Refresh audit log"
            data-testid="button-refresh-audit"
          >
            <RefreshCw className={`w-4 h-4 ${isFetching ? 'animate-spin' : ''}`} aria-hidden="true" />
          </Button>
        </div>

        {isLoading ? (
          <div className="space-y-2">
            {[...Array(5)].map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : isLoadingError ? (
          <QueryErrorState
            compact
            error={error}
            onRetry={() => void refetch()}
            title="Couldn't load the audit log"
            testId="error-state-audit-log"
          />
        ) : data?.logs && data.logs.length > 0 ? (
          <>
            <div className="rounded-md border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Timestamp</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>Entity</TableHead>
                    <TableHead>User</TableHead>
                    <TableHead>Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.logs.map((log) => (
                    <TableRow key={log.id} data-testid={`row-audit-${log.id}`}>
                      <TableCell className="text-sm text-muted-foreground whitespace-nowrap">
                        {log.createdAt ? format(new Date(log.createdAt), "MMM d, yyyy HH:mm") : "N/A"}
                      </TableCell>
                      <TableCell>{getActionBadge(log.action)}</TableCell>
                      <TableCell>
                        <span className="capitalize">{log.entityType}</span>
                        {log.entityId && <span className="text-muted-foreground ml-1">#{log.entityId}</span>}
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">
                        {log.userId || "System"}
                      </TableCell>
                      <TableCell className="text-sm max-w-[200px] truncate">
                        {log.changes?.fields?.join(", ") || (log.metadata as any)?.purgedCount ? `${(log.metadata as any).purgedCount} records` : "-"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            
            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">
                Showing {data.logs.length}{data.count === null ? "" : ` of ${data.count}`} entries
              </span>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={filters.offset === 0}
                  onClick={() => setFilters(f => ({ ...f, offset: Math.max(0, f.offset - f.limit) }))}
                  data-testid="button-audit-prev"
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.count === null ? !data.hasMore : filters.offset + filters.limit >= data.count}
                  onClick={() => setFilters(f => ({ ...f, offset: f.offset + f.limit }))}
                  data-testid="button-audit-next"
                >
                  Next
                </Button>
              </div>
            </div>
          </>
        ) : (
          <div className="text-center py-8 text-muted-foreground">
            <FileText className="w-12 h-12 mx-auto mb-2 opacity-50" aria-hidden="true" />
            <p>No audit log entries found</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function TcpaCompliancePanel() {
  const { toast } = useToast();

  const statsQuery = useQuery<TcpaStats>({
    queryKey: ["/api/compliance/tcpa/stats"],
  });
  const stats = statsQuery.data;

  const noConsentQuery = useQuery<any[]>({
    queryKey: ["/api/compliance/tcpa/no-consent"],
  });
  const noConsentLeads = noConsentQuery.data;

  // No rate without leads: 0 of 0 is not 0% (it rendered as "NaN%"), and a
  // rate is not shown before the figures arrive.
  const consentRate = stats && stats.total > 0 ? ((stats.withConsent / stats.total) * 100).toFixed(1) : null;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <PhoneOff className="w-4 h-4" aria-hidden="true" />
            TCPA compliance overview
          </CardTitle>
          <CardDescription>
            Track consent status for SMS and call communications.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {statsQuery.isLoading ? (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {[...Array(4)].map((_, i) => (
                <Skeleton key={i} className="h-20" />
              ))}
            </div>
          ) : statsQuery.isLoadingError ? (
            <QueryErrorState
              compact
              error={statsQuery.error}
              onRetry={() => void statsQuery.refetch()}
              title="Couldn't load your consent counts"
              testId="error-state-tcpa-stats"
            />
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div className="p-4 rounded-card bg-muted/50" data-testid="stat-total-leads">
                <p className="text-2xl font-bold tabular-nums">{stats?.total || 0}</p>
                <p className="text-sm text-muted-foreground">Total leads</p>
              </div>
              <div className="p-4 rounded-card bg-acr-pos-soft" data-testid="stat-with-consent">
                <p className="text-2xl font-bold text-acr-pos tabular-nums">{stats?.withConsent || 0}</p>
                <p className="text-sm text-acr-pos">With consent</p>
              </div>
              <div className="p-4 rounded-card bg-acr-warn-soft" data-testid="stat-without-consent">
                <p className="text-2xl font-bold text-acr-warn tabular-nums">{stats?.withoutConsent || 0}</p>
                <p className="text-sm text-acr-warn">Without consent</p>
              </div>
              <div className="p-4 rounded-card bg-acr-neg-soft" data-testid="stat-opted-out">
                <p className="text-2xl font-bold text-acr-neg tabular-nums">{stats?.optedOut || 0}</p>
                <p className="text-sm text-acr-neg">Opted out</p>
              </div>
            </div>
          )}
          
          <div className="mt-4 p-4 bg-muted/50 rounded-card">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-medium" id="consent-rate-label">Consent rate</span>
              <span className="text-sm font-bold tabular-nums" data-testid="text-consent-rate">{consentRate === null ? "—" : `${consentRate}%`}</span>
            </div>
            {consentRate !== null && (
              <div
                role="progressbar"
                aria-labelledby="consent-rate-label"
                aria-valuenow={Number(consentRate)}
                aria-valuemin={0}
                aria-valuemax={100}
                className="w-full bg-muted rounded-full h-2"
              >
                <div
                  className="bg-acr-pos h-2 rounded-full transition-all"
                  style={{ width: `${consentRate}%` }}
                />
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Leads requiring consent</CardTitle>
          <CardDescription>
            These leads cannot receive SMS or calls until consent is obtained.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {noConsentQuery.isLoading ? (
            <div className="space-y-2">
              {[...Array(3)].map((_, i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : noConsentQuery.isLoadingError ? (
            <QueryErrorState
              compact
              error={noConsentQuery.error}
              onRetry={() => void noConsentQuery.refetch()}
              title="Couldn't check which leads need consent"
              testId="error-state-no-consent"
            />
          ) : noConsentLeads && noConsentLeads.length > 0 ? (
            <div className="rounded-md border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Phone</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Created</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {noConsentLeads.slice(0, 10).map((lead) => (
                    <TableRow key={lead.id} data-testid={`row-no-consent-${lead.id}`}>
                      <TableCell>{lead.firstName} {lead.lastName}</TableCell>
                      <TableCell className="text-muted-foreground">{lead.phone || "-"}</TableCell>
                      <TableCell>
                        <Badge variant="secondary" className="bg-acr-warn-soft text-acr-warn-soft-ink">
                          <XCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                          No consent
                        </Badge>
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">
                        {lead.createdAt ? format(new Date(lead.createdAt), "MMM d, yyyy") : "N/A"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              <CheckCircle2 className="w-12 h-12 mx-auto mb-2 text-acr-pos" aria-hidden="true" />
              <p>All leads have TCPA consent</p>
            </div>
          )}
          
          {noConsentLeads && noConsentLeads.length > 10 && (
            <p className="text-sm text-muted-foreground mt-2">
              Showing 10 of {noConsentLeads.length} leads without consent
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function RetentionPoliciesPanel() {
  const { toast } = useToast();
  const [purgeType, setPurgeType] = useState<string>("");
  // Purging and retention are owner/admin actions — the server enforces it;
  // a member is told so instead of offered a button that answers 403 (audit
  // of 9ed61f4).
  const { data: permissions } = useUserPermissions();
  const mayPurge = permissions?.role === "owner" || permissions?.role === "admin";
  const [purgeDays, setPurgeDays] = useState<number>(365);

  const { data: policies, isLoading, isLoadingError, error, refetch } = useQuery<RetentionPolicies>({
    queryKey: ["/api/compliance/retention-policies"],
  });

  const updatePoliciesMutation = useMutation({
    mutationFn: async (newPolicies: RetentionPolicies) => {
      const res = await apiRequest("PATCH", "/api/compliance/retention-policies", newPolicies);
      if (!res.ok) throw new Error("Failed to update policies");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/compliance/retention-policies"] });
      toast({
        title: "Policies updated",
        description: "Data retention policies have been saved.",
      });
    },
    onError: () => {
      toast({
        title: "Couldn't update retention policies",
        description: "Your existing policies are unchanged. Try again or check the system status.",
        variant: "destructive",
      });
    },
  });

  const purgeDataMutation = useMutation({
    mutationFn: async ({ dataType, beforeDate }: { dataType: string; beforeDate: string }) => {
      const res = await apiRequest("POST", "/api/compliance/purge-data", { dataType, beforeDate });
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries();
      toast({
        title: "Data purged",
        description: `${data.purgedCount} ${data.dataType} records have been deleted.`,
      });
    },
    onError: (err: unknown) => {
      toast({
        title: "Couldn't purge data",
        description: `No records were deleted. ${err instanceof Error ? err.message : "Try again."}`,
        variant: "destructive",
      });
    },
  });

  const handleTogglePolicy = (key: keyof RetentionPolicies, enabled: boolean) => {
    if (!policies) return;
    const updated = {
      ...policies,
      [key]: { ...policies[key], enabled }
    };
    updatePoliciesMutation.mutate(updated);
  };

  const handleUpdateDays = (key: keyof RetentionPolicies, days: number) => {
    if (!policies) return;
    const updated = {
      ...policies,
      [key]: { ...policies[key], retentionDays: days }
    };
    updatePoliciesMutation.mutate(updated);
  };

  const handlePurge = () => {
    if (!purgeType) return;
    const beforeDate = new Date();
    beforeDate.setDate(beforeDate.getDate() - purgeDays);
    purgeDataMutation.mutate({
      dataType: purgeType,
      beforeDate: beforeDate.toISOString()
    });
  };

  // C1b legibility: the switch permanently deletes data — the copy must say
  // so, not "enable retention policy".
  const policyItems = [
    { key: "leads" as const, label: "Auto-delete dead leads", description: "When this is on, leads marked dead are permanently deleted once they're older than the days you set." },
    { key: "closedDeals" as const, label: "Auto-delete closed deals", description: "When this is on, closed deals are permanently deleted once they're older than the days you set." },
    { key: "auditLogs" as const, label: "Auto-delete old audit records", description: "When this is on, audit-trail entries are permanently deleted once they're older than the days you set." },
    { key: "communications" as const, label: "Auto-delete old emails and texts", description: "When this is on, email and text records are permanently deleted once they're older than the days you set." },
  ];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Clock className="w-4 h-4" aria-hidden="true" />
            Retention policies
          </CardTitle>
          <CardDescription>
            Each switch below permanently deletes old records on a schedule — off means we keep everything.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-4">
              {[...Array(4)].map((_, i) => (
                <Skeleton key={i} className="h-16 w-full" />
              ))}
            </div>
          ) : isLoadingError ? (
            <QueryErrorState
              compact
              error={error}
              onRetry={() => void refetch()}
              title="Couldn't load what is set to be deleted"
              testId="error-state-retention"
            />
          ) : (
            <div className="space-y-4">
              {policyItems.map((item) => (
                <div
                  key={item.key}
                  className="flex flex-wrap items-center justify-between gap-4 p-4 border rounded-card"
                  data-testid={`policy-${item.key}`}
                >
                  <div className="flex-1 min-w-[200px]">
                    <p className="font-medium">{item.label}</p>
                    <p className="text-sm text-muted-foreground">{item.description}</p>
                  </div>
                  <div className="flex items-center gap-4">
                    <div className="flex items-center gap-2">
                      <Input
                        id={`retention-days-${item.key}`}
                        type="number"
                        inputMode="numeric"
                        min={30}
                        max={3650}
                        value={policies?.[item.key]?.retentionDays || 365}
                        onChange={(e) => handleUpdateDays(item.key, parseInt(e.target.value) || 365)}
                        className="w-20 tabular-nums"
                        disabled={!policies?.[item.key]?.enabled}
                        aria-label={`${item.label}: delete after how many days`}
                        data-testid={`input-retention-${item.key}`}
                      />
                      <span className="text-sm text-muted-foreground">days, then deleted</span>
                    </div>
                    <Switch
                      checked={policies?.[item.key]?.enabled || false}
                      onCheckedChange={(checked) => handleTogglePolicy(item.key, checked)}
                      aria-label={item.label}
                      data-testid={`switch-${item.key}`}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Trash2 className="w-4 h-4" aria-hidden="true" />
            Manual data purge
          </CardTitle>
          <CardDescription>
            Immediately delete old data. This action cannot be undone.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-end gap-4">
            <div className="space-y-1">
              <Label htmlFor="purge-type">Data type</Label>
              <Select value={purgeType} onValueChange={setPurgeType}>
                <SelectTrigger id="purge-type" className="w-[200px]" data-testid="select-purge-type">
                  <SelectValue placeholder="Select type…" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="leads">Dead leads</SelectItem>
                  <SelectItem value="closedDeals">Closed deals</SelectItem>
                  <SelectItem value="auditLogs">Audit logs</SelectItem>
                  <SelectItem value="communications">Communications</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="purge-days">Older than (days)</Label>
              <Input
                id="purge-days"
                type="number"
                inputMode="numeric"
                min={30}
                value={purgeDays}
                onChange={(e) => setPurgeDays(parseInt(e.target.value) || 365)}
                className="w-24 tabular-nums"
                data-testid="input-purge-days"
              />
            </div>
            {!mayPurge && (
              <p className="text-sm text-muted-foreground" data-testid="text-purge-role">
                Only an owner or admin can purge data.
              </p>
            )}
            <Button
              type="button"
              variant="destructive"
              onClick={handlePurge}
              disabled={!mayPurge || !purgeType || purgeDataMutation.isPending}
              aria-busy={purgeDataMutation.isPending}
              data-testid="button-purge-data"
            >
              {purgeDataMutation.isPending ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
              ) : (
                <Trash2 className="w-4 h-4 mr-2" aria-hidden="true" />
              )}
              {purgeDataMutation.isPending ? "Purging…" : "Purge data"}
            </Button>
          </div>

          <div role="note" className="mt-4 p-3 bg-acr-warn-soft rounded-card flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-acr-warn mt-0.5 flex-shrink-0" aria-hidden="true" />
            <p className="text-sm text-acr-warn">
              Data purging is permanent and cannot be reversed. Consider exporting data before purging.
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}