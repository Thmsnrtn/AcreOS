import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const dir = "dist/founder/founder-assets";
const files = [];
const walk = (d) => {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) walk(p);
    else if (e.endsWith(".js")) files.push(p);
  }
};
walk(dir);
let total = 0, bannerBytes = 0, bangBytes = 0;
const perFile = [];
for (const f of files) {
  const code = readFileSync(f, "utf8");
  total += Buffer.byteLength(code, "utf8");
  // /*! ... */ blocks anywhere (terser-preserved legal banners)
  const bang = code.match(/\/\*![\s\S]*?\*\//g) || [];
  let bb = 0;
  for (const b of bang) bb += Buffer.byteLength(b, "utf8");
  bangBytes += bb;
  if (bb > 0) perFile.push([bb, f]);
}
console.log("DIAG_BEGIN");
console.log("FILES", files.length);
console.log("TOTAL_BYTES", total);
console.log("BANG_COMMENT_BYTES", bangBytes);
perFile.sort((a, b) => b[0] - a[0]);
for (const [bb, f] of perFile.slice(0, 20)) console.log("BANNER", bb, f);
console.log("DIAG_END");
