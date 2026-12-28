import { useState, useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useLocation } from "wouter";
import { Search, BookOpen, MessageCircle, Send, ChevronLeft, Sparkles, Loader2, CheckCircle, AlertTriangle, Bell, Lightbulb, ChevronRight, RefreshCw, Wrench, Mail, Lock, Database, Zap, MapPin, Download, Users } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatDate } from "@/lib/format";
import PaxAskCard from "@/components/pax/PaxAskCard";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { usePaxAskActions, usePaxAskById } from "@/hooks/usePaxNeedsYou";
import { PaxMessageText } from "@/components/pax/PaxMessageText";

// Browser context capture types
interface CapturedError {
  type: "console" | "network" | "unhandled";
  message: string;
  timestamp: number;
  details?: string;
}

interface BrowserContext {
  errors: CapturedError[];
  failedRequests: CapturedError[];
  browserInfo: {
    userAgent: string;
    screenSize: string;
    timezone: string;
    language: string;
  };
  sessionInfo: {
    currentPath: string;
    sessionDuration: number;
    lastActions: string[];
  };
}

// Safe stringify that handles circular references
function safeStringify(obj: any, maxLength = 500): string {
  try {
    if (typeof obj === 'string') return obj.slice(0, maxLength);
    if (typeof obj === 'number' || typeof obj === 'boolean') return String(obj);
    if (obj === null || obj === undefined) return String(obj);
    if (obj instanceof Error) return `${obj.name}: ${obj.message}`;
    
    const seen = new WeakSet();
    const result = JSON.stringify(obj, (key, value) => {
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
      }
      return value;
    });
    return result?.slice(0, maxLength) || '[Object]';
  } catch {
    return String(obj).slice(0, maxLength);
  }
}

// Hook to capture browser errors and failed network requests
function useBrowserContextCapture(maxErrors = 20): BrowserContext {
  const errorsRef = useRef<CapturedError[]>([]);
  const failedRequestsRef = useRef<CapturedError[]>([]);
  const lastActionsRef = useRef<string[]>([]);
  const sessionStartRef = useRef(Date.now());
  const [location] = useLocation();
  
  useEffect(() => {
    // Track navigation as an action
    const trackAction = (action: string) => {
      lastActionsRef.current = [...lastActionsRef.current.slice(-9), action];
    };
    
    trackAction(`Navigated to ${location}`);
    
    // Intentional: HelpPanel monkey-patches the global error sink so the
    // in-app debug overlay can surface what the user just saw. This is
    // *not* application logging — the canonical logger is `clientLogger`.
    // eslint-disable-next-line no-console -- intentional capture of native error sink for in-app debug surface
    const originalError = console.error;
    // eslint-disable-next-line no-console -- intentional capture
    console.error = (...args) => {
      try {
        // Error text can echo user input — collapse line breaks so one
        // captured error can't masquerade as several breadcrumb entries.
        const message = args.map(a => safeStringify(a, 200)).join(' ').replace(/[\r\n]+/g, ' ');
        errorsRef.current = [...errorsRef.current.slice(-(maxErrors - 1)), {
          type: "console",
          message: message.slice(0, 500),
          timestamp: Date.now()
        }];
        trackAction(`Console error: ${message.slice(0, 100)}`);
      } catch {
        // Swallow capture errors so we never break the underlying sink.
      }
      originalError.apply(console, args);
    };
    
    // Capture unhandled promise rejections
    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      errorsRef.current = [...errorsRef.current.slice(-(maxErrors - 1)), {
        type: "unhandled",
        message: event.reason?.message || String(event.reason),
        timestamp: Date.now(),
        details: event.reason?.stack?.slice(0, 300)
      }];
      trackAction(`Unhandled rejection: ${String(event.reason).slice(0, 100)}`);
    };
    window.addEventListener('unhandledrejection', handleUnhandledRejection);
    
    // Capture window errors
    const handleError = (event: ErrorEvent) => {
      errorsRef.current = [...errorsRef.current.slice(-(maxErrors - 1)), {
        type: "console",
        message: event.message,
        timestamp: Date.now(),
        details: `${event.filename}:${event.lineno}:${event.colno}`
      }];
      trackAction(`Window error: ${event.message.slice(0, 100)}`);
    };
    window.addEventListener('error', handleError);
    
    // Intercept fetch to capture failed requests
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const url = typeof args[0] === 'string' ? args[0] : (args[0] as Request).url;
      const method = (args[1]?.method || 'GET').toUpperCase();
      
      try {
        const response = await originalFetch.apply(window, args);
        
        if (!response.ok && response.status >= 400) {
          failedRequestsRef.current = [...failedRequestsRef.current.slice(-(maxErrors - 1)), {
            type: "network",
            message: `${method} ${url} - ${response.status} ${response.statusText}`,
            timestamp: Date.now(),
            details: `Status: ${response.status}`
          }];
          trackAction(`Failed API: ${method} ${url.slice(0, 50)} (${response.status})`);
        }
        
        return response;
      } catch (error: any) {
        failedRequestsRef.current = [...failedRequestsRef.current.slice(-(maxErrors - 1)), {
          type: "network",
          message: `${method} ${url} - Network Error: ${error.message}`,
          timestamp: Date.now()
        }];
        trackAction(`Network error: ${method} ${url.slice(0, 50)}`);
        throw error;
      }
    };
    
    // Track click events for action history
    const handleClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      const testId = target.closest('[data-testid]')?.getAttribute('data-testid');
      const buttonText = target.closest('button')?.textContent?.slice(0, 30);
      const linkHref = target.closest('a')?.getAttribute('href');
      
      if (testId) {
        trackAction(`Clicked: ${testId}`);
      } else if (buttonText) {
        trackAction(`Clicked button: ${buttonText}`);
      } else if (linkHref) {
        trackAction(`Clicked link: ${linkHref}`);
      }
    };
    document.addEventListener('click', handleClick);
    
    return () => {
      // eslint-disable-next-line no-console -- restore monkey-patched sink on unmount
      console.error = originalError;
      window.fetch = originalFetch;
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
      window.removeEventListener('error', handleError);
      document.removeEventListener('click', handleClick);
    };
  }, [location, maxErrors]);
  
  return {
    errors: errorsRef.current,
    failedRequests: failedRequestsRef.current,
    browserInfo: {
      userAgent: navigator.userAgent,
      screenSize: `${window.innerWidth}x${window.innerHeight}`,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      language: navigator.language
    },
    sessionInfo: {
      currentPath: location,
      sessionDuration: Math.round((Date.now() - sessionStartRef.current) / 1000),
      lastActions: lastActionsRef.current
    }
  };
}

interface SystemAlert {
  id: number;
  type: string;
  severity: string;
  title: string;
  message: string;
  createdAt: string;
}

interface SupportTicket {
  id: number;
  subject: string;
  description: string;
  status: string;
  category: string;
  priority: string;
  createdAt: string;
  aiHandled: boolean;
}

interface TicketMessage {
  id: number;
  role: string;
  content: string;
  agentName?: string;
  toolsUsed?: string[];
  actionsPerformed?: any[];
  createdAt: string;
}

/**
 * Host 4 of 4 for PaxAskCard (the Pax controls spec §4.5): the support chat.
 * A support tool the server froze as a pending_actions row leaves its
 * artifact in the agent message's `actionsPerformed[i].result`
 * (pendingApproval + pendingActionId). The card renders the SAME
 * server-formatted ask as the /ai strip, the chat and Today, with inline
 * Approve / Reject / Edit — a billing fix waits for the customer's tap here,
 * exactly where Pax proposed it.
 */
function supportAskIdsOf(msg: TicketMessage): number[] {
  const out: number[] = [];
  for (const action of msg.actionsPerformed ?? []) {
    const result = (action as { result?: unknown } | null)?.result as
      | { pendingApproval?: unknown; pendingActionId?: unknown }
      | undefined;
    if (result?.pendingApproval === true && typeof result.pendingActionId === "number" && !out.includes(result.pendingActionId)) {
      out.push(result.pendingActionId);
    }
  }
  return out;
}

function SupportAsk({ pendingActionId }: { pendingActionId: number }) {
  const { ask, isLoading } = usePaxAskById(pendingActionId);
  const { approve, reject, revise } = usePaxAskActions();
  if (ask) {
    return (
      <PaxAskCard
        ask={ask}
        compact
        className="mt-2"
        onApprove={(a) => approve(a.id)}
        onReject={(a) => reject(a.id)}
        onRevise={(a, args) => revise(a.id, args)}
      />
    );
  }
  if (isLoading) {
    return <p className="mt-2 text-xs text-muted-foreground" role="status">Loading what Pax is asking…</p>;
  }
  return (
    <p className="mt-2 text-xs text-muted-foreground" data-testid={`support-ask-gone-${pendingActionId}`}>
      This ask is no longer waiting — it was answered or expired.
    </p>
  );
}

interface KnowledgeBaseArticle {
  id: number;
  title: string;
  slug: string;
  summary?: string;
  category: string;
  content: string;
}

const helpTopics = [
  {
    category: "Getting Started",
    items: [
      { title: "Creating your first lead", description: "Learn how to add and manage leads in RangeMeridian" },
      { title: "Adding properties", description: "Track properties you're evaluating or own" },
      { title: "Managing deals", description: "Use the deal pipeline to track acquisitions and dispositions" },
    ]
  },
  {
    category: "AI Assistant",
    items: [
      { title: "Talking to Pax", description: "Your AI assistant can help with research, analysis, and tasks" },
      { title: "Generating offers", description: "Let AI create offer letters based on property data" },
    ]
  },
  {
    category: "Keyboard Shortcuts",
    items: [
      { title: "Command Palette", description: "Press Cmd+K to quickly search and navigate" },
      { title: "Navigation shortcuts", description: "Use g+d, g+l, g+p to jump to pages" },
      { title: "Help", description: "Press Cmd+? to open this help panel anytime" },
    ]
  },
  {
    category: "Features",
    items: [
      { title: "Lead Management", description: "Import, track, and manage your land seller leads" },
      { title: "Property Tracking", description: "Track properties from research to sale with full details" },
      { title: "Campaign Management", description: "Run email, SMS, and direct mail campaigns" },
      { title: "Deal Pipeline", description: "Visualize and manage deals with Kanban-style workflow" },
      { title: "Finance & Notes", description: "Manage seller financing and track note performance" },
    ]
  },
];

// Troubleshooting wizard issue categories - using semantic colors that work in light/dark mode
const troubleshootingCategories = [
  { 
    id: "login_auth", 
    title: "Login & Authentication", 
    icon: Lock, 
    description: "Can't log in, session issues, or access problems"
  },
  { 
    id: "sync_refresh", 
    title: "Data Sync Issues", 
    icon: RefreshCw, 
    description: "Data not updating, stale information, or refresh problems"
  },
  { 
    id: "billing_payment", 
    title: "Billing & Payments", 
    icon: Wrench, 
    description: "Subscription, credits, charges, or payment issues"
  },
  { 
    id: "missing_data", 
    title: "Missing Data", 
    icon: Database, 
    description: "Records not showing, imports failed, or data disappeared"
  },
  { 
    id: "ai_pax", 
    title: "AI Assistant (Pax)", 
    icon: Zap, 
    description: "Pax not responding, errors, or unexpected behavior"
  },
  { 
    id: "map_gis", 
    title: "Maps & GIS", 
    icon: MapPin, 
    description: "Map not loading, parcel boundaries, or location issues"
  },
  { 
    id: "slow_performance", 
    title: "Slow Performance", 
    icon: Loader2, 
    description: "App loading slowly, pages hanging, or timeouts"
  },
  { 
    id: "notifications", 
    title: "Notifications & Email", 
    icon: Mail, 
    description: "Not receiving emails or notifications"
  },
];

interface WizardStep {
  step: number;
  action: string;
  details: string;
  selfCheck?: string;
  fixAction?: string;
}

const wizardSteps: Record<string, WizardStep[]> = {
  login_auth: [
    { step: 1, action: "Check your browser", details: "Try clearing your browser cache or using incognito/private mode.", selfCheck: "Did the page reload properly?", fixAction: "Clear cache and try again" },
    { step: 2, action: "Try a different browser", details: "Some extensions can interfere with login. Try Chrome, Firefox, or Safari.", selfCheck: "Can you log in with a different browser?" },
    { step: 3, action: "Check your subscription", details: "Make sure your subscription is active in the billing section.", selfCheck: "Is your subscription active?" },
    { step: 4, action: "Still having issues?", details: "If none of the above worked, click the button below to get help from Pax.", fixAction: "Chat with Pax" },
  ],
  sync_refresh: [
    { step: 1, action: "Hard refresh the page", details: "Press Ctrl+Shift+R (Windows) or Cmd+Shift+R (Mac) to force a full refresh.", selfCheck: "Did the data update?" },
    { step: 2, action: "Check your internet connection", details: "Make sure you have a stable internet connection.", selfCheck: "Is your connection stable?" },
    { step: 3, action: "Wait a moment", details: "Sometimes data syncs take a few seconds. Wait 30 seconds and refresh.", selfCheck: "Did the data appear after waiting?" },
    { step: 4, action: "Still having issues?", details: "If data is still not syncing, Pax can investigate and help.", fixAction: "Chat with Pax" },
  ],
  billing_payment: [
    { step: 1, action: "Check your payment method", details: "Make sure your card on file is not expired and has available funds.", selfCheck: "Is your payment method valid?" },
    { step: 2, action: "Check for failed payments", details: "Go to Settings > Billing to see if there are any failed payment attempts.", selfCheck: "Were there any failed payments?" },
    { step: 3, action: "Review your subscription", details: "Verify your plan is correct in Settings > Billing.", selfCheck: "Is your plan what you expected?" },
    { step: 4, action: "Need more help?", details: "For billing questions, Pax can check your account status.", fixAction: "Chat with Pax" },
  ],
  missing_data: [
    { step: 1, action: "Check your filters", details: "Make sure you don't have any filters applied that might be hiding records.", selfCheck: "Are any filters hiding your data?" },
    { step: 2, action: "Try the search function", details: "Use the search bar to look for the specific record by name or ID.", selfCheck: "Did you find the record?" },
    { step: 3, action: "Check recent activity", details: "Look at your recent activity to see if the record was modified or deleted.", selfCheck: "Was the record recently changed?" },
    { step: 4, action: "Data still missing?", details: "Pax can run diagnostics on your data and help recover it.", fixAction: "Chat with Pax" },
  ],
  ai_pax: [
    { step: 1, action: "Check your AI credits", details: "Go to Settings > Billing to verify you have available AI credits.", selfCheck: "Do you have AI credits remaining?" },
    { step: 2, action: "Try a simpler request", details: "Sometimes complex requests can timeout. Try a shorter, simpler question.", selfCheck: "Did a simpler request work?" },
    { step: 3, action: "Refresh and retry", details: "Refresh the page and try your request again.", selfCheck: "Did the request work after refresh?" },
    { step: 4, action: "Still not working?", details: "Pax can check the AI service status and help resolve issues.", fixAction: "Chat with Pax" },
  ],
  map_gis: [
    { step: 1, action: "Check your browser", details: "Maps require WebGL. Try a modern browser like Chrome or Firefox.", selfCheck: "Does the map load in another browser?" },
    { step: 2, action: "Allow location access", details: "Some map features need location permissions. Check your browser settings.", selfCheck: "Did you enable location access?" },
    { step: 3, action: "Check property address", details: "Make sure the property has a valid address with state and county.", selfCheck: "Does the property have address data?" },
    { step: 4, action: "Map still not working?", details: "Pax can check the GIS services and help with parcel data.", fixAction: "Chat with Pax" },
  ],
  slow_performance: [
    { step: 1, action: "Close other tabs", details: "Too many open tabs can slow down your browser. Close unused tabs.", selfCheck: "Did closing tabs help?" },
    { step: 2, action: "Clear browser cache", details: "Old cached data can cause slowness. Clear your browser cache.", selfCheck: "Did clearing cache improve speed?" },
    { step: 3, action: "Check your internet", details: "Run a speed test to ensure your connection is stable.", selfCheck: "Is your internet connection fast enough?" },
    { step: 4, action: "Still slow?", details: "Pax can check if there are any system-wide issues.", fixAction: "Chat with Pax" },
  ],
  notifications: [
    { step: 1, action: "Check spam folder", details: "Our emails sometimes get filtered. Check your spam/junk folder.", selfCheck: "Were emails in your spam folder?" },
    { step: 2, action: "Verify your email", details: "Make sure your email address is correct in Settings > Profile.", selfCheck: "Is your email address correct?" },
    { step: 3, action: "Check notification settings", details: "Verify notifications are enabled in Settings > Notifications.", selfCheck: "Are notifications enabled?" },
    { step: 4, action: "Still not receiving emails?", details: "Pax can check delivery logs and help troubleshoot.", fixAction: "Chat with Pax" },
  ],
};

function TroubleshootingWizard() {
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [currentStep, setCurrentStep] = useState(0);
  const [completedSteps, setCompletedSteps] = useState<number[]>([]);
  
  const handleCategorySelect = (categoryId: string) => {
    setSelectedCategory(categoryId);
    setCurrentStep(0);
    setCompletedSteps([]);
  };
  
  const handleStepComplete = (stepIndex: number, resolved: boolean) => {
    if (resolved) {
      setCompletedSteps([...completedSteps, stepIndex]);
      if (stepIndex < (wizardSteps[selectedCategory!]?.length || 0) - 1) {
        setCurrentStep(stepIndex + 1);
      }
    } else {
      setCurrentStep(stepIndex + 1);
    }
  };
  
  const handleReset = () => {
    setSelectedCategory(null);
    setCurrentStep(0);
    setCompletedSteps([]);
  };
  
  const steps = selectedCategory ? wizardSteps[selectedCategory] : [];
  const category = troubleshootingCategories.find(c => c.id === selectedCategory);
  
  if (!selectedCategory) {
    return (
      <div className="space-y-4">
        <div className="text-center mb-4">
          <h3 className="font-medium">What issue are you experiencing?</h3>
          <p className="text-sm text-muted-foreground">Select a category to get step-by-step help</p>
        </div>
        
        <div className="grid grid-cols-2 gap-3">
          {troubleshootingCategories.map((cat) => {
            const IconComponent = cat.icon;
            return (
              <Card 
                key={cat.id} 
                className="cursor-pointer hover-elevate transition-all"
                onClick={() => handleCategorySelect(cat.id)}
                data-testid={`wizard-category-${cat.id}`}
              >
                <CardContent className="p-3">
                  <div className="flex items-start gap-3">
                    <div className="p-2 rounded-card bg-muted text-primary">
                      <IconComponent className="w-4 h-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h4 className="font-medium text-sm truncate">{cat.title}</h4>
                      <p className="text-xs text-muted-foreground line-clamp-2">{cat.description}</p>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </div>
    );
  }
  
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 mb-4">
        <Button 
          variant="ghost" 
          size="sm" 
          onClick={handleReset}
          data-testid="wizard-back-button"
        >
          <ChevronLeft className="w-4 h-4 mr-1" />
          Back
        </Button>
        <div className="flex-1">
          <h3 className="font-medium flex items-center gap-2">
            {category && <category.icon className="w-4 h-4 text-primary" />}
            {category?.title}
          </h3>
        </div>
      </div>
      
      <div className="space-y-3">
        {steps.map((step, index) => {
          const isCompleted = completedSteps.includes(index);
          const isCurrent = currentStep === index;
          const isLocked = index > currentStep && !isCompleted;
          
          return (
            <Card 
              key={index} 
              className={`transition-all ${isLocked ? 'opacity-50' : ''} ${isCurrent ? 'ring-2 ring-primary ring-offset-2' : ''}`}
              data-testid={`wizard-step-${index}`}
            >
              <CardContent className="p-4">
                <div className="flex items-start gap-3">
                  <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-medium ${
                    isCompleted ? 'bg-primary text-primary-foreground' : isCurrent ? 'bg-primary/80 text-primary-foreground' : 'bg-muted text-muted-foreground'
                  }`}>
                    {isCompleted ? <CheckCircle className="w-4 h-4" /> : step.step}
                  </div>
                  <div className="flex-1 space-y-2">
                    <h4 className="font-medium text-sm">{step.action}</h4>
                    <p className="text-sm text-muted-foreground">{step.details}</p>
                    
                    {isCurrent && !isCompleted && (
                      <div className="flex gap-2 pt-2">
                        {step.selfCheck && (
                          <>
                            <Button 
                              size="sm" 
                              variant="outline"
                              onClick={() => handleStepComplete(index, true)}
                              data-testid={`wizard-step-${index}-yes`}
                            >
                              <CheckCircle className="w-3 h-3 mr-1" />
                              Yes, this fixed it
                            </Button>
                            <Button 
                              size="sm" 
                              variant="ghost"
                              onClick={() => handleStepComplete(index, false)}
                              data-testid={`wizard-step-${index}-no`}
                            >
                              No, continue
                            </Button>
                          </>
                        )}
                        {step.fixAction === "Chat with Pax" && (
                          <Button 
                            size="sm"
                            onClick={() => {
                              const parent = document.querySelector('[data-testid="tab-support"]') as HTMLElement;
                              parent?.click();
                            }}
                            data-testid={`wizard-step-${index}-chat`}
                          >
                            <MessageCircle className="w-3 h-3 mr-1" />
                            Chat with Pax
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
      
      {completedSteps.length > 0 && completedSteps.length < steps.length && (
        <div className="text-center pt-2">
          <p className="text-sm text-primary flex items-center justify-center gap-1">
            <CheckCircle className="w-4 h-4" />
            Great! Step {completedSteps.length} resolved your issue.
          </p>
        </div>
      )}
    </div>
  );
}

export function HelpPanel() {
  const [search, setSearch] = useState("");
  const [activeTab, setActiveTab] = useState("topics");
  const [supportView, setSupportView] = useState<"list" | "chat" | "new">("list");
  const [selectedTicketId, setSelectedTicketId] = useState<number | null>(null);
  const [newMessage, setNewMessage] = useState("");
  const [location] = useLocation();
  const queryClient = useQueryClient();
  
  // Capture browser context (console errors, failed requests, actions)
  const browserContext = useBrowserContextCapture();

  const [newTicket, setNewTicket] = useState({
    subject: "",
    description: "",
    category: "general",
    priority: "normal"
  });

  const { data: tickets = [] } = useQuery<SupportTicket[]>({
    queryKey: ["/api/support/tickets"],
    enabled: activeTab === "support"
  });

  const { data: ticketData, refetch: refetchTicket } = useQuery<{ ticket: SupportTicket; messages: TicketMessage[] }>({
    queryKey: ["/api/support/tickets", selectedTicketId],
    enabled: supportView === "chat" && selectedTicketId !== null
  });

  const { data: articles = [] } = useQuery<KnowledgeBaseArticle[]>({
    queryKey: ["/api/support/knowledge-base"],
    enabled: activeTab === "topics"
  });

  // Query for proactive system alerts
  const { data: alertsData } = useQuery<{ alerts: SystemAlert[] }>({
    queryKey: ["/api/support/alerts"],
    enabled: activeTab === "support",
    refetchInterval: 60000 // Refresh every minute
  });
  const activeAlerts = alertsData?.alerts || [];

  const createTicketMutation = useMutation({
    mutationFn: async (data: typeof newTicket) => {
      // Include browser context for better diagnostics
      const errorContext = {
        browserErrors: browserContext.errors.slice(-10),
        failedRequests: browserContext.failedRequests.slice(-10),
        browserInfo: browserContext.browserInfo,
        sessionInfo: browserContext.sessionInfo,
        capturedAt: new Date().toISOString()
      };
      
      const res = await apiRequest("POST", "/api/support/tickets", { 
        ...data, 
        pageContext: location,
        errorContext 
      });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/support/tickets"] });
      setSelectedTicketId(data.ticket?.id || data.id);
      setSupportView("chat");
      setNewTicket({ subject: "", description: "", category: "general", priority: "normal" });
    }
  });

  // allow-no-invalidation: onSuccess calls refetchTicket() — refetch-based, not key-based
  const sendMessageMutation = useMutation({
    mutationFn: async (message: string) => {
      const res = await apiRequest("POST", `/api/support/tickets/${selectedTicketId}/messages`, { message });
      return res.json();
    },
    onSuccess: () => {
      refetchTicket();
      setNewMessage("");
    }
  });

  const closeTicketMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/support/tickets/${selectedTicketId}/close`, {});
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/support/tickets"] });
      setSupportView("list");
      setSelectedTicketId(null);
    }
  });
  
  const filteredTopics = helpTopics.map(category => ({
    ...category,
    items: category.items.filter(item => 
      item.title.toLowerCase().includes(search.toLowerCase()) ||
      item.description.toLowerCase().includes(search.toLowerCase())
    )
  })).filter(category => category.items.length > 0);

  const openTickets = tickets.filter(t => t.status === "open" || t.status === "in_progress");

  const handleSubmitTicket = () => {
    if (newTicket.subject && newTicket.description) {
      createTicketMutation.mutate(newTicket);
    }
  };

  const handleSendMessage = () => {
    if (newMessage.trim()) {
      sendMessageMutation.mutate(newMessage);
    }
  };

  return (
    <div className="space-y-4">
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="grid w-full grid-cols-3">
          <TabsTrigger value="topics" data-testid="tab-help-topics">
            <BookOpen className="w-4 h-4 mr-2" />
            Topics
          </TabsTrigger>
          <TabsTrigger value="selfhelp" data-testid="tab-self-help">
            <Lightbulb className="w-4 h-4 mr-2" />
            Self-Help
          </TabsTrigger>
          <TabsTrigger value="support" data-testid="tab-support">
            <MessageCircle className="w-4 h-4 mr-2" />
            Support
            {openTickets.length > 0 && (
              <Badge variant="secondary" className="ml-2">{openTickets.length}</Badge>
            )}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="topics" className="space-y-4 mt-4">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input 
              aria-label="Search help topics"
              placeholder="Search help topics…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-10"
              data-testid="input-help-search"
            />
          </div>
          
          {filteredTopics.length > 0 ? (
            filteredTopics.map(category => (
              <div key={category.category} data-testid={`help-category-${category.category.toLowerCase().replace(/\s+/g, '-')}`}>
                <h3 className="font-semibold text-sm text-muted-foreground mb-2 flex items-center gap-1">
                  <BookOpen className="w-4 h-4" />
                  {category.category}
                </h3>
                <div className="space-y-2">
                  {category.items.map(item => (
                    <Card key={item.title} className="hover-elevate cursor-pointer transition-all" data-testid={`help-item-${item.title.toLowerCase().replace(/\s+/g, '-')}`}>
                      <CardContent className="p-3">
                        <h4 className="font-medium text-sm">{item.title}</h4>
                        <p className="text-xs text-muted-foreground mt-1">{item.description}</p>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              </div>
            ))
          ) : (
            <div className="text-center py-8">
              <p className="text-muted-foreground text-sm">No help topics found for "{search}"</p>
            </div>
          )}
        </TabsContent>

        <TabsContent value="selfhelp" className="space-y-4 mt-4">
          <TroubleshootingWizard />
        </TabsContent>

        <TabsContent value="support" className="mt-4">
          {supportView === "list" && (
            <div className="space-y-4">
              {/* Proactive Alerts Section */}
              {activeAlerts.length > 0 && (
                <div className="space-y-2" data-testid="proactive-alerts-section">
                  <div className="flex items-center gap-2 text-sm font-medium text-acr-warn dark:text-acr-warn">
                    <Bell className="h-4 w-4" />
                    Pax noticed some issues
                  </div>
                  {activeAlerts.slice(0, 3).map((alert) => (
                    <Card 
                      key={alert.id} 
                      className={`border-l-4 ${
                        alert.severity === "critical" || alert.severity === "error" 
                          ? "border-l-destructive" 
                          : "border-l-amber-500"
                      }`}
                      data-testid={`alert-card-${alert.id}`}
                    >
                      <CardContent className="p-3">
                        <div className="flex items-start gap-2">
                          <AlertTriangle className={`h-4 w-4 mt-0.5 flex-shrink-0 ${
                            alert.severity === "critical" || alert.severity === "error"
                              ? "text-destructive"
                              : "text-acr-warn"
                          }`} />
                          <div className="flex-1 min-w-0">
                            <p className="font-medium text-sm">{alert.title}</p>
                            {alert.message && (
                              <p className="text-xs text-muted-foreground mt-1 line-clamp-2">{alert.message}</p>
                            )}
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="mt-2 w-full text-xs"
                          onClick={() => {
                            setNewTicket({
                              ...newTicket,
                              subject: `Help with: ${alert.title}`,
                              description: `I noticed an alert about: ${alert.title}\n\n${alert.message || ""}\n\nCan you help me fix this?`,
                              category: alert.type === "quota_warning" ? "billing" : "technical"
                            });
                            setSupportView("new");
                          }}
                          data-testid={`button-ask-about-alert-${alert.id}`}
                        >
                          <Sparkles className="h-3 w-3 mr-1" />
                          Ask Pax to help fix this
                        </Button>
                      </CardContent>
                    </Card>
                  ))}
                  {activeAlerts.length > 3 && (
                    <p className="text-xs text-muted-foreground text-center">
                      +{activeAlerts.length - 3} more alerts
                    </p>
                  )}
                </div>
              )}

              <Button
                className="w-full justify-start gap-2"
                onClick={() => setSupportView("new")}
                data-testid="button-new-support-ticket"
              >
                <Sparkles className="h-4 w-4" />
                Chat with Pax (AI Support)
              </Button>

              {tickets.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-sm font-medium text-muted-foreground">Your Conversations</h4>
                  {tickets.map((ticket) => (
                    <Card
                      key={ticket.id}
                      className="cursor-pointer hover-elevate"
                      onClick={() => {
                        setSelectedTicketId(ticket.id);
                        setSupportView("chat");
                      }}
                      data-testid={`card-ticket-${ticket.id}`}
                    >
                      <CardContent className="p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex-1 min-w-0">
                            <p className="font-medium text-sm truncate">{ticket.subject}</p>
                            <p className="text-xs text-muted-foreground">
                              {formatDate(ticket.createdAt)}
                            </p>
                          </div>
                          <Badge 
                            variant={
                              ticket.status === "closed" ? "outline" :
                              ticket.status === "resolved" ? "default" :
                              "secondary"
                            }
                          >
                            {ticket.status}
                          </Badge>
                        </div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              )}

              {tickets.length === 0 && (
                <div className="text-center py-6 text-muted-foreground">
                  <MessageCircle className="h-8 w-8 mx-auto mb-2 opacity-50" />
                  <p className="text-sm">No support conversations yet</p>
                  <p className="text-xs">Pax can help with technical issues, account questions, and more</p>
                </div>
              )}
            </div>
          )}

          {supportView === "new" && (
            <div className="space-y-4">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSupportView("list")}
                className="mb-2"
                data-testid="button-back-to-tickets"
              >
                <ChevronLeft className="h-4 w-4 mr-1" />
                Back
              </Button>

              <div className="flex items-center gap-2 p-3 bg-primary/5 rounded-card mb-4">
                <Sparkles className="h-5 w-5 text-primary" />
                <div>
                  <p className="font-medium text-sm">Chat with Pax</p>
                  <p className="text-xs text-muted-foreground">Your RangeMeridian support assistant</p>
                </div>
              </div>

              <div>
                <Label htmlFor="ticket-subject" className="text-sm font-medium mb-1 block">What do you need help with?</Label>
                <Input
                  id="ticket-subject"
                  placeholder="Brief summary of your issue"
                  value={newTicket.subject}
                  onChange={(e) => setNewTicket({ ...newTicket, subject: e.target.value })}
                  autoCapitalize="sentences"
                  required
                  data-testid="input-ticket-subject"
                />
              </div>

              <div>
                <Label htmlFor="ticket-description" className="text-sm font-medium mb-1 block">Describe the issue</Label>
                <Textarea
                  id="ticket-description"
                  placeholder="Please provide as much detail as possible…"
                  value={newTicket.description}
                  onChange={(e) => setNewTicket({ ...newTicket, description: e.target.value })}
                  rows={3}
                  autoCapitalize="sentences"
                  required
                  data-testid="input-ticket-description"
                />
              </div>

              <div className="flex gap-2">
                <div className="flex-1">
                  <Label htmlFor="ticket-category" className="text-xs text-muted-foreground mb-1 block">Category</Label>
                  <Select
                    value={newTicket.category}
                    onValueChange={(v) => setNewTicket({ ...newTicket, category: v })}
                  >
                    <SelectTrigger id="ticket-category" data-testid="select-ticket-category" className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="general">General</SelectItem>
                      <SelectItem value="technical">Technical</SelectItem>
                      <SelectItem value="billing">Billing</SelectItem>
                      <SelectItem value="feature_request">Feature request</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex-1">
                  <Label htmlFor="ticket-priority" className="text-xs text-muted-foreground mb-1 block">Priority</Label>
                  <Select
                    value={newTicket.priority}
                    onValueChange={(v) => setNewTicket({ ...newTicket, priority: v })}
                  >
                    <SelectTrigger id="ticket-priority" data-testid="select-ticket-priority" className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="low">Low</SelectItem>
                      <SelectItem value="normal">Normal</SelectItem>
                      <SelectItem value="high">High</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <Button
                className="w-full"
                onClick={handleSubmitTicket}
                disabled={!newTicket.subject || !newTicket.description || createTicketMutation.isPending}
                data-testid="button-submit-ticket"
              >
                {createTicketMutation.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                    Starting conversation…
                  </>
                ) : (
                  <>
                    <MessageCircle className="h-4 w-4 mr-2" aria-hidden="true" />
                    Start conversation
                  </>
                )}
              </Button>
            </div>
          )}

          {supportView === "chat" && ticketData && (
            <div className="flex flex-col h-80">
              <div className="flex items-center justify-between mb-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSupportView("list");
                    setSelectedTicketId(null);
                  }}
                  data-testid="button-back-to-tickets"
                >
                  <ChevronLeft className="h-4 w-4 mr-1" />
                  Back
                </Button>
                {ticketData.ticket.status !== "closed" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-xs"
                    onClick={() => closeTicketMutation.mutate()}
                    data-testid="button-close-ticket"
                  >
                    <CheckCircle className="h-3 w-3 mr-1" />
                    Resolved
                  </Button>
                )}
              </div>

              <div className="p-2 bg-muted/50 rounded text-xs mb-2">
                <span className="font-medium">{ticketData.ticket.subject}</span>
              </div>
              
              <ScrollArea className="flex-1 pr-2">
                <div className="space-y-3">
                  {ticketData.messages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
                    >
                      <div
                        className={`max-w-[85%] rounded-card px-3 py-2 text-sm ${
                          msg.role === "user"
                            ? "bg-primary text-primary-foreground"
                            : msg.role === "system"
                            ? "bg-muted text-muted-foreground italic text-xs"
                            : "bg-card border"
                        }`}
                      >
                        {msg.role === "agent" && msg.agentName && (
                          <div className="text-xs font-medium text-primary mb-1 flex items-center gap-1">
                            <Sparkles className="h-3 w-3" />
                            {msg.agentName}
                          </div>
                        )}
                        {msg.role === "user" || msg.role === "system" ? (
                          <p className="whitespace-pre-wrap">{msg.content}</p>
                        ) : (
                          <PaxMessageText content={msg.content} />
                        )}
                        {msg.toolsUsed && msg.toolsUsed.length > 0 && (
                          <div className="mt-2 pt-2 border-t border-border/50 text-xs text-muted-foreground">
                            Actions taken: {msg.toolsUsed.length}
                          </div>
                        )}
                        {supportAskIdsOf(msg).map((id) => (
                          <SupportAsk key={id} pendingActionId={id} />
                        ))}
                      </div>
                    </div>
                  ))}
                  {sendMessageMutation.isPending && (
                    <div className="flex justify-start">
                      <div className="bg-card border rounded-card px-3 py-2 text-sm">
                        <div className="flex items-center gap-2 text-muted-foreground">
                          <Loader2 className="h-4 w-4 animate-spin" />
                          Pax is thinking...
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </ScrollArea>

              <RequiredDisclaimer type="ai" className="mt-3" />

              {ticketData.ticket.status !== "closed" && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleSendMessage();
                  }}
                  className="flex gap-2 mt-3"
                >
                  <Input
                    aria-label="Reply to support conversation"
                    value={newMessage}
                    onChange={(e) => setNewMessage(e.target.value)}
                    placeholder="Type your message…"
                    className="flex-1"
                    disabled={sendMessageMutation.isPending}
                    data-testid="input-support-message"
                  />
                  <Button
                    type="submit"
                    size="icon"
                    disabled={!newMessage.trim() || sendMessageMutation.isPending}
                    aria-label="Send support message"
                    data-testid="button-send-support-message"
                  >
                    <Send className="h-4 w-4" />
                  </Button>
                </form>
              )}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
