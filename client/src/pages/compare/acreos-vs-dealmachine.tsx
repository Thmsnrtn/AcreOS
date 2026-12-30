/**
 * /compare/acreos-vs-dealmachine — SEO lander targeting "dealmachine
 * alternative" search intent. See ComparisonPage.tsx for scaffold notes
 * and the noindex guard that stays on until founder writes positioning.
 */

import { ComparisonPage, type ComparisonConfig } from "./ComparisonPage";

const CONFIG: ComparisonConfig = {
  slug: "acreos-vs-dealmachine",
  competitor: "DealMachine",
  h1: "RangeMeridian vs DealMachine",
  metaDescription:
    "Comparing RangeMeridian and DealMachine for Land Investors — CRM, comps, direct mail, on-demand due diligence, and note servicing in one platform.",
  matrix: [
    { capability: "Land-specific parcel intelligence", acreos: true, competitor: null },
    { capability: "Driving-for-dollars list capture", acreos: null, competitor: null },
    { capability: "Built-in direct mail (yellow letters)", acreos: true, competitor: null },
    { capability: "AI-drafted seller replies", acreos: true, competitor: null },
    { capability: "Seller-financed note servicing", acreos: true, competitor: null },
    { capability: "Subdivision + lot-pricing tooling", acreos: true, competitor: null },
    { capability: "Pipeline + deal close workflow", acreos: true, competitor: null },
    {
      capability: "Free tier",
      acreos: true,
      competitor: null,
      note: "RangeMeridian has a capped free evaluation tier: a lead CRM you fill by importing your own list as a CSV.",
    },
  ],
};

export default function AcreosVsDealmachinePage() {
  return <ComparisonPage config={CONFIG} />;
}
