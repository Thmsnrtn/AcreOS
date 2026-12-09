import { readFileSync } from "node:fs";
const graph = JSON.parse(readFileSync("dist/founder-chunk-graph.json", "utf8"));
const chunks = graph.chunks;
let total = 0;
for (const c of Object.values(chunks)) total += c.bytes;
console.log("DIAG_BEGIN");
console.log("TOTAL_FOUNDER_BYTES", total);
for (const [file, c] of Object.entries(chunks)) {
  console.log("CHUNK", c.bytes, c.name, file);
  const mods = Object.entries(c.modules).sort((a, b) => b[1] - a[1]);
  for (const [id, len] of mods) if (len >= 100) console.log("MOD", len, id);
}
console.log("DIAG_END");
