// Claude Code, through its own command line in headless mode and with the owner's own sign-in.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, oneLine } from "../../util.ts";
import type { AgentConfig } from "../config.ts";
import { exec, findProgram } from "../exec.ts";
import { runLines } from "./spawn.ts";
import type { Agent, AgentDeps, AgentEvent } from "./types.ts";

const GUARDED_TOOLS = "Bash|Monitor|Write|Edit|MultiEdit|NotebookEdit|mcp__.*";

/** `|| exit 2`: Claude Code lets a call through when a hook fails in any other way, so a broken hook must block. */
export function claudeSettings(hook: string, hidden: string[] = []): object {
  // Claude Code writes a full path in a rule as //path, and a Windows drive as //c/path.
  const rule = (p: string) => `Read(//${p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase()).replace(/^\/+/, "")})`;
  return {
    disableAllHooks: false,
    permissions: { deny: ["PowerShell", ...hidden.map(rule)] },
    hooks: { PreToolUse: [{ matcher: GUARDED_TOOLS, hooks: [{ type: "command", command: `${hook} || exit 2`, timeout: 120 }] }] },
  };
}

function hint(input: unknown): string {
  if (!isObject(input)) return "";
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.description;
  return typeof v === "string" ? oneLine(v, 200) : oneLine(Object.keys(input).join(", "), 100);
}

/** One line of `--output-format stream-json`. Anything unknown is skipped, since new kinds appear often. */
export function parseClaude(line: string): AgentEvent[] {
  let m: unknown;
  try {
    m = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(m)) return [];
  if (m.type === "system" && m.subtype === "init" && typeof m.session_id === "string") return [{ kind: "session", id: m.session_id }];
  if (m.type === "rate_limit_event" && isObject(m.rate_limit_info) && m.rate_limit_info.status === "rejected") {
    const at = m.rate_limit_info.resetsAt;
    return [{ kind: "limit", ...(typeof at === "number" ? { resetsAt: at < 1e12 ? at * 1000 : at } : {}) }];
  }
  if (m.type === "result") {
    const ok = m.is_error !== true && !(typeof m.subtype === "string" && m.subtype.startsWith("error"));
    const text = typeof m.result === "string" ? m.result : "";
    const out: AgentEvent[] = typeof m.session_id === "string" ? [{ kind: "session", id: m.session_id }] : [];
    out.push({ kind: "result", ok, text: text || (ok ? "" : String(m.subtype ?? "failed")), ...(typeof m.total_cost_usd === "number" ? { costUsd: m.total_cost_usd } : {}) });
    return out;
  }
  const content = isObject(m.message) && Array.isArray(m.message.content) ? (m.message.content as unknown[]) : [];
  const out: AgentEvent[] = [];
  for (const part of content) {
    if (!isObject(part)) continue;
    if (m.type === "assistant" && part.type === "text" && typeof part.text === "string" && part.text.trim()) out.push({ kind: "text", text: oneLine(part.text, 500) });
    if (m.type === "assistant" && part.type === "tool_use" && typeof part.name === "string") out.push({ kind: "tool", name: part.name, hint: hint(part.input) });
    if (m.type === "user" && part.type === "tool_result" && part.is_error === true) {
      const c = part.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (isObject(x) && typeof x.text === "string" ? x.text : "")).join(" ") : "";
      out.push({ kind: "tool_error", text: oneLine(text, 300) });
    }
  }
  return out;
}

export function claudeAgent(name: string, c: AgentConfig, deps: AgentDeps): Agent {
  const settings = join(deps.dir, `${name}-settings.json`);
  const program = () => {
    const p = findProgram(c.command[0]!, deps.env);
    return p ? [...p, ...c.command.slice(1)] : null;
  };
  return {
    name,
    models: c.models,
    defaultModel: c.defaultModel,
    guarded: true,
    async check() {
      const p = program();
      if (!p) return { ready: false, detail: `${c.command[0]} was not found; install Claude Code or set agents.${name}.command` };
      const r = await exec(p[0]!, [...p.slice(1), "auth", "status"], { env: deps.env, timeoutMs: 20_000 });
      const signedIn = r.code === 0 && !/"loggedIn":\s*false/.test(r.stdout);
      return signedIn ? { ready: true, detail: "signed in" } : { ready: false, detail: "not signed in; run: claude auth login" };
    },
    run(t) {
      const p = program();
      if (!p) return { kill() {}, done: Promise.resolve({ code: -1, stderr: `${c.command[0]} was not found` }) };
      mkdirSync(deps.dir, { recursive: true });
      writeFileSync(settings, JSON.stringify(claudeSettings(deps.hook(), deps.hidden), null, 2));
      const args = [
        ...p.slice(1), "-p", "--output-format", "stream-json", "--verbose",
        "--permission-mode", c.permissionMode, "--settings", settings,
        "--disallowedTools", "PowerShell", // the guard reads Bash; on Windows this tool would go around it
        ...(t.model ? ["--model", t.model] : []),
        ...(t.session ? ["--resume", t.session] : []),
        ...c.args,
      ];
      return runLines([p[0]!, ...args], { cwd: t.cwd, env: t.env, input: t.prompt, onStart: t.onStart, onLine: (l) => parseClaude(l).forEach(t.onEvent) });
    },
  };
}
