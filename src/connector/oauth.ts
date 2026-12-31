// OAuth 2.1 for MCP clients that sign in instead of sending a fixed token: discovery documents, dynamic client
// registration, authorization code with PKCE, refresh token rotation. There is one user, the owner, who proves it with
// the owner key on every consent, so there is no login session for another site to ride on.
//
// Client ID Metadata Documents are left out on purpose. They make this server fetch a URL chosen by an anonymous
// caller, and this server usually sits inside a home network.
import { errorText, isObject, oneLine, sha256 } from "../util.ts";
import { ACCESS_TTL, ALL_SCOPES, DEFAULT_SCOPES } from "./access.ts";
import type { Access } from "./access.ts";
import { consentPage, html, messagePage } from "./pages.ts";

export interface OAuthContext {
  access: Access;
  /** Public origin, no trailing slash. It is the issuer; `<origin>/mcp` is the resource. */
  origin: string;
  isOwner(key: string): Promise<boolean>;
  log(line: string): void;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-allow-methods": "GET, POST, OPTIONS" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
}
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

export function resourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource/mcp`;
}

/** https anywhere, http on this device only, or an app's own scheme such as `cursor://`. Never a script or data URL. */
export function redirectAllowed(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (uri.length > 500 || u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return !["javascript:", "data:", "file:", "blob:", "vbscript:", "about:", "ws:", "wss:", "ftp:"].includes(u.protocol) && uri.includes("://");
}

/** Exact match. For a loopback address the port may differ, as RFC 8252 asks. */
function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  if (!redirectAllowed(uri)) return false;
  const portless = (s: string) => {
    const u = new URL(s);
    if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname)) return null;
    u.port = "";
    return u.href;
  };
  const want = portless(uri);
  return want !== null && registered.some((r) => portless(r) === want);
}

const PARAMS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "scope", "state", "resource"] as const;

/** Returns null when the path is not an OAuth path. */
export async function handleOAuth(request: Request, url: URL, ctx: OAuthContext): Promise<Response | null> {
  const path = url.pathname;
  const isPublic = path.startsWith("/.well-known/") || path === "/register" || path === "/token";
  if (isPublic && request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-protected-resource") {
    return json({ resource: `${ctx.origin}/mcp`, authorization_servers: [ctx.origin], scopes_supported: DEFAULT_SCOPES, bearer_methods_supported: ["header"], resource_name: "Rocket" });
  }
  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
    return json({
      issuer: ctx.origin,
      authorization_endpoint: `${ctx.origin}/authorize`,
      token_endpoint: `${ctx.origin}/token`,
      registration_endpoint: `${ctx.origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [...ALL_SCOPES, "offline_access"],
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (path === "/register") return request.method === "POST" ? register(request, ctx) : json({ error: "not found" }, 404);
  if (path === "/token") return request.method === "POST" ? token(request, ctx) : json({ error: "not found" }, 404);
  if (path === "/authorize") {
    if (request.method === "GET") return authorize(url.searchParams, ctx);
    if (request.method === "POST") return decide(new URLSearchParams(await request.text()), ctx);
  }
  return null;
}

async function register(request: Request, ctx: OAuthContext): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return oauthError("invalid_client_metadata", "the body is not JSON");
  }
  if (!isObject(body)) return oauthError("invalid_client_metadata", "the body is not an object");
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === "string" && redirectAllowed(u))) {
    return oauthError("invalid_redirect_uri", "redirect_uris must be 1 to 10 https, loopback or app-scheme addresses");
  }
  const name = oneLine(typeof body.client_name === "string" ? body.client_name : "", 60) || "An app";
  let added: Awaited<ReturnType<Access["addClient"]>>;
  try {
    added = await ctx.access.addClient(name, uris as string[]);
  } catch (e) {
    return oauthError("temporarily_unavailable", errorText(e), 429);
  }
  const { id, client } = added;
  ctx.log(`oauth: registered ${JSON.stringify(name)}`);
  return json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(client.createdAt / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

/** Problems with the client or its redirect address are shown here, never sent to that address. */
function checkRequest(q: URLSearchParams, ctx: OAuthContext): { problem: Response } | { client: { name: string }; redirect: string } {
  const client = ctx.access.client(q.get("client_id") ?? "");
  const redirect = q.get("redirect_uri") ?? "";
  if (!client || !redirectMatches(client.redirectUris, redirect)) {
    return { problem: html(messagePage("This app is not registered", "Start connecting again from the app. If it keeps happening, remove the connector there and add it again."), 400) };
  }
  const back = (error: string, text: string) => ({ problem: redirectBack(redirect, { error, error_description: text }, q.get("state"), ctx) });
  if (q.get("response_type") !== "code") return back("unsupported_response_type", "only the code flow is supported");
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(q.get("code_challenge") ?? "")) return back("invalid_request", "PKCE with S256 is required");
  const resource = q.get("resource");
  if (resource && !sameResource(resource, ctx.origin)) return back("invalid_target", `this server is ${ctx.origin}/mcp`);
  return { client, redirect };
}

function sameResource(value: string, origin: string): boolean {
  const v = value.replace(/\/+$/, "");
  return v === `${origin}/mcp` || v === origin;
}

function redirectBack(to: string, params: Record<string, string>, state: string | null, ctx: OAuthContext): Response {
  const u = new URL(to);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (state) u.searchParams.set("state", state);
  u.searchParams.set("iss", ctx.origin);
  return new Response(null, { status: 302, headers: { location: u.href, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

function authorize(q: URLSearchParams, ctx: OAuthContext, error?: string): Response {
  const r = checkRequest(q, ctx);
  if ("problem" in r) return r.problem;
  const u = new URL(r.redirect);
  const web = u.protocol === "https:";
  const params: Record<string, string> = {};
  for (const k of PARAMS) if (q.get(k)) params[k] = q.get(k)!;
  return html(consentPage({ app: r.client.name, sendsTo: web ? u.hostname : `${u.protocol}//${u.host}`, local: !web, params, error }), error ? 403 : 200);
}

async function decide(form: URLSearchParams, ctx: OAuthContext): Promise<Response> {
  const r = checkRequest(form, ctx);
  if ("problem" in r) return r.problem;
  if (form.get("decision") !== "allow") return redirectBack(r.redirect, { error: "access_denied" }, form.get("state"), ctx);
  if (!(await ctx.isOwner(form.get("owner_key") ?? ""))) {
    ctx.log("oauth: wrong owner key");
    form.delete("owner_key");
    return authorize(form, ctx, "That is not the owner key.");
  }
  // The owner's ticks decide, whatever the app asked for; the token response tells the app what it got.
  const scopes = ALL_SCOPES.filter((s) => form.getAll("allow_scope").includes(s));
  const name = appName(r.client.name);
  const code = await ctx.access.addCode({ clientId: form.get("client_id")!, redirectUri: r.redirect, challenge: form.get("code_challenge")!, scopes, name });
  ctx.log(`oauth: ${name} connected`);
  return redirectBack(r.redirect, { code }, form.get("state"), ctx);
}

function appName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "app";
}

async function token(request: Request, ctx: OAuthContext): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  let clientId = form.get("client_id") ?? "";
  const basic = /^Basic (.+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!clientId && basic) {
    try {
      clientId = decodeURIComponent(atob(basic[1]!).split(":")[0]!);
    } catch {
      return oauthError("invalid_client", "unreadable client credentials", 401);
    }
  }
  if (!ctx.access.client(clientId)) return oauthError("invalid_client", "unknown client_id; register again", 401);
  const resource = form.get("resource");
  if (resource && !sameResource(resource, ctx.origin)) return oauthError("invalid_target", `this server is ${ctx.origin}/mcp`);

  let pair: Awaited<ReturnType<Access["refresh"]>> = null;
  if (form.get("grant_type") === "authorization_code") {
    const code = await ctx.access.takeCode(form.get("code") ?? "");
    const verifier = form.get("code_verifier") ?? "";
    const redirect = form.get("redirect_uri");
    if (!code || code.clientId !== clientId || (redirect !== null && redirect !== code.redirectUri) || (await sha256(verifier)) !== code.challenge) {
      return oauthError("invalid_grant", "the code is wrong, used or expired");
    }
    pair = await ctx.access.grant(clientId, code.name, code.scopes);
  } else if (form.get("grant_type") === "refresh_token") {
    pair = await ctx.access.refresh(clientId, form.get("refresh_token") ?? "");
    if (!pair) return oauthError("invalid_grant", "the refresh token is wrong, used or expired");
  } else {
    return oauthError("unsupported_grant_type", "use authorization_code or refresh_token");
  }
  return json({ access_token: pair.access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: pair.refresh, scope: pair.scopes.join(" ") });
}
