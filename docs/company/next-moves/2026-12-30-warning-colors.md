## 2026-12-30 — Warnings have their color again

**What was wrong.**

- About 170 warnings across the app were written with a color name that did not exist, `acr-warning`. Tailwind drops an unknown name without an error, so an insurance policy about to lapse, a tax worksheet that leaves nothing, or a refused rent-roll row looked like ordinary text.
- About 40 more used `acr-success`, which did not exist either. On the founder's Controls page, the dots that mean "running" and "ready" were invisible.
- The ring on the mail credits page, some status icons and the colors in three founder-chat charts wrapped a hex color in `hsl()`, which browsers discard.
- Two panels on the map asked for an opacity Tailwind has no step for, so they had no background over the map.

**What changed.**

- `acr-warning` and `acr-success` are now second names for the amber and green the app already uses, with the same readable text shades. No color was added or changed.
- Rarer unknown names now use the existing color they stood for. The `hsl()` wrappers are gone, and the two map panels have a background.
- A chart palette nothing used, built on names that did not exist, is removed.

**Proof.** `colorClassesExist.test.ts` runs every such class in the client through the app's own Tailwind configuration and fails on any that produces nothing. Six deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Only `acr-` colors and colors with an opacity are checked. A misspelled spacing or size class is still dropped without a word.
