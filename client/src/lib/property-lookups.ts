/** Plain names for the property lookups, keyed as the server keys them. */
const NAMES: Record<string, string> = {
  flood_zone: "flood zone",
  wetlands: "wetlands",
  soil: "soil",
  environmental: "Superfund sites",
  demographics: "area demographics",
  public_lands: "public land",
  transportation: "highways",
  elevation: "elevation",
  climate: "climate",
  agricultural_values: "farmland values",
  land_cover: "land cover",
  cropland: "crops",
  epa_frs: "EPA facilities",
  plss: "section, township and range",
  watershed: "watershed",
  fema_nri: "FEMA county ratings",
  wildfire_hazard: "wildfire",
  broadband: "broadband",
  usda_clu: "farm records",
};

export const lookupNames = (categories: string[]): string =>
  categories.map((category) => NAMES[category] ?? category.replace(/_/g, " ")).join(", ");

/** What to say after a refresh. A run where some sources stayed silent isn't plain success. */
export function refreshWords(result: { errors?: Record<string, string>; kept?: Record<string, string> } | null | undefined): { title: string; description: string } {
  const silent = Object.keys(result?.errors ?? {});
  if (silent.length === 0) return { title: "Property facts updated", description: "Every source answered." };
  const kept = Object.keys(result?.kept ?? {}).length > 0 ? " Earlier readings were kept where there were any." : "";
  return { title: "Some sources didn't answer", description: `No answer for ${lookupNames(silent)}.${kept}` };
}
