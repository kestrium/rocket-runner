// What an agent runs before each tool call. It asks the runner, which decides, and exits 2 to block. It knows nothing
// itself, so there is nothing here for a job to change, and anything unexpected blocks. The address is an argument, not a
// variable: a repo's own agent settings can set variables.
let input = "";
for await (const chunk of process.stdin) input += chunk;

let refusal = "Blocked: Rocket's guard could not be reached. End your turn and say so.";
let allowed = false;
try {
  const r = await fetch(process.argv[2]!, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.ROCKET_JOB_TOKEN}` },
    body: input,
    signal: AbortSignal.timeout(45_000),
  });
  const answer = (await r.json()) as { allow?: unknown; reason?: unknown };
  allowed = r.status === 200 && answer.allow === true;
  if (typeof answer.reason === "string") refusal = answer.reason;
} catch {
  // stays blocked
}
if (!allowed) process.stderr.write(refusal + "\n");
process.exitCode = allowed ? 0 : 2;
export {};
