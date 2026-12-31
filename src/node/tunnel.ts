import { spawn } from "node:child_process";
import { findProgram, killTree } from "../runner/exec.ts";

/** A temporary public address from Cloudflare, with no account. The address is new on every start. */
export async function quickTunnel(port: number, onEnd: () => void): Promise<{ url: string; close(): void }> {
  const program = findProgram("cloudflared");
  if (!program) throw new Error("cloudflared was not found; install it, or set publicUrl to an address of your own");
  const child = spawn(program[0]!, [...program.slice(1), "tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], {
    stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: process.platform !== "win32",
  });
  let seen = "";
  let up = false;
  let closing = false;
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("cloudflared gave no address within 30 seconds")), 30_000);
    child.on("error", reject);
    child.on("exit", () => {
      reject(new Error(`cloudflared stopped: ${seen.slice(-300)}`));
      if (up && !closing) onEnd();
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      seen = (seen + d).slice(-20_000);
      const hit = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(seen);
      if (!hit || up) return;
      up = true;
      clearTimeout(timer);
      resolve(hit[0]);
    });
  }).catch((e) => {
    killTree(child);
    throw e;
  });
  return {
    url,
    close() {
      closing = true;
      killTree(child);
    },
  };
}
