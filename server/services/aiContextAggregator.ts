import { storage } from "../storage";
import { paxBookContext } from "../storage/paxBookContext";
import { clock } from "../utils/clock";
import { calendarDayIn } from "@shared/dates/calendar";
import type { AssignedLeadScope } from "../storage/leadScope";
import {
  listAcquiredNotesForPax,
  summarizeAcquiredBook,
  buildNotesCoverageStatement,
} from "./notes/acquiredBookRead";

export interface ModuleSnapshot {
  name: string;
  totalCount: number;
  recentCount: number;
  keyStats: Record<string, any>;
  recentItems: any[];
}

export interface SystemContext {
  timestamp: string;
  organizationId: number;
  organizationName: string;
  modules: {
    leads: ModuleSnapshot;
    properties: ModuleSnapshot;
    deals: ModuleSnapshot;
    notes: ModuleSnapshot;
    tasks: ModuleSnapshot;
    campaigns: ModuleSnapshot;
    finance: {
      monthlyCashflow: number;
      activeNotesCount: number;
      totalOutstanding: number;
      acquiredLiveNotesCount: number;
      acquiredMonthlyCashflow: number;
      acquiredTotalOutstanding: number;
      upcomingPayments: number;
    };
  };
  alerts: {
    lowCreditBalance: boolean;
    overduePayments: number;
    pendingTasks: number;
    newLeads: number;
  };
  quickActions: string[];
}

const CACHE_TTL_MS = 60000;
const contextCache = new Map<number, { context: SystemContext; fetchedAt: number }>();

/**
 * `leadScope` narrows the lead figures and names to one team member's assigned
 * leads. A narrowed context is built fresh and never cached: the cache is one
 * per organization, so a stored one would be served to the next person.
 */
export async function getSystemContext(organizationId: number, leadScope?: AssignedLeadScope): Promise<SystemContext> {
  if (leadScope) return buildSystemContext(organizationId, leadScope);

  const cached = contextCache.get(organizationId);
  if (cached && clock.nowMs() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.context;
  }

  const context = await buildSystemContext(organizationId);
  contextCache.set(organizationId, { context, fetchedAt: clock.nowMs() });
  return context;
}

export function invalidateContextCache(organizationId: number): void {
  contextCache.delete(organizationId);
}

async function buildSystemContext(organizationId: number, leadScope?: AssignedLeadScope): Promise<SystemContext> {
  const now = clock.now();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  // DEFECT-0171: the lead, property, deal and serviced-note figures are SQL
  // over the whole book, not sums over the newest 5000 rows of each.
  const [org, book, tasks, campaigns, acquiredNotes] = await Promise.all([
    storage.getOrganization(organizationId),
    paxBookContext(organizationId, weekAgo, leadScope),
    storage.getTasks(organizationId),
    storage.getCampaigns(organizationId),
    // HYB-DEF-5: the acquired book is part of Pax's notes coverage. Before
    // this read existed, this context presented the serviced book alone
    // as the whole book, with no coverage statement.
    listAcquiredNotesForPax(organizationId),
  ]);
  const acquiredSummary = summarizeAcquiredBook(acquiredNotes);
  const notesCoverage = buildNotesCoverageStatement(book.servicedNotes.count, acquiredNotes.length);
  // Closed deals are a fact of record, not pipeline: the pipeline figures
  // below count open work, and a zero there must never be stated as
  // "no deals closed" (HYB-DEF-5).
  const closedDeals = book.deals.closed;

  const monthlyCashflow = book.servicedNotes.monthlyCashflow;
  const totalOutstanding = book.servicedNotes.totalOutstanding;

  const pendingTasks = tasks.filter(t => t.status === "pending" || t.status === "in_progress");
  const overdueTasks = pendingTasks.filter(t => t.dueDate && new Date(t.dueDate) < calendarDayIn(now, org?.timezone));

  const newLeadsCount = book.leads.byStatus["new"] ?? 0;
  const leadsByStatus = book.leads.byStatus;
  const propertiesByStatus = book.properties.byStatus;
  const dealsByStatus = book.deals.byStatus;

  const quickActions: string[] = [];
  if (newLeadsCount > 0) quickActions.push(`Follow up with ${newLeadsCount} new leads`);
  if (overdueTasks.length > 0) quickActions.push(`Complete ${overdueTasks.length} overdue tasks`);
  if (propertiesByStatus["prospect"] > 0) quickActions.push(`Research ${propertiesByStatus["prospect"]} prospect properties`);

  return {
    timestamp: now.toISOString(),
    organizationId,
    organizationName: org?.name || "Unknown",
    modules: {
      leads: {
        name: "Leads (CRM)",
        totalCount: book.leads.total,
        recentCount: book.leads.newThisWeek,
        keyStats: {
          byStatus: leadsByStatus,
          newThisWeek: book.leads.newThisWeek,
          sellers: book.leads.sellers,
          buyers: book.leads.buyers,
        },
        recentItems: book.leads.recent.map(l => ({
          id: l.id,
          name: `${l.firstName} ${l.lastName}`,
          status: l.status,
          type: l.type,
        })),
      },
      properties: {
        name: "Property Inventory",
        totalCount: book.properties.total,
        recentCount: book.properties.newThisWeek,
        keyStats: {
          byStatus: propertiesByStatus,
          totalAcres: book.properties.totalAcres,
          totalValue: book.properties.totalValue,
          owned: propertiesByStatus["owned"] || 0,
          listed: propertiesByStatus["listed"] || 0,
        },
        recentItems: book.properties.recent.map(p => ({
          id: p.id,
          address: p.address,
          county: p.county,
          state: p.state,
          status: p.status,
          sizeAcres: p.sizeAcres,
        })),
      },
      deals: {
        name: "Deal Pipeline",
        totalCount: book.deals.total,
        recentCount: book.deals.newThisWeek,
        keyStats: {
          byStatus: dealsByStatus,
          closed: closedDeals,
          acquisitions: book.deals.acquisitions,
          dispositions: book.deals.dispositions,
          totalPipelineValue: book.deals.totalPipelineValue,
        },
        recentItems: book.deals.recent,
      },
      notes: {
        name: "Notes (serviced + acquired books)",
        totalCount: book.servicedNotes.count + acquiredNotes.length,
        recentCount: 0,
        keyStats: {
          coverage: notesCoverage,
          serviced: {
            count: book.servicedNotes.count,
            active: book.servicedNotes.active,
            totalPrincipal: book.servicedNotes.totalPrincipal,
            currentBalance: totalOutstanding,
          },
          acquired: {
            count: acquiredSummary.count,
            live: acquiredSummary.liveCount,
            totalBalance: acquiredSummary.totalBalance,
            monthlyPayments: acquiredSummary.monthlyPayments,
            delinquent: acquiredSummary.delinquentCount,
          },
          // Legacy serviced-only keys, kept for existing consumers of the
          // raw context. The formatted summary labels them as the serviced
          // book; the slices above are the labelled truth.
          active: book.servicedNotes.active,
          totalPrincipal: book.servicedNotes.totalPrincipal,
          currentBalance: totalOutstanding,
        },
        recentItems: [
          ...book.servicedNotes.recentActive.map(n => ({
            id: n.id,
            book: "serviced",
            balance: n.balance,
            payment: n.payment,
            status: n.status,
          })),
          ...acquiredNotes.slice(0, 5).map(n => ({
            id: n.id,
            book: "acquired",
            noteNumber: n.noteNumber,
            balance: n.currentBalanceCents / 100,
            payment: n.paymentAmountCents / 100,
            status: n.status,
            delinquencyStatus: n.delinquencyStatus,
          })),
        ],
      },
      tasks: {
        name: "Tasks",
        totalCount: tasks.length,
        recentCount: pendingTasks.length,
        keyStats: {
          pending: pendingTasks.length,
          overdue: overdueTasks.length,
          completed: tasks.filter(t => t.status === "completed").length,
        },
        recentItems: pendingTasks.slice(0, 5).map(t => ({
          id: t.id,
          title: t.title,
          status: t.status,
          dueDate: t.dueDate,
          priority: t.priority,
        })),
      },
      campaigns: {
        name: "Marketing Campaigns",
        totalCount: campaigns.length,
        recentCount: campaigns.filter(c => c.status === "active").length,
        keyStats: {
          active: campaigns.filter(c => c.status === "active").length,
          draft: campaigns.filter(c => c.status === "draft").length,
          completed: campaigns.filter(c => c.status === "completed").length,
        },
        recentItems: campaigns.slice(0, 5).map(c => ({
          id: c.id,
          name: c.name,
          type: c.type,
          status: c.status,
        })),
      },
      finance: {
        // Serviced-book figures (the pre-existing fields). The acquired
        // book rides alongside, labelled — never folded in silently.
        monthlyCashflow,
        activeNotesCount: book.servicedNotes.active,
        totalOutstanding,
        acquiredLiveNotesCount: acquiredSummary.liveCount,
        acquiredMonthlyCashflow: acquiredSummary.monthlyPayments,
        acquiredTotalOutstanding: acquiredSummary.totalBalance,
        upcomingPayments: 0,
      },
    },
    alerts: {
      lowCreditBalance: false,
      overduePayments: 0,
      pendingTasks: pendingTasks.length,
      newLeads: newLeadsCount,
    },
    quickActions,
  };
}

export function formatContextForAI(context: SystemContext): string {
  const { modules, alerts, quickActions } = context;
  
  let summary = `## Current System State (as of ${new Date(context.timestamp).toLocaleString()})\n\n`;
  
  summary += `### Leads (CRM)\n`;
  summary += `- Total: ${modules.leads.totalCount} leads\n`;
  summary += `- New this week: ${modules.leads.recentCount}\n`;
  summary += `- Sellers: ${modules.leads.keyStats.sellers}, Buyers: ${modules.leads.keyStats.buyers}\n`;
  summary += `- By status: ${Object.entries(modules.leads.keyStats.byStatus).map(([k, v]) => `${k}: ${v}`).join(", ")}\n\n`;

  summary += `### Properties\n`;
  summary += `- Total: ${modules.properties.totalCount} properties\n`;
  summary += `- Total acreage: ${modules.properties.keyStats.totalAcres.toLocaleString()} acres\n`;
  summary += `- Owned: ${modules.properties.keyStats.owned}, Listed: ${modules.properties.keyStats.listed}\n`;
  summary += `- By status: ${Object.entries(modules.properties.keyStats.byStatus).map(([k, v]) => `${k}: ${v}`).join(", ")}\n\n`;

  summary += `### Deals\n`;
  summary += `- Total: ${modules.deals.totalCount} deals\n`;
  summary += `- Closed: ${modules.deals.keyStats.closed} deals closed (a fact of record — an empty open pipeline never means no deals have closed)\n`;
  summary += `- By status: ${Object.entries(modules.deals.keyStats.byStatus).map(([k, v]) => `${k}: ${v}`).join(", ")}\n`;
  summary += `- Pipeline value (open deals): $${modules.deals.keyStats.totalPipelineValue.toLocaleString()}\n`;
  summary += `- Acquisitions: ${modules.deals.keyStats.acquisitions}, Dispositions: ${modules.deals.keyStats.dispositions}\n\n`;

  summary += `### Notes\n`;
  summary += `- ${modules.notes.keyStats.coverage}\n`;
  summary += `- Serviced book (originated, seller-financed): ${modules.notes.keyStats.serviced.count} notes, ${modules.notes.keyStats.serviced.active} active, $${Number(modules.notes.keyStats.serviced.currentBalance).toLocaleString()} outstanding\n`;
  summary += `- Acquired book (bought notes): ${modules.notes.keyStats.acquired.count} notes, ${modules.notes.keyStats.acquired.live} live, $${Number(modules.notes.keyStats.acquired.totalBalance).toLocaleString()} outstanding, ${modules.notes.keyStats.acquired.delinquent} delinquent\n\n`;

  summary += `### Finance\n`;
  summary += `- Active notes (serviced book): ${modules.finance.activeNotesCount}\n`;
  summary += `- Monthly cashflow (serviced book): $${modules.finance.monthlyCashflow.toLocaleString()}\n`;
  summary += `- Outstanding balance (serviced book): $${modules.finance.totalOutstanding.toLocaleString()}\n`;
  summary += `- Live notes (acquired book): ${modules.finance.acquiredLiveNotesCount}\n`;
  summary += `- Monthly payments (acquired book): $${modules.finance.acquiredMonthlyCashflow.toLocaleString()}\n`;
  summary += `- Outstanding balance (acquired book): $${modules.finance.acquiredTotalOutstanding.toLocaleString()}\n\n`;

  summary += `### Tasks\n`;
  summary += `- Pending: ${modules.tasks.keyStats.pending}\n`;
  summary += `- Overdue: ${modules.tasks.keyStats.overdue}\n\n`;

  if (alerts.newLeads > 0 || alerts.pendingTasks > 0) {
    summary += `### Alerts\n`;
    if (alerts.newLeads > 0) summary += `- ${alerts.newLeads} new leads need attention\n`;
    if (alerts.pendingTasks > 0) summary += `- ${alerts.pendingTasks} pending tasks\n`;
    summary += `\n`;
  }

  if (quickActions.length > 0) {
    summary += `### Suggested Actions\n`;
    quickActions.forEach(a => summary += `- ${a}\n`);
  }

  return summary;
}
