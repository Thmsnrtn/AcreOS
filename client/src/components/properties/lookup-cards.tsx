/**
 * The property facts a lookup answers about one point, drawn the same way on
 * the Intelligence tab and the sample parcel.
 *
 * Each card says what the source was asked. The pin is on public land or it
 * isn't; a wetland is mapped at the pin or it isn't. A source that didn't
 * answer reads "Not checked". Until 2026-12-31 it read "No".
 */
import type { ReactNode } from "react";
import { AlertCircle, Car, Factory, Shield, TreePine } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import type { EnrichmentData } from "@/components/property-enrichment-widget";
import { formatDate } from "@/lib/format";
import { lookupNames } from "@/lib/property-lookups";
import { hazardRisk, missingReadingsLine } from "@shared/property/hazardRisk";

type Section<K extends keyof EnrichmentData> = NonNullable<EnrichmentData[K]>;
const NOT_CHECKED = "Not checked";

function LookupCard({ id, icon, title, children }: { id: string; icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <Card data-testid={id}>
      <CardContent className="p-4">
        <div className="flex items-center gap-2 mb-3">
          {icon}
          <h4 className="font-semibold">{title}</h4>
        </div>
        <div className="space-y-2 text-sm">{children}</div>
      </CardContent>
    </Card>
  );
}

function Row({ label, id, children }: { label: string; id?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3" data-testid={id}>
      <span className="text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }) => <p className="text-xs text-muted-foreground">{children}</p>;

export function RiskScoreCard({ hazards }: { hazards: EnrichmentData["hazards"] }) {
  const risk = hazardRisk(hazards);
  const missing = missingReadingsLine(risk);
  const tone = risk.level === "high" ? "text-acr-neg" : risk.level === "medium" ? "text-acr-warn" : risk.level === "low" ? "text-acr-pos" : "text-muted-foreground";
  return (
    <LookupCard id="card-scores" icon={<Shield className="w-4 h-4 text-primary" aria-hidden="true" />} title="Hazard risk score">
      <p className={`font-bold text-xl ${tone}`} data-testid="score-risk-value">
        {risk.score ?? "Unknown"}
        {risk.score !== null && <span className="text-sm font-normal text-muted-foreground"> of 100, higher is riskier</span>}
      </p>
      {missing && <p className="text-xs text-muted-foreground" data-testid="scores-missing">{missing}</p>}
      <Note>Worked out from the flood, wetlands, earthquake and wildfire readings. Not an appraisal.</Note>
    </LookupCard>
  );
}

export function PublicLandsCard({ lands, knownOnly = false }: { lands: Section<"publicLands">; knownOnly?: boolean }) {
  const rows: Array<[string, string, boolean | null | undefined]> = [
    ["on-blm", "Bureau of Land Management", lands.onBLM],
    ["on-usfs", "National forest", lands.onUSFS],
    ["on-nps", "National park", lands.onNPS],
  ];
  return (
    <LookupCard id="card-public-lands" icon={<TreePine className="w-4 h-4 text-acr-pos" aria-hidden="true" />} title="Public land at the pin">
      {rows.filter(([, , on]) => !knownOnly || typeof on === "boolean").map(([id, label, on]) => (
        <Row key={id} id={id} label={label}>
          <span className={typeof on === "boolean" ? undefined : "text-muted-foreground"}>{typeof on === "boolean" ? (on ? "Yes" : "No") : NOT_CHECKED}</span>
        </Row>
      ))}
      <Note>Asks about the pin only. Land next door isn't checked.</Note>
    </LookupCard>
  );
}

export function HighwaysCard({ transportation }: { transportation: Section<"transportation"> }) {
  const names = transportation.highwaysWithin5Miles;
  return (
    <LookupCard id="card-transportation" icon={<Car className="w-4 h-4 text-muted-foreground" aria-hidden="true" />} title="Highways within 5 miles">
      <p data-testid="highways">{Array.isArray(names) ? (names.length > 0 ? names.join(", ") : "None found") : NOT_CHECKED}</p>
      <Note>Being near a highway doesn't show that the land has legal road access.</Note>
    </LookupCard>
  );
}

export function EpaFacilitiesCard({ epa }: { epa: Section<"epaFacilities"> }) {
  const risk = epa.riskLevel;
  const counts: Array<[string, number | undefined]> = [
    ["Superfund sites", epa.superfundCount],
    ["Air permits", epa.airPermitCount],
    ["Water permits", epa.waterPermitCount],
    ["Hazardous waste handlers", epa.hazWasteCount],
  ];
  return (
    <LookupCard id="card-epa-facilities" icon={<Factory className="w-4 h-4 text-muted-foreground" aria-hidden="true" />} title="EPA facilities nearby">
      <Row label="All facilities"><span className="font-medium tabular-nums">{epa.totalCount ?? NOT_CHECKED}</span></Row>
      {counts.filter(([, n]) => (n ?? 0) > 0).map(([label, n]) => (
        <Row key={label} label={label}><span className="tabular-nums">{n}</span></Row>
      ))}
      <Row label="Risk level">
        <Badge variant={risk === "high" ? "destructive" : risk === "medium" ? "secondary" : "default"} className="capitalize">{risk || "Unknown"}</Badge>
      </Row>
      <Note>
        {epa.searchRadiusMiles ? `Within ${epa.searchRadiusMiles} miles. ` : ""}From the EPA facility registry. A permit isn't a violation.
      </Note>
    </LookupCard>
  );
}

/** What the wetlands lookup said about the one point it was asked about. */
export const wetlandAtPin = (present: boolean | null | undefined): string =>
  present == null ? "Unknown" : present ? "Mapped at the pin" : "None mapped at the pin";

/** The sources that gave nothing last time, and the earlier readings still shown for them. */
export function SilentSourcesCard({ data }: { data: EnrichmentData }) {
  const kept = Object.entries(data.kept ?? {});
  const silent = Object.keys(data.errors ?? {}).filter((category) => !data.kept?.[category]);
  if (kept.length === 0 && silent.length === 0) return null;
  return (
    <LookupCard id="card-errors" icon={<AlertCircle className="w-4 h-4 text-acr-warn" aria-hidden="true" />} title="Not every source answered">
      {silent.length > 0 && <p className="text-muted-foreground" data-testid="silent-sources">No answer for {lookupNames(silent)}.</p>}
      {kept.length > 0 && (
        <p className="text-muted-foreground" data-testid="kept-readings">
          Still showing an earlier reading for {kept.map(([category, at]) => `${lookupNames([category])} (${formatDate(at)})`).join(", ")}.
        </p>
      )}
    </LookupCard>
  );
}
