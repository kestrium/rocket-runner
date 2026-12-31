// The connector: one `fetch(Request)` that serves MCP to agents, sign-in and a console to the owner, and work to
// runners. It uses only web standards, so the same code runs inside the runner process, on any Node host, or in a
// Cloudflare Worker.
import { CONTRACT, EVENTS_MAX, HOLD_RE, JOBS_MAX, JOB_ID_RE } from "../contract.ts";
import type { RunnerPush } from "../contract.ts";
import { cap, errorText, isObject, sha256 } from "../util.ts";
import { VERSION } from "../version.ts";
import { ALL_SCOPES, Access, SESSION_TTL } from "./access.ts";
import type { Scope } from "./access.ts";
import type { Docs } from "./docs.ts";
import { Handoffs } from "./handoffs.ts";
import { Hub, isJob } from "./hub.ts";
import { handleMcp } from "./mcp.ts";
import { handleOAuth, resourceMetadataUrl } from "./oauth.ts";
import { consolePage, html, signInPage } from "./pages.ts";
import { INSTRUCTIONS, callTool, listTools } from "./tools.ts";
import type { ToolContext } from "./tools.ts";

export interface ConnectorOptions {
  docs: Docs;
  /** Public address without a path, such as https://rocket.example.com. A function, since a tunnel may set it later. */
  origin: () => string;
  /** SHA-256 (base64url) of the owner key. A function, since the owner may replace the key while this runs. */
  ownerKeyHash: () => string;
  /** Browser origins that may call /mcp directly. Server-side clients send no Origin header. */
  allowedOrigins?: string[];
  now?: () => number;
  log?: (line: string) => void;
}

const DEFAULT_ORIGINS = ["https://grok.com", "https://claude.ai", "https://chatgpt.com"];
const COOKIE = "rocket_session";
const MCP_MAX = 256_000;
const PUSH_MAX = 4_000_000;
const FORM_MAX = 32_000;

class TooLarge extends Error {}

export class Connector {
  readonly access: Access;
  readonly hub: Hub;
  readonly handoffs: Handoffs;
  private readonly o: ConnectorOptions;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(o: ConnectorOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.access = new Access(o.docs, this.now);
    this.hub = new Hub(o.docs, this.now);
    this.handoffs = new Handoffs(o.docs, this.now);
  }

  async load(): Promise<void> {
    await this.access.load();
    await this.hub.load();
    await this.handoffs.load();
  }

  async revoke(idOrName: string): Promise<boolean> {
    const hit = this.access.list().find((c) => c.id === idOrName || c.name === idOrName);
    if (!hit) return false;
    const done = await this.access.revoke(hit.id); // first, so that no call of its own brings the computer back
    if (hit.kind === "runner") await this.hub.forget(hit.name);
    return done;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/healthz") return new Response("ok");
      if (url.pathname === "/mcp") return await this.mcp(request);
      if (url.pathname.startsWith("/runner/")) return await this.runner(request, url);
      if (request.method === "POST") {
        const body = await readBody(request, FORM_MAX);
        request = new Request(request.url, { method: "POST", headers: request.headers, body, signal: request.signal });
      }
      if (url.pathname === "/" || url.pathname === "/console" || url.pathname.startsWith("/console/")) return await this.console(request, url);
      const r = await handleOAuth(request, url, { access: this.access, origin: this.o.origin(), isOwner: (k) => this.isOwner(k), log: this.log });
      return r ?? new Response("not found", { status: 404 });
    } catch (e) {
      if (e instanceof TooLarge) return new Response("the request is too large", { status: 413 });
      this.log(`${request.method} ${url.pathname}: ${errorText(e)}`);
      return new Response("something went wrong", { status: 500 });
    }
  }

  private async isOwner(key: string): Promise<boolean> {
    return key.length > 0 && (await sha256(key.trim())) === this.o.ownerKeyHash();
  }

  // ---- agents ----

  private async mcp(request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    if (origin === null) return this.answer(request);
    if (origin !== this.o.origin() && !(this.o.allowedOrigins ?? DEFAULT_ORIGINS).includes(origin)) {
      return new Response("this origin may not call the connector", { status: 403 });
    }
    // A page on an allowed site may read the answer. Its token does the rest: no cookie counts here.
    const cors = { "access-control-allow-origin": origin, vary: "origin", "access-control-expose-headers": "www-authenticate" };
    if (request.method === "OPTIONS") {
      const allow = { "access-control-allow-methods": "POST", "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name", "access-control-max-age": "600" };
      return new Response(null, { status: 204, headers: { ...cors, ...allow } });
    }
    const r = await this.answer(request);
    for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
    return r;
  }

  private async answer(request: Request): Promise<Response> {
    const token = bearer(request);
    const caller = token ? await this.access.caller(token) : null;
    if (!caller) {
      const challenge = `Bearer ${token ? 'error="invalid_token", ' : ""}resource_metadata="${resourceMetadataUrl(this.o.origin())}"`;
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json", "www-authenticate": challenge } });
    }
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const ctx: ToolContext = {
      caller, hub: this.hub, handoffs: this.handoffs, now: this.now, consoleUrl: `${this.o.origin()}/console`,
      names: () => this.access.list().filter((c) => c.kind !== "runner" && c.scopes.includes("handoff")).map((c) => c.name),
    };
    return handleMcp(request, await readBody(request, MCP_MAX), {
      info: { name: "rocket-runner", title: "Rocket", version: VERSION },
      instructions: INSTRUCTIONS,
      listTools: () => listTools(ctx),
      callTool: (name, args) => {
        this.log(`${caller.name}: ${cap(name, 40)}`);
        return callTool(ctx, name, args);
      },
    });
  }

  // ---- runners ----

  private async runner(request: Request, url: URL): Promise<Response> {
    const token = bearer(request);
    const name = token ? await this.access.runner(token) : null;
    if (!name) return new Response("unauthorized", { status: 401 });
    const version = request.headers.get("x-rocket-contract");
    if (version !== CONTRACT) return new Response(`this connector speaks runner contract ${CONTRACT}, the runner ${cap(version ?? "none", 10)}; update the older one`, { status: 426 });
    if (request.method === "GET" && url.pathname === "/runner/poll") {
      return Response.json(await this.hub.poll(name, Number(url.searchParams.get("wait") ?? 0), request.signal));
    }
    if (request.method === "POST" && url.pathname === "/runner/push") {
      const push = parsePush(await readBody(request, PUSH_MAX));
      if (!push) return new Response("bad push", { status: 400 });
      if ((await this.access.runner(token!)) !== name) return new Response("unauthorized", { status: 401 }); // revoked meanwhile
      await this.hub.push(name, push);
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }

  // ---- the owner ----

  private async console(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (path === "/") return new Response(null, { status: 302, headers: { location: "/console" } });
    const session = /(?:^|;\s*)rocket_session=([A-Za-z0-9_-]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
    const signedIn = session !== undefined && (await this.access.session(session, this.o.ownerKeyHash()));
    if (request.method === "GET") return signedIn ? this.overview() : html(signInPage());
    if (request.method !== "POST") return new Response(null, { status: 405 });
    // The cookie is SameSite=Strict already; a form from another site is refused here as well.
    const from = request.headers.get("origin");
    if (from !== this.o.origin() && from !== url.origin) return html(signInPage("That form came from another site."), 403);
    const form = new URLSearchParams(await request.text());

    if (path === "/console/sign-in") {
      if (!(await this.isOwner(form.get("owner_key") ?? ""))) {
        this.log("console: wrong owner key");
        return html(signInPage("That is not the owner key."), 403);
      }
      return this.back(cookie(await this.access.addSession(this.o.ownerKeyHash()), SESSION_TTL / 1000, this.o.origin()));
    }
    if (!signedIn) return html(signInPage("Sign in again."), 401);
    if (path === "/console/sign-out") {
      await this.access.endSession(session!);
      return this.back(cookie("", 0, this.o.origin()));
    }
    if (path === "/console/revoke") {
      await this.revoke(form.get("id") ?? "");
      return this.back();
    }
    if (path === "/console/token") {
      const name = form.get("name") ?? "";
      const scopes = form.getAll("allow_scope").filter((s): s is Scope => (ALL_SCOPES as string[]).includes(s));
      try {
        return this.overview({ secret: { name, value: await this.access.createToken(form.get("kind") === "runner" ? "runner" : "client", name, scopes) } });
      } catch (e) {
        return this.overview({ notice: errorText(e) });
      }
    }
    if (path === "/console/decide") {
      const [job, hold] = [form.get("job") ?? "", form.get("hold") ?? ""];
      if (!JOB_ID_RE.test(job) || !HOLD_RE.test(hold)) return this.overview({ notice: "That request was not valid." });
      const allow = form.get("allow") === "yes";
      const r = await this.hub.request({ op: "job.decide", jobId: job, hold, allow, by: "owner" });
      return this.overview({ notice: r.ok ? (allow ? "Approved." : "Denied.") : `Not done: ${r.error}` });
    }
    return new Response("not found", { status: 404 });
  }

  private overview(extra: { notice?: string; secret?: { name: string; value: string } } = {}): Response {
    return html(consolePage({ jobs: this.hub.jobs(), nodes: this.hub.nodeViews(), credentials: this.access.list(), ...extra }));
  }

  private back(setCookie?: string): Response {
    return new Response(null, { status: 303, headers: { location: "/console", ...(setCookie ? { "set-cookie": setCookie } : {}) } });
  }
}

function bearer(request: Request): string | null {
  return /^Bearer +([A-Za-z0-9._~+/=-]{1,512})$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
}

function cookie(value: string, maxAge: number, origin: string): string {
  return `${COOKIE}=${value}; Path=/console; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${origin.startsWith("https:") ? "; Secure" : ""}`;
}

/** The body as text. Gives up once it passes `max` bytes, without reading the rest. */
async function readBody(request: Request, max: number): Promise<string> {
  if (Number(request.headers.get("content-length") ?? 0) > max) throw new TooLarge();
  if (!request.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw new TooLarge();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** A runner is trusted with its own jobs, so this checks shape and size, not every field. */
function parsePush(text: string): RunnerPush | null {
  let p: unknown;
  try {
    p = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(p)) return null;
  const listOf = (v: unknown, max: number, ok: (x: Record<string, unknown>) => boolean) => v === undefined || (Array.isArray(v) && v.length <= max && v.every((x) => isObject(x) && ok(x)));
  const good =
    listOf(p.replies, 100, (r) => typeof r.id === "string" && typeof r.ok === "boolean") &&
    listOf(p.jobs, JOBS_MAX, () => true) &&
    (p.known === undefined || (Array.isArray(p.known) && p.known.length <= JOBS_MAX && p.known.every((x) => typeof x === "string"))) &&
    listOf(p.events, 200, (e) => typeof e.jobId === "string" && JOB_ID_RE.test(e.jobId) && Array.isArray(e.events) && e.events.length <= EVENTS_MAX && e.events.every((x) => isObject(x) && typeof x.at === "string" && typeof x.text === "string")) &&
    (p.host === undefined || (isObject(p.host) && isObject(p.host.slots) && Array.isArray(p.host.repos) && Array.isArray(p.host.agents)));
  if (!good) return null;
  if (p.jobs) p.jobs = (p.jobs as unknown[]).filter(isJob); // one odd job must not hide the others
  return p as RunnerPush;
}
