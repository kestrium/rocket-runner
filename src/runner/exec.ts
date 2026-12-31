import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { errorText } from "../util.ts";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  input?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const OUTPUT_MAX = 20_000_000;

/** Runs a program to its end. Never rejects: not starting or running out of time gives code -1. */
export function exec(file: string, args: string[], o: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const out = { stdout: "", stderr: "" };
    let child: ChildProcess;
    try {
      child = spawn(file, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: "pipe", windowsHide: true, detached: process.platform !== "win32" });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: errorText(e) });
      return;
    }
    const timer = setTimeout(() => {
      out.stderr += "\n[timed out]";
      killTree(child);
    }, o.timeoutMs ?? 120_000);
    const finish = (code: number) => {
      clearTimeout(timer);
      resolve({ code, ...out });
    };
    for (const k of ["stdout", "stderr"] as const) {
      child[k]!.setEncoding("utf8").on("data", (d: string) => {
        if (out[k].length < OUTPUT_MAX) out[k] += d;
      });
    }
    child.on("error", (e) => {
      out.stderr += e.message;
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
    child.stdin!.on("error", () => {});
    child.stdin!.end(o.input ?? "");
  });
}

export function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<ExecResult> {
  return exec("git", ["-C", cwd, ...args], { timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

/** Ends a process and everything it started. */
export function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  const signal = (s: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, s);
    } catch {
      child.kill(s);
    }
  };
  signal("SIGTERM");
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signal("SIGKILL");
  }, 5000).unref();
}

/**
 * Ends what a crashed runner left running. A process number gets used again, so it only counts when the process
 * started when ours did.
 */
export async function killLeftover(p: { pid: number; at: number }): Promise<boolean> {
  const windows = process.platform === "win32";
  const r = windows
    ? await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${p.pid}).StartTime.ToUniversalTime().ToString('o')`], { timeoutMs: 20_000 })
    : await exec("ps", ["-o", "lstart=", "-p", String(p.pid)], { timeoutMs: 20_000, env: { ...process.env, LC_ALL: "C" } });
  const started = Date.parse(r.stdout.trim());
  if (r.code !== 0 || !(Math.abs(started - p.at) < 10_000)) return false;
  if (windows) await exec("taskkill", ["/PID", String(p.pid), "/T", "/F"], { timeoutMs: 20_000 });
  else {
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Finds a program the way a shell would, and returns something Node can start without one. On Windows, npm installs
 * commands as .cmd files, which only cmd.exe can run (with its own quoting rules), so those are read for the program
 * they start.
 */
export function findProgram(command: string, env: NodeJS.ProcessEnv = process.env): string[] | null {
  const windows = process.platform === "win32";
  const names = windows && !extname(command) ? [".exe", ".cmd", ".ps1"].map((x) => command + x) : [command];
  const dirs = isAbsolute(command) || /[\\/]/.test(command) ? [""] : (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const n of names) {
      const file = dir ? join(dir, n) : n;
      if (!existsSync(file) || !statSync(file).isFile()) continue;
      if (/\.m?[jt]s$/i.test(file)) return [process.execPath, file];
      if (!/\.cmd$/i.test(file)) return [file];
      const target = [...readFileSync(file, "utf8").matchAll(/"%(?:~dp0|dp0%)\\([^"]+\.(?:exe|m?js))"/gi)].map((m) => m[1]!).filter((t) => !/^node\.exe$/i.test(t)).at(-1);
      if (!target) continue;
      const full = join(dirname(file), target);
      return /\.exe$/i.test(full) ? [full] : [process.execPath, full];
    }
  }
  return null;
}
