/**
 * Links pointed at an address we had not confirmed. The site's own address now
 * comes from one place (`publicSiteUrl` / `publicSiteHosts`): the configured
 * one, else the confirmed fallback. This drives the readers, and reads every
 * string the server and the client can print for an AcreOS address under any
 * other ending.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publicSiteHosts, publicSiteUrl } from "../../server/services/autopilot/searchEngineSubmit";
import { screenForPublish } from "../../server/services/autopilot/publishArtifact";
import { listServerSources, REPO_ROOT, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const configure = (app?: string, publicApp?: string) => {
  vi.stubEnv("APP_URL", app ?? "");
  vi.stubEnv("PUBLIC_APP_URL", publicApp ?? "");
};
afterEach(() => vi.unstubAllEnvs());

describe("the site's own address has one source", () => {
  it("is the configured address, and the confirmed one when none is set", () => {
    configure();
    expect(publicSiteUrl()).toBe("https://acreos.io");
    expect(publicSiteHosts()).toEqual(["acreos.io", "www.acreos.io", "app.acreos.io"]);
    configure("https://app.example.org/");
    expect(publicSiteUrl()).toBe("https://app.example.org");
    expect(publicSiteHosts()).toEqual(["example.org", "www.example.org", "app.example.org"]);
    configure("not a url");
    expect(publicSiteHosts()).toEqual(["acreos.io", "www.acreos.io", "app.acreos.io"]);
  });

  it("the publish gate lets a page link to that site and to no other", () => {
    const refused = (href: string) =>
      screenForPublish({ subject: "x", htmlBody: `<p><a href="${href}">a</a></p><p>For informational purposes only; not legal or investment advice. Verify independently.</p>` })
        .violations.some((v) => v.code === "external_link");
    configure();
    expect(refused("https://app.acreos.io/x")).toBe(false);
    expect(refused("https://acreos.example/x")).toBe(true);
    expect(refused("https://acreos.io.example.net/x")).toBe(true);
    configure("https://app.example.org");
    expect(refused("https://www.example.org/x")).toBe(false);
    expect(refused("https://acreos.io/x")).toBe(true);
  });
});

/** Strings, template text and JSX text: what can be printed. A comment never is. */
function strayAddresses(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)) {
      for (const m of n.text.matchAll(/\bacreos\.(com|net|org|co|app|ai|dev|us)\b/gi)) out.push(`${file}: ${m[0]}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

it("no server or client string prints an address other than the confirmed one", () => {
  const client = listServerSources(path.join(REPO_ROOT, "client/src"));
  const shared = listServerSources(path.join(REPO_ROOT, "shared"));
  const server = listServerSources();
  expect(server.length).toBeGreaterThan(800);
  expect(client.length).toBeGreaterThan(500);
  expect(shared.length).toBeGreaterThan(100);
  expect([...server, ...client, ...shared].flatMap((p) => strayAddresses(rel(p), fs.readFileSync(p, "utf8")))).toEqual([]);
  // The reader sees each shape it relies on, and skips a comment.
  expect(strayAddresses("f.tsx", "const a = 'https://acreos.net'; const b = `${x}.acreos.org/y`; const c = <p>mail us at hi@acreos.net</p>; // acreos.net")).toHaveLength(3);
});
