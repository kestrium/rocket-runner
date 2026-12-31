// Stands in for the claude command line: reads the prompt on stdin and prints stream-json. Words in the last line of
// the prompt steer it: SLEEP=ms, FAIL, LIMIT, MUTE (say nothing before the end), WRITE=file, RUN=<command to put to the hook, then "run">.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv[0] === "auth") {
  process.stdout.write('{"loggedIn": true}');
  process.exit(0);
}
let input = "";
for await (const d of process.stdin) input += d;
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const resumed = argv.indexOf("--resume");
const session = resumed >= 0 ? argv[resumed + 1] : `s-${Math.random().toString(36).slice(2)}`;
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, input, cwd: process.cwd(), env: Object.keys(process.env) }) + "\n");
out({ type: "system", subtype: "init", session_id: session });
const last = input.trim().split("\n").at(-1)!;
if (!/MUTE/.test(last)) out({ type: "assistant", message: { content: [{ type: "text", text: "on it" }] } });
const word = (k: string) => new RegExp(`${k}=(\\S+)`).exec(last)?.[1];
const write = word("WRITE");
if (write) writeFileSync(write, "made by a job\n");
let said = "done";
const run = /RUN=(.+)$/.exec(last)?.[1] ?? /^(git push .+)$/.exec(last)?.[1];
if (run) {
  out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: run } }] } });
  const settings = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1]!, "utf8")) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  const hook = settings.hooks.PreToolUse[0]!.hooks[0]!.command.replace(" || exit 2", "");
  const r = spawnSync(hook, { shell: true, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: run }, cwd: process.cwd() }), encoding: "utf8" });
  said = r.status === 0 ? `ran ${run}` : `code ${r.status}: ${r.stderr.trim()}`;
}
await new Promise((r) => setTimeout(r, Number(word("SLEEP") ?? 0)));
if (/FAIL/.test(last)) {
  process.stderr.write("it broke\n");
  process.exit(1);
}
if (/LIMIT/.test(last)) {
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
  out({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit", session_id: session });
} else out({ type: "result", subtype: "success", is_error: false, result: said, total_cost_usd: 0.25, session_id: session });
export {};
