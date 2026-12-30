/**
 * 2026-12-28: .dockerignore left client/public/images out of the build, so on
 * the deployed site every picture in it (the logo's name, the email logo, the
 * link-preview card, the sign-in photo) came back as the HTML shell with a
 * 200. Tests read the files from the repo and saw nothing wrong.
 *
 * So this checks what reaches the server: no file the app is built from is
 * left out, every picture the code names exists, and a missing one is a 404.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import request from "supertest";
import { serveStatic } from "../../server/static";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function filesUnder(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    return e.isDirectory() ? filesUnder(rel) : [rel];
  });
}

/** One .dockerignore line as Docker reads it: anchored at the root, and a match on a folder covers what is in it. */
function ruleRegex(pattern: string): RegExp {
  const body = pattern
    .replace(/^\/+|\/+$/g, "")
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => {
      if (part === "**/") return "(?:[^/]+/)*";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      if (part === "?") return "[^/]";
      return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${body}(?:/|$)`);
}

/** The last matching rule wins; `!` puts a file back. */
function leftOutBy(ignoreFile: string): (file: string) => boolean {
  const rules = ignoreFile
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => ({ keep: l.startsWith("!"), re: ruleRegex(l.replace(/^!/, "")) }));
  return (file) => {
    let out = false;
    for (const r of rules) if (r.re.test(file)) out = !r.keep;
    return out;
  };
}

describe("what is deployed", () => {
  it("reads .dockerignore the way Docker does", () => {
    const out = leftOutBy("# note\ndocs/\nclient/public/images/\n*.log\n**/*.bak\nkeep\n!keep/this.ts\n");
    expect(out("docs/a/b.md")).toBe(true);
    expect(out("client/public/images/brand-logo.svg")).toBe(true);
    expect(out("app.log")).toBe(true);
    expect(out("server/app.log")).toBe(false);
    expect(out("server/deep/x.bak")).toBe(true);
    expect(out("keep/that.ts")).toBe(true);
    expect(out("keep/this.ts")).toBe(false);
    expect(out("client/docs/a.md")).toBe(false);
  });

  it("no file the app is built from is left out", () => {
    const out = leftOutBy(read(".dockerignore"));
    expect(out("docs/README.md")).toBe(true);
    for (const [dir, floor] of [["client/public", 60], ["client/src", 1000], ["server", 1000], ["shared", 200]] as const) {
      const files = filesUnder(dir);
      expect(files.length, dir).toBeGreaterThan(floor);
      expect(files.filter(out), dir).toEqual([]);
    }
  });

  it("every /images/ picture the code names is there", () => {
    const named = new Map<string, string>();
    for (const dir of ["client/src", "server", "shared"]) {
      for (const f of filesUnder(dir).filter((x) => /\.(tsx?|css|html)$/.test(x))) {
        for (const m of read(f).matchAll(/\/images\/[\w-]+\.(?:png|jpe?g|svg|webp)/g)) named.set(m[0], f);
      }
    }
    for (const m of read("client/index.html").matchAll(/\/images\/[\w-]+\.(?:png|jpe?g|svg|webp)/g)) named.set(m[0], "client/index.html");
    for (const known of ["brand-logo.svg", "brand-logo-email.png", "brand-share.png", "brand-mark.svg"]) {
      expect([...named.keys()]).toContain(`/images/${known}`);
    }
    expect([...named].filter(([p]) => !fs.existsSync(path.join(ROOT, "client/public", p)))).toEqual([]);
  });
});

describe("how a picture is served", () => {
  let dist: string;
  let app: express.Express;
  const priorEnv = process.env.NODE_ENV;

  beforeAll(() => {
    process.env.NODE_ENV = "production"; // production cache rules; read at mount time
    dist = fs.mkdtempSync(path.join(os.tmpdir(), "deployed-pictures-"));
    fs.mkdirSync(path.join(dist, "images"));
    const write = (rel: string, body: string | Buffer) => fs.writeFileSync(path.join(dist, rel), body);
    write("index.html", "<html><head></head><body>shell</body></html>");
    write("images/brand-logo.svg", "<svg/>");
    write("images/brand-logo.svg.gz", zlib.gzipSync("<svg/>"));
    write("images/brand-share.png", "png");
    write("images/aerial.jpg", "jpg");
    write("images/lake.png", "png");
    for (const icon of ["favicon", "apple-touch-icon", "pwa-192x192", "apple-splash-750x1334"]) write(`${icon}.png`, "png");
    app = express();
    serveStatic(app, dist);
  });

  afterAll(() => {
    if (priorEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = priorEnv;
    if (dist) fs.rmSync(dist, { recursive: true, force: true });
  });

  it.each(["/images/gone.svg", "/images/gone.png", "/gone.JPG", "/favicon.ico"])("%s that isn't there is a 404, not the app", async (p) => {
    const res = await request(app).get(p);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain("shell");
  });

  it("a page address still gets the app", async () => {
    const res = await request(app).get("/images-of-land");
    expect(res.status).toBe(200);
    expect(res.text).toContain("shell");
  });

  it.each([
    ["/images/brand-logo.svg", "gzip"],
    ["/images/brand-logo.svg", "identity"],
    ["/images/brand-share.png", "identity"],
    ["/favicon.png", "gzip, br"],
    ["/apple-touch-icon.png", "identity"],
    ["/pwa-192x192.png", "identity"],
    ["/apple-splash-750x1334.png", "identity"],
  ])("%s (%s) is kept for an hour, so a new logo shows", async (p, enc) => {
    const res = await request(app).get(p).set("Accept-Encoding", enc);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^image\//);
    expect(res.headers["cache-control"]).toBe("public, max-age=3600");
  });

  it.each(["/images/aerial.jpg", "/images/lake.png"])("%s, not one of ours, keeps the long cache", async (p) => {
    const res = await request(app).get(p);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });
});
