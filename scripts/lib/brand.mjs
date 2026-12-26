/**
 * shared/brand.ts for the plain-node scripts that cannot import TypeScript.
 *
 * Reads the values out of the source, so a script never holds a second copy;
 * tests/unit/brandStaticFiles.test.ts holds the two equal.
 */
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../../shared/brand.ts", import.meta.url), "utf8");
const main = /^export const MAIN_DOMAIN(?:: string)? = "([^"]+)";$/m.exec(source);
if (!main) throw new Error("scripts/lib/brand.mjs: no MAIN_DOMAIN line in shared/brand.ts");

export const MAIN_DOMAIN = main[1];
export const APP_ORIGIN = `https://${MAIN_DOMAIN}`;
