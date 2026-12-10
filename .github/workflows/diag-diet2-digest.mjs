import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
const graph = JSON.parse(readFileSync("dist/founder-chunk-graph.json", "utf8"));
const chunks = graph.chunks;
let total = 0;
const modTotals = new Map();
for (const [file, c] of Object.entries(chunks)) {
  total += c.bytes;
  for (const [mod, info] of Object.entries(c.modules ?? {})) {
    const len = typeof info === "number" ? info : (info.renderedLength ?? info.bytes ?? 0);
    modTotals.set(mod, (modTotals.get(mod) ?? 0) + len);
  }
}
let disk = 0;
const walk = (d) => {
  for (const e of readdirSync(d)) {
    const p = path.join(d, e);
    if (statSync(p).isDirectory()) walk(p);
    else if (e.endsWith(".js")) disk += statSync(p).size;
  }
};
walk("dist/founder");
console.log("DIAG_BEGIN");
console.log("TOTAL_FOUNDER_BYTES_GRAPH", total);
console.log("TOTAL_FOUNDER_BYTES_DISK", disk);
const watch = ["personaVocabulary", "nav-items", "sidebar-hidden-routes", "personaFit", "today-vertical-surfaces"];
for (const w of watch) {
  for (const [mod, len] of modTotals) {
    if (mod.includes(w)) console.log("WATCH", w, len, mod);
  }
}
const top = [...modTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
for (const [mod, len] of top) console.log("TOP", len, mod);
console.log("DIAG_END");
