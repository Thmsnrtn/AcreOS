import { useId, useState, useEffect, type FormEvent } from "react";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { usd, formatDate } from "@/lib/format";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Progress } from "@/components/ui/progress";
import {
  LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Legend,
} from "recharts";
import { chartColor } from "@/lib/chartPalette";
import { useToast } from "@/hooks/use-toast";
import {
  Building2, Users, DollarSign, Zap, Plus, TrendingUp, CheckCircle2,
  Clock, AlertCircle, MoreHorizontal, Settings, Eye, Palette, Upload, RefreshCw,
} from "lucide-react";
import { QueryErrorState } from "@/components/query-error-state";

// ─── Types ──────────────────────────────────────────────────────────────────

interface Tenant {
  id: string | number;
  name: string;
  subdomain: string;
  status: "active" | "trial" | "suspended" | "onboarding";
  plan: string;
  userCount: number;
  monthlyRevenue: number;
  aiCreditsUsed: number;
  aiCreditsLimit: number;
  onboardingStep: number;
  onboardingTotal: number;
  createdAt: string;
  lastActiveAt?: string;
}

interface ResellerAnalytics {
  totalTenants: number;
  activeTenants: number;
  trialTenants: number;
  totalUsers: number;
  totalRevenue: number;
  mrr: number;
  totalAiCreditsUsed: number;
}

interface RevenueTrendPoint {
  month: string;
  revenue: number;
  newTenants: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmtCurrency(val: number) {
  // Reseller dashboard shows compact currency in KPI cards + chart axes.
  // Use canonical usd helper with noCents to match the codebase pattern;
  // tenants list rows show MRR/total revenue at the K-tier or above so
  // sub-dollar precision isn't surfaced visually.
  return usd(val, { noCents: true });
}

const reassurance = "Your form is unchanged — try again.";

function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`bg-muted/50 rounded animate-pulse ${className}`} />;
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    active: "bg-acr-pos-soft text-acr-pos-soft-ink",
    trial: "bg-acr-accent/15 text-acr-accent",
    suspended: "bg-acr-neg-soft text-acr-neg-soft-ink",
    onboarding: "bg-acr-warn-soft text-acr-warn-soft-ink",
  };
  return (
    <span
      className={`px-2 py-0.5 rounded text-xs font-medium capitalize ${map[status] ?? "bg-muted text-muted-foreground"}`}
      aria-label={`Status: ${status}`}
    >
      {status}
    </span>
  );
}

// ─── Create Tenant Dialog ─────────────────────────────────────────────────────

function CreateTenantDialog({ onSuccess }: { onSuccess: () => void }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({
    name: "",
    subdomain: "",
    plan: "professional",
    adminEmail: "",
    adminName: "",
    notes: "",
  });
  const orgNameId = useId();
  const subdomainId = useId();
  const planId = useId();
  const adminNameId = useId();
  const adminEmailId = useId();
  const notesId = useId();

  // allow-no-invalidation: the parent's onSuccess prop invalidates /api/white-label/tenants (see dialog usage)
  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/white-label/tenants", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? "Failed to create tenant");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Tenant created", description: `${form.name} is being onboarded` });
      setOpen(false);
      setForm({ name: "", subdomain: "", plan: "professional", adminEmail: "", adminName: "", notes: "" });
      onSuccess();
    },
    onError: (e: any) =>
      toast({ title: "Couldn't create tenant", description: `${e.message}. ${reassurance}`, variant: "destructive" }),
  });

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (createMutation.isPending || !form.name || !form.subdomain || !form.adminEmail) return;
    createMutation.mutate();
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm"><Plus className="w-4 h-4 mr-1" aria-hidden="true" /> New tenant</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>Create new tenant</DialogTitle></DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4 pt-2">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor={orgNameId}>Organization name</Label>
              <Input
                id={orgNameId}
                placeholder="Acme Realty"
                value={form.name}
                onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                autoCapitalize="words"
                autoComplete="organization"
              />
            </div>
            <div>
              <Label htmlFor={subdomainId}>Subdomain</Label>
              <Input
                id={subdomainId}
                placeholder="acme-realty"
                value={form.subdomain}
                onChange={e => setForm(f => ({ ...f, subdomain: e.target.value.toLowerCase().replace(/\s+/g, "-") }))}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono"
              />
            </div>
          </div>
          <div>
            <Label htmlFor={planId}>Plan</Label>
            <Select value={form.plan} onValueChange={v => setForm(f => ({ ...f, plan: v }))}>
              <SelectTrigger id={planId}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="starter">Starter</SelectItem>
                <SelectItem value="professional">Professional</SelectItem>
                <SelectItem value="enterprise">Enterprise</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor={adminNameId}>Admin name</Label>
              <Input
                id={adminNameId}
                placeholder="Jane Smith"
                value={form.adminName}
                onChange={e => setForm(f => ({ ...f, adminName: e.target.value }))}
                autoCapitalize="words"
              />
            </div>
            <div>
              <Label htmlFor={adminEmailId}>Admin email</Label>
              <Input
                id={adminEmailId}
                type="email"
                inputMode="email"
                placeholder="jane@acme.com"
                value={form.adminEmail}
                onChange={e => setForm(f => ({ ...f, adminEmail: e.target.value }))}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
          </div>
          <div>
            <Label htmlFor={notesId}>Notes (optional)</Label>
            <Textarea
              id={notesId}
              placeholder="Special requirements…"
              value={form.notes}
              onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
              rows={2}
              autoCapitalize="sentences"
            />
          </div>
          <Button
            type="submit"
            className="w-full"
            disabled={createMutation.isPending || !form.name || !form.subdomain || !form.adminEmail}
          >
            {createMutation.isPending ? "Creating…" : "Create tenant"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ─── Analytics Cards ──────────────────────────────────────────────────────────

function AnalyticsCards({ analytics, loading }: { analytics: ResellerAnalytics | null; loading: boolean }) {
  const cards = [
    { label: "Total tenants", value: analytics?.totalTenants, display: "number", icon: Building2, color: "text-acr-accent" },
    { label: "Active users", value: analytics?.totalUsers, display: "number", icon: Users, color: "text-acr-pos" },
    { label: "Total revenue", value: analytics?.totalRevenue, display: "currency", icon: DollarSign, color: "text-acr-brand" },
    { label: "MRR", value: analytics?.mrr, display: "currency", icon: TrendingUp, color: "text-acr-warn" },
  ];

  return (
    <dl className="grid grid-cols-2 md:grid-cols-4 gap-4">
      {cards.map(card => (
        <Card key={card.label}>
          <CardContent className="p-4">
            <div className="flex items-center justify-between mb-1">
              <dt className="text-sm text-muted-foreground">{card.label}</dt>
              <card.icon className={`w-4 h-4 ${card.color}`} aria-hidden="true" />
            </div>
            {loading ? (
              <Skeleton className="h-7 w-20 mt-1" />
            ) : (
              <dd className="text-2xl font-bold tabular-nums">
                {card.display === "currency"
                  ? fmtCurrency(card.value ?? 0)
                  : (card.value ?? 0).toLocaleString()}
              </dd>
            )}
          </CardContent>
        </Card>
      ))}
    </dl>
  );
}

// ─── Tenant Table ─────────────────────────────────────────────────────────────

function TenantTable({ tenants, loading }: { tenants: Tenant[]; loading: boolean }) {
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const filterId = useId();

  const filtered = statusFilter && statusFilter !== "all"
    ? tenants.filter(t => t.status === statusFilter)
    : tenants;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <div className="w-44">
          <Label htmlFor={filterId} className="sr-only">Filter tenants by status</Label>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger id={filterId} className="h-8"><SelectValue placeholder="All statuses" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="active">Active</SelectItem>
              <SelectItem value="trial">Trial</SelectItem>
              <SelectItem value="onboarding">Onboarding</SelectItem>
              <SelectItem value="suspended">Suspended</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <p className="text-xs text-muted-foreground ml-auto tabular-nums" aria-live="polite">
          {filtered.length} tenant{filtered.length === 1 ? "" : "s"}
        </p>
      </div>

      {loading ? (
        <div className="space-y-2" role="status" aria-label="Loading tenants">{[1,2,3,4,5].map(i => <Skeleton key={i} className="h-14" />)}</div>
      ) : filtered.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <Building2 className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
            <p className="text-muted-foreground">No tenants found</p>
          </CardContent>
        </Card>
      ) : (
        <div className="rounded-md border" role="region" aria-label="Tenants" tabIndex={0}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Tenant</TableHead>
                <TableHead scope="col">Status</TableHead>
                <TableHead scope="col">Plan</TableHead>
                <TableHead scope="col">Users</TableHead>
                <TableHead scope="col">Revenue</TableHead>
                <TableHead scope="col">AI credits</TableHead>
                <TableHead scope="col">Onboarding</TableHead>
                <TableHead scope="col">Last active</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map(tenant => {
                const creditsPct = (tenant.aiCreditsUsed / Math.max(tenant.aiCreditsLimit, 1)) * 100;
                const onboardingPct = (tenant.onboardingStep / Math.max(tenant.onboardingTotal, 1)) * 100;
                return (
                  <TableRow key={tenant.id}>
                    <TableCell scope="row">
                      <p className="font-medium text-sm">{tenant.name}</p>
                      <p className="text-xs text-muted-foreground font-mono">{tenant.subdomain}</p>
                    </TableCell>
                    <TableCell><StatusBadge status={tenant.status} /></TableCell>
                    <TableCell>
                      <Badge variant="outline" className="text-xs capitalize" aria-label={`Plan: ${tenant.plan}`}>{tenant.plan}</Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <Users className="w-3 h-3 text-muted-foreground" aria-hidden="true" />
                        <span className="text-sm tabular-nums" aria-label={`${tenant.userCount} active users`}>{tenant.userCount}</span>
                      </div>
                    </TableCell>
                    <TableCell className="font-semibold tabular-nums">{fmtCurrency(tenant.monthlyRevenue)}/mo</TableCell>
                    <TableCell>
                      <div className="space-y-1">
                        <div className="flex justify-between text-xs tabular-nums">
                          <span>{tenant.aiCreditsUsed.toLocaleString()}</span>
                          <span className="text-muted-foreground">/ {tenant.aiCreditsLimit.toLocaleString()}</span>
                        </div>
                        <Progress
                          value={creditsPct}
                          className="h-1.5"
                          role="progressbar"
                          aria-valuenow={Math.round(creditsPct)}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label={`${tenant.name} AI credit usage`}
                        />
                      </div>
                    </TableCell>
                    <TableCell>
                      {tenant.status === "onboarding" ? (
                        <div className="space-y-1">
                          <div className="flex justify-between text-xs tabular-nums">
                            <span>Step {tenant.onboardingStep} / {tenant.onboardingTotal}</span>
                          </div>
                          <Progress
                            value={onboardingPct}
                            className="h-1.5"
                            role="progressbar"
                            aria-valuenow={Math.round(onboardingPct)}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`${tenant.name} onboarding progress`}
                          />
                        </div>
                      ) : (
                        <CheckCircle2 className="w-4 h-4 text-acr-pos" aria-label="Onboarding complete" />
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {tenant.lastActiveAt
                        ? <time dateTime={tenant.lastActiveAt}>{formatDate(tenant.lastActiveAt)}</time>
                        : "Never"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

// ─── Revenue Trend Chart ──────────────────────────────────────────────────────

function RevenueTrendChart({ data, loading }: { data: RevenueTrendPoint[]; loading: boolean }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <TrendingUp className="w-4 h-4 text-primary" aria-hidden="true" /> Revenue trend
        </CardTitle>
      </CardHeader>
      <CardContent>
        {loading ? (
          <Skeleton className="h-48" />
        ) : data.length === 0 ? (
          <div className="h-48 flex items-center justify-center text-muted-foreground text-sm">
            No revenue data yet
          </div>
        ) : (
          <div
            role="img"
            aria-label={`Revenue and new-tenant trend over ${data.length} months. Latest month revenue ${fmtCurrency(data[data.length - 1]?.revenue ?? 0)}, ${data[data.length - 1]?.newTenants ?? 0} new tenants.`}
          >
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={data} margin={{ top: 5, right: 20, left: 10, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                <YAxis yAxisId="rev" tickFormatter={v => fmtCurrency(v)} tick={{ fontSize: 11 }} width={60} />
                <YAxis yAxisId="ten" orientation="right" tick={{ fontSize: 11 }} width={40} />
                <Tooltip formatter={((val: number, name: string) =>
                  name === "Revenue" ? fmtCurrency(val) : val
                ) as any} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line yAxisId="rev" type="monotone" dataKey="revenue" name="Revenue" stroke={chartColor(0)} strokeWidth={2} dot={{ r: 3 }} />
                <Line yAxisId="ten" type="monotone" dataKey="newTenants" name="New tenants" stroke={chartColor(1)} strokeWidth={2} dot={{ r: 3 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Usage Breakdown ──────────────────────────────────────────────────────────

function UsageBreakdown({ tenants }: { tenants: Tenant[] }) {
  const data = tenants
    .filter(t => t.aiCreditsUsed > 0)
    .sort((a, b) => b.aiCreditsUsed - a.aiCreditsUsed)
    .slice(0, 10)
    .map(t => ({ name: t.name.length > 18 ? t.name.slice(0, 16) + "…" : t.name, credits: t.aiCreditsUsed }));

  if (data.length === 0) return null;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <Zap className="w-4 h-4 text-primary" aria-hidden="true" /> AI credits usage by tenant
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div
          role="img"
          aria-label={`Top ${data.length} tenants by AI credit usage: ${data.slice(0, 3).map(d => `${d.name} ${d.credits.toLocaleString()} credits`).join(", ")}${data.length > 3 ? "…" : ""}`}
        >
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={data} layout="vertical" margin={{ top: 5, right: 20, left: 10, bottom: 5 }}>
              <CartesianGrid strokeDasharray="3 3" className="opacity-30" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 11 }} />
              <YAxis dataKey="name" type="category" tick={{ fontSize: 11 }} width={120} />
              <Tooltip formatter={((val: number) => [val.toLocaleString(), "Credits"]) as any} />
              <Bar dataKey="credits" name="AI credits" fill={chartColor(2)} radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}

// ─── White-Label Customization Panel ─────────────────────────────────────────

// Self-hosted only — no runtime Google Fonts CDN per design-system §0.1.
// Resellers pick from the same curated pairings as the main app (§4.1);
// arbitrary font picking is forbidden by the brief ("never let users pick
// fonts à-la-carte"). Each option maps to a self-hosted face in
// client/public/fonts via @font-face in client/src/fonts.css.
const FONT_OPTIONS = [
  { label: "Inter",            value: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif" },
  { label: "Inter Tight",      value: "'Inter Tight', -apple-system, BlinkMacSystemFont, sans-serif" },
  { label: "Fraunces",         value: "'Fraunces', Georgia, serif" },
  { label: "Source Serif",     value: "'Source Serif 4', Georgia, serif" },
  { label: "Newsreader",       value: "'Newsreader', Georgia, serif" },
];

function WhiteLabelPanel() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [branding, setBranding] = useState({
    brandName: "My Brand",
    logoUrl: "",
    primaryColor: "#2563eb",
    accentColor: "#16a34a",
    fontFamily: "Inter, sans-serif",
    supportEmail: "",
    footerText: "Powered by AcreOS",
  });
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [preview, setPreview] = useState(false);

  // White-label fonts are all self-hosted (see fonts.css) — no runtime load.
  const saveMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/white-label/branding", {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(branding),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? "Save failed");
      return res.json();
    },
    onSuccess: () => {
      // useBrandName reads /api/white-label/config — the saved branding
      // must reach the live chrome without a reload.
      queryClient.invalidateQueries({ queryKey: ["/api/white-label/config"] });
      toast({ title: "Branding saved", description: "Your white-label settings have been updated." });
    },
    onError: (e: any) =>
      toast({ title: "Couldn't save branding", description: `${e.message}. ${reassurance}`, variant: "destructive" }),
  });

  const set = (k: keyof typeof branding) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setBranding((b) => ({ ...b, [k]: e.target.value }));

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      {/* Controls */}
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Palette className="w-4 h-4 text-primary" /> Branding & Appearance
            </CardTitle>
            <CardDescription>Customize your tenant-facing brand</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <Label htmlFor="brand-name">Brand Name</Label>
              <Input id="brand-name" value={branding.brandName} onChange={set("brandName")} placeholder="My Real Estate Co" />
            </div>

            <div>
              <Label htmlFor="brand-logo-url">Logo URL</Label>
              <div className="flex gap-2">
                <Input id="brand-logo-url" value={branding.logoUrl} onChange={set("logoUrl")} placeholder="https://…/logo.png" />
                <Button variant="outline" size="sm" className="shrink-0">
                  <Upload className="w-4 h-4 mr-1" /> Upload
                </Button>
              </div>
              {branding.logoUrl && (
                <img src={branding.logoUrl} alt="Logo preview" className="mt-2 h-10 object-contain rounded border p-1" />
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Primary Color</Label>
                <div className="flex items-center gap-2 mt-1">
                  <input
                    type="color"
                    value={branding.primaryColor}
                    onChange={(e) => setBranding((b) => ({ ...b, primaryColor: e.target.value }))}
                    className="w-10 h-8 rounded cursor-pointer border"
                  />
                  <Input
                    aria-label="Primary colour hex value"
                    value={branding.primaryColor}
                    onChange={set("primaryColor")}
                    className="font-mono text-sm"
                    maxLength={7}
                  />
                </div>
              </div>
              <div>
                <Label>Accent Color</Label>
                <div className="flex items-center gap-2 mt-1">
                  <input
                    type="color"
                    value={branding.accentColor}
                    onChange={(e) => setBranding((b) => ({ ...b, accentColor: e.target.value }))}
                    className="w-10 h-8 rounded cursor-pointer border"
                  />
                  <Input
                    aria-label="Accent colour hex value"
                    value={branding.accentColor}
                    onChange={set("accentColor")}
                    className="font-mono text-sm"
                    maxLength={7}
                  />
                </div>
              </div>
            </div>

            <div>
              <Label htmlFor="branding-font-family">Font family</Label>
              <Select value={branding.fontFamily} onValueChange={(v) => setBranding((b) => ({ ...b, fontFamily: v }))}>
                <SelectTrigger id="branding-font-family"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {FONT_OPTIONS.map((f) => (
                    <SelectItem key={f.value} value={f.value} style={{ fontFamily: f.value }}>
                      {f.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label htmlFor="branding-support-email">Support email</Label>
              <Input
                id="branding-support-email"
                type="email"
                inputMode="email"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="email"
                value={branding.supportEmail}
                onChange={set("supportEmail")}
                placeholder="support@mybrand.com"
              />
            </div>

            <div>
              <Label htmlFor="branding-footer-text">Footer text</Label>
              <Input
                id="branding-footer-text"
                value={branding.footerText}
                onChange={set("footerText")}
                placeholder="Powered by MyBrand"
              />
            </div>

            <div className="flex gap-2 pt-2">
              <Button onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending} className="flex-1">
                {saveMutation.isPending ? "Saving…" : "Save branding"}
              </Button>
              <Button variant="outline" onClick={() => setPreview((p) => !p)}>
                <Eye className="w-4 h-4 mr-1" aria-hidden="true" /> {preview ? "Hide" : "Preview"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Live Preview */}
      {preview && (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Live Preview</CardTitle>
            </CardHeader>
            <CardContent>
              <div
                className="rounded-card border overflow-hidden"
                style={{ fontFamily: branding.fontFamily }}
              >
                {/* Mock navigation bar */}
                <div
                  className="flex items-center gap-3 px-4 py-3"
                  style={{ backgroundColor: branding.primaryColor }}
                >
                  {branding.logoUrl ? (
                    <img src={branding.logoUrl} alt="Logo" className="h-7 object-contain" />
                  ) : (
                    <div className="text-white font-bold text-lg">{branding.brandName}</div>
                  )}
                  <span className="text-white/80 text-sm ml-auto">Dashboard</span>
                </div>

                {/* Mock content area */}
                <div className="p-4 bg-white space-y-3">
                  <div className="flex items-center gap-2">
                    <div
                      className="w-8 h-8 rounded-full flex items-center justify-center text-white text-xs font-bold"
                      style={{ backgroundColor: branding.primaryColor }}
                    >
                      A
                    </div>
                    <div>
                      <p className="text-sm font-semibold">{branding.brandName} Platform</p>
                      <p className="text-xs text-muted-foreground">Real Estate Suite</p>
                    </div>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-hidden="true"
                      className="ml-auto text-xs text-white px-3 py-1.5 rounded font-medium pointer-events-none"
                      style={{ backgroundColor: branding.accentColor }}
                    >
                      Get Started
                    </button>
                  </div>
                  <div className="h-px bg-muted" />
                  <p className="text-xs text-muted-foreground">{branding.footerText}</p>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function ResellerDashboardPage() {
  useDocumentTitle("Reseller dashboard");
  const queryClient = useQueryClient();

  const { data: analyticsData, isLoading: analyticsLoading, isError: analyticsError, error: analyticsErr, refetch: refetchAnalytics, isRefetching: analyticsRefetching } = useQuery({
    queryKey: ["/api/white-label/analytics"],
    queryFn: async () => {
      const res = await fetch("/api/white-label/analytics", { credentials: "include" });
      return res.json();
    },
  });

  const { data: tenantsData, isLoading: tenantsLoading } = useQuery({
    queryKey: ["/api/white-label/tenants"],
    queryFn: async () => {
      const res = await fetch("/api/white-label/tenants?limit=100", { credentials: "include" });
      return res.json();
    },
  });

  const { data: trendData, isLoading: trendLoading } = useQuery({
    queryKey: ["/api/white-label/revenue-trend"],
    queryFn: async () => {
      const res = await fetch("/api/white-label/revenue-trend", { credentials: "include" });
      return res.json();
    },
  });

  const analytics: ResellerAnalytics | null = analyticsData?.analytics ?? null;
  const tenants: Tenant[] = tenantsData?.tenants ?? [];
  const revenueTrend: RevenueTrendPoint[] = trendData?.trend ?? [];

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <Building2 className="w-7 h-7 text-primary" aria-hidden="true" /> Reseller dashboard
          </h1>
          <p className="text-muted-foreground mt-1">
            Tenant management, usage analytics, and white-label configuration
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => {
            queryClient.invalidateQueries({ queryKey: ["/api/white-label/tenants"] });
            queryClient.invalidateQueries({ queryKey: ["/api/white-label/analytics"] });
          }}>
            <RefreshCw className="w-4 h-4 mr-1" aria-hidden="true" /> Refresh
          </Button>
          <CreateTenantDialog onSuccess={() => queryClient.invalidateQueries({ queryKey: ["/api/white-label/tenants"] })} />
        </div>
      </div>

      {/* Analytics Cards */}
      {analyticsError && (
        <QueryErrorState
          error={analyticsErr as Error}
          onRetry={() => refetchAnalytics()}
          isRetrying={analyticsRefetching}
          title="Couldn't load your reseller analytics"
          compact
          testId="reseller-analytics-error"
        />
      )}
      <AnalyticsCards analytics={analytics} loading={analyticsLoading} />

      <Tabs defaultValue="tenants">
        <TabsList>
          <TabsTrigger value="tenants">Tenants</TabsTrigger>
          <TabsTrigger value="analytics">Analytics</TabsTrigger>
          <TabsTrigger value="branding">White-label</TabsTrigger>
        </TabsList>

        <TabsContent value="tenants" className="mt-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm flex items-center gap-2">
                <Users className="w-4 h-4 text-primary" aria-hidden="true" /> Tenants
              </CardTitle>
            </CardHeader>
            <CardContent>
              <TenantTable tenants={tenants} loading={tenantsLoading} />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="analytics" className="mt-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <RevenueTrendChart data={revenueTrend} loading={trendLoading} />
            <UsageBreakdown tenants={tenants} />
          </div>
        </TabsContent>

        <TabsContent value="branding" className="mt-4">
          <WhiteLabelPanel />
        </TabsContent>
      </Tabs>
    </div>
  );
}
