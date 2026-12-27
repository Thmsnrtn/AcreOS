/**
 * Proactive Issue Detection Service
 * 
 * Monitors for system issues and creates automatic alerts for Pax
 * (the AI support agent) to help users proactively.
 */

import { db } from "../db";
import { 
  systemAlerts, organizations, leads, properties, deals, 
  InsertSystemAlert, SystemAlert, activityLog, apiUsageLogs
} from "@shared/schema";
import { eq, and, lt, desc, isNull, count, ne, gte, sql } from "drizzle-orm";
import { healthCheckService, ServiceStatus } from "./healthCheck";
import { getAllUsageLimits, ResourceType } from "./usageLimits";
import { paxObserver } from "./paxObserver";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { customerAlertOnly, toCustomerAlert } from "./customerAlerts";
import { alertsVisibleTo, visiblePage, type LeadViewer } from "./noticeLeadScope";

export type AlertType = 'api_error' | 'sync_failure' | 'quota_warning' | 'data_issue' | 'service_degraded' | 'activity_drop' | 'error_pattern' | 'anomaly_detected';
export type AlertSeverity = 'info' | 'warning' | 'critical';

interface ApiErrorEntry {
  endpoint: string;
  error: string;
  timestamp: Date;
  count: number;
}

interface DataIntegrityIssue {
  type: string;
  table: string;
  count: number;
  description: string;
}

/**
 * The resolution scope of an alert ROW that has already been read from the DB.
 *
 * `system_alerts.organization_id` is nullable — `createGlobalAlert` writes NULL
 * for platform-wide alerts — so "the org this row belongs to" is `number | null`,
 * and the null case must become `IS NULL` rather than a dropped predicate. Kept
 * here so the only sweep that resolves rows it selected itself cannot express
 * "any org" by accident.
 *
 * `internalSweep` says the row was selected by the server, not named by a
 * customer, so the customer-facing type filter does not apply.
 */
function alertScopeOfRow(alert: Pick<SystemAlert, 'organizationId'>): { organizationId: number | null; internalSweep: true } {
  return { organizationId: alert.organizationId ?? null, internalSweep: true };
}

class ProactiveMonitorService {
  private static instance: ProactiveMonitorService;
  private monitorInterval: NodeJS.Timeout | null = null;
  private apiErrorCache: Map<string, ApiErrorEntry[]> = new Map();
  private readonly ERROR_THRESHOLD = 5;
  private readonly ERROR_WINDOW_MS = 5 * 60 * 1000;

  private constructor() {}

  static getInstance(): ProactiveMonitorService {
    if (!ProactiveMonitorService.instance) {
      ProactiveMonitorService.instance = new ProactiveMonitorService();
    }
    return ProactiveMonitorService.instance;
  }

  /**
   * Check quota usage for an organization and create observations/alerts at 80% and 95%
   */
  async checkQuotaUsage(orgId: number): Promise<void> {
    try {
      const usageData = await getAllUsageLimits(orgId);
      
      if (usageData.isFounder) {
        return;
      }

      const resourceTypes: ResourceType[] = ['leads', 'properties', 'notes', 'ai_requests'];
      
      for (const resourceType of resourceTypes) {
        const usage = usageData.usage[resourceType];
        if (usage.limit === null || usage.percentage === null) continue;

        const percentage = usage.percentage;
        
        if (percentage >= 95) {
          await paxObserver.recordQuotaWarning(
            orgId, 
            resourceType, 
            usage.current, 
            usage.limit, 
            percentage
          );
        } else if (percentage >= 80) {
          await paxObserver.recordQuotaWarning(
            orgId, 
            resourceType, 
            usage.current, 
            usage.limit, 
            percentage
          );
        }
      }
    } catch (error) {
      logger.error(`[proactiveMonitor] Error checking quota usage for org ${orgId}`, error);
    }
  }

  /**
   * Check data integrity for orphaned records
   */
  async checkDataIntegrity(orgId: number): Promise<DataIntegrityIssue[]> {
    const issues: DataIntegrityIssue[] = [];

    try {
      const orphanedDeals = await db
        .select({ count: count() })
        .from(deals)
        .leftJoin(properties, eq(deals.propertyId, properties.id))
        .where(and(
          eq(deals.organizationId, orgId),
          isNull(properties.id)
        ));

      if (orphanedDeals[0]?.count > 0) {
        issues.push({
          type: 'orphaned_reference',
          table: 'deals',
          count: orphanedDeals[0].count,
          description: `${orphanedDeals[0].count} deals reference non-existent properties`
        });
      }

      const orphanedLeads = await db
        .select({ count: count() })
        .from(leads)
        .where(and(
          eq(leads.organizationId, orgId),
          isNull(leads.email),
          isNull(leads.phone),
          isNull(leads.deletedAt),
        ));

      if (orphanedLeads[0]?.count > 0) {
        issues.push({
          type: 'missing_contact',
          table: 'leads',
          count: orphanedLeads[0].count,
          description: `${orphanedLeads[0].count} leads have no email or phone number`
        });
      }

      for (const issue of issues) {
        await paxObserver.recordDataIssue(
          orgId,
          issue.type,
          issue.table,
          issue.count,
          issue.description
        );
      }
    } catch (error) {
      logger.error(`[proactiveMonitor] Error checking data integrity for org ${orgId}`, error);
    }

    return issues;
  }

  /**
   * Check service health and create alerts/observations for degraded/unavailable services
   */
  async checkServiceHealth(): Promise<void> {
    try {
      const healthResult = await healthCheckService.checkAll();

      for (const service of healthResult.services) {
        if (service.status === 'unavailable') {
          await this.createGlobalAlert('service_degraded', 'critical',
            `Service unavailable: ${service.name}`,
            service.message || `The ${service.name} service is currently unavailable.`,
            { serviceName: service.name, status: service.status, latency: service.latency }
          );
        } else if (service.status === 'degraded') {
          await this.createGlobalAlert('service_degraded', 'warning',
            `Service degraded: ${service.name}`,
            service.message || `The ${service.name} service is experiencing issues.`,
            { serviceName: service.name, status: service.status, latency: service.latency }
          );
        } else if (service.status === 'healthy') {
          await this.autoResolveAlertsByMetadata('service_degraded', { serviceName: service.name });
        }
      }
    } catch (error) {
      logger.error('[proactiveMonitor] Error checking service health', error);
    }
  }

  /**
   * Log an API error and create alert if threshold exceeded
   */
  async logApiError(orgId: number, endpoint: string, error: string): Promise<void> {
    const cacheKey = `${orgId}:${endpoint}`;
    const now = clock.now();
    const cutoff = new Date(now.getTime() - this.ERROR_WINDOW_MS);

    let errors = this.apiErrorCache.get(cacheKey) || [];
    
    errors = errors.filter(e => e.timestamp > cutoff);
    
    errors.push({
      endpoint,
      error,
      timestamp: now,
      count: 1
    });

    this.apiErrorCache.set(cacheKey, errors);

    if (errors.length >= this.ERROR_THRESHOLD) {
      await this.createAlertIfNotExists(orgId, 'api_error', 'warning',
        `Repeated API errors: ${endpoint}`,
        `The endpoint ${endpoint} has failed ${errors.length} times in the last 5 minutes. Latest error: ${error}`,
        { endpoint, errorCount: errors.length, lastError: error, errors: errors.slice(-5) }
      );
    }
  }

  /**
   * Run all checks for all organizations
   */
  async runAllChecks(): Promise<{ orgsChecked: number; alertsCreated: number; anomaliesDetected: number }> {
    let orgsChecked = 0;
    let alertsCreated = 0;
    let anomaliesDetected = 0;

    try {
      await this.checkServiceHealth();

      const orgs = await db.select({ id: organizations.id }).from(organizations);

      for (const org of orgs) {
        try {
          await this.checkQuotaUsage(org.id);
          await this.checkDataIntegrity(org.id);
          
          // Run anomaly detection
          const anomalyResults = await this.runAnomalyDetection(org.id);
          if (anomalyResults.activityDrop || anomalyResults.errorPattern || anomalyResults.anomalousPattern) {
            anomaliesDetected++;
          }
          
          orgsChecked++;
        } catch (error) {
          logger.error(`[proactiveMonitor] Error running checks for org ${org.id}`, error);
        }
      }

      await this.cleanupOldAlerts();
      await paxObserver.cleanupOldObservations();
    } catch (error) {
      logger.error('[proactiveMonitor] Error running all checks', error);
    }

    return { orgsChecked, alertsCreated, anomaliesDetected };
  }

  /**
   * Get active (unresolved) alerts for an organization, as its CUSTOMER may see
   * them: the callers are the customer's support page and their support chat.
   */
  async getActiveAlerts(orgId?: number, viewer?: LeadViewer): Promise<SystemAlert[]> {
    try {
      if (orgId) {
        const rows = await db
          .select()
          .from(systemAlerts)
          .where(and(
            eq(systemAlerts.organizationId, orgId),
            customerAlertOnly(),
            ne(systemAlerts.status, 'resolved'),
            ne(systemAlerts.status, 'dismissed')
          ))
          .orderBy(desc(systemAlerts.createdAt));
        return (viewer ? await alertsVisibleTo(orgId, viewer, rows) : rows).map(toCustomerAlert);
      } else {
        return await db
          .select()
          .from(systemAlerts)
          .where(and(
            ne(systemAlerts.status, 'resolved'),
            ne(systemAlerts.status, 'dismissed')
          ))
          .orderBy(desc(systemAlerts.createdAt));
      }
    } catch (error) {
      logger.error('[proactiveMonitor] Error getting active alerts', error);
      return [];
    }
  }

  /**
   * Get all alerts for an organization (including resolved), as its CUSTOMER
   * may see them (GET /api/monitor/alerts)
   */
  async getAllAlerts(orgId: number, limit = 50, viewer: LeadViewer = {}): Promise<SystemAlert[]> {
    try {
      const alerts = await visiblePage(
        viewer,
        { limit },
        async (take, skip) => {
          const page = db
            .select()
            .from(systemAlerts)
            .where(and(eq(systemAlerts.organizationId, orgId), customerAlertOnly()))
            .orderBy(desc(systemAlerts.createdAt), desc(systemAlerts.id))
            .limit(take);
          return skip ? page.offset(skip) : page;
        },
        (rows) => alertsVisibleTo(orgId, viewer, rows),
      );
      return alerts.map(toCustomerAlert);
    } catch (error) {
      logger.error('[proactiveMonitor] Error getting all alerts', error);
      return [];
    }
  }

  /**
   * Auto-resolve an alert (called by Pax or automatic resolution).
   *
   * ── WHY `scope` IS REQUIRED AND NOT OPTIONAL ────────────────────────────────
   * `alertId` is CALLER-CHOSEN on two of the three paths into here — the route
   * `POST /api/monitor/alerts/:id/resolve` (isAuthenticated + getOrCreateOrg,
   * no founder gate) and the Pax tool `resolve_alert` — and `system_alerts.id`
   * is a sequential serial. This UPDATE used to carry `eq(systemAlerts.id,
   * alertId)` and nothing else, so any authenticated member of any org could
   * flip another org's alert to `resolved` AND overwrite its `metadata` blob
   * with their own `details` string. The same table's founder-gated siblings
   * (`PUT /api/admin/alerts/:id/{acknowledge,resolve}`) were behind
   * `isFounderAdmin`; this door was not.
   *
   * So the tenant predicate lives on the QUERY, where no caller can forget it.
   * There is deliberately NO "any org" value: `organizationId: null` means the
   * PLATFORM-GLOBAL lane (`createGlobalAlert` writes `organization_id NULL`),
   * which belongs to no tenant and therefore cannot reach one. A caller-supplied
   * id that names another org's alert now matches zero rows and returns false.
   *
   * The same holds for a founder-only alert stamped with the caller's own org:
   * a customer cannot see it, so they cannot resolve it. Only the server's own
   * sweep (`internalSweep`, set from a row it read) skips that filter.
   */
  async autoResolveAlert(
    alertId: number,
    details: string,
    resolvedBy: string = 'auto',
    scope: { organizationId: number | null; internalSweep?: true },
  ): Promise<boolean> {
    try {
      // `false` now means "no such alert IN YOUR ORG" as well as "write failed",
      // which is what makes the route able to answer 404 instead of reporting
      // success over a row it never touched.
      const resolvedRows = await db
        .update(systemAlerts)
        .set({
          status: 'resolved',
          resolvedAt: clock.now(),
          metadata: { resolvedBy, resolutionDetails: details }
        })
        .where(and(
          eq(systemAlerts.id, alertId),
          scope.organizationId === null
            ? isNull(systemAlerts.organizationId)
            : eq(systemAlerts.organizationId, scope.organizationId),
          scope.internalSweep ? undefined : customerAlertOnly(),
        ))
        .returning({ id: systemAlerts.id });

      if (resolvedRows.length === 0) {
        logger.warn(`[proactiveMonitor] Alert ${alertId} not resolved — no such alert in that scope`, {
          alertId,
          organizationId: scope.organizationId,
          resolvedBy,
        });
        return false;
      }

      logger.info(`[proactiveMonitor] Alert ${alertId} resolved by ${resolvedBy}`);
      return true;
    } catch (error) {
      logger.error(`[proactiveMonitor] Error resolving alert ${alertId}`, error);
      return false;
    }
  }

  /**
   * Create an alert if a similar one doesn't already exist
   */
  private async createAlertIfNotExists(
    orgId: number,
    alertType: AlertType,
    severity: AlertSeverity,
    title: string,
    message: string,
    metadata: Record<string, any>
  ): Promise<SystemAlert | null> {
    try {
      const existing = await db
        .select()
        .from(systemAlerts)
        .where(and(
          eq(systemAlerts.organizationId, orgId),
          eq(systemAlerts.alertType, alertType),
          eq(systemAlerts.title, title),
          ne(systemAlerts.status, 'resolved'),
          ne(systemAlerts.status, 'dismissed')
        ))
        .limit(1);

      if (existing.length > 0) {
        return existing[0];
      }

      const [alert] = await db
        .insert(systemAlerts)
        .values({
          organizationId: orgId,
          type: alertType,
          alertType,
          severity,
          title,
          message,
          status: 'new',
          metadata,
          autoResolvable: alertType === 'service_degraded'
        })
        .returning();

      logger.info(`[proactiveMonitor] Created alert: ${title} for org ${orgId}`);
      return alert;
    } catch (error) {
      logger.error('[proactiveMonitor] Error creating alert', error);
      return null;
    }
  }

  /**
   * Create a global alert (not tied to a specific organization)
   */
  private async createGlobalAlert(
    alertType: AlertType,
    severity: AlertSeverity,
    title: string,
    message: string,
    metadata: Record<string, any>
  ): Promise<SystemAlert | null> {
    try {
      const existing = await db
        .select()
        .from(systemAlerts)
        .where(and(
          isNull(systemAlerts.organizationId),
          eq(systemAlerts.alertType, alertType),
          eq(systemAlerts.title, title),
          ne(systemAlerts.status, 'resolved'),
          ne(systemAlerts.status, 'dismissed')
        ))
        .limit(1);

      if (existing.length > 0) {
        return existing[0];
      }

      const [alert] = await db
        .insert(systemAlerts)
        .values({
          organizationId: null,
          type: alertType,
          alertType,
          severity,
          title,
          message,
          status: 'new',
          metadata,
          autoResolvable: true
        })
        .returning();

      logger.info(`[proactiveMonitor] Created global alert: ${title}`);
      return alert;
    } catch (error) {
      logger.error('[proactiveMonitor] Error creating global alert', error);
      return null;
    }
  }

  /**
   * Auto-resolve alerts matching specific metadata criteria
   */
  private async autoResolveAlertsByMetadata(
    alertType: AlertType,
    metadataCriteria: Record<string, any>
  ): Promise<number> {
    try {
      const alerts = await db
        .select()
        .from(systemAlerts)
        .where(and(
          eq(systemAlerts.alertType, alertType),
          ne(systemAlerts.status, 'resolved'),
          ne(systemAlerts.status, 'dismissed')
        ));

      let resolved = 0;
      for (const alert of alerts) {
        const alertMeta = alert.metadata as Record<string, any> || {};
        let matches = true;
        
        for (const [key, value] of Object.entries(metadataCriteria)) {
          if (alertMeta[key] !== value) {
            matches = false;
            break;
          }
        }

        if (matches) {
          // The scope comes from the ROW THIS SWEEP ALREADY READ, never from a
          // caller — see alertScopeOfRow. This lane is the internal health sweep
          // and is intentionally all-org; the two caller-driven lanes are not.
          await this.autoResolveAlert(
            alert.id,
            'Service restored to healthy status',
            'auto',
            alertScopeOfRow(alert),
          );
          resolved++;
        }
      }

      return resolved;
    } catch (error) {
      logger.error('[proactiveMonitor] Error auto-resolving alerts by metadata', error);
      return 0;
    }
  }

  /**
   * Check for sudden drops in user activity (anomaly detection)
   * Compares recent activity to baseline to detect disengagement
   */
  async checkActivityDrop(orgId: number): Promise<{ hasAnomaly: boolean; details?: any }> {
    try {
      const now = clock.now();
      
      // Recent period: last 24 hours
      const recentStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      
      // Baseline period: 7 days before that (to establish normal activity)
      const baselineEnd = recentStart;
      const baselineStart = new Date(baselineEnd.getTime() - 7 * 24 * 60 * 60 * 1000);

      // Count recent activity
      const recentActivity = await db
        .select({ count: count() })
        .from(activityLog)
        .where(and(
          eq(activityLog.organizationId, orgId),
          gte(activityLog.createdAt, recentStart)
        ));
      
      // Count baseline activity (average per day over 7 days)
      const baselineActivity = await db
        .select({ count: count() })
        .from(activityLog)
        .where(and(
          eq(activityLog.organizationId, orgId),
          gte(activityLog.createdAt, baselineStart),
          lt(activityLog.createdAt, baselineEnd)
        ));

      const recentCount = recentActivity[0]?.count || 0;
      const baselineCount = baselineActivity[0]?.count || 0;
      const avgDailyBaseline = baselineCount / 7;

      // If baseline is too low to be meaningful, skip
      if (avgDailyBaseline < 3) {
        return { hasAnomaly: false, details: { reason: "insufficient_baseline", avgDailyBaseline } };
      }

      // Alert if activity dropped by 70% or more
      const dropPercentage = ((avgDailyBaseline - recentCount) / avgDailyBaseline) * 100;
      
      if (dropPercentage >= 70) {
        await paxObserver.recordActivityDrop(
          orgId,
          recentCount,
          avgDailyBaseline,
          dropPercentage
        );
        return { hasAnomaly: true, details: { dropPercentage, recentCount, avgDailyBaseline } };
      }

      return { hasAnomaly: false, details: { dropPercentage, recentCount, avgDailyBaseline } };
    } catch (error) {
      logger.error(`[proactiveMonitor] Error checking activity drop for org ${orgId}`, error);
      return { hasAnomaly: false, details: { error: String(error) } };
    }
  }

  /**
   * Check for repeated errors affecting a user (error pattern detection)
   * Looks for users experiencing multiple errors in a short time based on API usage
   */
  async checkErrorPatterns(orgId: number): Promise<{ hasPattern: boolean; details?: any }> {
    try {
      const now = clock.now();
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
      
      // Look for error patterns in API usage logs by checking metadata
      const recentApiCalls = await db
        .select()
        .from(apiUsageLogs)
        .where(and(
          eq(apiUsageLogs.organizationId, orgId),
          gte(apiUsageLogs.createdAt, oneHourAgo)
        ))
        .orderBy(desc(apiUsageLogs.createdAt))
        .limit(50);

      // Group by service/action to find patterns (high usage could indicate issues)
      const usageByService = new Map<string, number>();
      for (const log of recentApiCalls) {
        const key = `${log.service}:${log.action}`;
        usageByService.set(key, (usageByService.get(key) || 0) + (log.count || 1));
      }

      // Alert if any service has unusually high usage (10+ calls in an hour)
      const highUsageServices = Array.from(usageByService.entries())
        .filter(([_, usageCount]) => usageCount >= 10);

      if (highUsageServices.length > 0) {
        const topService = highUsageServices.sort((a, b) => b[1] - a[1])[0];
        
        await paxObserver.recordObservation({
          organizationId: orgId,
          type: 'error_pattern',
          confidenceScore: 75,
          severity: 'low',
          title: `Noticed some busy API activity`,
          description: `We detected ${topService[1]} calls to ${topService[0]} in the last hour. This may indicate a problem or automation issue we can help investigate.`,
          metadata: {
            source: 'error_pattern_check',
            dataPoints: { 
              service: topService[0],
              usageCount: topService[1],
              allServices: Object.fromEntries(usageByService)
            },
            suggestedAction: 'investigate_and_assist'
          }
        });
        return { hasPattern: true, details: { highUsageServices, totalCalls: recentApiCalls.length } };
      }

      return { hasPattern: false, details: { totalCalls: recentApiCalls.length } };
    } catch (error) {
      logger.error(`[proactiveMonitor] Error checking error patterns for org ${orgId}`, error);
      return { hasPattern: false, details: { error: String(error) } };
    }
  }

  /**
   * Check for anomalous usage patterns (unusual behavior detection)
   * Detects unusual spikes in specific operations that may indicate issues
   */
  async checkAnomalousPatterns(orgId: number): Promise<{ hasAnomaly: boolean; details?: any }> {
    try {
      const now = clock.now();
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
      const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      // Count different types of activities in the last hour (using action column)
      const recentOperations = await db
        .select({
          action: activityLog.action,
          count: count()
        })
        .from(activityLog)
        .where(and(
          eq(activityLog.organizationId, orgId),
          gte(activityLog.createdAt, oneHourAgo)
        ))
        .groupBy(activityLog.action);

      // Get baseline for comparison (last 24h, hourly average)
      const baselineOperations = await db
        .select({
          action: activityLog.action,
          count: count()
        })
        .from(activityLog)
        .where(and(
          eq(activityLog.organizationId, orgId),
          gte(activityLog.createdAt, oneDayAgo),
          lt(activityLog.createdAt, oneHourAgo)
        ))
        .groupBy(activityLog.action);

      // Build baseline map (average per hour over 23 hours)
      const baselineMap = new Map<string, number>();
      for (const op of baselineOperations) {
        if (op.action) {
          baselineMap.set(op.action, (op.count || 0) / 23);
        }
      }

      // Check for anomalous spikes (3x or more compared to baseline)
      const anomalies: Array<{ type: string; current: number; baseline: number; ratio: number }> = [];
      
      for (const op of recentOperations) {
        if (!op.action) continue;
        
        const current = op.count || 0;
        const baseline = baselineMap.get(op.action) || 0;
        
        // Only flag if baseline exists and spike is significant
        if (baseline >= 2 && current >= baseline * 3) {
          anomalies.push({
            type: op.action,
            current,
            baseline: Math.round(baseline * 10) / 10,
            ratio: Math.round((current / baseline) * 10) / 10
          });
        }
      }

      if (anomalies.length > 0) {
        const topAnomaly = anomalies.sort((a, b) => b.ratio - a.ratio)[0];
        
        await paxObserver.recordObservation({
          organizationId: orgId,
          type: 'usage_spike',
          confidenceScore: Math.min(90, Math.round(topAnomaly.ratio * 20)),
          severity: topAnomaly.ratio >= 5 ? 'medium' : 'info',
          title: `Noticed some unusual activity`,
          description: `We noticed ${topAnomaly.current} "${topAnomaly.type}" operations in the last hour, which is ${topAnomaly.ratio}x your usual rate. Is this expected? Let us know if you need assistance.`,
          metadata: {
            source: 'anomaly_detection',
            dataPoints: { topAnomaly, allAnomalies: anomalies },
            suggestedAction: 'proactive_check_in'
          }
        });
        return { hasAnomaly: true, details: { anomalies } };
      }

      return { hasAnomaly: false, details: { operationsChecked: recentOperations.length } };
    } catch (error) {
      logger.error(`[proactiveMonitor] Error checking anomalous patterns for org ${orgId}`, error);
      return { hasAnomaly: false, details: { error: String(error) } };
    }
  }

  /**
   * Run all anomaly detection checks for an organization
   */
  async runAnomalyDetection(orgId: number): Promise<{
    activityDrop: boolean;
    errorPattern: boolean;
    anomalousPattern: boolean;
  }> {
    const [activityResult, errorResult, anomalyResult] = await Promise.all([
      this.checkActivityDrop(orgId),
      this.checkErrorPatterns(orgId),
      this.checkAnomalousPatterns(orgId)
    ]);

    return {
      activityDrop: activityResult.hasAnomaly,
      errorPattern: errorResult.hasPattern,
      anomalousPattern: anomalyResult.hasAnomaly
    };
  }

  /**
   * Clean up resolved alerts older than 30 days
   */
  private async cleanupOldAlerts(): Promise<number> {
    try {
      const thirtyDaysAgo = clock.now();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const result = await db
        .delete(systemAlerts)
        .where(and(
          eq(systemAlerts.status, 'resolved'),
          lt(systemAlerts.resolvedAt, thirtyDaysAgo)
        ))
        .returning({ id: systemAlerts.id });

      if (result.length > 0) {
        logger.info(`[proactiveMonitor] Cleaned up ${result.length} old resolved alerts`);
      }

      return result.length;
    } catch (error) {
      logger.error('[proactiveMonitor] Error cleaning up old alerts', error);
      return 0;
    }
  }

  /**
   * Start the background monitoring job (runs every 5 minutes)
   */
  startMonitoring(intervalMs: number = 5 * 60 * 1000): void {
    if (this.monitorInterval) {
      logger.info('[proactiveMonitor] Monitoring already started');
      return;
    }

    logger.info(`[proactiveMonitor] Starting proactive monitoring (every ${intervalMs / 1000}s)`);

    this.runAllChecks().catch(err => {
      logger.error('[proactiveMonitor] Initial check failed', err);
    });

    this.monitorInterval = setInterval(() => {
      this.runAllChecks().catch(err => {
        logger.error('[proactiveMonitor] Periodic check failed', err);
      });
    }, intervalMs);
  }

  /**
   * Stop the background monitoring job
   */
  stopMonitoring(): void {
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
      logger.info('[proactiveMonitor] Stopped proactive monitoring');
    }
  }

  /**
   * Get monitoring status
   */
  getStatus(): { isRunning: boolean; errorCacheSize: number } {
    return {
      isRunning: this.monitorInterval !== null,
      errorCacheSize: this.apiErrorCache.size
    };
  }

  /**
   * Clear the API error cache (for testing or reset)
   */
  clearErrorCache(): void {
    this.apiErrorCache.clear();
    logger.info('[proactiveMonitor] Error cache cleared');
  }
}

export const proactiveMonitor = ProactiveMonitorService.getInstance();
