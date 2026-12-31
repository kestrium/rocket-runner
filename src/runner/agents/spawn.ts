import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { errorText } from "../../util.ts";
import { killTree } from "../exec.ts";
import type { Ended, TurnHandle } from "./types.ts";

/** Starts a program, feeds it the prompt and hands over its output line by line. */
export function runLines(command: string[], o: { cwd: string; env: NodeJS.ProcessEnv; input: string; onLine(line: string): void; onStart?(pid: number): void }): TurnHandle {
  let child: ChildProcess;
  try {
    child = spawn(command[0]!, command.slice(1), { cwd: o.cwd, env: o.env, stdio: "pipe", windowsHide: true, detached: process.platform !== "win32" });
  } catch (e) {
    return { kill() {}, done: Promise.resolve({ code: -1, stderr: errorText(e) }) };
  }
  if (child.pid) o.onStart?.(child.pid);
  let stderr = "";
  let rest = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => {
    const lines = (rest + d).split("\n");
    rest = lines.pop()!;
    for (const l of lines) if (l.trim()) o.onLine(l);
  });
  child.stderr!.setEncoding("utf8").on("data", (d: string) => {
    stderr = (stderr + d).slice(-4000);
  });
  child.stdin!.on("error", () => {});
  child.stdin!.end(o.input);
  const done = new Promise<Ended>((resolve) => {
    child.on("error", (e) => resolve({ code: -1, stderr: stderr + e.message }));
    child.on("close", (code) => {
      if (rest.trim()) o.onLine(rest);
      rest = "";
      resolve({ code: code ?? -1, stderr });
    });
    // `close` waits for every holder of the pipes. Something left running in the background must not hold the turn.
    child.on("exit", (code) => setTimeout(() => resolve({ code: code ?? -1, stderr }), 5000).unref());
  });
  if (process.platform !== "win32") {
    void done.then(() => {
      try {
        process.kill(-child.pid!, "SIGTERM"); // whatever the turn left behind in its process group
      } catch {
        // nothing was left
      }
    });
  }
  return { kill: () => killTree(child), done };
}
