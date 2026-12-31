import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createAgents } from "../runner/agents/index.ts";
import { checkGateRepos } from "../runner/config.ts";
import type { Config } from "../runner/config.ts";
import { git } from "../runner/exec.ts";
import { repoDirs } from "../runner/repos.ts";
import { errorText } from "../util.ts";

/** Runs the hook the way an agent does, through a shell, and returns its exit code. */
function runHook(hook: string, url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(`${hook} ${url}`, { shell: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"], env: { ...process.env, ROCKET_JOB_TOKEN: "doctor" } });
    child.on("error", () => resolve(null));
    child.on("close", resolve);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: "true" }, cwd: process.cwd() }));
  });
}

/** Whether the hook lets a call through on a yes, and blocks on a no and on silence. */
export async function hookWorks(hook: string): Promise<string | null> {
  const server = createServer((req, res) => res.writeHead(200).end(JSON.stringify({ allow: req.url === "/yes" })));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const [yes, no, silent] = await Promise.all([runHook(hook, `${at}/yes`), runHook(hook, `${at}/no`), runHook(hook, "http://127.0.0.1:1/")]);
    if (yes !== 0) return `it does not run (code ${yes}); is the \`node\` on your PATH version 22.18 or newer?`;
    return no === 2 && silent === 2 ? null : "it does not block";
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export async function doctor(cfg: Config, secrets: Record<string, string>, hook: string, out: (line: string) => void): Promise<boolean> {
  let good = true;
  const say = (ok: boolean, line: string) => {
    good &&= ok;
    out(`${ok ? "ok  " : "FIX "} ${line}`);
  };
  say(true, `settings: ${cfg.home}`);
  const [gitVersion, hookProblem, agents] = await Promise.all([
    git(cfg.home, ["--version"]),
    hookWorks(hook),
    Promise.all([...createAgents(cfg, secrets, () => hook, `${cfg.home}/run`, () => ({})).values()].map(async ({ agent }) => ({ agent, c: await agent.check() }))),
  ]);
  say(gitVersion.code === 0, gitVersion.code === 0 ? gitVersion.stdout.trim() : "git was not found");
  say(hookProblem === null, hookProblem === null ? "the guard hook blocks and allows as it should" : `the guard hook: ${hookProblem}`);
  for (const { agent, c } of agents) say(c.ready, `${agent.name}: ${c.detail}`);
  const repos = [...repoDirs(cfg).keys()];
  try {
    checkGateRepos(cfg.gates, repos);
  } catch (e) {
    say(false, errorText(e));
  }
  say(repos.length > 0, repos.length ? `${repos.length} repos, such as ${repos.slice(0, 3).join(", ")}` : `no git repos directly inside ${cfg.projectsDir}; set projectsDir or repos`);
  const address = cfg.relay ?? cfg.publicUrl;
  if (address) {
    const answer = await fetch(`${address}/healthz`, { signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? "" : `status ${r.status}`), errorText);
    say(!answer, answer ? `${address} does not answer (${answer}). Rocket must be running for this check.` : `${address} answers`);
  } else if (!cfg.tunnel) out("note no publicUrl or tunnel: only clients on this computer can connect");
  return good;
}
