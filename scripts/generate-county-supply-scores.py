#!/usr/bin/env python3
"""Generate server/services/countySupply/countySupplyScores.ts from the
scoring pass CSV (hidden_files/county-supply-scores-2026-12.csv).

Run once; the output module is committed. Re-run only when a new scoring
pass supersedes the 2026-12-03 one.
"""
import csv
import json
import sys

SRC = sys.argv[1]
OUT = sys.argv[2]

CLASS_MAP = {
    "Permitted": "permitted",
    "PwC": "permitted_with_conditions",
    "Prohibited": "prohibited",
    "Unresolved": "unresolved",
    "Split": "split",
}
CLASS_KEYS = ["Internal", "Display", "Redistribution", "Resale", "Lookup"]
OUT_KEYS = ["internal", "display", "redistribution", "resale", "lookup"]


def parse_classes(detail: str) -> dict:
    out = {}
    for part in detail.split(";"):
        part = part.strip()
        if not part or "=" not in part:
            continue
        k, v = part.split("=", 1)
        out[k.strip()] = CLASS_MAP[v.strip()]
    return {ok: out.get(k, "unresolved") for k, ok in zip(CLASS_KEYS, OUT_KEYS)}


rows = list(csv.DictReader(open(SRC)))
records = []
for r in rows:
    price_raw = (r["price_usd"] or "").strip()
    price = None
    if price_raw not in ("",):
        try:
            price = float(price_raw)
        except ValueError:
            price = None
    parcels_raw = (r["parcels_at_stake"] or "").replace(",", "").strip()
    parcels = int(parcels_raw) if parcels_raw.isdigit() else None
    records.append(
        {
            "county": r["county"].strip(),
            "state": r["state"].strip(),
            "tier": int(r["tier"]),
            "score": float(r["score"]),
            "classes": parse_classes(r["classes_detail"]),
            "priceUsd": price,
            "priceKind": (r["price_kind"] or "").strip() or None,
            "agreementRequired": r["agreement_required"].strip() == "Y",
            "vendor": (r["vendor"] or "").strip() or None,
            "dataForm": (r["data_form"] or "unknown").strip(),
            "determinationGrade": (r["determination_grade"] or "").strip(),
            "friction": (r["friction"] or "unknown").strip(),
            "parcels": parcels,
            "scopeNote": (r["scope_note"] or "").strip(),
            "sourcePack": (r["source_pack"] or "").strip(),
        }
    )

records.sort(key=lambda x: (x["state"], x["county"]))

header = """/**\n * County Supply Board — scored county records.\n *\n * GENERATED FILE — do not hand-edit. Source of truth: the 2026-12-03\n * scoring pass over the 1,982 dossier packs\n * (docs: hidden record county-supply-scoring-2026-12.md; the packs stay\n * the legal record — this module is the board's view over them).\n * Regenerate with scripts/generate-county-supply-scores.py when a new\n * scoring pass supersedes this one.\n *\n * Determinations are the packs' own DRAFT determinations (prepared for\n * attorney review). A tier here means \"the pack records it\", never\n * \"counsel has cleared it\".\n */\n\nexport type CountyClassPosture =\n  | \"permitted\"\n  | \"permitted_with_conditions\"\n  | \"prohibited\"\n  | \"unresolved\"\n  | \"split\";\n\nexport interface CountySupplyClasses {\n  internal: CountyClassPosture;\n  display: CountyClassPosture;\n  redistribution: CountyClassPosture;\n  resale: CountyClassPosture;\n  lookup: CountyClassPosture;\n}\n\nexport interface CountySupplyRecord {\n  /** County name as recorded in the pack (some packs squash spacing). */\n  county: string;\n  state: string;\n  /** 1 Ready · 2 Unlockable · 3 Partial · 4 Closed · 5 Unresolved. */\n  tier: 1 | 2 | 3 | 4 | 5;\n  score: number;\n  classes: CountySupplyClasses;\n  /** Verified price in USD where the pack states one; null = not quoted. */\n  priceUsd: number | null;\n  priceKind: string | null;\n  agreementRequired: boolean;\n  vendor: string | null;\n  dataForm: string;\n  determinationGrade: string;\n  friction: string;\n  parcels: number | null;\n  scopeNote: string;\n  sourcePack: string;\n}\n\nexport const COUNTY_SUPPLY_SCORES: CountySupplyRecord[] = """

with open(OUT, "w") as f:
    f.write(header)
    f.write(json.dumps(records, indent=1, ensure_ascii=False))
    f.write(";\n")

print(f"wrote {len(records)} records to {OUT}")
