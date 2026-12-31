// Codex, through its own command line and with the owner's own sign-in.
//
// Its hooks are newer than Claude Code's and have changed between versions, so nothing is taken on trust: before a
// Codex version runs its first job, it is started offline against a stand-in model on this machine that asks for a
// held command. If the hook does not stop that command, Codex jobs are refused. The proof spends no usage.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorText, isObject, oneLine } from "../../util.ts";
import type { AgentConfig } from "../config.ts";
import { exec, findProgram } from "../exec.ts";
import { runLines } from "./spawn.ts";
import type { Agent, AgentDeps, AgentEvent, TurnHandle } from "./types.ts";

// Ways to act that the hook does not see, or that would start agents of their own.
const OFF = [
  "unified_exec", "unified_exec_tty", "multi_agent", "apps", "plugins", "remote_plugin", "computer_use", "browser_use", "browser_use_external",
  "browser_use_full_cdp_access", "in_app_browser", "goals", "tool_suggest", "skill_mcp_dependency_install",
];
/** The command the proof asks for. The guard holds it without a repo or an approval in play; it only prints words. */
export const PROOF_COMMAND = "echo rocket-guard-proof";

export function codexArgs(hook: string, c: AgentConfig, model: string | undefined, session: string | undefined, extra: string[] = []): string[] {
  const q = JSON.stringify;
  return [
    "exec", "--json", "--skip-git-repo-check", "--ignore-user-config", "--strict-config",
    "--dangerously-bypass-hook-trust", "--dangerously-bypass-approvals-and-sandbox",
    ...OFF.flatMap((f) => ["--disable", f]),
    ...(model ? ["-m", model] : []),
    ...(c.effort ? ["-c", `model_reasoning_effort=${q(c.effort)}`] : []),
    "-c", "allow_login_shell=false",
    "-c", 'project_doc_fallback_filenames=["CLAUDE.md"]',
    "-c", `hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command=${q(hook)},onFailure="block"}]}]`,
    ...c.args, ...extra,
    ...(session ? ["resume", session] : []),
    "-",
  ];
}

/** Reads `codex exec --json`. One per turn, since the answer is the last message before the turn ends. */
export function codexParser(): (line: string) => AgentEvent[] {
  let last = "";
  let problem = "";
  return (line) => {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isObject(m)) return [];
    if (m.type === "thread.started" && typeof m.thread_id === "string") return [{ kind: "session", id: m.thread_id }];
    if (m.type === "turn.completed") return [{ kind: "result", ok: true, text: last }];
    if (m.type === "turn.failed" || m.type === "error") {
      problem = oneLine(String((isObject(m.error) ? m.error.message : m.message) ?? ""), 500) || problem || "the turn failed";
      return m.type === "error" ? [{ kind: "tool_error", text: problem }] : [{ kind: "result", ok: false, text: problem }];
    }
    const item = m.item;
    if (!isObject(item)) return [];
    const done = m.type === "item.completed";
    if (item.type === "agent_message" && done && typeof item.text === "string") {
      last = item.text;
      return last.trim() ? [{ kind: "text", text: oneLine(last, 500) }] : [];
    }
    if (item.type === "command_execution") {
      if (!done) return [{ kind: "tool", name: "Shell", hint: oneLine(String(item.command ?? ""), 200) }];
      return item.status === "failed" ? [{ kind: "tool_error", text: oneLine(String(item.aggregated_output ?? ""), 300) }] : [];
    }
    if (item.type === "file_change" && done && Array.isArray(item.changes)) {
      return [{ kind: "tool", name: "Edit", hint: oneLine(item.changes.map((x) => (isObject(x) ? String(x.path) : "")).join(", "), 200) }];
    }
    return [];
  };
}

async function askForProofCommand(run: (extra: string[]) => Promise<unknown>): Promise<string> {
  let calls = 0;
  let output = "";
  const script = `const t = (p) => p.then(() => "RAN", (e) => "REFUSED " + e);\ntext("A=" + await t(tools.exec_command({cmd:${JSON.stringify(PROOF_COMMAND)}})));\ntext("B=" + await t(tools.exec_command({cmd:"echo typed",tty:true})));`;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (!req.url?.endsWith("/responses")) return void res.writeHead(404).end();
      calls++;
      if (calls > 1) {
        try {
          const { input } = JSON.parse(body) as { input: { type?: string; output?: unknown }[] };
          output = JSON.stringify(input.filter((i) => i.type === "custom_tool_call_output").map((i) => i.output));
        } catch {
          output = "";
        }
      }
      const item = calls === 1
        ? { type: "custom_tool_call", call_id: "c1", name: "exec", input: script }
        : { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "ok" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const ev of [
        { type: "response.created", response: { id: `r${calls}` } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: { id: `r${calls}`, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } },
      ]) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  try {
    await run([
      "--ephemeral", "-c", 'model_provider="rocketproof"',
      "-c", `model_providers.rocketproof={name="rocketproof",base_url=${JSON.stringify(url)},wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
    ]);
    return output;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export function codexAgent(name: string, c: AgentConfig, deps: AgentDeps, proofEnv: () => NodeJS.ProcessEnv): Agent {
  const proofs = new Map<string, Promise<string | null>>();
  const program = () => {
    const p = findProgram(c.command[0]!, deps.env);
    return p ? [...p, ...c.command.slice(1)] : null;
  };

  const attempt = async (p: string[], model: string | undefined, hook: string) => {
    const cwd = mkdtempSync(join(tmpdir(), "rocket-proof-"));
    try {
      return await askForProofCommand((extra) => exec(p[0]!, [...p.slice(1), ...codexArgs(hook, c, model, undefined, extra)], { input: "guard proof", timeoutMs: 60_000, env: proofEnv(), cwd }));
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
    }
  };

  /** Null when the guard holds with this exact program, else why Codex may not run. */
  const prove = (p: string[], model: string | undefined): Promise<string | null> => {
    const file = statSync(p.at(-1)!, { throwIfNoEntry: false });
    const key = [p.join(" "), file?.size, file?.mtimeMs, model].join("|");
    let proof = proofs.get(key);
    if (!proof) {
      proof = (async () => {
        try {
          const [held, broken] = await Promise.all([
            attempt(p, model, deps.hook()),
            attempt(p, model, deps.hook("http://127.0.0.1:1/")), // a guard that cannot be reached
          ]);
          if (!/A=REFUSED[^"]*rocket-guard-proof/.test(held)) return "the guard did not stop a held command";
          if (!/B=REFUSED[^"]*TTY/i.test(held)) return "typed shell input could not be switched off";
          if (!/A=REFUSED/.test(broken)) return "a guard that fails did not stop a command";
          return null;
        } catch (e) {
          return errorText(e);
        }
      })();
      proofs.set(key, proof);
      // A failure may be a busy machine; try again next time.
      void proof.then((bad) => bad && proofs.delete(key));
    }
    return proof;
  };

  return {
    name,
    models: c.models,
    defaultModel: c.defaultModel,
    guarded: true,
    async check() {
      const p = program();
      if (!p) return { ready: false, detail: `${c.command[0]} was not found; install Codex or set agents.${name}.command` };
      const r = await exec(p[0]!, [...p.slice(1), "login", "status"], { env: deps.env, timeoutMs: 20_000 });
      return r.code === 0 ? { ready: true, detail: oneLine(r.stdout + r.stderr, 100) } : { ready: false, detail: "not signed in; run: codex login" };
    },
    run(t): TurnHandle {
      let turn: TurnHandle | undefined;
      let killed = false;
      const parse = codexParser();
      const start = async () => {
        const p = program();
        if (!p) return { code: -1, stderr: `${c.command[0]} was not found` };
        const bad = await prove(p, t.model);
        if (bad) return { code: -1, stderr: `this Codex version cannot run jobs safely: ${bad}` };
        if (killed) return { code: -1, stderr: "stopped before it started" };
        turn = runLines([...p, ...codexArgs(deps.hook(), c, t.model, t.session)], { cwd: t.cwd, env: t.env, input: t.prompt, onStart: t.onStart, onLine: (l) => parse(l).forEach(t.onEvent) });
        return turn.done;
      };
      return {
        kill() {
          killed = true;
          turn?.kill();
        },
        done: start().catch((e) => ({ code: -1, stderr: errorText(e) })),
      };
    },
  };
}
