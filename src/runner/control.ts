// A second small server for this computer only: the agents' hooks, `rocket-runner delegate`, and the owner's own commands.
// It is on a port of its own so that a tunnel to the connector never reaches it.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { errorText, isObject, randomToken } from "../util.ts";
import type { JobManager } from "./manager.ts";

export type AdminCall = (op: string, args: Record<string, unknown>) => Promise<unknown>;

const BODY_MAX = 5_000_000; // a hook call carries the whole file an agent is about to write

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const p of req as AsyncIterable<Buffer>) {
    size += p.length;
    if (size > BODY_MAX) throw new Error("the request is too large");
    parts.push(p);
  }
  const v: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (!isObject(v)) throw new Error("expected an object");
  return v;
}

export class Control {
  private readonly file: string;
  private readonly token = randomToken("");
  private readonly server: Server;
  private readonly manager: JobManager | null;
  private readonly admin: AdminCall;

  constructor(home: string, manager: JobManager | null, admin: AdminCall) {
    this.file = join(home, "control.json");
    this.manager = manager;
    this.admin = admin;
    this.server = createServer((req, res) => {
      const send = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      this.answer(req).then((v) => send(200, v), (e) => send(400, { error: errorText(e), reason: "Blocked: the guard could not judge this call." }));
    });
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  get hookUrl(): string {
    return `http://127.0.0.1:${this.port}/hook`;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", resolve);
    });
  }

  /** Writes down where the owner's commands find this process. */
  publish(): void {
    rmSync(this.file, { force: true });
    writeFileSync(this.file, JSON.stringify({ port: this.port, token: this.token, pid: process.pid }), { mode: 0o600 });
  }

  private async answer(req: IncomingMessage): Promise<unknown> {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const path = req.url ?? "";
    if (req.method !== "POST") throw new Error("not found");
    if (path === "/hook" && this.manager) {
      const b = await body(req);
      const cwd = typeof b.cwd === "string" ? b.cwd : "";
      if (typeof b.tool_name !== "string" || !cwd) return { allow: false, reason: "Blocked: the guard could not read this call." };
      const reason = await this.manager.guard(token, b.tool_name, isObject(b.tool_input) ? b.tool_input : { command: b.tool_input }, cwd);
      return reason === null ? { allow: true } : { allow: false, reason };
    }
    if (path === "/delegate" && this.manager) {
      const b = await body(req);
      const text = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
      const id = await this.manager.delegate(token, { agent: text("agent"), title: text("title"), prompt: text("prompt"), ...(text("model") ? { model: text("model") } : {}) });
      return { id };
    }
    const op = /^\/admin\/([a-z.]+)$/.exec(path)?.[1];
    if (!op || token !== this.token) throw new Error("not found");
    return this.admin(op, await body(req));
  }

  async close(): Promise<void> {
    try {
      if ((JSON.parse(readFileSync(this.file, "utf8")) as { token: string }).token === this.token) rmSync(this.file);
    } catch {
      // never published, or already gone
    }
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }
}

/** Asks the running process to do something. Null when none is running. */
export async function askRunning(home: string, op: string, args: object = {}, timeoutMs?: number): Promise<unknown> {
  let at: { port: number; token: string };
  try {
    at = JSON.parse(readFileSync(join(home, "control.json"), "utf8")) as typeof at;
  } catch {
    return null;
  }
  let r: Response;
  try {
    r = await fetch(`http://127.0.0.1:${at.port}/admin/${op}`, { method: "POST", headers: { authorization: `Bearer ${at.token}` }, body: JSON.stringify(args), ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
  } catch {
    return null; // left behind by a process that was killed
  }
  const v = (await r.json()) as { error?: string };
  if (!r.ok) throw new Error(v.error ?? `status ${r.status}`);
  return v;
}
