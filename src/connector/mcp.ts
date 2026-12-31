// The MCP endpoint: stateless Streamable HTTP with plain JSON responses. It speaks the 2026-07-28 revision (no
// handshake, everything a request needs travels with it) and the older ones that start with `initialize`.
import { errorText, isObject } from "../util.ts";

export const MODERN = "2026-07-28";
export const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_KEY = "io.modelcontextprotocol/serverInfo";
const LIST_TTL_MS = 300_000;

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface McpServer {
  info: { name: string; title: string; version: string };
  instructions: string;
  listTools(): object[];
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult | null>;
}

type Id = string | number;

function reply(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
function failure(id: Id | null, code: number, message: string, status: number, data?: object): Response {
  return reply({ jsonrpc: "2.0", ...(id === null ? {} : { id }), error: { code, message, ...(data ? { data } : {}) } }, status);
}

/** Header values that are not plain ASCII arrive as `=?base64?...?=`. */
function headerValue(raw: string | null): string | null {
  const m = /^=\?base64\?(.*)\?=$/.exec(raw ?? "");
  if (!m) return raw;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export async function handleMcp(request: Request, text: string, server: McpServer): Promise<Response> {
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return failure(null, -32700, "the body is not JSON", 400);
  }
  if (!isObject(msg) || msg.jsonrpc !== "2.0") return failure(null, -32600, "expected one JSON-RPC 2.0 message", 400);
  const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
  // Notifications and stray responses need no answer.
  if (id === null || typeof msg.method !== "string") return new Response(null, { status: 202 });
  const params = isObject(msg.params) ? msg.params : {};
  const meta = isObject(params._meta) ? params._meta : {};
  const header = request.headers.get("mcp-protocol-version");

  if (header === MODERN || meta[VERSION_KEY] !== undefined) {
    const problem = modernProblem(request, id, msg.method, params, meta, header);
    if (problem) return problem;
    const stamp = { resultType: "complete", _meta: { [SERVER_KEY]: server.info } };
    const cached = { ...stamp, ttlMs: LIST_TTL_MS, cacheScope: "private" };
    if (msg.method === "server/discover") {
      return reply({ jsonrpc: "2.0", id, result: { ...cached, supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, instructions: server.instructions } });
    }
    if (msg.method === "tools/list") return reply({ jsonrpc: "2.0", id, result: { ...cached, tools: server.listTools() } });
    if (msg.method === "tools/call") return call(id, params, server, stamp);
    return failure(id, -32601, `unknown method ${msg.method}`, 404);
  }

  if (msg.method === "initialize") {
    const asked = String(params.protocolVersion);
    return reply({
      jsonrpc: "2.0", id,
      result: { protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0], capabilities: { tools: {} }, serverInfo: server.info, instructions: server.instructions },
    });
  }
  if (header !== null && !LEGACY.includes(header)) {
    return failure(id, -32022, "unsupported protocol version", 400, { supported: [MODERN, ...LEGACY], requested: header });
  }
  if (msg.method === "ping") return reply({ jsonrpc: "2.0", id, result: {} });
  if (msg.method === "tools/list") return reply({ jsonrpc: "2.0", id, result: { tools: server.listTools() } });
  if (msg.method === "tools/call") return call(id, params, server, {});
  return failure(id, -32601, `unknown method ${msg.method}`, 200);
}

function modernProblem(request: Request, id: Id, method: string, params: Record<string, unknown>, meta: Record<string, unknown>, header: string | null): Response | null {
  const version = meta[VERSION_KEY];
  if (version === undefined || meta[CAPABILITIES_KEY] === undefined) return failure(id, -32602, `params._meta needs ${VERSION_KEY} and ${CAPABILITIES_KEY}`, 400);
  if (header !== version) return failure(id, -32020, "MCP-Protocol-Version does not match the request", 400);
  if (version !== MODERN) return failure(id, -32022, "unsupported protocol version", 400, { supported: [MODERN, ...LEGACY], requested: version });
  if (headerValue(request.headers.get("mcp-method")) !== method) return failure(id, -32020, "Mcp-Method does not match the request", 400);
  if (method === "tools/call" && headerValue(request.headers.get("mcp-name")) !== params.name) return failure(id, -32020, "Mcp-Name does not match the request", 400);
  return null;
}

async function call(id: Id, params: Record<string, unknown>, server: McpServer, stamp: object): Promise<Response> {
  const args = params.arguments === undefined ? {} : params.arguments;
  if (typeof params.name !== "string" || !isObject(args)) return failure(id, -32602, "tools/call needs a name and an arguments object", 200);
  let result: ToolResult | null;
  try {
    result = await server.callTool(params.name, args);
  } catch (e) {
    result = { content: [{ type: "text", text: errorText(e) }], isError: true };
  }
  return result ? reply({ jsonrpc: "2.0", id, result: { ...stamp, ...result } }) : failure(id, -32602, `unknown tool ${params.name}`, 200);
}
