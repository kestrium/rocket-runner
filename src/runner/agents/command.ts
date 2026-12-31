// Any other command line agent: the prompt goes in on stdin, what it prints is the result. `{model}` in the arguments
// becomes the model's name. There is no hook to ask the guard, so the config must say allowUnguarded.
import { cap, oneLine } from "../../util.ts";
import type { AgentConfig } from "../config.ts";
import { findProgram } from "../exec.ts";
import { runLines } from "./spawn.ts";
import type { Agent, AgentDeps } from "./types.ts";

export function commandAgent(name: string, c: AgentConfig, deps: AgentDeps): Agent {
  const missing = `${c.command[0]} was not found`;
  return {
    name,
    models: c.models,
    defaultModel: c.defaultModel,
    guarded: false,
    async check() {
      return findProgram(c.command[0]!, deps.env) ? { ready: true, detail: "found; its actions are not guarded" } : { ready: false, detail: missing };
    },
    run(t) {
      const p = findProgram(c.command[0]!, deps.env);
      if (!p) return { kill() {}, done: Promise.resolve({ code: -1, stderr: missing }) };
      const args = c.command.slice(1).map((a) => a.replaceAll("{model}", () => t.model ?? ""));
      const lines: string[] = [];
      const turn = runLines([...p, ...args], {
        cwd: t.cwd, env: t.env, input: t.prompt, onStart: t.onStart,
        onLine(l) {
          lines.push(l);
          t.onEvent({ kind: "text", text: oneLine(l, 500) });
        },
      });
      return {
        kill: turn.kill,
        done: turn.done.then((r) => {
          const text = lines.join("\n");
          if (r.code === 0) t.onEvent({ kind: "result", ok: true, text: cap(text.slice(-20_000), 20_000) });
          return r;
        }),
      };
    },
  };
}
