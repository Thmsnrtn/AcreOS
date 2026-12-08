/**
 * A stand-in for the network under `safePinnedPost` (server/services/mail/
 * safeFetch.ts), for tests of the senders that use it.
 *
 * Mock BOTH modules in the test file:
 *
 *   vi.mock("node:http", async (o) => (await import("../helpers/pinnedNet")).mockHttpModule(await o()));
 *   vi.mock("node:https", async (o) => (await import("../helpers/pinnedNet")).mockHttpModule(await o()));
 *
 * Only a request that carries a `lookup` — which safePinnedPost always passes,
 * pinning the address it checked — is intercepted. Every other request (a
 * supertest client, say) goes to the real module.
 *
 * Each intercepted request is recorded with the address its `lookup` would
 * connect to (`connectedTo`), so a test asserts the property that matters —
 * the connection goes to the CHECKED address — and not merely that a function
 * was called. `pinnedNet.respond` decides the answer: a status (and body), a
 * hang (the request's own timeout then fires), or a connection error.
 */
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";

export interface PinnedCall {
  url: string;
  hostname: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  /** The socket timeout the request was given (ms). */
  timeoutMs: number | undefined;
  /** What the request's pinned lookup resolves the host name to. */
  connectedTo: string | null;
}

export type PinnedAnswer = { status: number; body?: string } | { hang: true } | { error: string };

export const pinnedNet = {
  calls: [] as PinnedCall[],
  respond: (async () => ({ status: 200, body: "ok" })) as (call: PinnedCall) => Promise<PinnedAnswer> | PinnedAnswer,
  reset() {
    this.calls = [];
    this.respond = async () => ({ status: 200, body: "ok" });
  },
};

function lookupOf(opts: any): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      opts.lookup(opts.hostname, {}, (err: unknown, address: string) => resolve(err ? null : address));
    } catch {
      resolve(null);
    }
  });
}

function fakeRequest(opts: any, cb: (res: any) => void) {
  const req: any = new EventEmitter();
  let destroyed = false;
  req.destroy = () => {
    destroyed = true;
    req.emit("close");
  };
  req.setTimeout = () => req;
  req.end = (body?: string | Buffer) => {
    void (async () => {
      const proto = opts.protocol ?? "https:";
      const port = opts.port && !["80", "443", 80, 443].includes(opts.port) ? `:${opts.port}` : "";
      const call: PinnedCall = {
        url: `${proto}//${opts.hostname}${port}${opts.path ?? "/"}`,
        hostname: opts.hostname,
        method: opts.method ?? "GET",
        headers: { ...(opts.headers ?? {}) },
        body: body === undefined ? "" : String(body),
        timeoutMs: opts.timeout,
        connectedTo: await lookupOf(opts),
      };
      pinnedNet.calls.push(call);
      const answer = await pinnedNet.respond(call);
      if (destroyed) return;
      if ("hang" in answer) {
        if (opts.timeout) setTimeout(() => !destroyed && req.emit("timeout"), opts.timeout);
        return;
      }
      if ("error" in answer) {
        req.emit("error", new Error(answer.error));
        req.emit("close");
        return;
      }
      const res: any = Readable.from(answer.body ? [Buffer.from(answer.body)] : []);
      res.statusCode = answer.status;
      res.headers = {};
      cb(res);
      res.on("end", () => req.emit("close"));
    })();
  };
  return req;
}

/** The node:http / node:https module with `request` intercepted for pinned requests only. */
export function mockHttpModule(actual: any) {
  const real = actual.request ?? actual.default?.request;
  const request = (...args: any[]) => {
    const opts = args[0];
    if (opts && typeof opts === "object" && !(opts instanceof URL) && typeof opts.lookup === "function") {
      return fakeRequest(opts, args[args.length - 1]);
    }
    return real(...args);
  };
  return { ...actual, request, default: { ...(actual.default ?? actual), request } };
}
