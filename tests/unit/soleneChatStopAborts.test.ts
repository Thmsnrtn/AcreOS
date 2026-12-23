/**
 * The founder presses Stop, or closes the tab, while an answer streams: the AI
 * call behind it is aborted. A real HTTP connection is opened and dropped.
 */
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ signals: [] as AbortSignal[], finish: false }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => { req.user = { id: "f1" }; n(); },
  requireFounder: (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/services/solene/conversationStore", () => ({}));
vi.mock("../../server/services/solene/chat/toolExecutor", () => ({}));
vi.mock("../../server/services/solene/chat/turnRunner", () => ({
  runTurn: async function* (_input: unknown, signal: AbortSignal) {
    h.signals.push(signal);
    yield { type: "text_delta", data: { text: "Working" } };
    if (!h.finish) await new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve()); setTimeout(resolve, 3000); });
    yield { type: "turn_done", data: {} };
  },
}));

let server: http.Server;
beforeAll(async () => {
  const mod = await import("../../server/routes-solene-chat");
  const register = Object.values(mod).find((v): v is (a: express.Express) => void => typeof v === "function" && /^register/.test(v.name))!;
  const app = express();
  app.use(express.json());
  register(app);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
});
afterAll(() => new Promise((r) => server.close(r)));

function ask(onFirstChunk: (req: http.ClientRequest) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ userMessage: [{ type: "text", text: "hi" }] });
    const req = http.request({
      port: (server.address() as AddressInfo).port, method: "POST", path: "/api/founder/solene-chat/conversations/1/messages",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      expect(res.statusCode).toBe(200);
      res.once("data", () => onFirstChunk(req));
      res.on("close", resolve);
      res.on("error", () => resolve());
      res.resume();
    });
    req.on("error", (e: NodeJS.ErrnoException) => (e.code === "ECONNRESET" ? resolve() : reject(e)));
    req.end(body);
  });
}

it("dropping the connection aborts the AI call", async () => {
  await ask((req) => req.destroy());
  await vi.waitFor(() => expect(h.signals[0].aborted).toBe(true), { timeout: 1500 });
});

it("an answer that finishes is not aborted", async () => {
  h.finish = true;
  await ask(() => undefined);
  await new Promise((r) => setTimeout(r, 50));
  expect(h.signals[1].aborted).toBe(false);
});
