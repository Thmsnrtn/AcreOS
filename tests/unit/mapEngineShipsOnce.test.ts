/**
 * The map engine is downloaded once.
 *
 * MapLibre is three files: the page half, the worker half, and a shared half
 * that both import. A plain `?worker&url` import made Vite build the worker as
 * a bundle of its own, so the shared half (about 465 KB) was in the output
 * twice and everyone who opened a map downloaded it twice.
 *
 * This builds a small page that loads the real map engine, with the real build
 * settings (plugin list, chunk rules), and reads the files that come out. It
 * does not look at the config's text, so any other way of building a second
 * copy fails it too.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { build } from "vite";
import type { Rollup } from "vite";
import { buildConfig, mapWorkerSharesEnginePlugin } from "../../vite.config";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const ROOT = path.join(__dirname, "../..");
const inFile = (chunk: Rollup.OutputChunk, name: string) =>
  Object.entries(chunk.modules).some(([id, m]) => id.split("?")[0].endsWith(`/${name}`) && m.renderedLength > 0);

let dir = "";
let output: Rollup.RollupOutput["output"];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "map-once-"));
  const entry = path.join(dir, "page.ts");
  writeFileSync(
    entry,
    `import { maplibregl, contourTileUrl } from ${JSON.stringify(path.join(ROOT, "client/src/lib/map-engine.ts"))};\n` +
      `Object.assign(globalThis, { maplibregl, contourTileUrl });\n`,
  );
  const real = buildConfig("customer");
  const realOutput = real.build?.rollupOptions?.output as Rollup.OutputOptions;
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root: dir,
    publicDir: false,
    resolve: real.resolve,
    plugins: [mapWorkerSharesEnginePlugin()],
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: entry, output: { manualChunks: realOutput.manualChunks } },
    },
  });
  output = (result as Rollup.RollupOutput).output;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the map engine is in the build once", () => {
  const chunks = () => output.filter((o): o is Rollup.OutputChunk => o.type === "chunk");

  it("the real build runs the plugin that shares it, for both outputs", () => {
    for (const which of ["customer", "founder"] as const) {
      const names = (buildConfig(which).plugins ?? []).map((p) => (p as { name?: string } | null)?.name);
      expect(names).toContain(mapWorkerSharesEnginePlugin().name);
    }
  });

  it("the shared half is in exactly one file", () => {
    // A worker bundled on its own is an ASSET, not a chunk, so count its text
    // in every file that comes out. This string is part of the shared half.
    const marker = "Invalid LngLat object: (";
    const holders = output.filter((o) => {
      const text = o.type === "chunk" ? o.code : typeof o.source === "string" ? o.source : Buffer.from(o.source).toString("utf8");
      return text.includes(marker);
    });
    expect(holders.map((o) => o.fileName)).toHaveLength(1);
    expect(chunks().filter((c) => inFile(c, "maplibre-gl-shared.mjs"))).toHaveLength(1);
  });

  it("the worker is its own file, loads the shared half and nothing of the page", () => {
    const worker = chunks().filter((c) => inFile(c, "maplibre-gl-worker.mjs"));
    expect(worker).toHaveLength(1);
    const shared = chunks().find((c) => inFile(c, "maplibre-gl-shared.mjs"))!;
    expect(worker[0].fileName).not.toBe(shared.fileName);
    expect(worker[0].imports).toEqual([shared.fileName]);
    // Everything the worker pulls in is MapLibre's own: page code in a worker
    // fails on `document` and leaves every map blank.
    expect(shared.imports).toEqual([]);
    for (const id of Object.keys(shared.modules)) expect(id).toMatch(/\/maplibre-gl\/dist\/maplibre-gl-shared\.mjs$/);
  });

  it("the page names the worker file that was built", () => {
    const worker = chunks().find((c) => inFile(c, "maplibre-gl-worker.mjs"))!;
    const engine = chunks().find((c) => inFile(c, "map-engine.ts"))!;
    // mapEngineMapLibre.test.ts pins that this address goes to setWorkerUrl.
    expect(engine.code).toContain(`new URL("${path.basename(worker.fileName)}", import.meta.url)`);
  });

  it("the contour code is not loaded with the map", () => {
    const contour = chunks().filter((c) => c.code.includes("contourProtocolUrl") && !inFile(c, "map-engine.ts"));
    expect(contour).toHaveLength(1);
    for (const c of chunks()) expect(c.imports).not.toContain(contour[0].fileName);
  });
});
