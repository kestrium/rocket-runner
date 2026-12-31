import type { Config } from "./config.ts";
import type { Job } from "./store.ts";

/** Goes in front of a job's first prompt. */
export function jobHeader(cfg: Config, job: Job, delegate: string, guarded: boolean): string {
  const gates = [...Object.entries(cfg.gates.builtIn).filter(([, r]) => r.length > 0).map(([g]) => g), ...cfg.gates.custom.map((c) => c.name)];
  const lines = [`You are Rocket job ${job.id}, "${job.title}". You run unattended on the owner's computer, in ${job.cwd}${job.branch ? ` on branch ${job.branch}` : ""}.`];
  if (guarded && gates.length) {
    lines.push(
      `Some actions are held until the owner approves them: ${gates.join(", ")}. When one is blocked, do not retry it or look for another way to do it. ` +
        "Finish everything else, and say in your final message what is waiting. If it is approved you will be told, and you then run exactly the same command.",
    );
  }
  lines.push("Commit your work in logical steps as you go. Your final message is what the owner reads: say what you did, what you checked and what is left.");
  if (job.parentId) lines.push("Another job gave you this task. Do it yourself, commit it, and report back in your final message.");
  else if (cfg.maxChildren > 0 && guarded) {
    const others = Object.entries(cfg.agents).map(([n, a]) => (a.models.length ? `${n} (${a.models.join(", ")})` : n));
    lines.push(
      `You may hand separate pieces to other agents, at most ${cfg.maxChildren}: ${delegate} --agent <name> [--model <model>] --title "<title>" --prompt-file <file>. Agents: ${others.join("; ")}. ` +
        "Commit first: the other agent works on its own branch from your last commit. Then end your turn. The results come back as a message; check them before you use them.",
    );
  }
  if (cfg.instructions) lines.push(cfg.instructions);
  return lines.join("\n") + "\n\n";
}
