// Calls a web address when a job needs the owner or ends, for example a Grok Bot routine. It says which job and what
// is held, never prompts, results or commands: the address may belong to anyone the owner chose.
import type { JobView } from "../contract.ts";
import { errorText, sleep } from "../util.ts";
import type { Config } from "./config.ts";

export type News = "needs_approval" | "done" | "failed";

export async function notify(n: NonNullable<Config["notify"]>, key: string | undefined, kind: News, job: JobView, log: (line: string) => void, wait = sleep): Promise<void> {
  if (!n.on.includes(kind)) return;
  const what = { needs_approval: "needs approval", done: "is done", failed: "failed" }[kind];
  const body = JSON.stringify({ event: kind, text: `Rocket job "${job.title}" in ${job.repo} ${what}.`, job: { id: job.id, title: job.title, repo: job.repo, state: job.state, held: job.holds.map((h) => h.action) } });
  for (let attempt = 1; ; attempt++) {
    let problem: string;
    try {
      const r = await fetch(n.url, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body, redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (r.ok) return;
      problem = `status ${r.status}`;
    } catch (e) {
      problem = errorText(e);
    }
    if (attempt === 3) return log(`notification not delivered: ${problem}`);
    await wait(attempt * 2000);
  }
}
