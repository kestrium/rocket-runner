// Serves a web-standard fetch handler with Node's own HTTP server.
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { errorText } from "../util.ts";

export interface ServeOptions {
  port: number;
  host: string;
  /** Public host names, besides this computer's own. Any other Host is refused, which stops DNS rebinding. */
  hosts: () => string[];
  log(line: string): void;
}

const LOCAL = ["localhost", "127.0.0.1", "[::1]"];

function toRequest(req: IncomingMessage, signal: AbortSignal, host: string): Request {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
  const body = req.method === "GET" || req.method === "HEAD" ? null : (Readable.toWeb(req) as ReadableStream);
  return new Request(`http://${host}${req.url}`, { method: req.method!, headers, body, signal, ...(body ? { duplex: "half" } : {}) } as RequestInit);
}

export async function serve(handler: (r: Request) => Promise<Response>, o: ServeOptions): Promise<{ port: number; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const host = req.headers.host ?? "";
    const name = host.replace(/:\d+$/, "").toLowerCase();
    if (!LOCAL.includes(name) && !o.hosts().includes(name)) return void res.writeHead(421).end("this address is not configured; set publicUrl\n");
    if (!req.url?.startsWith("/")) return void res.writeHead(400).end();
    void (async () => {
      try {
        const r = await handler(toRequest(req, gone.signal, host));
        const headers: Record<string, string | string[]> = Object.fromEntries(r.headers);
        const cookies = r.headers.getSetCookie();
        if (cookies.length) headers["set-cookie"] = cookies;
        res.writeHead(r.status, headers).end(Buffer.from(await r.arrayBuffer()));
      } catch (e) {
        o.log(errorText(e));
        if (!res.headersSent) res.writeHead(400);
        res.end();
      }
    })();
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
