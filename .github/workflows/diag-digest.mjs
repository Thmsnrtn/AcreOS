import { readFileSync } from "node:fs";
const graph = JSON.parse(readFileSync("dist/founder-chunk-graph.json", "utf8"));
const chunks = graph.chunks;
let total = 0;
for (const c of Object.values(chunks)) total += c.bytes;
console.log("DIAG_BEGIN");
console.log("TOTAL_FOUNDER_BYTES", total);
const byChunk = Object.entries(chunks).sort((a, b) => b[1].bytes - a[1].bytes);
console.log("--- chunk totals (top 25)");
for (const [file, c] of byChunk.slice(0, 25)) console.log(c.bytes, c.name, file);
for (const target of ["costs", "founder"]) {
  const hit = byChunk.find(([, c]) => c.name === target);
  if (!hit) { console.log("--- chunk", target, "NOT FOUND"); continue; }
  const [file, c] = hit;
  console.log("--- modules of chunk", target, file, "bytes", c.bytes);
  const mods = Object.entries(c.modules).sort((a, b) => b[1] - a[1]);
  for (const [id, len] of mods) if (len >= 100) console.log(len, id);
}
console.log("--- top 60 modules across all founder chunks");
const all = [];
for (const [file, c] of Object.entries(chunks))
  for (const [id, len] of Object.entries(c.modules)) all.push([len, c.name, id]);
all.sort((a, b) => b[0] - a[0]);
for (const [len, name, id] of all.slice(0, 60)) console.log(len, name, id);
console.log("DIAG_END");
